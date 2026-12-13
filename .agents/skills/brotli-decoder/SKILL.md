---
name: brotli-decoder
description: "The page's Brotli decoder (#1113): brotli-decompressor 5.0.3 (Rust, MIT/BSD-3) built as page/brotli.wasm from engine/core/brotli, for browsers without DecompressionStream('brotli') (Chromium). Why it exists, how it is built, cached and loaded, its measured size and speed, its limits, and the traps met. Load before changing engine/core/brotli, page/brotli.ts, page/brotli-worker.ts, page/stored.ts, or how release and bay files are fetched."
---

# The page's Brotli decoder

Adopted December 9, 2026 for #1113. The city's release and bay files each have a quality-11 Brotli copy
(`<file>.br`). Asked for by their plain address they run the `voxelwright` Worker, which sends the copy with
`Content-Encoding: br`: one billed request per file. Asked for as `.br` they are free static assets, sent as plain
bytes (`runWorkerFirst` excludes `!/releases/*.br` and `!/bay/*.br`). The page then decodes them itself
([stored.ts](../../../engine/page/stored.ts)):

- **Stream:** `DecompressionStream('brotli')` where it exists: Safari 18.4+, Firefox 147+ and Node. Nothing to load.
- **Wasm:** everywhere else, which today means Chromium (158 has no `'brotli'` format). [brotli.ts](../../../engine/page/brotli.ts)
  fetches `engine/page/brotli.wasm` the first time a context needs it.
  - A worker decodes on its own thread.
  - The page sends its files to one decode worker ([brotli-worker.ts](../../../engine/page/brotli-worker.ts)), so no
    decoding runs on the page's thread.
- **Plain address:** used when the copy is missing (Brotli did not make the file smaller), will not decode, or the
  decoder will not load.

## The library

| | |
| --- | --- |
| Crate | [`brotli-decompressor`](https://crates.io/crates/brotli-decompressor) 5.0.3, pinned with `=` in `engine/core/brotli/Cargo.toml`, `default-features = false, features = ["std"]` |
| Licence | BSD-3-Clause or MIT (Dropbox's port of Google's C decoder) |
| Why this one | Pure Rust, no C toolchain, builds for `wasm32-unknown-unknown` with the core's flags. The npm wasm packages wrap the same crate with JS glue we would not use. |
| Not used | The `brotli` crate (encoder too), `DecompressionStream` polyfills in JS (slower, larger) |

## Build and load

- **Its own crate.** `engine/core/brotli` is not a dependency of the core, so the core stays dependency-free and its
  size. Safari and Firefox use native Brotli. Their far worker also loads this module once when it first
  encounters a delta tile (#1626).
- **Build.** [core/build.mjs](../../../engine/core/build.mjs) builds it after the core, always with the release
  profile (LTO, one codegen unit, `panic = "abort"`), into `page/brotli.wasm`.
- **Caching.**
  - Locally it is kept in `~/.village/engine/core-cache` under the same key as the core (the committed tree under
    `core/` and the compiler).
  - CI's `engine/page/core.wasm` cache (keyed by `engine/core/**`) holds both files.
- **Bundling.** [sf/bundle.mjs](../../../engine/sf/bundle.mjs) writes it as `assets/brotli-<hash>.wasm`, maps
  `brotli-worker.ts` to its own chunk, and fails the build when it is missing (as for `engine/page/core.wasm`).
- **ABI.** The exports are `input(n) -> ptr`, `decode(n) -> len | -1`, `output() -> ptr`, and `trim()`, with no
  imports and no glue. One input and one output buffer are reused, the caller copies the output out, and `trim()`
  releases scratch capacities above 256 KiB after each decode.
- **FAR1** (#1626). The module also exports `far_sort(start, end)` and `far_delta(encode, first)`.
  The baker stably sorts disjoint LOD slices in the input buffer and encodes a tile at once.
  The worker decodes 8,192 faces per chunk with no await between chunks. The first chunk resets the
  predictors. Keep this synchronous because Brotli and far tiles share `input`. The module with these
  exports measured 233,101 bytes before compression and 63,587 bytes at quality 11 on December 13.
  See [the release format](../../../guide/sf-release.md#far1-far-faces) for field widths and checks.
- **Phone idle teardown (#544).** On constrained/phone tiers (`memoryTierOf(...) === 'constrained'`, synced by
  `bay.ts` `setBudgetTier`), `brotli.ts` terminates `brotli-worker.ts` after 3 s idle (shortened to 250 ms after any
  decode `>= 4 MiB`) and respawns it cleanly on the next decode so `page/brotli.wasm`'s non-shrinkable linear memory is
  reclaimed instead of sitting in `wasmMakers` (`games/voxels-world/test/phone-streaming-lifecycle.mjs`).

## Measured (December 9, 2026, macbook)

| | |
| --- | --- |
| Size | 216 KB, 59 KB over the wire (Brotli q11) |
| Speed | 330 MB/s of decoded output in Node, 1.4x native zlib, on 71 real release files (58.6 MB decoded, 7.4 MB as Brotli) |
| Largest file | 7.9 ms; 8 MB of wasm memory |
| Headless Chromium 158 | All 71 files matched their SHA-256, from the page (through the decode worker) and from a dedicated worker. 142 `.br` asks, 0 plain asks, 2 loads of the decoder. The page's longest frame gap was 19 ms. |
| Production `voxels.world` (Dec 10, 2026) | `sf-live.mjs`: 1 Worker request (97 static `.br` copies, 81/81 release files Brotli, 4.76 MB to place shown, 27.94 MB to whole; 219 `.br` copies / 0 misses after +15 s). That 1 Worker request was the `<link rel="preload">` for plain `manifest.json` in `engine/sf/build.mjs`, now pointed at `${pointer.manifest}.br` (expected 0 Worker requests on default arrival once deployed, assuming Brotli decoding succeeds; decoder load failures still fall back to plain Worker routes). WebKit also verified decoding live `.br` copies natively via `DecompressionStream('brotli')`. |

## Limits and traps

- **Memory views.** `input(n)` may grow memory. Take `memory.buffer` after calling it: a view taken first is detached
  and throws. This happened in the first draft.
- **Output cap.** Output is capped at 256 MiB (`MOST`, about 20 times the largest release file). A stream past it
  returns -1 like any invalid stream, instead of growing memory until the instance traps.
- **Telling a bad copy from a broken decoder.**
  - A bad copy rejects with `NOT_BROTLI`. stored.ts evicts it from the service worker and asks the plain address.
  - Any other failure means the decoder did not load or run. stored.ts stops using it for the session and evicts
    nothing.
- **When stored.ts gives up on copies.** Only when three `.br` misses in a row come while the plain address answers
  200, and no copy has ever come on that host (the page server). A file without a copy never stops it on a host that
  has copies.
- **The landing.** zahynailo.dev's landing (`VW_LANDING`) has no `.br` copies; it reads `.gz` ones through its own
  `fetch` (landing-setup.ts), so stored.ts asks plain addresses there and never wastes a 404.
- **The service worker.** It keeps whatever came over the wire. Decoded answers name it in `X-VW-Wire`, and bay.ts
  marks and evicts that address, one entry per file.
- **Retiring it.** Remove the wasm path when Chromium ships `DecompressionStream('brotli')`, or if the releases move
  to an R2 hostname that sends `Content-Encoding: br` itself. Workers static assets allow 20,000 files of up to
  25 MiB each.

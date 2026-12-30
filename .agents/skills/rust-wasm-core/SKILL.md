---
name: rust-wasm-core
description: "Building engine/core Rust to Wasm with zero generated glue, linear memory views, and determinism. Load before changing engine/core or Wasm FFI."
---

# The engine's core: Rust built as Wasm

`engine/core` is plain Rust (edition 2024) with zero external dependencies, built as a `cdylib` for `wasm32-unknown-unknown` and an `rlib` for native tests. Two small companion crates build beside it via the same script: `engine/core/brotli` -> `page/brotli.wasm` and `engine/core/engine-sound` -> `page/engine-sound.wasm`.

## Toolchain & builds

- **Zero generated glue:** Only `rustup target add wasm32-unknown-unknown` is required (no `wasm-bindgen`, `wasm-pack`, or Emscripten).
- **Build profiles** live in `engine/core/Cargo.toml` and `engine/core/build.mjs`.
  - `npm --prefix engine run core` defaults locally to `--fast` (`fast-wasm`, optimization level 2). Use `npm --prefix engine run core -- --dev` for faster edits (`dev-wasm`, level 1). Both use 16 codegen units, incremental compilation, no LTO and `panic = "abort"`. Dev skips existing companion modules.
  - `npm --prefix engine run core -- --release`: production profile (`opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`; default when `CI` is set). When `wasm-opt` (Binaryen) is on `PATH`, runs `wasm-opt -O3 --one-caller-inline-max-function-size=2000` plus Wasm feature flags (`--enable-simd`, `--enable-bulk-memory`, `--enable-sign-ext`, `--enable-nontrapping-float-to-int`, `--enable-mutable-globals`, `--enable-multivalue`) and fails if any function exceeds `MAX_FUNCTION = 200 * 1024` (200 KB) so single-caller inlining never bloats `bodies_advance` (`#1924`). Stamps compiler/optimizer metadata via `engine/page/core-meta.ts`.
  - `npm --prefix engine run core:browser`: builds `--release --no-default-features` (omits `offline-tools` and `test-ffi`) for the slim browser `engine/page/core.wasm`.
  - Build or link the gitignored `engine/page/core.wasm` before running checks that need it.
- **Wasm symbols** are automatic with `--dev`. For fast or release builds use `--symbols` or `VW_CORE_SYMBOLS=1`. The build overrides Cargo stripping and passes `--debuginfo` to `wasm-opt` when it runs. It extracts the names, removes the `name`, `.debug_*` and `external_debug_info` custom sections from the shipped Wasm, verifies every function body and saves final offsets in the gitignored sidecar **core.symbols.json** beside `engine/page/core.wasm` (**foo.symbols.json** for `--out foo.wasm`).
- **Cache keys** separate builds with symbols from ordinary builds in `~/.village/engine/core-cache`. Function indices can differ. Use the verified sidecar from the exact build you profile. A build without names clears any old sidecar at its destination.
- **SIMD & path remapping:** `engine/core/.cargo/config.toml` enables `+simd128,+bulk-memory`. `build.mjs` passes `--remap-path-prefix` via `cargo --config`, never `RUSTFLAGS` (which replaces `.cargo/config.toml` and strips SIMD).
- **ABI & lint gates:** Shared struct layouts and binary streams (`MOVES`, `BORN`, `LIVE`, `EDIT`, `FLOW`, `POSE`, `Crash*`, `StreetFace`, etc.) are pinned by `engine/core/src/abi_check.rs` and `engine/test/ffi-abi.mjs`. Regenerate `engine/page/core-abi.d.ts` via `node engine/core/gen-abi.mjs` after any export signature change (`--check` runs in CI). Clippy is configured via `[lints]` in `engine/core/Cargo.toml` and enforced in CI (`cargo clippy --locked --all-targets -- -D warnings` and `--no-default-features --lib -- -D warnings`).
- **Verification after body changes:** Run all non-browser engine checks (`node engine/test/all.mjs --no-draw`), not a hand-picked subset; time sectors with `node engine/test/core-time.mjs`.

## Calling & linear memory rules

- **Exports:** `#[unsafe(no_mangle)] pub extern "C" fn name(...)` over scalar numbers and linear-memory offsets. State lives in one `thread_local!` `RefCell<Instance>` per worker/host (no `static mut`, no shared Wasm threads).
- **Detached `ArrayBuffer` trap:** Any Wasm call that allocates can call `memory.grow()`, immediately detaching all existing `ArrayBuffer` views. **Always call the export first, then read `core.memory.buffer`** — never write `new Int32Array(core.memory.buffer, core.f(), n)`.
- **Module sharing:** `engine/page/bay/compile.ts` compiles `engine/page/core.wasm` once via `WebAssembly.compileStreaming` (with `compile` fallback) and shares the compiled `WebAssembly.Module` across workers (`worker.ts`, `mover.ts`, `streetfaces.ts`) so workers instantiate without re-fetching or re-compiling; results transfer back via transferable `ArrayBuffer`s.

## What belongs in Rust vs TypeScript / WGSL

- **Write in Rust (`engine/core`) from day one:**
  - Dense `>= 50K`-cell 3D voxel/grid kernels: 3D flood fills and BFS (`outside_air`, `support/mod.rs`), coarsening, greedy face meshing, and 3D prefix sums / smooth normals (`fine.rs` `i32x4_add`).
  - Packed binary codecs and chained multi-stage pipelines (RLE/LEB128/base64 decode -> meshing/coarsening inside linear memory without intermediate JS allocations).
  - Deterministic worldgen, tree encoding, structural support, and rigid-body/vehicle physics shared between browser workers and Node (`city.rs`, `bay/`, `tree.rs`, `support/`, `bodies/`).
- **Keep in TypeScript / WGSL:**
  - `AudioWorklet` DSP (`engine/page/sound/dsp.ts`, must remain a single zero-import ES module).
  - Short JS orchestration and WebGPU/DOM control (`world.ts`, `main/`, `map-gpu.ts`).
  - Per-pixel GPU passes (`engine/page/march.ts`, optimized in WGSL).

## Wasm hot-loop & determinism rules

- **Never call `powf`/`exp`/`sin`/`hypot` per voxel in `wasm32`:** software `libm` is slower than native/V8 math inside 3D loops; precompute 1D/2D lookup tables outside the inner loop (`fine.rs`, `math.rs`).
- **Reuse `thread_local!` scratch buffers (`RefCell<Scratch>`):** reset large grids sparsely instead of zeroing megabytes per call, and shrink oversized capacities after spikes (`edits_room`, `Scratch::start_raw`).
- **Avoid integer division/modulo in 3D loops:** use nested `(y, z, x)` loops, bit-packed queues (`x | (z << 10) | (y << 20)`), and empty-chunk skips.
- **No static Node imports in browser bridges:** resolve `engine/page/core.wasm` relative to `import.meta.url` (for content-hashed bundling) and use `process.getBuiltinModule('node:fs')` in Node (`engine/page/fine-core.ts`).
- **Preserve summation order on symmetric float seams:** avoid reordering float sums (e.g. switching insertion-order maps to `BTreeMap` where `+0.0` vs `-1e-17` flips a sign).
- **Cross-machine determinism:** Use integer hashes and add/multiply noise (`hash.rs`), zero `libm` in worldgen/edits, and integer-seeded edits (`scratch.rs` `blast`). Browser and Node execute the exact same `engine/page/core.wasm` binary; native `cargo test` validates logic rather than last-bit float parity.

Refresh when the Rust toolchain/edition changes, a dependency is added, or Wasm threads are adopted.

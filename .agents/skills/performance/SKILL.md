---
name: performance
description: Making Voxelwright's engine fast on purpose, from measurement and frame budgets down to cache lines, Rust/Wasm codegen, V8/JavaScriptCore JIT and GC, the JS/Wasm boundary, Web Workers, CPU-side WebGPU uploads, and city-scale algorithms, with a concrete review rubric. Load before optimizing, writing or reviewing hot loops in engine/core or engine/page, changing worker messaging or GPU buffer uploads, or investigating frame time, stutter, memory footprint, or load time.
---

# Performance

Version 1.4, 2026-12-08 (#957: a Metal System Trace per pass and stage). Version 1.3, 2026-12-08 (#957: what the M1's fixed GPU time is). Version 1.2, 2026-12-08 (#942: why a run was not smooth). Version 1.1, 2026-12-05 (#704: dynamic resolution). Version 1, 2026-12-01 (#304). A discipline skill: it holds measurement, hardware mechanics, runtime models, and
engineering judgment across the engine. It links — and does not repeat — Voxelwright's technology skills:
`rust-wasm-core` (Wasm build, exports, `#139` rules), `raw-webgpu` (WebGPU/WGSL traps, GPU timing, shader
overrides), `webkit-footprint` (iOS jetsam and `WKWebView` measurement), and `cell-engine` (world boxes, marcher,
and measured baselines).

Every constant below comes from an opened primary source listed in [sources.md](sources.md), a direct machine
reading, or our codebase. Lines marked *(recall)* were not re-read for this version: use them as direction, never
as constants. Depth lives in `references/`; read only the file the task needs:

- [references/measurement-and-budgets.md](references/measurement-and-budgets.md): frame budgets, profilers per
  layer, GPU vs CPU timing, benchmark hygiene.
- [references/memory-and-rust-wasm.md](references/memory-and-rust-wasm.md): cache lines, prefetcher, AoS/SoA,
  branches, `simd128`, Rust bounds checks, allocs, release profile, code size.
- [references/js-wasm-workers-gpu.md](references/js-wasm-workers-gpu.md): V8 and JavaScriptCore JIT/GC, JS/Wasm
  memory detachment, worker transfers and `SharedArrayBuffer`/COEP, CPU-side GPU uploads and pipeline stalls.
- [references/city-scale-algorithms.md](references/city-scale-algorithms.md): complexity cliffs, spatial
  structures, incremental compaction, time-slicing, memory high-water reclamation.
- [references/per-pixel-cost.md](references/per-pixel-cost.md): what a rendered pixel of the march costs, part by
  part (#704), and how voxel and ray-marched renderers and open-world engines keep that down, each technique set
  against the cost of ours it is aimed at.
- [references/streaming-at-speed.md](references/streaming-at-speed.md): how shipped engines stream round a fast
  eye, what our streamer asks for at a speed, what the Gate 2 hitches were, and the stream probe's classes.
- [references/dynamic-resolution.md](references/dynamic-resolution.md): how UE, Unity HDRP, Intel, FSR2 and Nixxes
  govern dynamic resolution (signal, headroom, hysteresis, range, upscaling, quality steps), and what
  `res-governor.ts` takes from each.
- [references/metal-trace.md](references/metal-trace.md): Apple's own per-pass clock on a Mac (no development host
  runs macOS now; `engine/test/metal-trace.mjs`,
  #957): how a Metal System Trace of Chrome's GPU process is recorded and read by WebGPU pass label, what its vertex,
  fragment and compute intervals mean on a tile-based GPU, and what it cannot see.
- [references/open-world-racing.md](references/open-world-racing.md): what GTA V, Forza, Frostbite, UE5 and others
  do for a city at speed (pass resolutions, LOD and impostors, occlusion, async compute, per-system budgets, vehicle
  LODs), each judged against the frame-cost ledger's measured rows (`scripts/frame-ledger.mjs`).

## Not a rulebook

Hardware reality is the reference, not dogma. Every optimization trades simplicity, compile time, or memory for
speed, and earns its keep only when the profile shows it matters. Each rule names its mechanism, the chain of
slowdowns or bugs it prevents, and when it does not apply to us; break a rule with eyes open and say why. When
our constraints make a rule wrong for us, say so in a review and propose changing this file. What does not bend:
measure before and after on a representative workload and quiet machine (`engine/test/bench.mjs`,
`engine/test/core-time.mjs`, or a profiler trace); never hold a JS view across a Wasm call that can grow memory;
and obey the iOS `WebContent` jetsam ceiling (`2048 MB`, with WebGPU memory charged to it).

## Our ground truth

- **Frame budgets and pacing.** 60 Hz = **16.67 ms**, 120 Hz = **8.33 ms**. `games/voxels-world/places/sf/main/frame-loop.ts` tracks smoothed
  `frameMs`, `gpuMs`, `cpuMs`, `workCpuMs`, and `presentWaitMs` inside `frame()`, drops to `REST_MS = 1000 / 30` (`games/voxels-world/places/sf/main/camera.ts`)
  (30 Hz) when idle at arrival, and leaves resolution to the dynamic resolution governor (`engine/page/res-governor.ts`,
  owned by `features/pacing.ts`, #704; wired in `games/voxels-world/places/sf/main/graphics-settings.ts`). On clocked desktops (`gpu.canTime && DEVICE !== 'phone'`) it aims
  the clock's march plus timed output-size passes at 85% of the frame; on phones, iOS `timestamp-query` is untrusted
  (`raw-webgpu`), so it backs off on late intervals only when not CPU-bound (`workCpuMs <= budget * 0.72`). See
  [references/dynamic-resolution.md](references/dynamic-resolution.md).
- **Memory ceiling and tiers.** An iPhone tab dies when `com.apple.WebKit.WebContent` hits `LIMIT_MB = 2048` MiB
  (`engine/test/webkit-footprint.mjs`), with WebGPU buffers and textures billed to `WebContent`
  (`webkit-footprint`). The macOS WebKit check fails over `BUDGET_MB = 1640` MiB. Per-tier caps (`pool`,
  `workers`, `faces`, `maxRenderScale`, `sunSide`, `mainKeeps`, `moverKeeps`, `maxBodies`, `maxFires`) live in
  `BUDGETS` selected by `tierOf` (`engine/page/bay.ts`), forwarded to Rust via `world_budget`
  (`engine/page/mover.ts`).
- **Target hardware.** Our M1 Pro (`sysctl`): **128-byte** cache lines (`hw.cachelinesize`), P-core 128 KiB L1D /
  12 MiB L2, E-core 64 KiB L1D / 4 MiB L2. x86 and most non-Apple ARM64 use **64-byte** lines. Never hardcode 64
  bytes when padding for false sharing.
- **Rust/Wasm build.** `engine/core/Cargo.toml` sets `edition = "2024"`, `crate-type = ["cdylib", "rlib"]`,
  `[profile.release]` `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`, `[profile.test]`
  `opt-level = 2`, and `[profile.fast-wasm]` (opt-level 2, no LTO, 16 codegen units, incremental: the local default of `build.mjs`;
  time and size claims are made on `build.mjs --release`). `engine/core/.cargo/config.toml` enables `+simd128,+bulk-memory` for `wasm32-unknown-unknown`.
  `engine/core/build.mjs` passes `--remap-path-prefix` via `cargo --config` (never `RUSTFLAGS`, which wipes SIMD),
  runs `wasm-opt -O3 --enable-simd --enable-bulk-memory` post-link on `--release` when Binaryen is installed,
  and caches clean builds with APFS clones; no `wasm-bindgen` is used. `engine/page/bay.ts` compiles the Wasm core once
  on the main thread (`compileCore`) and shares the compiled `WebAssembly.Module` to workers (`share`, `shareCore`),
  overlapping `kerbs.bin`/`bridges.bin` fetches with GPU/worker boot (`deferSurvey`) and sharing immutable survey and
  tile buffers via `SharedArrayBuffer` when `crossOriginIsolated`.
- **Where hot code and boundaries live.**
  - Wasm core: `engine/core/src/lib.rs` (`INSTANCE`, `edits_room`, `merge_rows`, `core_mem_stat`),
    `engine/core/src/scratch.rs` (`Scratch`, `BlastBounds`, `FINE_BLOCKS`, `TREE_WORDS`), `engine/core/src/fine.rs`
    (`i32x4_add`), `engine/core/src/solver.rs` (`FastMix`), `engine/core/src/joints/math.rs` (`f32x4`),
    `engine/core/src/broadphase.rs` (`SpatialHash`, `DynamicBvh`, `IslandSolver`).
  - Page & workers: `games/voxels-world/places/sf/main/frame-loop.ts` (`frame`, `sunMost`; `SUN_SHARE = 1 / 12` is in `frame-budget.ts`), `games/voxels-world/places/sf/main/physics-bridge.ts` (`drawAhead`),
    `engine/page/world.ts` (`World.update`, `replan`, `send`, `take`, `flush`, slab-bucketed `Pool` + `SectorUploadRing` in
    `engine/page/sector-upload.ts`, `ClipmapCenterBias`/`BreadcrumbTrail`/`TurnBurstController` in
    `engine/page/stream-traversal.ts`, off-rAF `createSurveyScheduler` in `engine/page/survey-scheduler.ts`, toroidal
    strip `SunMaps.age` in `engine/page/sun.ts`, and hardware `copyTextureToTexture` slab shifts in `engine/page/gi-world.ts`,
    #1617; a column's edits merged on a maker, `tidyAway`), `engine/page/tidy.ts` (`planTidy`, `mergeRows`, shared by the page and `worker.ts`'s `TidyAsk`, #704),
    `engine/page/worker.ts`, `engine/page/mover.ts`, `engine/page/told.ts`, `engine/page/bay.ts` (`share`,
    `open`), `engine/page/fine-core.ts`.
  - To diagnose a cold frame, compare `shadeDrawn.key` with `shadeDrawn.requestedKey`.
    A fallback can draw while the requested pipeline is warming or waiting to retry.
    Require `shadeDrawn.wanted` before measuring a specific variant. The graphics tier
    comes from the settings controller and stays independent of single feature toggles.
  - GPU & timing: `engine/page/march/pipelines.ts` (`warmVis`, `requireVisPipeline`, `warmShade`,
    `requireShade`), `engine/page/march/sun-tiles.ts` (`tendSunTiles`, the marcher's `tend`), `engine/page/pieces.ts`, `engine/page/sun.ts`, `engine/probe/gpu.ts` (`openGpu`, `attachGpuLedger`,
    `pace`, `passTime`), `engine/test/bench.mjs` (`SLOWER = 1.1`, `BUSY = 1.3`), `engine/serve.mjs` (`HEADERS`).

- **Whether it is smooth is the play gate's to say (#940).** `node engine/test/play-gate.mjs` plays San Francisco in the
  owner's window with a player's saved Graphics setting and no `webdriver` flag, and `engine/test/play-verdict.mjs`
  judges it against the frame rate the page aims at (median at least 90% of it, slow frames at least half, one stall
  a minute, no gap over 250 ms, the GPU inside its budget, no lap over 50 ms, nine gaps in ten within half a refresh
  of the usual gap of their own second: frames of one and two refreshes mixed are judder, and passed as "median 60"
  before #941), the same on every machine. Measured on
  2026-12-08 on the owner's desktop (3384 by 1289, Intel UHD 770) against the deployed build `9dd7f5a9`: a first
  visit ran the night chase at a median 30 fps with 55 stalls in 31 s, the governor at its floor (0.5) with all
  seven quality steps shed and the GPU still at 53 ms a frame; at Ultra, 15 fps and 93 ms. Every check then on main
  passed, because none played what he plays: `drive-smooth.mjs` pins the picture's size and compares going with
  standing (it prices a change, it does not say the game is smooth), and the scenarios ran a phone at the tier the
  page detects. A claim that play is smooth cites a play-gate verdict on the head it is made for. A slow GPU is not a
  reason to pass: holding the frame rate there is the tier's and the governor's job.
- **Why it was not smooth is the play gate's to say too (#942).** Every run prints each lap of the page's thread
  (usual, slow one in twenty, worst) and the browser's calls that held the thread, the longest with its caller; that
  alone named a 112 ms `copyExternalImageToTexture` on the deployed, bundled page. `--trace` lays Chrome's samples
  over the run's frames and names the functions in the late ones (`engine/test/play-trace.mjs`); `--ablate` reads
  what each part of the frame costs by leaving it out; `--census` counts the frame's passes, draw calls, vertices and
  buffer writes by pass (`engine/test/play-census.mjs`); `--query` passes a page switch; `--chrome-trace` keeps every
  process's trace. Run the gate on a Vulkan machine as well as a Metal one before calling a hold fixed: an upload of a
  2D canvas the GPU holds took 0.2 ms on an M1 Pro and 40 ms on an AMD APU (#942). Measured on
  2026-12-08 on an M1 Pro (Medium, 1920 by 1080 window, a 1280 by 720 canvas): the frame took 26 to 28 ms while the
  page's GPU clock read 5.5 ms, the cost by render scale fitted 17 ms + 25 ms x scale^2, and the GPU process spent
  23 ms a frame waiting for the page's commands before it could present. The clock times some passes only and reads
  low on Apple GPUs: never take it for the frame's GPU time, and never tell a governor it is. A 2D canvas kept in
  memory (`willReadFrequently`) that a GPU picture is drawn on (a WebGPU canvas, an accelerated canvas, a video) is
  read back from the GPU on upload while the thread waits: 90 to 125 ms a time in a chase.
- **A slow first call of Wasm is compilation, not the code (#1924, 2026-12-17).** V8 compiles a Wasm function when it
  is first called (Liftoff, on the calling thread), then again in the background (TurboFan). wasm-opt -O3 inlines
  every function that has one caller, which made `bodies_advance` one 369 KB function: 20 ms of Liftoff on a desktop
  at a mover's first step, and 242 ms and 107 MB of TurboFan behind it (`--trace-wasm-lazy-compilation
  --trace-wasm-compilation-times`; names from `wasm-opt --symbolmap` on an unstripped build). A car pressed into a
  building in a fresh core took 28 ms; the same on a module that had stepped before, 2.6 ms; with
  `--no-wasm-lazy-compilation`, 2.3 ms. Before calling Wasm slower than native, time the same call twice on one
  `WebAssembly.Module` (a new instance of it shares its code): a Bay column was 0.4 to 0.9 µs in the release core,
  about native (`engine/test/bay-columns.mjs`). And read a slow step's `work` whole: the Ally's 32 to 35 ms steps
  with 900 to 1,900 Bay columns were 6 or 7 sectors built after a crash's edit (about 1 ms a sector here).
- **What the M1's fixed GPU time is (#957, 2026-12-08, the same chase).** Work at the output's size and vertex work,
  each the same at scale 0.35 as at 0.5: the pieces and cars (6.7 to 7.0 ms; their pass's draws 5.4 to 6.5, of which
  fragments 1.2 to 1.3: the rest is the vertex side of a million faces, not split further), the upscaler (3.2 to 3.7),
  the far model's draws (1.4 to 2.4), wheels and lights (about 1 each). Not the targets' allocation: allocated at the
  size drawn (the census read them at 640 by 360) they saved nothing. What load and store cost at the size drawn is
  not settled (clearing 3 of a frame's 30 loads read 0.4 to 1.1 ms, inside the spread; an empty pass may be dropped by
  the driver, so repeating one prices nothing). That Mac's boot probe reads `min`, which gives it the `igpu` budget,
  and that budget ran the upscaler's legacy resolve until then: 2 ms a frame. Cost a single pass with the gate's
  probes (`--ablate frag:far,nodraw:far --burst`), never with its timestamp span: `hero-glass` read 9 ms of span and
  nothing when left out. And a saving on passes the governor's clock times is spent, not kept: pinned at scale 0.5 the
  cheaper resolve took the chase from 26.8 and 27.6 ms to 23.7 and 23.3 (median 30 to 60 fps); governed, the governor
  took its shed quality step back and raised the scale (0.5–0.575 to 0.55–0.65), and the frame went from 27.5 and 26.7
  ms to 30.0 and 29.0.
  A Metal System Trace then split the pieces' pass (`overlay-tbdr`) by stage, toggled in one trace
  ([references/metal-trace.md](references/metal-trace.md)): its cost is its own vertex stage, 2 to 4 ms with nothing
  running beside it, then 1.4 to 1.5 ms of fragments; scissored to one pixel its vertex stage did not shrink.
## Rules

Each rule gives the mechanism, the chain of slowdowns or bugs it prevents, how to spot it, and when it does not
apply.

1. **Measure first against a budget and a quiet baseline.** "Without the data... all optimisations are premature"
   (Fabian). Time release builds (Rust release is 10–100× faster than dev, Nethercote), warm up JIT/Wasm tiers
   (V8 compiles Wasm lazily with Liftoff and tiers up to TurboFan off-thread with no OSR), and verify the machine
   is quiet (`engine/test/bench.mjs` rejects runs when reference work exceeds `BUSY = 1.3×`). Never benchmark with
   Chrome DevTools open unless Performance recording is active: opening DevTools tiers Wasm *down* to Liftoff (V8
   docs). Report p95/p99 and worst gaps, not just averages. *Broken:* optimizing cold code while shipping 40 ms
   stutters, or chasing phantom regressions on a busy Mac. *Spot:* speedup claims without a quiet before/after
   measurement or single-run dev timings. *Does not apply:* fixing an obvious algorithmic or leak bug before it
   hits a benchmark.

2. **Lay out hot data for cache lines and hardware prefetching.** Main memory costs 200+ cycles vs ~9 cycles for
   prefetched sequential reads; a random walk over a large working set takes ~12× higher L2 miss ratios and ~49×
   more L2 accesses than a sequential walk (Drepper). Hardware prefetchers stop at page boundaries, and L2 stalls
   outweigh ALU work ~10:1 (Acton). Pack hot fields densely, split cold metadata out, prefer contiguous SoA arrays
   over pointer-chasing trees/lists, and account for 128-byte lines on Apple Silicon (64-byte on x86). *Broken:*
   every new feature bloats an AoS struct until L2 misses scale linearly with entity count. *Spot:* linked
   structures, `Box`/heap pointers inside inner loops, or large AoS structs where hot passes read 1–2 fields.
   *Does not apply:* cold setup/UI data or tiny tables (< ~64 items) resident in L1.

3. **Keep hot loops branch-predictable and free of dynamic dispatch.** A predicted branch costs 0–2 cycles; a
   misprediction costs 15–25 cycles (Agner Fog). Sorting branch outcomes cut a loop from 4.40 ms to 1.15 ms
   (Fabian); replacing virtual dispatch over pointer arrays with a flat struct + lookup table dropped cost from 35
   to 3.0–3.5 cycles/shape — 10× (Muratori). Split homogeneous states into separate arrays and hoist
   loop-invariant checks (Acton). *Broken:* per-entity flags and `dyn Trait` dispatch stall pipelines and block
   inlining and vectorization. *Spot:* `dyn Trait`, per-voxel mode `if`s, or unpredictable branches inside 3D
   loops. *Does not apply:* trivial branches lowered to `cmov`/`select` (Fabian: 0.80 ms vs 0.76 ms), or cold
   code.

4. **Vectorize across homogeneous streams (`simd128`), not single 3D vectors.** Packing four entities' `x`, `y`,
   `z` in SoA lets `v128` (`f32x4`, `i32x4`) saturate all 4 lanes (~4× speedup over AoS/naïve SoA, Fabian), as in
   `simd.rs` (4-wide TGS-Soft contact batches `WorldContactBatch4`/`ContactBatch4`, `AabbPacket4` broadphase
   traversal, narrowphase point filtering, `quat_rotate_same4`, and shared `joints/math.rs` kernels) and `fine.rs`.
   Keep `+simd128` in `engine/core/.cargo/config.toml` and pass extra
   flags via `cargo --config`, never `RUSTFLAGS` (`engine/core/build.mjs`). *Broken:* packing `[x, y, z, pad]`
   wastes 25% of lanes and adds horizontal shuffle latency. *Spot:* `f32x4` used for one `vec3`, or scalar inner
   loops over >1,000 flat elements. *Does not apply:* branch-heavy or tiny loops where vector setup dominates.

5. **Keep Rust/Wasm hot loops allocation-free, bounds-check-clean, and free of `libm`.** Heap allocations pay
   allocator cost and grow Wasm linear memory irreversibly; reuse `thread_local!` scratch buffers with sparse
   resets (`rust-wasm-core`) and shrink oversized capacity after spikes (`edits_room`, `Scratch::start_raw`).
   Eliminate bounds checks safely with iterators, pre-loop slices, or `chunks_exact` before `get_unchecked`
   (Nethercote). Keep hot value types ≤ 128 bytes to avoid `memcpy` calls (Nethercote). Use fast deterministic
   hashers (`solver.rs` `FastMix`) instead of SipHash on internal integer maps. Never call
   `powf`/`exp`/`sin`/`hypot` per voxel in `wasm32` (`rust-wasm-core`). *Broken:* per-sector `Vec` allocations and
   software `libm` turn 1 ms sector builds into 100 ms worker stalls. *Spot:* `vec![...]`/`Vec::new()`/`.collect()`
   or default `HashMap` inside sector/physics/blast loops; `libm` calls inside 3D loops. *Does not apply:* one-time
   init or native-only tests.

6. **Guard release build flags, inlining, and `.wasm` size together.** `lto = true`, `codegen-units = 1`, and
   `panic = "abort"` cut binary size and raise speed by 10–20%+ (Nethercote). `#[inline]` is non-transitive; mark
   rare paths `#[cold]` to protect I-cache. Keep `format!`, `Debug`, and panic strings out of core hot paths (Rust
   Wasm Book). Gzip trims `.wasm` wire size >50% and `instantiateStreaming` lets Liftoff compile on the wire;
   `wasm-opt` can save another 15–20% if size ever gates boot. *Broken:* generic bloat or `format!` pulls
   kilobytes into the Wasm binary, slowing cold boot and evicting I-cache. *Spot:* `opt-level = "z"` without
   benchmarking speed, `format!`/`to_string()` in `engine/core/src/`, or `#[inline(always)]` on large multi-caller
   functions. *Does not apply:* `#[cfg(test)]` code.

7. **Keep the JS frame loop allocation-free.** V8 Orinoco (parallel Scavenger + concurrent Mark-Compact) and
   JavaScriptCore Riptide (concurrent non-compacting mark-sweep, 16 KiB size-class blocks, `malloc` for >8 KiB)
   still pause for root scans/finalization; traditional pauses "can easily take 10 ms or more" (WebKit Riptide),
   and >8 KiB buffers in WebKit hit `malloc` directly and inflate `phys_footprint`. Pre-allocate scratch
   `TypedArray`s, uniform blocks, and output lists outside `frame()` and reuse them. *Broken:* per-frame literals,
   spreads (`[...a]`), closures (`.map`/`.filter`/`.reduce`), or `new Float32Array` cause 120 Hz GC jank and iOS
   RSS climb. *Spot:* `new *Array`, `{ ...x }`, `.slice()`, `.map()`, `.filter()`, or inline arrow functions
   inside `frame()`, `update()`, `plan()`, or `draw()`. *Does not apply:* cold UI actions or rare events.

8. **Keep JS object shapes monomorphic and numeric arrays packed or typed.** V8 builds a `Map` (hidden class) from
   property-addition order and tracks 21 elements kinds on a one-way lattice (`PACKED_SMI` → `PACKED_DOUBLE` →
   `PACKED_ELEMENTS`, `PACKED` → `HOLEY`, V8 blog). Deleting or conditionally adding keys forces dictionary mode
   or megamorphic ICs; reading one index past `array.length` caused a **6×** slowdown on a 10k-element loop (V8
   blog); storing `-0`, `NaN`, or `Infinity` permanently downgrades Smi arrays. Initialize all fields in fixed
   order, never `delete` hot properties, and use `TypedArray`s for numeric buffers. *Broken:* silent deopts in
   TurboFan and JSC FTL turn sub-millisecond JS passes into stutters. *Spot:* conditional property assignment,
   `delete obj.k`, sparse arrays, or `<= arr.length` bugs. *Does not apply:* one-time JSON/manifest parsing.

9. **Batch JS/Wasm crossings and never read `memory.buffer` before a growing call.** Every
   `WebAssembly.Memory.grow()` (64 KiB pages) detaches the old `ArrayBuffer` — even `grow(0)` (MDN). Call the
   allocating Wasm export *first*, then read `core.memory.buffer` (`engine/page/worker.ts`,
   `engine/page/mover.ts`). Chain multi-stage work inside Wasm (`engine/page/fine-core.ts` `wasmUnrunAndFaces`)
   and exchange bulk slices via linear memory rather than per-voxel FFI calls. *Broken:* evaluating
   `core.memory.buffer` before an export that grows throws detached-buffer errors; per-cell FFI burns frame time
   in boundary glue. *Spot:* `memory.buffer` captured before an export call, cached views held across Wasm calls,
   or Wasm exports in a per-voxel JS loop. *Does not apply:* tiny main-thread queries (`core.ground_at`) called a
   few times per frame.

10. **Transfer `ArrayBuffer`s across workers; gate `SharedArrayBuffer` on Safari-safe isolation.** `postMessage`
    without a transfer list copies buffers via structured clone; passing `[buf]` moves ownership zero-copy and
    detaches the sender (`byteLength === 0`, MDN). Always pass `.buffer` (TypedArrays are not transferable). For
    `SharedArrayBuffer` + `Atomics`, require `COOP: same-origin` and `COEP: require-corp` — **not**
    `credentialless`, which Safari/iOS WebKit does not support (MDN BCD) — and never call `Atomics.wait()` on the
    main thread (throws; use `Atomics.waitAsync()`). *Broken:* missing transfer lists double memory traffic and
    WebKit `phys_footprint`; `credentialless` silently disables `crossOriginIsolated` on iOS. *Spot:*
    `postMessage` sending buffers without a transfer list; `SharedArrayBuffer` under `credentialless`. *Does not
    apply:* tiny messages (< ~1 KiB) or buffers the sender must retain (document the copy cost or share a pool).

11. **Use `queue.writeBuffer` for dynamic GPU uploads and compile pipelines asynchronously.** `queue.writeBuffer`
    is the default and is preferred from Wasm because it avoids an extra CPU copy into a mapped staging buffer
    (Toji). Use `mappedAtCreation: true` only for static buffers generated directly into the mapped range once,
    and a mapped staging ring (2–3 buffers) only when profiling proves `writeBuffer` is a bottleneck. Pre-warm
    pipelines with `create*PipelineAsync`; synchronous creation stalls Safari 0.2–1.3 s on unseen shaders
    (`raw-webgpu`, which owns WGSL/GPU-side rules). *Broken:* sync pipeline compilation causes half-second hitches
    on first blast, night, or fog. *Spot:* `device.createRenderPipeline(` or `createComputePipeline(` reachable
    from `frame()`, or per-frame `mapAsync` staging writes. *Does not apply:* documented sync fallbacks for
    deterministic single-frame tests (`engine/page/march/pipelines.ts` `requireShade`) when common modes pre-warm.

12. **Bound GPU upload bytes, readbacks, and resource churn per frame.** Pre-allocate grow-only targets
    (`engine/probe/gpu.ts` `offscreen`, `engine/page/march.ts` G-buffers) so `steerScale` only updates viewports
    with zero texture reallocations. Never write the same uniform buffer twice before `queue.submit`
    (`raw-webgpu`). Keep `mapAsync(READ)` off the critical path (gated like `clock.busy` in `games/voxels-world/places/sf/main/frame-loop.ts`)
    and upload only dirty slices (`engine/page/crumbs.ts`, `engine/page/pieces.ts`). *Broken:* reallocating
    textures on scale changes stalls drivers and fragments WebKit memory; sync readbacks serialize CPU and GPU.
    *Spot:* `createTexture`/`createBuffer` in `frame()`/`resize()` without grow-only guard, `await mapAsync` in
    `frame()`, or full-buffer uploads when a dirty range exists. *Does not apply:* explicit world reset or portal
    swap (`SunMaps.trade`). In the local paged SF comparison, use `engine.world.paged.stats` to separate
    GPU occupancy, uploads and worker Wasm. Check `memory.page.world` in the drive report for main Wasm and
    any extra receiver. Only the worker should own an arena. The BMD2 packet length excludes query damage
    masks, directory writes, gaps in staged ranges and derived levels. Use `node engine/test/brickmap-bmd2.mjs`
    to check the cap. Use `npm --prefix engine run sf -- --only sbv-hit` for ten impacts, and report the
    worst effects span and total main-thread edit time per frame separately from worker latency and actual
    frame gaps. Count overlapping edit spans once.

13. **Design algorithms for city scale: spatial indexing, incremental compaction, and time-slicing.** Pairwise
    O(N²) loops collapse at city scale (700 lumps dropped from 111 ms to 19 ms once small-small pairs were
    skipped, `cell-engine`). Use spatial structures (`engine/core/src/broadphase.rs` `SpatialHash`/`DynamicBvh`,
    `engine/page/bay.ts` `lampBuckets`), incremental compaction (`World.tidy` LSM-style row merging, `BoxRun`
    64–500× smaller than `Run`), and frame-budgeted time-slicing (`sunMost` `SUN_SHARE = 1 / 12`,
    `STEPS`/`FEW_STEPS`, `resetWarmFrames`). *Broken:* 0.5 ms test-room code stalls 200+ ms after five charges or
    a 5 km drive. *Spot:* nested loops over bodies/edits/buildings or unbounded per-frame rebuild queues. *Does
    not apply:* tiny fixed collections (≤ 16 boxes, 8 workers).

14. **Treat the `2048 MB` phone `WebContent` ceiling as a hard budget.** On iOS, GPU buffers/textures, Wasm linear
    memory (never shrinks to the OS), JS heaps, and WebKit `malloc` slack share one 2048 MB limit
    (`webkit-footprint`). Key every cache, pool, and worker count off `BUDGET` (`engine/page/bay.ts`), call
    `.destroy()` on every replaced `GPUTexture`/`GPUBuffer`, and shrink Rust scratch capacity after spikes
    (`edits_room`, `Scratch::start_raw`). *Broken:* unbounded caches leak ~100 MB/km until jetsam kills the tab.
    *Spot:* module-level `Map`/`Array` caches with no eviction bound, hardcoded desktop caps ignoring `BUDGET`, or
    replaced GPU resources missing `.destroy()`. *Does not apply:* bounded constants proven under
    `engine/test/webkit-footprint.mjs --guard`.

## Review rubric

Run these steps in order on the code in scope. Read the full hot path before judging a line.

1. **Identify layer and budget.** Name whether the code runs per voxel, per entity, per sector/worker ask, per
   frame on the main thread, or once at boot, and which budget governs it (8.33/16.67 ms, worker latency, or
   2048 MB iOS `WebContent`).
2. **Measurement & build hygiene (Rules 1, 6).** Verify speedup claims cite quiet release measurements and no
   `Cargo.toml`/`.cargo/config.toml` change drops `lto`, `codegen-units = 1`, `panic = "abort"`, or `+simd128`.
3. **Memory layout, branches & SIMD in Rust/Wasm (Rules 2–5).** Check hot loops for heap allocations, default
   SipHash, software `libm`, random-indexing bounds checks, unpredictable branches or `dyn Trait`, copied types
   >128 B, and scalar loops suited to SoA + `simd128`.
4. **JS/TS hot-loop hygiene (Rules 7–8).** Scan `frame()`, `update()`, `plan()`, and `draw()` for per-frame
   allocations (`new *Array`, literals, spreads, `.map`/`.filter`/`.reduce`), shape transitions (`delete`,
   conditional keys), sparse arrays, and out-of-bounds reads.
5. **JS/Wasm & worker boundaries (Rules 9–10).** Confirm every `memory.buffer` read happens *after* any growing
   export, no view spans Wasm calls, `postMessage` transfers `.buffer` for large payloads, and any
   `SharedArrayBuffer` path checks Safari-safe COEP (`require-corp`) and avoids main-thread `Atomics.wait`.
6. **CPU-side GPU uploads & pipelines (Rules 11–12).** Flag sync `create*Pipeline` on live paths, per-frame
   texture/buffer churn, `await mapAsync` in `frame()`, `writeBuffer` aliasing before `submit`, or leaked GPU
   resources. Defer WGSL/shader internals to `raw-webgpu`.
7. **City-scale complexity & phone memory (Rules 13–14).** Check for O(N²) pairs, unbounded caches/edit logs,
   missing `BUDGET` caps, or un-reclaimed scratch high-water marks.

Report each finding with `file:line`, class, rule number, evidence (quote the line or measurement), player effect
(`stutter`, `frame time`, `memory`, or `load time`), smallest fix, and confidence (`high`, `medium`, `low`).
Classes: **bug** (measurably hurts performance or correctness now), **chain risk** (breaks at city scale, 120 Hz,
or iOS jetsam), **design choice** (deliberate tradeoff worth tracking). A suspicion without a line is a question,
not a finding.

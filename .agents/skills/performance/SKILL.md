---
name: performance
description: "Frame budgets, Rust/Wasm codegen, JS/Wasm boundary, GPU uploads, city-scale loops, and 2048 MB iOS jetsam cap. Load before optimizing hot paths."
---

# Performance

Discipline skill for measurement, hardware mechanics, runtime models, and hot-path engineering across Voxelwright. Links — and does not repeat — `rust-wasm-core` (Wasm build and exports), `raw-webgpu` (WGSL traps, GPU timing, shader overrides), and `cell-engine` (world layout and marcher).

Depth and primary-source numbers live in `references/` (read only the file the task needs) and [sources.md](sources.md):

- [references/measurement-and-budgets.md](references/measurement-and-budgets.md): frame budgets, profilers per layer, GPU vs CPU timing, benchmark hygiene.
- [references/memory-and-rust-wasm.md](references/memory-and-rust-wasm.md): cache lines, prefetcher, AoS/SoA, branches, `simd128`, Rust bounds checks, allocs, release profile, code size.
- [references/js-wasm-workers-gpu.md](references/js-wasm-workers-gpu.md): V8 and JavaScriptCore JIT/GC, JS/Wasm memory detachment, worker transfers and `SharedArrayBuffer`/COEP, CPU-side GPU uploads and pipeline stalls.
- [references/city-scale-algorithms.md](references/city-scale-algorithms.md): complexity cliffs, spatial structures, incremental compaction, time-slicing, memory high-water reclamation.
- [references/per-pixel-cost.md](references/per-pixel-cost.md): per-pixel march costs and ray/shading reduction strategies.
- [references/streaming-at-speed.md](references/streaming-at-speed.md): streaming architecture round a fast eye and traversal budgets.
- [references/dynamic-resolution.md](references/dynamic-resolution.md): dynamic resolution governance, Crisp Resolution First (`#1598`), and `res-governor.ts`.

## Non-negotiables

Every optimization trades simplicity, compile time, or memory for speed, and earns its keep only when a profile proves it matters. What does not bend:
- Measure before and after on a representative workload and quiet machine (`engine/test/bench.mjs`, `engine/test/core-time.mjs`, or `node engine/test/play-gate.mjs`).
- Never hold a JS view across a Wasm call that can grow linear memory.
- Obey the iOS `WebContent` jetsam ceiling (`2048 MiB`, with WebGPU memory charged to it) independently of GPU shading tier (`#1573`, `#1613`).
- True GPU cuts (`#2646`): never close shader work with TS-only file splits that re-concatenate into one uber-shader; keep GPU perf changes only when they hit `>= 0.4 ms` verified savings on RTX 4090 Ultra.

## Our ground truth

- **Dev host & targets.** Sole dev and verification host is Linux `knz-omarchy` (RTX 4090 + Intel UHD 770 iGPU, 31 GiB RAM; keep `engine/heavy.mjs` at 2 CPU slots). Player targets: Apple Silicon laptops, handheld APUs, and flagship iPhones (sustained 60 fps p50/p95; 30 fps floor on Minimal iGPU); desktop Clay St Ultra target is 165 fps (first stop: steady 82 fps). Physical MacBook/handheld/iPhone runs are owner-device-only.
- **Frame budgets & governor.** 60 Hz = **16.67 ms**, 120 Hz = **8.33 ms**. `games/voxels-world/places/sf/main/frame-loop.ts` tracks smoothed `frameMs`, `gpuMs`, `cpuMs`, `workCpuMs`, and `presentWaitMs`, drops to `REST_MS = 1000 / 30` (`games/voxels-world/places/sf/main/camera.ts`) when idle, and feeds `engine/page/res-governor.ts` (wired in `games/voxels-world/places/sf/main/graphics-settings.ts`). Strictly honor Dynamic Resolution OFF; when ON, shed optional passes first (`QUALITY_STEPS`) and clamp floors crisp (`>= 0.80x` desktop/iGPU, `0.90–0.95x` 2x-Retina-capped 3x DPR phones, `#1598`).
- **Memory ceiling & tiers.** iOS `WebContent` hard-kills at `LIMIT_MB = 2048` MiB (`BUDGET_MB = 1640` MiB guard in `engine/test/webkit-footprint.mjs`), with WebGPU buffers/textures billed to `WebContent`. Per-tier caps (`pool`, `workers`, `faces`, `maxRenderScale`, `sunSide`, `mainKeeps`, `moverKeeps`, `maxBodies`, `maxFires`) live in `BUDGETS` selected by `tierOf` (`engine/page/bay/budgets.ts`) and forward to Rust via `world_budget` (`engine/page/mover.ts`). Keep cross-thread atomic padding at **128 bytes** for Apple Silicon (x86 uses 64-byte cache lines).
- **Rust/Wasm build.** `engine/core/Cargo.toml` sets `edition = "2024"`, `crate-type = ["cdylib", "rlib"]`, `[profile.release]` (`opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`), `[profile.fast-wasm]` (local default: `opt-level = 2`, no LTO, 16 codegen units, incremental), and `[profile.test]` (`opt-level = 2`). Time and size claims require `node engine/core/build.mjs --release`. `engine/core/.cargo/config.toml` enables `+simd128,+bulk-memory`. `engine/core/build.mjs` passes `--remap-path-prefix` via `cargo --config` (never `RUSTFLAGS`, which strips SIMD) and runs:
  `wasm-opt -O3 --one-caller-inline-max-function-size=2000 --enable-simd --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --enable-multivalue`
  post-link on `--release`, enforcing `MAX_FUNCTION = 200 * 1024` (200 KB) so single-caller inlining never bloats `bodies_advance` into a 360 KB function that stalls V8 Liftoff compilation on the mover's first step (`#1924`). No `wasm-bindgen` is used. `engine/page/bay/compile.ts` + `engine/page/bay/workers.ts` compile the Wasm core once and share the `WebAssembly.Module` across workers.
- **Play-gate smoothness verdict.** Smoothness claims must cite `node engine/test/play-gate.mjs` (`engine/test/play-verdict.mjs`) on the target head (median >= 90% target fps, slow frames >= 50%, 9/10 gaps within half a refresh of local median, 0 stalls > 25 ms ultra / > 50 ms med-high / > 150 ms min). Use `--trace` (`play-trace.mjs`), `--ablate` (true pass cost, never raw timestamp spans on overlapping passes), and `--census` (`play-census.mjs`). Note: drawing a GPU canvas/video onto a `willReadFrequently` 2D canvas forces a synchronous GPU readback stall (90–125 ms).
- **Sole SBV renderer diagnostics.** All rendering uses the unified `4³` Sparse Brick Volume (SBV) renderer (`#1759`). Use `engine.world.paged.stats` to separate GPU occupancy, uploads, and worker Wasm, and check `memory.page.world` for unexpected main-thread arenas (only the worker owns an arena). Validate BMD2 packet caps with `node engine/test/brickmap-bmd2.mjs` (length excludes query damage masks, directory writes, staged gaps, and derived levels). Measure hit impacts with `npm --prefix engine run sf -- --only sbv-hit`, reporting worst effects span and main-thread edit time separately from worker latency and actual frame gaps (count overlapping edit spans once). Before measuring a shade variant, verify `shadeDrawn.wanted` (`shadeDrawn.key === shadeDrawn.requestedKey`).
- **Hot code map.**
  - Wasm core: `engine/core/src/ffi/mod.rs` (`INSTANCE`), `engine/core/src/ffi/world.rs` (`edits_room`, `merge_rows`, `core_mem_stat`), `engine/core/src/scratch.rs` (`Scratch`, `BlastBounds`, `FINE_BLOCKS`, `TREE_WORDS`), `engine/core/src/fine.rs`, `engine/core/src/simd.rs`, `engine/core/src/solver.rs` (`FastMix`), `engine/core/src/joints/math.rs`, `engine/core/src/broadphase.rs` (`SpatialHash`, `DynamicBvh`, `IslandSolver`).
  - Page & workers: `games/voxels-world/places/sf/main/frame-loop.ts`, `frame-budget.ts` (`SUN_SHARE = 1 / 12`), `physics-bridge.ts` (`drawAhead`), `engine/page/world.ts` (`World.update`, `replan`, `send`, `take`, `flush`), `engine/page/tidy.ts` (`planTidy`, `mergeRows` shared with worker `TidyAsk`), `engine/page/sector-upload.ts` (`SectorUploadRing`), `engine/page/stream-traversal.ts`, `engine/page/survey-scheduler.ts`, `engine/page/sun.ts`, `engine/page/gi-world.ts`, `engine/page/worker.ts`, `engine/page/mover.ts`, `engine/page/fine-core.ts`.
  - GPU & timing: `engine/page/march/pipelines.ts` (`warmVis`, `requireVisPipeline`, `warmShade`, `requireShade`), `engine/page/march/sun-tiles.ts`, `engine/page/pieces.ts`, `engine/probe/gpu.ts` (`openGpu`, `attachGpuLedger`, `pace`, `passTime`), `engine/test/bench.mjs` (`SLOWER = 1.1`, `BUSY = 1.3`), `engine/serve.mjs` (`HEADERS`).

## Rules

1. **Measure first on quiet release builds.** Time `--release` builds, warm up JIT/Wasm tiers (a slow first Wasm call is Liftoff compilation, not runtime speed — always time the second call on the same `WebAssembly.Module`), check machine quietness (`bench.mjs` rejects `BUSY = 1.3x`), and never benchmark with Chrome DevTools open unless Performance recording is active (DevTools tiers Wasm down to Liftoff). Report p95/p99 and worst gaps, not averages.
2. **Lay out hot data for cache lines and prefetchers.** Pack hot fields densely, split cold metadata out, prefer contiguous SoA arrays over pointer-chasing trees/lists, and pad cross-thread atomics to 128 bytes. Avoid `Box`/heap pointers inside inner loops.
3. **Keep hot loops branch-predictable and free of dynamic dispatch.** Split homogeneous states into separate arrays, hoist loop-invariant checks, and avoid `dyn Trait` or unpredictable per-voxel mode branches inside 3D loops. (Trivial branches lowered to `cmov`/`select` are fine.)
4. **Vectorize across homogeneous streams (`simd128`), not single `vec3`s.** Pack 4 entities' `x`/`y`/`z` in SoA lanes (`f32x4`/`i32x4`, as in `simd.rs`, `joints/math.rs`, `fine.rs`) rather than `[x, y, z, pad]`. Keep `+simd128` in `engine/core/.cargo/config.toml`; pass extra flags via `cargo --config`, never `RUSTFLAGS`.
5. **Keep Rust/Wasm hot loops allocation-free, bounds-check-clean, and free of `libm`.** Reuse `thread_local!` scratch buffers with sparse resets and shrink oversized capacity after spikes (`edits_room`, `Scratch::start_raw`). Eliminate bounds checks safely via iterators, pre-loop slices, or `chunks_exact`. Keep hot value types <= 128 bytes, use deterministic integer hashers (`FastMix`) instead of SipHash, and never call `powf`/`exp`/`sin`/`hypot` per voxel in `wasm32`.
6. **Guard release build flags, inlining, and `.wasm` size together.** Keep `lto = true`, `codegen-units = 1`, `panic = "abort"`, and `wasm-opt` with `--one-caller-inline-max-function-size=2000` (`MAX_FUNCTION = 200 KB`). Mark rare paths `#[cold]`, keep `format!`/`Debug` out of core hot paths, and do not switch to `opt-level = "z"` without benchmarking speed.
7. **Keep the JS frame loop allocation-free.** Pre-allocate scratch `TypedArray`s, uniform blocks, and output lists outside `frame()`, `update()`, `plan()`, and `draw()`. Avoid per-frame `{ ...x }`, `[...a]`, `.slice()`, `.map()`, `.filter()`, `.reduce()`, or inline closures; buffers > 8 KiB in JSC hit `malloc` directly and inflate iOS `phys_footprint`.
8. **Keep JS object shapes monomorphic and numeric arrays packed or typed.** Initialize all fields in fixed order, never `delete` hot properties, avoid sparse/holey arrays and out-of-bounds reads (`i <= arr.length`), and use `TypedArray`s for numeric buffers.
9. **Batch JS/Wasm crossings and read `memory.buffer` after growing calls.** Every `WebAssembly.Memory.grow()` (even `grow(0)`) detaches existing `ArrayBuffer` views. Always invoke allocating exports *first*, then read `core.memory.buffer`. Chain multi-stage pipelines inside Wasm (`fine-core.ts`) instead of per-voxel FFI.
10. **Transfer `ArrayBuffer`s across workers; gate `SharedArrayBuffer` on Safari-safe COEP.** Pass `[arr.buffer]` in `postMessage` transfer lists (TypedArrays themselves are not transferable). Require `COOP: same-origin` + `COEP: require-corp` (not `credentialless`, unsupported in Safari/iOS WebKit) for `SharedArrayBuffer`, and never call `Atomics.wait()` on the main thread (use `Atomics.waitAsync()`).
11. **Use `queue.writeBuffer` for dynamic GPU uploads and compile pipelines asynchronously.** Route all pipelines through the central registry (`create*PipelineAsync`, pre-warmed before loader dismiss; CI bans raw `create*Pipeline*`). Use `mappedAtCreation: true` only for one-time static buffers generated directly into the mapped range.
12. **Bound GPU upload bytes, readbacks, and resource churn per frame.** Pre-allocate grow-only render targets so resolution scaling only updates viewports with zero texture reallocations. Never write the same uniform buffer twice before `queue.submit`. Keep `mapAsync(READ)` off the critical path (in-flight gated) and upload only dirty slices.
13. **Design algorithms for city scale.** Avoid pairwise O(N²) loops (`broadphase.rs` `SpatialHash`/`DynamicBvh`, `bay` `lampBuckets`), compact edit logs incrementally (`tidy.ts` `planTidy`/`mergeRows` on makers, `BoxRun` encoding), and time-slice heavy per-frame work (`sunMost` `SUN_SHARE = 1 / 12`, `STEPS`/`FEW_STEPS`, `resetWarmFrames`).
14. **Treat the `2048 MiB` phone `WebContent` ceiling as a hard budget.** Key every cache, pool, and worker count off `BUDGETS` (`engine/page/bay/budgets.ts`), call `.destroy()` on every replaced `GPUTexture`/`GPUBuffer`, and shrink Rust scratch buffers after spikes (`edits_room`, `Scratch::start_raw`).

## Review rubric

Read the full hot path before judging a line:
1. **Layer & budget:** per voxel, per entity, per worker ask, per frame main thread, or boot; governing budget (8.33/16.67 ms, worker latency, or 2048 MiB iOS `WebContent`).
2. **Measurement & build (Rules 1, 6):** quiet `--release` before/after evidence; `Cargo.toml`/`.cargo/config.toml`/`build.mjs` preserve LTO, `+simd128`, and the 200 KB `wasm-opt` function cap.
3. **Rust/Wasm hot loops (Rules 2–5):** no heap allocs, SipHash, `libm`, random bounds checks, `dyn Trait`, > 128 B value copies, or scalar loops suited to SoA `simd128`.
4. **JS/TS hot loops (Rules 7–8):** no per-frame allocations, closures, spreads, shape transitions (`delete`), sparse arrays, or OOB reads.
5. **Wasm & worker boundaries (Rules 9–10):** `memory.buffer` read *after* growing exports, zero-copy `.buffer` transfers, Safari-safe COEP (`require-corp`), no main-thread `Atomics.wait`.
6. **GPU uploads & pipelines (Rules 11–12):** no raw/sync pipeline creation on live paths, no per-frame texture churn, no `await mapAsync` in `frame()`, no `writeBuffer` aliasing, no leaked GPU resources.
7. **City scale & phone RAM (Rules 13–14):** no O(N²) pairs, unbounded caches, missing `BUDGETS` caps, or un-reclaimed scratch high-water marks.

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect (`stutter`, `frame time`, `memory`, `load time`), smallest fix, and confidence (`high`, `medium`, `low`).

## Perf Lab

Before hand-rolling a probe, use the Perf Lab: `npm --prefix engine run -s perf` on the command line, or the `game_perf_*` MCP tools. It ranks what is left, isolates shader, pass, late-frame, memory and physics costs, and judges a change by paired A/B. Workflow, outputs and limits: [guide/perf-lab.md](../../../guide/perf-lab.md).

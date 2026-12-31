# Measurement, Profilers, and Budgets

All constants below come from opened sources in [../sources.md](../sources.md) or direct repo inspection.

## Frame and memory budgets

| Target | Budget | Source / ground truth |
|---|---|---|
| 60 Hz display | 16.67 ms/frame | Standard refresh; `games/voxels-world/places/sf/main/frame-loop.ts` default `frameMs` |
| 120 Hz display | 8.33 ms/frame | Standard refresh; `frame-loop.ts` adapts `fastestMs` |
| Idle landing view | 33.33 ms (30 Hz) | `REST_MS = 1000 / 30` in `games/voxels-world/places/sf/main/camera.ts` |
| Clocked GPU aim | 85% of the frame for the timed march plus output-size passes | `GOVERNOR_DEFAULTS.aimShare` in `engine/page/res-governor.ts` ([dynamic-resolution.md](dynamic-resolution.md)) |
| Phone CPU-bound threshold | `workCpuMs > budget * 0.72` | `GOVERNOR_DEFAULTS.cpuBoundShare` in `engine/page/res-governor.ts` (excludes swapchain wait) |
| iOS `WebContent` hard kill (jetsam) | 2048 MiB (`LIMIT_MB`) | iOS WebKit jetsam ceiling; `engine/test/webkit-footprint.mjs` |
| WebKit footprint guard | 1640 MiB (`BUDGET_MB`) | `engine/test/webkit-footprint.mjs` (leaves 408 MiB margin for run variance + iOS delta) |
| Phone page-counted total (`wasm + js + gpu + canvas`) | 1200 MiB (`BUDGET.total`) | `engine/test/phone-memory.mjs` (desktop Chrome emulation) |

As Richard Fabian puts it in *Data-Oriented Design* (`node9.html`): *"A frame isn't a slow thing, something in that frame was slow."* Average FPS hides 40 ms stutters. Always inspect **p95/p99 frame gaps**, worst gap (`engine/test/play-gate.mjs`, `engine/test/clip.mjs`), and per-phase timers (`engine.perf()`).

## Profilers by layer

| Layer | Tool | What to watch / gotcha |
|---|---|---|
| Main thread JS & layout (Chrome) | Chrome DevTools Performance panel, `node engine/test/play-gate.mjs --trace` | Always profile in **Incognito Mode** (extensions add noise); use **4× or 20× CPU throttling** to model phones; flag red-triangle **Long Tasks** and **Forced Reflows** (style write followed by layout read in the same frame) (Chrome DevTools docs). |
| Main thread & memory (WebKit) | Safari Web Inspector Timelines + `node engine/test/webkit-footprint.mjs` (owner-device WebKit runs) | JS heap size is not readable from page JS in WebKit; `webkit-footprint.mjs` samples `WebContent` physical footprint (`LIMIT_MB = 2048`, `BUDGET_MB = 1640`). |
| WebAssembly in browser (Chrome) | DevTools Performance + `chrome://tracing` (`v8.wasm`, `v8.wasm.detailed`) | **Critical V8 gotcha:** opening DevTools tiers Wasm *down* from TurboFan to Liftoff so breakpoints work; clicking **Record** in the Performance panel tiers it back *up* to TurboFan (`v8.dev/docs/wasm-compilation-pipeline`). Never read console timers with DevTools open and not recording. |
| WebAssembly in Node / native Rust | `node engine/test/core-time.mjs`, `cargo test --release <bench> -- --ignored --nocapture`, `perf` / DHAT / Cachegrind | Rust dev builds run 10–100× slower than release (Nethercote); `Cargo.toml` sets `[profile.test] opt-level = 2`, while release uses `opt-level = 3`, `lto = true`, `codegen-units = 1`. |
| GPU passes (desktop Linux) | `timestamp-query`, `engine/probe/gpu.ts` `pace()` & `passTime()`, `node engine/test/play-gate.mjs --ablate` | Frame rate is display-capped (`vsync`); `pace()` draws offscreen batches back-to-back and waits on `queue.onSubmittedWorkDone()` + 1-pixel readback, agreeing with GPU timestamps within 2% on a quiet GPU (`raw-webgpu`). Report combined spans as `marchSpan` and unmeasured passes as `null` (`#2646`). |
| GPU passes (iPhone) | `pace()`, late-frame rate (`frameMs` vs `workCpuMs`) | iOS `timestamp-query` returned 0.01 to 10 ms for identical work (`raw-webgpu`); phones steer on intervals rather than timestamps. |

## Benchmark hygiene

1. **Warm up before timing.** V8 compiles Wasm lazily with one-pass **Liftoff** and re-compiles hot functions on a background thread with **TurboFan** with **no on-stack replacement (OSR)** — a long function entered in Liftoff finishes that call in Liftoff (`v8.dev/docs/wasm-compilation-pipeline`). JavaScriptCore tiers LLInt → Baseline → DFG → FTL/B3 (`webkit.org/blog/5852`). Run warm-up calls before collecting samples (e.g. `pace()` runs `await batch(2)` first).
2. **Test both cold and hot cache states when memory layout matters.** Casey Muratori measures both a single **cold** run (L1/L2 flushed, branch predictor untrained) and repeated **hot** runs: a tight repeated microbenchmark fits in L1 and trains every branch, hiding the exact L2 misses and mispredictions that dominate a real frame (`computerenhance.com`).
3. **Check machine quietness and use paired A/B in one session.** On a busy shared GPU, wall time can double between runs (`raw-webgpu`). `engine/test/bench.mjs` interleaves 3 rounds, takes the median, and paces a fixed reference workload (`engine.quiet()`); if the reference exceeds `BUSY = 1.3×` baseline, the run exits with code 3 (`busy`) rather than reporting false regressions. For A/B changes, use `node engine/perf/frame-lab.mjs` for one pass and `node engine/perf/ab.mjs` for the verdict ([guide/perf-lab.md](../../../../guide/perf-lab.md)); both alternate A and B.
4. **Pin adaptive controllers.** Pin render scale (`?scale=1` or `engine.scale`), disable idle 30 Hz throttle (`?rest=0`), and fix sun tile budgets (`?suntiles=`) before timing; otherwise `res-governor.ts` absorbs regressions into lower resolution or shed passes and hides them (`cell-engine`).
5. **Prevent dead-code elimination and layout drift.** Wall-time fluctuates with tiny memory-layout changes (Nethercote `benchmarking.html`); consume benchmark outputs (`black_box` in Rust, readback or accumulator print in JS) and report median + dispersion across multiple rounds.
6. **Confirm with predictions.** Fabian recommends estimating the expected speedup *before* implementing (`node9.html`): if the measured gain misses your prediction by an order of magnitude, your mental model of the bottleneck is wrong — re-profile before stacking more changes.

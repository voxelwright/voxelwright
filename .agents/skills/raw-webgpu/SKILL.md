---
name: raw-webgpu
description: "Raw WebGPU & WGSL recipes, alignment traps, honest GPU timing, and Node TS serving. Load before editing shaders, pipelines, or timing claims."
---

# Raw WebGPU in the engine's pages

The engine's pages use WebGPU directly: no wrapper engine, no bundler (`@webgpu/types`). Dev and headless verification run on Linux (`knz-omarchy`, RTX 4090 + Intel UHD 770 iGPU); Safari/iOS WebKit traps below apply to **player targets** (Apple Silicon MacBook, iPhone) and are verified on owner devices. Primary sources: the WebGPU and WGSL specs, `engine/probe/`, and `engine/test/`.

## Opening a device

- Ask for the limits you use by name (`requiredLimits`), copied from the adapter (`engine/probe/gpu.ts` `openGpu`). A device opened with none falls back to baseline minimums (`128 MiB` `maxStorageBufferBindingSize`, `256 MiB` `maxBufferSize`, `8` storage buffers per stage, `8192` `maxTextureDimension2D`).
- `timestamp-query` and `shader-f16` are optional: request them only when `adapter.features.has(...)` is true.
- Compile errors: always check `await module.getCompilationInfo()` and throw diagnostics (`shader()`), and report fatal page errors (`engine/probe/tell.ts`) so phone/headless failures are never silent.
- All pipelines across `engine/` and `games/` MUST go through `engine/page/pipeline-registry.ts` with an explicit `warmPhase` (`boot` | `first5m` | `upgrade` | `idle` | `lazy` | `studio`) and deterministic WGSL using `override` constants instead of runtime-interpolated numbers (enforced by `scripts/pipeline-registry-lint.ts`, `#1610`).

## Timing honestly

- Swapchain presentation is paced to display refresh, so fps alone hides headroom. **Pace** instead: submit a batch into an offscreen target, await `queue.onSubmittedWorkDone()` plus a 1-pixel readback, and divide (`pace()`).
- Both paced time and `timestamp-query` measure wall time on a shared GPU. Judge a change with Perf Lab ([guide/perf-lab.md](../../../guide/perf-lab.md)): `node engine/perf/frame-lab.mjs` times a shader or pass on one frozen SF frame in ABBA order and diffs the pixels, `node engine/perf/shader-isa.mjs` reads RTX 4090 register and local-memory statistics, and `node engine/perf/ab.mjs` runs paired A/B captures, each with the GPU queue to itself, and gives the verdict. `npm --prefix engine run -s perf -- roofline --census <play.json>` scores each pass against memory bandwidth and its budget.
- **iOS/mobile `timestamp-query` is not a measure:** on iPhone WebKit a pass's timestamp varies 0.01–10 ms for identical work. Use pacing or late-frame counts (`node engine/test/play-gate.mjs`), never raw timestamps alone.
- TBDR GPUs (Apple Silicon) discard hidden opaque layers (HSR), so fill-rate tests must blend layers or they time only one.

## WGSL and layout traps

- Most of these are caught without a GPU: `npm --prefix engine run -s perf -- shader-lint --pass all --validate` for layout, NaN and compile errors, `npm --prefix engine run -s perf -- shader-audit --pass all` for redundant or unwarmed pipelines, and `node engine/perf/shader-isa.mjs --pass marchShade --compare-compilers` for what Tint, Chrome's compiler, does differently.
- A backtick inside a WGSL comment terminates the surrounding TypeScript template string.
- Avoid WGSL reserved words (`patch`, `half`, `far`, `filter`, `sample`, `cast`, `pass`, `from`). A `let` declares one name (`let a = 1.0, b = 2.0;` is invalid).
- Scene depth (`DEPTH = 'depth32float'`, `DEPTH_CLEAR = 0`, `NEAR = 1` cell in `engine/probe/gpu.ts`) uses **unified infinite reversed-Z** (`ndc.z = NEAR / d`, `depthCompare: 'greater'` / `'greater-equal'`); from `d > 0`, linear distance is `NEAR / d` (~0.06 mm at 500 m, ~0.6 cm at 5 km). Read depth in a later pass via `texture_depth_2d` + `textureLoad` when the texture has `TEXTURE_BINDING` and no active depth attachment. Orthographic shadow maps and 2D UI maps keep standard-Z (`clear: 1`, `'less'`/`'less-equal'`).
- Uniform layout: `vec3f` + `f32` packs into 16 bytes; struct arrays in uniforms align to 16 bytes. Write uniforms through one `ArrayBuffer` with float/uint/int views.
- Guard `1.0 / rd` against zero components; reinterpret signed storage `u32` via `bitcast<i32>`; module-scope per-invocation counters use `var<private>`.
- **`dispatchWorkgroupsIndirect` is dear on the CPU (#2580):** Chrome checks each one on the GPU process's main thread, ~88 µs a call (Vulkan, RTX 4090; many in one pass are no cheaper), where a direct dispatch takes ~2.5 µs. Fifty of them a frame held that one thread for 4 ms and made frames late while the GPU itself had time to spare. Go indirect only where the groups saved are worth more than that; otherwise dispatch the most there can be and return at once in the groups past the count. To see whether that thread is the limit, take `play-gate.mjs --chrome-trace` and look at how busy `CrGpuMain` is: no pass timing shows it.
- **Specialise mode branches with WGSL `override` constants + explicit `GPUPipelineLayout`:** on Apple Silicon, dead branches inside inlined helpers still inflate register pressure (10–35% occupancy loss). Gate infrequent modes (`MIRRORS`, `FOGGY`, `NIGHT`, `FAR_MODEL`, `UNDERWATER`) with `override` constants, cache pipelines by mask, and use an explicit `GPUPipelineLayout` (never `layout: 'auto'`) so dead-code elimination removing a binding never invalidates shared bind groups.
- **Write ordering:** every `queue.writeBuffer` before `submit` lands before *all* passes in that submit. Passes needing different uniform values need separate buffers or dynamic offsets.
- **Texture arrays & sub-rects:** draw into one layer via a 2D view (`dimension: '2d'`, `baseArrayLayer`); restrict writes with `setViewport` + `setScissorRect`. `r32float` supports render-attachment writes and `textureLoad`.
- **`shadow` comparison sampling:** `textureSampleCompareLevel` is valid inside non-uniform `if`/loops; `textureSampleCompare` is not.
- **Full-screen `frag_depth` with color targets (WebKit `#1267`):** whenever `fragment.targets` is non-empty (even with `writeMask: 0`), the return struct must declare matching `@location(0)`..`@location(N-1)` fields alongside `@builtin(frag_depth)`. Dawn accepts bare `frag_depth`, WebKit rejects pipeline creation (guarded by `engine/test/webkit-gpu-lifecycle.mjs`).

## Safari / iOS WebKit player-target traps

- **Lazy Metal compile & 15 s IPC timeout (`#431`):** `createRenderPipelineAsync` only translates WGSL to MSL; WebKit defers `MTLDevice.newRenderPipelineStateWithDescriptor:` synchronously to the first draw on `com.apple.WebKit.GPU`'s serial queue. Blocking past 15 s triggers `device.lost` (`reason: 'destroyed'`). Keep inlined struct-returning helpers **single-exit** (19 early exits caused a 10–15× Metal AGX compile cliff), avoid dynamically indexed local `var` arrays, pace cold first-draws to at most one per `queue.onSubmittedWorkDone()`, never overwrite a cached pipeline on late async resolve, and guard `getMappedRange()`/`mapAsync()` against device-loss races. WebKit strips WGSL comments before hashing its persistent Metal cache, so cold-compile tests must perturb code/literals.
- **`discard` on 4× MSAA is ruinous on Safari:** prefer depth pre-pass (`writeMask: 0`) over fragment `discard` on MSAA targets.
- **Many small canvases (`engine/blocks/renderer.ts`):** one `GPUDevice` supports many `GPUCanvasContext`s (`alphaMode: 'premultiplied'`, `RENDER_ATTACHMENT | COPY_DST`) via render-to-atlas + `copyTextureToTexture`. Keep atlas attachments tight (load/store clears the full attachment regardless of scissor). Never `drawImage` a WebGPU canvas into a 2D canvas after present (fails in Chrome; stalls the main thread and mis-crops sub-rects in Safari).
- **Device loss recovery:** `device.destroy()` resolves `device.lost` (`reason: 'destroyed'`); reconfigure every canvas context with the new device and rebuild pipelines cleanly.
- **iPhone runtime quirks:** `navigator.wakeLock.request('screen')` fails before a user gesture (retry on first touch); Playwright WebKit hides real Safari Metal bugs, so Safari-specific claims require owner-device verification.

## Serving TypeScript with no bundler

- `engine/serve.ts` serves `.ts` files via Node's `stripTypeScriptTypes` so visits run what is on disk and imports name `.ts` files.
- Keep code `erasableSyntaxOnly` (no parameter properties, no enums; verified by `tsc --noEmit`). `queue.writeBuffer` expects `Uint32Array<ArrayBuffer>`, not `ArrayBufferLike`.
- `engine/serve.ts` sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` so `SharedArrayBuffer`, Wasm threads, and module workers (`new Worker('/page/worker.ts', { type: 'module' })`) work locally and over `tailscale serve`.

## Driving browsers on `knz-omarchy`

- **Linux Chrome (default via `engine/test/kit.mjs`):** Playwright `channel: 'chrome'`, headless, `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --disable-gpu-shader-disk-cache` (add `--render-node-override=<node>` for Intel UHD 770 iGPU checks).
- **Phone testing over tailnet:** `tailscale serve --bg --https=10140 http://127.0.0.1:5740` (tailnet only; never `funnel`, never `reset`, since other entries belong to other threads).

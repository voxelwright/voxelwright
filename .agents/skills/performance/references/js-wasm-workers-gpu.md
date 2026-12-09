# TypeScript (V8 & JSC), JS/Wasm Boundary, Workers, and CPU-Side GPU Uploads

All constants and engine mechanics below come from opened sources in [../sources.md](../sources.md) or direct repo inspection.

## TypeScript in V8 (Chrome/Node) and JavaScriptCore (Safari/iOS WebKit)

### V8: Hidden Classes (`Map`), Elements Kinds, and Orinoco GC
- **Hidden Classes (`Map`) and fast properties** (`v8.dev/blog/fast-properties`, `v8.dev/docs/hidden-classes`):
  - Objects with the same named properties added in the **same order** share one `Map` and use fast **in-object properties** (fixed after 7 instances finish slack tracking) or a linear `PropertyArray`.
  - Adding/deleting properties dynamically (`delete obj.x`) pushes an object into **slow dictionary mode**, where Inline Caches (ICs) do not work.
  - Properties never mutated after construction are marked `const` on the `DescriptorArray`; mutating one later triggers TurboFan deoptimization (`reason: field-const`).
  - Keep hot call sites **monomorphic** (one `Map`) rather than polymorphic/megamorphic.
- **Elements kinds** (`v8.dev/blog/elements-kinds`):
  - V8 tracks **21 elements kinds** on a one-way lattice: `PACKED_SMI_ELEMENTS` → `PACKED_DOUBLE_ELEMENTS` → `PACKED_ELEMENTS`, and `PACKED` → `HOLEY`. Transitions only move downward (with a 2025 exception for `Array.prototype.fill`).
  - Pushing `-0`, `NaN`, or `Infinity` into an integer array downgrades it from `SMI` to `DOUBLE`.
  - Creating holes (`new Array(n)` left sparse, `delete arr[i]`, writing past `length`) downgrades to `HOLEY`, forcing prototype-chain checks on misses.
  - **Out-of-bounds read trap:** looping `i <= array.length` reads `undefined` on the last step, tainting both the load and comparison; fixing it to `i < array.length` yielded a **6× speedup** on a 10,000-element array.
  - For numeric buffers, use **`TypedArray`s** (`Float32Array`, `Uint32Array`, `Int32Array`), which have dedicated unboxed backing stores and zero GC element scanning.
- **Orinoco GC** (`v8.dev/blog/trash-talk`):
  - Generational: young semi-space (nursery → intermediate) collected by **parallel Scavenger** (20–50% faster young GC on main thread), old-space collected by **concurrent marking/sweeping + parallel compaction** (up to 50% lower pauses in heavy WebGL games), plus idle-time GC.
  - Short-lived objects are cheap *until* per-frame allocation rate fills the nursery every few frames or promotes temporaries into old-space.

### JavaScriptCore (Safari & iOS WebKit): Tiers and Riptide GC
- **Execution tiers** (`webkit.org/blog/5852`): LLInt → Baseline JIT → DFG JIT → **FTL JIT with B3/Air backend** (replaced LLVM to cut compile time ~10×). FTL performs escape analysis (sinking/eliminating short-lived allocations) and integer range analysis — both rely on stable types.
- **Riptide concurrent GC** (`webkit.org/blog/7122`):
  - **Non-compacting** mark-sweep with **sticky mark bits** (eden vs full collections), **conservative stack scanning**, parallel draining (up to 8 cores), and concurrent retreating-wavefront marking.
  - Traditional pauses "can easily take 10 ms or more, even on fast hardware"; Riptide cuts remaining pauses to **~1 ms or less** (5× on JetStream `splay-latency`).
  - **Critical difference for iOS memory:** objects ≤ ~8 KiB come from 16 KiB segregated size-class blocks; objects **> ~8 KiB** (such as `TypedArray`s / `ArrayBuffer`s) go straight to **`malloc`**. Because JSC does not compact and `WebContent` is hard-killed at **2048 MB** on iOS, per-frame large `ArrayBuffer` churn directly fragments and inflates `phys_footprint`.

### Hot-loop TS checklist
- Never allocate inside `frame()`, `update()`, `plan()`, or `draw()`: hoist `Float32Array`/`Uint32Array` staging views, `ArrayBuffer` uniform blocks, and scratch lists to module/instance scope.
- Avoid `.map()`, `.filter()`, `.reduce()`, object spreads (`{ ...a }`), and array spreads (`[...a, ...b]`) on per-frame paths; use indexed `for` loops mutating a pre-allocated buffer (keeping a `count` cursor).
- Avoid creating per-frame closures (`(x, z) => ...` inside `frame()`).

## The JS/Wasm boundary

- **Memory detachment on `grow()` (MDN `WebAssembly.Memory.grow`).** Wasm linear memory grows in **64 KiB** pages. **"Every call to `grow` will detach any references to the old `buffer`, even for `grow(0)`!"** Detached `ArrayBuffer`s drop to `byteLength === 0` and throw or read empty.
  - Always invoke any allocating/growing export *first*, then read `core.memory.buffer`:
    ```ts
    const roomAt = core.edits_room(words.length)
    new Int32Array(core.memory.buffer, roomAt, words.length).set(words)
    ```
  - Never write `new Int32Array(core.memory.buffer, core.edits_room(n), n)`: JS evaluates `core.memory.buffer` *before* `edits_room` runs (`rust-wasm-core`).
  - For shared `WebAssembly.Memory` (`SharedArrayBuffer`), `grow()` does *not* detach old views, but old views retain the old length until re-fetched from `memory.buffer`.
- **Minimize boundary crossings and copies.**
  - Batch bulk work into one Wasm call over linear memory rather than calling an export per voxel/vertex.
  - Chain multi-stage pipelines inside Wasm so intermediate grids never bounce through JS (e.g. `engine/page/fine-core.ts` `wasmUnrunAndFaces`: base64 RLE decode → face meshing + smooth normals with zero intermediate JS arrays).
  - Use `WebAssembly.instantiateStreaming(fetch(url), {})` (`bay.ts` `open`) so V8 Liftoff compiles as network bytes stream in and caches TurboFan code across visits (`v8.dev/docs/wasm-compilation-pipeline`).

## Web Workers: Transfer vs Clone, `SharedArrayBuffer`, and COEP

- **Structured clone vs Transferable objects (MDN `Transferable_objects`).**
  - `postMessage(data)` without a transfer list **copies** every `ArrayBuffer` via structured clone.
  - `postMessage(data, [buf])` performs a **zero-copy** ownership move and detaches the sender's buffer (`byteLength === 0`).
  - TypedArrays (`Uint32Array`, `Int32Array`) are serializable, *not* transferable — pass `arr.buffer` in the transfer list (as `worker.ts:103`, `mover.ts:131`, and `world.ts` `World.send` do).
  - Watch cached multi-consumer buffers: `engine/page/bay.ts:611` omits a transfer list when sending cached tile `ArrayBuffer`s to workers because `bytesHeld` retains the buffer for other workers — every worker receives a full byte copy.
- **`SharedArrayBuffer`, `Atomics`, and Cross-Origin Isolation (MDN `SharedArrayBuffer`, `COEP`, `Atomics`, MDN BCD).**
  - Sharing a `SharedArrayBuffer` or shared `WebAssembly.Memory` across workers requires a secure context + `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy` (`require-corp` or `credentialless`), verifiable via `self.crossOriginIsolated`.
  - **Safari/iOS compatibility trap (MDN BCD):** `Cross-Origin-Embedder-Policy: credentialless` is **not supported in Safari or iOS WebKit** (`version_added: false`; Chrome 96+, Firefox 119+). `engine/serve.mjs:63` currently sends `credentialless`; any feature relying on `SharedArrayBuffer` or unthrottled `performance.now()` on Safari/iOS requires `require-corp` (supported since Safari 15.2).
  - **`Atomics.wait()` throws on the browser main thread** (MDN `Atomics`); use `Atomics.waitAsync()` on the main thread and `Atomics.wait()` only in workers. `SharedArrayBuffer` can grow (if `maxByteLength` is set) but can **never shrink**.

## CPU-side WebGPU uploads and pipeline stalls

GPU-side WGSL, passes, and shader `override` rules live in `raw-webgpu`. On the CPU side (Toji `buffer-uploads.html`):

| Pattern | Best for | Tradeoff |
|---|---|---|
| `device.queue.writeBuffer(buf, off, src, srcOff, len)` | Dynamic per-frame uniforms/instances; **any data already in JS `ArrayBuffer` or Wasm linear memory** | Browser chooses optimal staging path; avoids extra CPU copy from Wasm heap; requires `COPY_DST`. |
| `createBuffer({ mappedAtCreation: true })` | Static buffers **generated directly** into the mapped range once at load | Skips `COPY_DST` and one CPU copy; browser must zero-initialize the buffer; extra copy if data already sits in an `ArrayBuffer`. |
| Mapped staging buffer ring (2–3 `MAP_WRITE \| COPY_SRC` buffers) | High-volume dynamic data generated directly into mapped memory when profiling shows `writeBuffer` is a bottleneck | Highest complexity and ongoing memory footprint (hurts iOS 2048 MB budget); only justify with a profile. |
| GPU compute shader generation | Purely algorithmic particle/mesh/shadow data (e.g. `crumbs.ts`, `sunCompute`) | Zero CPU→GPU copy and zero staging memory. |

Critical CPU-side WebGPU rules:
- **No `writeBuffer` aliasing before `submit`.** Every `queue.writeBuffer` runs *before* any pass in the next `queue.submit` (`raw-webgpu`). Reusing one uniform buffer for two passes in one command encoder clobbers the first pass with the second write (compare `avbd-rubble.ts:1058`, `dynamic-shadows.ts:487`, `gi.ts:2485`, which use separate uniform buffers per pass/cascade).
- **Async pipeline creation.** Always use `createRenderPipelineAsync` / `createComputePipelineAsync` and pre-warm common `override` variants during boot (`march.ts` `warmShade` / `warmVis`). Synchronous `createRenderPipeline` blocks the main thread for **0.2–1.3 s** in Safari on unseen shaders (`raw-webgpu`).
- **Grow-only render targets.** Dynamic resolution (`res-governor.ts`) must resize only the active viewport/UV scale on pre-allocated textures (`probe/gpu.ts` `offscreen.resize`, `main.ts:660`), never destroy/recreate textures on scale changes.
- **Non-blocking readbacks.** Never `await buf.mapAsync(GPUMapMode.READ)` synchronously in `frame()`. Gate async readbacks behind an in-flight flag (like `clock.busy` in `main.ts:1729`) so slow GPU frames skip a sample instead of stalling the CPU.

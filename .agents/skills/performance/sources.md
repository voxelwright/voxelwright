# Performance sources: what was opened, and what wasn't

**Opened** means the page or PDF text was fetched and read directly. **Snippet** means only a search summary was seen. **Recall** means textbook knowledge not re-read for this version. Quote only what is Opened; use no number from a Snippet or Recall line as a constant.

## Measurement, hardware, and data-oriented design

| Source | Used for | Verdict |
|---|---|---|
| Ulrich Drepper, *What Every Programmer Should Know About Memory* (2007), [PDF](https://people.freebsd.org/~lstewart/articles/cpumemory.pdf) | Main memory 200+ cycles vs ~9 cycles prefetched sequential (p. 21); hardware prefetcher cannot cross page boundaries & TLB amortization (pp. 21–22); sequential 4.67% vs random 57.84% L2 miss/hit ratio and 2,889 vs 141,238 L2 accesses/iter at 2²⁹ B (Table 3.2, p. 24); false sharing (§6.4.1) | Opened |
| Agner Fog, *Optimizing software in C++* (2025), [PDF](https://www.agner.org/optimize/optimizing_cpp.pdf) | Predicted branch 0–2 cycles, misprediction penalty 15–25 cycles (p. 44); constant loop prediction (p. 45); pointer aliasing forcing reloads (p. 84); leaf vs frame functions & inlining | Opened |
| Mike Acton, "Data-Oriented Design and C++" (CppCon 2014), [slides (.pptx)](https://github.com/CppCon/CppCon2014/blob/master/Presentations/Data-Oriented%20Design%20and%20C%2B%2B/Data-Oriented%20Design%20and%20C%2B%2B%20-%20Mike%20Acton%20-%20CppCon%202014.pptx) | Data transformation principles (Slides 29–40); waiting on L2 vs ALU work ~10:1 (Slide 99); cache-line waste 60/64 B (Slides 106–108); cache-line utilization ~10× speedup (Slide 117); hoist loop-invariant reads (Slide 135); store same states together (Slide 169) | Opened |
| Richard Fabian, *Data-Oriented Design* (2018), [online book](https://www.dataorienteddesign.com/dodbook/) (`node9.html`, `node10.html`) | "Without the data... all optimisations are premature" and per-frame budgets (`node9.html`); SIMD ~4× over AoS/naïve SoA and SoA hot/cold coexistence (`node9.html`); cache-line presence bitset 11.31 → 3.71 → 0.30 ms, random 4.40 vs sorted 1.15 ms branching vs trivial cmov 0.80 vs 0.76 ms, pointer chasing, false sharing (`node10.html`) | Opened |
| Casey Muratori, *"Clean" Code, Horrible Performance* (2023), [Computer, Enhance!](https://www.computerenhance.com/p/clean-code-horrible-performance) | Virtual dispatch pointer array ~35 cycles/shape → flat struct + switch 24 cycles/shape (1.5×) → lookup-table branchless 3.0–3.5 cycles/shape (10×); cold (L1/L2 flushed, predictor untrained) vs hot measurement | Opened |
| Apple Developer Documentation on `hw.cachelinesize` / Universal Binaries | Apple Silicon 128-byte cache lines; do not hardcode 64-byte cache lines when padding for false sharing | Snippet |
| Chrome DevTools, *Analyze runtime performance*, [docs](https://developer.chrome.com/docs/devtools/performance) | Profile in Incognito Mode, 4×/20× CPU throttling, Long Tasks, forced synchronous layouts | Opened |

## Rust and WebAssembly

| Source | Used for | Verdict |
|---|---|---|
| Nicholas Nethercote, *The Rust Performance Book*: [Build Configuration](https://nnethercote.github.io/perf-book/build-configuration.html), [Bounds Checks](https://nnethercote.github.io/perf-book/bounds-checks.html), [Heap Allocations](https://nnethercote.github.io/perf-book/heap-allocations.html), [Inlining](https://nnethercote.github.io/perf-book/inlining.html), [Iterators](https://nnethercote.github.io/perf-book/iterators.html), [Type Sizes](https://nnethercote.github.io/perf-book/type-sizes.html), [Benchmarking](https://nnethercote.github.io/perf-book/benchmarking.html) | Release 10–100× over dev; LTO 10–20%+ speed & smaller size; `codegen-units = 1`; `panic = "abort"`; `opt-level = "s"`/`"z"` tradeoffs; safe bounds-check elimination (iterators, pre-loop slices, assertions); `Vec` growth 0→4→8→16→32→64; 10 allocs/Minstr ≈ 1%; non-transitive `#[inline]` & `#[cold]` outlining; `chunks_exact` & `extend`; >128 B types copied via `memcpy`; wall-time variance | Opened |
| Rust and WebAssembly Book, [Shrinking `.wasm` Size](https://rustwasm.github.io/docs/book/reference/code-size.html) | Gzip >50% reduction; `wasm-opt` 15–20% size savings + speedups; `dlmalloc` ~10 kB; avoiding `format!`/panic bloat; `twiggy` & LLVM-IR inspection | Opened |

## JavaScript engines, Workers, and WebGPU

| Source | Used for | Verdict |
|---|---|---|
| V8 Blog, [Elements kinds in V8](https://v8.dev/blog/elements-kinds) | 21 elements kinds one-way lattice (`PACKED_SMI` → `DOUBLE` → `ELEMENTS`, `PACKED` → `HOLEY`); `-0`/`NaN`/`Infinity` downgrade; **6×** slowdown from out-of-bounds read past `array.length`; prefer `TypedArray` for numeric arrays | Opened |
| V8 Blog, [Fast properties in V8](https://v8.dev/blog/fast-properties) & [Maps (Hidden Classes)](https://v8.dev/docs/hidden-classes) | `Map` / `DescriptorArray` / `TransitionArray`; in-object properties (7-instance slack tracking); fast vs dictionary (slow) mode; `const` field TurboFan deopt (`reason: field-const`) | Opened |
| V8 Docs, [WebAssembly compilation pipeline](https://v8.dev/docs/wasm-compilation-pipeline) | Lazy one-pass Liftoff (tens of MB/s) → background TurboFan with no OSR; `compileStreaming` TurboFan code caching; DevTools opens in Liftoff (tiers down) and Performance Record tiers back up | Opened |
| V8 Blog, [Trash talk: the Orinoco garbage collector](https://v8.dev/blog/trash-talk) | Young semi-space parallel Scavenger (20–50% faster), old-space concurrent marking/sweeping (up to 50% lower pauses in WebGL games) + parallel compaction, idle-time GC | Opened |
| WebKit Blog, [Introducing the B3 JIT Compiler](https://webkit.org/blog/5852/introducing-the-b3-jit-compiler/) | FTL JIT + B3/Air backend (~10× faster compile than LLVM, which was ~75% of FTL time); escape analysis / allocation sinking; contiguous `WTF::Vector<Inst>` avoiding pointer chasing | Opened |
| WebKit Blog, [Introducing Riptide: WebKit's Retreating Wavefront Concurrent GC](https://webkit.org/blog/7122/introducing-riptide-webkits-retreating-wavefront-concurrent-garbage-collector/) | Non-compacting mark-sweep, sticky mark bits (eden/full), 16 KiB blocks for ≤8 KiB objects and `malloc` for >8 KiB, conservative stack scanning, parallel draining ≤8 cores, concurrent marking reducing 10+ ms pauses to ≤1 ms (5× JetStream `splay-latency`) | Opened |
| MDN, [`WebAssembly.Memory.prototype.grow()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WebAssembly/Memory/grow) | 64 KiB pages; every `grow()` — even `grow(0)` — detaches old non-shared `ArrayBuffer` (`byteLength === 0`); shared `SharedArrayBuffer` does not detach but old views keep old length | Opened |
| MDN, [Transferable objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) | Zero-copy ownership move for `ArrayBuffer` (`byteLength === 0` in sender); TypedArrays are serializable, not transferable — pass `.buffer` | Opened |
| MDN, [`SharedArrayBuffer`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer), [`Cross-Origin-Embedder-Policy`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Embedder-Policy), [`Atomics`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics), and [MDN Browser Compat Data (`Cross-Origin-Embedder-Policy.json`)](https://raw.githubusercontent.com/mdn/browser-compat-data/main/http/headers/Cross-Origin-Embedder-Policy.json) | Cross-origin isolation (`COOP: same-origin` + `COEP`), `SharedArrayBuffer` cannot shrink, `Atomics.wait` throws on main thread (`waitAsync` instead); `COEP: credentialless` unsupported in Safari/iOS (`version_added: false`), `require-corp` supported since Safari 15.2 | Opened |
| Brandon Jones (Toji), [WebGPU Buffer Uploads](https://toji.dev/webgpu-best-practices/buffer-uploads.html) & [Dynamic Shader Construction](https://toji.dev/webgpu-best-practices/dynamic-shader-construction.html) | `queue.writeBuffer()` preferred default and preferred from Wasm (avoids extra copy); `mappedAtCreation` for one-time generated static buffers (browser zero-inits); 2–3 buffer staging ring only when profiled; compute shaders for algorithmic data; WGSL `override` constants | Opened |
| Agner Fog, *The microarchitecture of Intel, AMD and VIA CPUs* (2025), [PDF](https://www.agner.org/optimize/microarchitecture.pdf) | Reference on CPU microarchitecture | Opened (reference only) |
| Standard algorithmic complexity (O(N²) pairwise collision, spatial hashing, BVH, LSM-style compaction) | General algorithmic patterns grounded in Voxelwright's own measured numbers (`cell-engine`, `broadphase.rs`, `tidy.ts`) | Recall |

## Per-pixel cost of a ray-marched world

Read for [references/per-pixel-cost.md](references/per-pixel-cost.md).

| Key | Source | Used for | Verdict |
|---|---|---|---|
| ESVO | Samuli Laine and Tero Karras, *Efficient Sparse Voxel Octrees* (I3D 2010), [PDF](https://www.nvidia.com/docs/IO/88889/laine2010i3d_paper.pdf) | Beam optimization (section 4.2: 4×4 or 8×8 blocks, stop at a voxel too small to cover a coarse ray), distance-based LOD stop (Figure 8, line 11), Table 2 Mrays/s with and without beam | Opened (PDF text) |
| (none) | Texel and object-space shading (Hillesland and Yang 2016) | Surface-space shading cache concept | Recall |
| (none) | Screen-space VRS, checkerboard reconstruction, coarse shadow edge classification, half-res AO/reflections/volumetrics, and 1-bit mipmap secondary ray volumes | Standard real-time rendering techniques compared against marcher costs | Recall |

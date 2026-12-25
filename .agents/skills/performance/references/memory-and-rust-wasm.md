# Memory Hierarchy, Data Layout, and Rust/Wasm

All constants below come from opened sources in [../sources.md](../sources.md) or `engine/core` ground truth.

## Hardware memory hierarchy

| Quantity | Value | Source |
|---|---|---|
| Apple Silicon cache line | **128 bytes** | Apple Developer Documentation (`hw.cachelinesize`) |
| Typical x86 / non-Apple ARM64 cache line | **64 bytes** | Drepper, Fabian |
| Main memory miss vs prefetched sequential read | **200+ cycles** vs **~9 cycles** | Drepper p. 21 (working set > L2) |
| Sequential vs random walk L2 miss/hit ratio (2²⁹ B) | **4.67%** vs **57.84%** (2,889 vs 141,238 L2 accesses/iter) | Drepper Table 3.2, p. 24 |
| Waiting on L2 vs actual ALU work in pointer-heavy code | **~10:1** | Mike Acton CppCon 2014, Slide 99 |
| Correctly predicted branch vs misprediction penalty | **0–2 cycles** vs **15–25 cycles** | Agner Fog, *Optimizing C++*, p. 44 |

Key hardware mechanisms:
- **Cache lines and utilization.** Every memory load fetches an entire cache line (128 B on Apple Silicon, 64 B on x86). Reading 4 bytes out of a 64-byte struct wastes 60 bytes of memory bandwidth (Acton Slides 106–108). Fabian measured a cache-line presence-bitset optimization on an i5-4430: checking an external map took **11.31 ms**, caching a presence bitset on the primary cache line dropped it to **3.71 ms** (~3×), and fully caching the query dropped it to **0.30 ms** (`dodbook/node10.html`).
- **Hardware prefetcher & TLB.** Prefetching hides 200+ cycle DRAM latency down to ~9 cycles on linear scans, *but cannot cross virtual page boundaries* because a speculative fetch across a page boundary could trigger an illegal page fault (Drepper pp. 21–22). Oversized structs shrink elements per page, cutting prefetch effectiveness and increasing TLB misses.
- **Pointer chasing.** Linked lists and pointer-heavy trees serialize loads: address `N+1` cannot issue until load `N` returns from memory (Fabian `node10.html`; WebKit B3 replaced pointer-heavy IR graphs with contiguous `WTF::Vector<Inst>` arrays for this exact reason, `webkit.org/blog/5852`).
- **False sharing.** Two threads writing different variables on the *same* cache line bounce ownership between cores (Drepper §6.4.1; Fabian `node10.html`). Keep per-thread accumulators on the stack or in `thread_local!`, and pad cross-thread atomics to **128 bytes** for Apple Silicon (not 64). Today our Wasm workers share no linear memory, so false sharing applies only if we add `SharedArrayBuffer` / Wasm threads or native multi-threaded Rust tests.

## AoS vs SoA, hot/cold splitting, and branches

- **Structure of Arrays (SoA).** When a loop touches 2 fields of a 16-field entity, AoS pulls all 16 fields through L1/L2. SoA keeps each field contiguous so cold arrays are never fetched at all (Fabian `node9.html`). Even better, SoA feeds 4-wide `v128` SIMD directly without gathers or transposes (see `engine/core/src/joints/math.rs` and `engine/core/src/simd.rs`).
- **When AoS wins.** If every access touches all fields of one random element at once (e.g. random lookup by ID), AoS keeps all needed fields on one cache line while SoA hits N separate cache lines. Match layout to the dominant access pattern.
- **Hot/cold splitting.** Keep frequently tested fields (position, bounding radius, active bitset) compact and separate from rare metadata (debug labels, audio tags, spawn provenance).
- **Branches and polymorphism.** Agner Fog (p. 44): branch mispredictions cost 15–25 cycles. Fabian (`node10.html`) measured **4.40 ms** on random branching vs **1.15 ms** on sorted branching (3.8×), but only **0.80 ms vs 0.76 ms** when the body was trivial enough for the compiler to emit conditional moves — measure before sorting. Casey Muratori (`computerenhance.com`) measured virtual dispatch over pointers at **~35 cycles/shape**, flattened enum + `switch` at **24 cycles/shape** (1.5×), and a data-table branchless form at **3.0–3.5 cycles/shape** (**10×**).
- **Existential processing (Fabian `node4.html`, Acton Slide 169).** Instead of storing `bool is_sleeping` or `enum State` and branching on every entity, keep active entities in one dense array and sleeping ones in another: zero state bits read, zero branches.

## SIMD (`wasm32` `simd128`)

- `engine/core/.cargo/config.toml` enables `-C target-feature=+simd128,+bulk-memory`. `engine/core/build.mjs` appends `--remap-path-prefix` via `cargo --config`, never `RUSTFLAGS` (which overrides `.cargo/config.toml` and silently strips SIMD).
- Process 4 items in parallel (`f32x4` / `i32x4` over SoA lanes) rather than packing `[x, y, z, 0]` into one vector, which wastes 25% of lanes and forces horizontal shuffles (Fabian `node9.html`: ~4× speedup on 4-wide particle updates).
- Reference implementations in our core:
  - `engine/core/src/fine.rs`: `u16x8_eq` + `i32x4_add` for 3D prefix sums.
  - `engine/core/src/simd.rs` and `engine/core/src/joints/math.rs`: explicit `f32x4` SoA contact, broadphase, and vector/quaternion kernels gated by `#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]` with bit-compatible scalar fallbacks for native tests.

## Rust for Wasm: codegen, allocations, and binary size

- **Bounds checks (Nethercote `bounds-checks.html`).** Rust checks slice/Vec indexing by default. Prefer (1) iterators (`iter()`, `iter_mut()`, `chunks_exact(N)`), (2) slicing a `Vec` before the loop (`let cells = &self.cells[..CELLS];`), or (3) asserting index ranges before the loop so LLVM hoists/eliminates checks. Use `get_unchecked` only as a profiled last resort.
- **Iterators (Nethercote `iterators.html`).** Avoid `.collect::<Vec<_>>()` when the result is only iterated once; prefer `extend` into a reused `Vec`, `chunks_exact` over `chunks`, `filter_map` over `filter().map()`, and `iter().copied()` for small scalars. Implement `size_hint`/`ExactSizeIterator` on custom iterators.
- **Heap allocations & scratch reuse (Nethercote `heap-allocations.html`).** `Vec` grows 0 → 4 → 8 → 16 → 32 → 64; use `with_capacity`/`reserve` when size is known. Reducing allocations by 10/Minstr can yield ~1% speedup. In `wasm32`, `dlmalloc` (~10 kB) allocates from linear memory that *never returns pages to the OS*: reuse `thread_local!` scratch buffers (`Scratch`, `FineBuf`, `edits`, `merged`), reset large grids sparsely, and shrink oversized capacity after spikes (`edits_room` shrinks >524,288 words back to 65,536; `Scratch::start_raw` drops `fine` past `KEPT_BLOCKS = 1024`).
- **Type sizes (Nethercote `type-sizes.html`).** Rust reorders struct/enum fields automatically (unless `#[repr(C)]`), but types **> 128 bytes** are copied via `memcpy` instead of inline loads/stores. Shrink hot enums by boxing rare large variants, use `u32`/`u16` indices instead of `usize` (though `usize` is 4 bytes on `wasm32`), and inspect layouts with `RUSTFLAGS=-Zprint-type-sizes` on nightly if needed.
- **Inlining & outlining (Nethercote `inlining.html`).** `#[inline]` is non-transitive (annotate both `f` and `g` if both must inline). Mark rare error/slow paths `#[cold]` so LLVM outlines them out of hot I-cache lines. Always re-benchmark `#[inline(always)]`: over-inlining bloats code and can slow callers down.
- **Release profile & `.wasm` size (Nethercote `build-configuration.html`, Rust Wasm Book `code-size.html`).**
  - Our `engine/core/Cargo.toml`: `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true` (local dev default is `[profile.fast-wasm]` with `opt-level = 2`, no LTO, 16 codegen units, incremental). LTO alone yields **10–20%+** speedups and shrinks code size.
  - `opt-level = "s"` / `"z"` target size and can hurt hot-loop speed (`"z"` disables loop vectorization and can even be larger than `"s"`). Keep `opt-level = 3` for our compute-heavy core.
  - Gzip typically cuts `.wasm` wire transfer by **> 50%**. `engine/core/build.mjs` runs `wasm-opt -O3 --one-caller-inline-max-function-size=2000` (plus the Wasm feature flags) post-link on `--release` when Binaryen is installed (`VW_REQUIRE_WASM_OPT=1` enforces it on deploy), and fails if any function exceeds `MAX_FUNCTION = 200 * 1024` (200 KB) so single-caller inlining never bloats `bodies_advance` into a 360 KB function that stalls V8 Liftoff compilation (`#1924`).
  - Avoid `format!`, `Debug` formatting, and verbose panic paths in `engine/core`; panics trap in `wasm32` anyway.
- **Fast hashing & no `libm`.** `std::collections::HashMap` defaults to SipHash; for internal integer keys in hot loops, use a deterministic mixer like `FastMix` (`engine/core/src/solver.rs`). Never call `powf`/`exp`/`sin`/`hypot` per voxel in `wasm32`: software `libm` was slower than V8 (10× speedup from 1D/2D LUTs in `engine/core/src/fine.rs`, `rust-wasm-core`).

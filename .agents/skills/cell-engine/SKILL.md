---
name: cell-engine
description: "10 cm 4³ paged Sparse Brick Volume (SBV) layout, ray-marching, GPU prediction, sun maps, breaking/support, and UNREADY coarsening. Load before editing paged core or marcher."
---

# Voxelwright's cell engine

Sole live implementation of Voxelwright's 10 cm voxel engine (`engine/core` Rust/Wasm + `engine/page` WebGPU): the unified `4³` **Sparse Brick Volume (SBV)** paged renderer (`#1759`, SF default in `#1794`, legacy 64-tree and `?brickmap=` overrides deleted in `#1876`). Missing `pagedCore` fails loudly at boot. Full architecture and `min`–`ultra` matrix live in [guide/engine-architecture.md](../../../guide/engine-architecture.md); tool details live in `rust-wasm-core` and `raw-webgpu`.

## World representation (3 decoupled planes)

- **Cells & `SurfaceAttr` (`engine/core/src/paged/surface.rs`, `engine/core/src/kinds.rs`):** 10 cm cubes. Each voxel carries a packed 32-bit `SurfaceAttr` (`RGB565` sRGB albedo, 4-bit physical material class, 4-bit nonlinear roughness `round(15 * sqrt(r))`, 3-bit metallic, 3-bit HDR emissive, and `rubble`/`translucent` flags); `kinds.rs` owns physical material rules and blast toughness.
- **Plane 1 — Hot topology (`engine/core/src/paged/mod.rs`, `engine/core/src/paged/codec.rs`, `engine/page/paged-bricks.ts`):** `64³` sectors subdivide into `4³` bricks (64 voxels) packed as two `u32` occupancy words (`occ_lo`, `occ_hi`) plus compact traversal metadata (`has_translucent`, `has_fine`) in a fixed-budget paged GPU pool (`BMD2` wire codec). Opaque bricks never touch `AttrPool` during primary or shadow traversal.
- **Plane 2 — Cold tiered `AttrPool` & sideband:** Copy-on-Write per-brick attribute blocks (`UNIFORM` inline, `PALETTE4`, `ENDPOINT`, `PALETTE16`, `DIRECT`) plus a sparse sideband for `FINE` sub-10 cm indices, `CHARGED` bits, and coherent window IDs. Unpacked once per visible pixel in deferred shading.
- **Plane 3 — Ephemeral derived caches:** Directional filtered cascade mips (`engine/page/paged-cascade-mips.ts`), previous-frame Hi-Z / tile lists, and radiance caches. Never persisted or networked; always incrementally rebuildable from Planes 1–2.
- **Off-thread Rust authority (`engine/core/src/paged/mod.rs`, `engine/core/src/paged/mutation.rs`, `engine/core/src/city.rs`, `engine/core/src/bay/mod.rs`, `engine/page/edits.ts`):** A sparse CoW mutable layer over immutable streamed seeds; detached slabs and rubble share the exact same `4³` brick pool via `DynamicSbvDesc` (`engine/page/dynamic-sbv.ts`).

## Nested cascades and ray-marching

- **Toroidal clipmap (`engine/page/world.ts`):** Nested cascades around the camera doubling cell size and reach per outer level. Slots wrap modularly so movement updates only edge sectors; GPU directional mips (`engine/page/paged-cascade-mips.ts`) propagate `L0 -> L1 -> L2..L5` with anisotropic 6-face filtering and SGGX roughness broadening.
- **No-hole coarsening (`#1616`):** Unbuilt sectors carry the `UNREADY` sentinel (`0x80000000`); the marcher falls back to the next coarser cascade for that sector alone rather than punching a hole. Callers outside the marcher see only `whole` (radius where every sector is ready).
- **Deferred visibility marcher (`engine/page/march.ts`, `engine/page/march-trace.ts`, `engine/page/march-shade.ts`, `engine/page/paged-brick-trace-wgsl.ts`):**
  1. Pass 0: 1/4-res conservative beam pre-pass skipping empty sky/air.
  2. Pass 1: Compute primary visibility (`vis0`/`vis1`) via single-owner `4³` bitmask DDA (`paged-brick-trace-wgsl.ts`) + tile-binned Hi-Z culled dynamic SBVs (`engine/page/dynamic-sbv.ts`).
  3. Pass 2: Deferred PBR shading reading `AttrPool` once per visible pixel and writing linear HDR color, reversed-Z `frag_depth`, analytic motion vectors, and normals.
  4. **Sun shadow maps (`engine/page/sun.ts`):** `512` or `1024` toroidal per-cascade sun-space height maps updated incrementally in 64×64 tiles (budgeted per frame + moving caster AABBs).

## Breaking, GPU prediction, structural support, and loose bodies

- **1-frame GPU blast prediction (`engine/page/paged-predict.ts`):** Subtractive compute carve runs on resident `L0` bricks in deterministic brick-relative `i32` matching Rust's per-material reach (`engine/core/src/kinds.rs`), propagating `L0 -> L1 -> L2` in-frame. Speculative edits snapshot confirmed occupancy into an overlay table, reconcile strictly on monotonic `world_rev` / `acked_intent_id`, and replay unacked intents from a 32-entry ring (`PREDICT_RING_CAP`).
- **Structural support (`engine/core/src/support/mod.rs`, `engine/core/src/support/brick_graph.rs`):** Off-thread Rust computes brick connectivity, per-material span/load limits (`spans`, `carries`), and topple. Disconnected islands transfer bricks into rigid bodies / dynamic SBVs (`engine/core/src/bodies/`, `engine/page/dynamic-sbv.ts`) and batch-stamp back into the static brick store as `RUBBLE` on settle.

## Hard-won invariants

- **Zero legacy debt (`#1876`):** Never reintroduce 64-tree or `?brickmap=` dual paths; fail loudly if `pagedCore` is missing.
- **Honest smoothness:** Never claim smoothness from GPU timestamps alone on shared/mobile GPUs; cite `node engine/test/play-gate.mjs` at player settings.
- **WebGPU & iOS jetsam bounds:** Stay within `<= 8` storage buffers per shader stage, negotiate pool ceilings cleanly (`pagedBudget` in `engine/page/paged-bricks.ts`), and hold phone memory well inside iOS WebKit's 2048 MiB jetsam cap (`PHONE_DEFAULT_POOL_MIB = 80`).
- **Sun map `wholeFrom`:** Only update a cascade's sun map once it and every coarser cascade are nearly whole, since sun rays never step back into finer boxes.
- **Opaque fast path & Early-Z:** Keep opaque bricks free of `AttrPool` reads during traversal and keep intact opaque meshes discard-free so hardware HSR works on TBDR and desktop GPUs.

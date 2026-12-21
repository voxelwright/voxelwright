---
name: cell-engine
description: "10 cm voxel world layout, octree ray-marching, sun maps, breaking/support, and UNREADY coarsening. Load before editing core tree or marcher."
---

# Voxelwright's cell engine

Current measured implementation of Voxelwright's 10 cm voxel engine (`engine/core` Rust/Wasm + `engine/page` WebGPU). For the post-v1 `4³` Sparse Brick Volume target architecture (`#1759`), see [guide/engine-architecture.md](../../../guide/engine-architecture.md). Tool details live in `rust-wasm-core` and `raw-webgpu`.

## World representation

- **Cells:** 10 cm cubes; 2 bytes per cell (material + 256-colour palette in `engine/core/src/kinds.rs`; page palette in `engine/page/march.ts`).
- **Sectors (`engine/core/src/tree.rs`):** 64³ cells stored as a 3-level 4×4×4 tree. Each node is 4 words: 64-bit occupancy mask, child offset, kind, and tight content AABB. Uniform cubes collapse to 1 node; the same packed words drive both GPU ray-marching and Rust collision.
- **Rules & edits (`core/src/city.rs`, `core/src/bay/mod.rs`, `page/edits.ts`):** Base sectors are deterministic from rules/SF data; only edits (blasts, carved spheres, cell runs) are stored and replayed in integer order per overlapping sector.

## Nested world boxes and ray-marching

- **Cascades (`engine/page/world.ts`):** Nested boxes around the camera where each outer box doubles cell size and reach (desktop: 16×8×16 sectors × 9 boxes ≈ 13 km; phone: 8×8×8 × 8 boxes). Slots wrap modularly so movement updates only edge sectors. Every outer box also stores coarser copies of inner boxes.
- **No-hole coarsening (`#1616`):** Unbuilt sectors carry the `UNREADY` sentinel; the marcher falls back to the next coarser box for that sector alone rather than punching a hole or demoting the whole box. Readers outside the marcher see only `whole`, the radius where every sector is built.
- **Ray acceleration (`engine/page/march.ts`):**
  1. Stackless incremental reload: only pop tree levels above the highest differing coordinate bit between consecutive cells.
  2. Per-box, per-column, and per-4×4-column roof heights skip open sky in one step.
  3. Per-node tight AABBs skip empty half-spaces along walls and roofs.
  4. Never let a box-roof skip overshoot the ray's exit from its current box.
  5. **Sun shadow maps (`engine/page/sun.ts`):** 1024×1024 per-box sun-space height maps updated incrementally (up to 8 tiles of 64×64 per frame while standing; bounded to 1/12 of frame GPU time while moving so fast driving never drops frames).

## Breaking, structural support, and loose bodies

- **Blasts (`core/src/kinds.rs` `gives`):** Carve by material reach (glass 2.75× radius, plaster/wood ~1×, concrete 0.7×, steel 0.25×) with deterministic seeded crumble edges. `world.edit` queues affected sectors across all boxes for rebuild while keeping old sectors visible until ready.
- **Support (`core/src/support/mod.rs`):** After a blast, gathers a local box (16 m × 22 m) and computes ground reach + per-material span (`spans`: steel 150, concrete 90, wood 50, plaster/brick 30, glass 20, earth 6) and load limits (`carries`), plus center-of-mass topple (`support::topple`). Disconnected components not touching the box boundary detach as rigid bodies (`engine/core/src/bodies/`) and settle into rubble (`RUBBLE` bit).

## Hard-won invariants

- **Never claim smoothness from GPU timestamps alone** on shared/mobile GPUs (iOS GPU timestamps vary 0.01–10 ms for identical work); cite `node engine/test/play-gate.mjs` at player settings.
- **One source of truth per material/colour:** keep `kinds.rs` and `march.ts` palette tables in sync.
- **Sun map updates require `wholeFrom`:** only draw a box's sun map once it and every coarser box are nearly whole, since sun rays never step back into finer boxes.
- **Single-pass visibility / Early-Z:** keep intact opaque meshes discard-free so hardware HSR works on TBDR (Apple Silicon) and desktop GPUs.

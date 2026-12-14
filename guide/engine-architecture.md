---
title: Target engine architecture
description: "Voxelwright's 2026 WebGPU SOTA target engine architecture: unified 4³ Sparse Brick Volumes, 3-plane decoupling, GPU destruction with Rust reconciliation, scalable min-to-ultra tiers, research references, and the native frontier expansion path."
---

This page defines Voxelwright's **target engine architecture** (`#1759`, adopted December 14, 2026). It sets the engineering north star for evolving today's [engine](/engine) and [cell storage](/cells) into a **2026 state-of-the-art WebGPU** open-world destructible voxel engine—delivering locked frame pacing, instant building-collapse destruction, rich PBR surfaces, and modern global illumination across meaningful `min` to `ultra` settings—while preserving clean seams for a future **out-of-scope native desktop application** that pushes to unconstrained frontier graphics and performance.

<Note>
**Target vs. current implementation:** Today's shipped runtime (`engine/core`, `engine/page`) still streams 16-bit `Kind` 64-trees with an opt-in `?brickmap=live` 10 cm leaf trial (`#1741`) and standalone `#1498` `BRK1`/`BMD1` prototypes. This page specifies the target architecture that new engine work converges toward; measured current behaviour stays documented in [The engine](/engine) and [Worlds as cells](/cells).
</Note>

## Core thesis: one primitive, three decoupled planes

Rather than maintaining separate pipelines for static voxel terrain, sub-voxel detail, greedy-meshed falling debris, and distant meshes, the target engine standardizes volumetric world geometry on **one universal spatial primitive—a `4³` Sparse Brick Volume (SBV)** inside a **single fixed-budget paged GPU Brick Pool**—strictly split into **three decoupled data planes**:

```mermaid
flowchart TB
  subgraph Main["Main Thread (Zero World Queries)"]
    Input["Player / Agent Input"] --> Intent["Compact World Intents<br/>(Blast, Carve, Build, Paint)"]
    Present["Command Submission &amp; Present"]
  end

  subgraph Rust["Off-Thread Rust / Wasm Authority"]
    Log["Base Seed + Intent Log<br/>(Save, Replay, Netcode)"]
    CoW["Sparse CoW Mutable World<br/>(Touched Sectors Only)"]
    Struct["Brick-Level Connectivity +<br/>Load-Bearing Stress Graph"]
    Phys["AVBD / Substepped TGS<br/>Rigid-Body Solver"]
    Intent --> CoW
    CoW --> Struct --> Phys
    CoW --> Log
  end

  subgraph GPU["WebGPU Compute &amp; Render Pipeline"]
    P1["Plane 1: Hot Topology Pool<br/>(64-bit Occupancy + Tight Bounds)"]
    P2["Plane 2: Cold Tiered AttrPool<br/>(RGB565 + PBR + CoW Blocks)"]
    P3["Plane 3: Ephemeral Derived Caches<br/>(Directional Mips, AADF/SDF, Hi-Z, SHaRC)"]
    Predict["1-Frame Subtractive Prediction<br/>+ Unacked-Intent Replay"]
    Vis["VisBuffer: Hi-Z + 8x8 Tile Binning<br/>(Static Cascades + Dynamic SBVs)"]
    GI["Sorted Secondary Rays<br/>SHaRC / Split Radiance Cascades + ReSTIR"]
    Shade["Deferred PBR + Micro-Detail<br/>+ Crisp Upscaling"]
    Intent --> Predict --> P1
    P1 --> P3
    P2 --> P3
    P1 --> Vis
    P3 --> Vis
    Vis --> GI --> Shade --> Present
    P2 --> Shade
  end

  Phys -- "Authoritative BrickDelta<br/>(acked_intent_id, alloc/clear/stamp, dynamic SBVs)" --> Predict
  Vis -. "Ray-Guided Missing-Brick Feedback" .-> Rust
```

### Plane 1 — Hot occupancy and topology (geometry)

* **Unit:** `4³` brick (64 voxels), matching our 64-way (`64³ -> 16³ -> 4³ -> 1³`) hierarchy so occupancy fits natively in two `u32` words (`occ_lo`, `occ_hi`) with zero 64-bit integer emulation on WebGPU.
* **Tight local bounds:** Every mid-node (`16³`) and brick (`4³`) retains compact content bounds (preserving the flat-roof and street-canyon skip wins proven in `engine/core/src/tree.rs`), preventing traversal regression when retiring legacy 64-tree words.
* **Zero attribute pollution:** Primary ray traversal, shadow rays, AO, and physics broadphase/contact queries touch *only* Plane 1 (`16 B/brick`). Color and material bytes never enter traversal caches.

### Plane 2 — Cold surface appearance (color and PBR)

* **Deferred-only access:** Read **once per visible pixel** in the shading pass from the Visibility Buffer—never during ray stepping.
* **32-bit `SurfaceAttr` record** (evolving `SurfaceAttr` in [brickmap.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/brickmap.rs)):
  * `RGB565` sRGB albedo (65,536 colors, eliminating the 256-color global palette bottleneck).
  * 4-bit physical material class (driving fracture toughness, audio material, fire/water rules, and procedural micro-detail shaders).
  * 4-bit **nonlinear roughness** (`sqrt(r)` quantization so smooth glass, wet asphalt, and clearcoat do not band).
  * 3-bit metallic, 3-bit HDR emissive, and semantic flags.
  * **Preserved gameplay & rendering semantics:** Explicit sideband or flag allocation retains `CHARGED` explosive chains, `FINE` sub-10 cm detail references, and coherent per-window night-lighting IDs (`248..255` storefronts and `242..247` sealed upper-story panes per `#1443` and `#1562`).
* **Tiered, O(1)-editable `AttrPool` with Copy-on-Write:**
  * `UNIFORM` (`0 B` extra, inline).
  * `PALETTE4` (`32 B`, 4 entries + 2-bit per-voxel indices).
  * `ENDPOINT` (`24–32 B`, BC1-style 2 `RGB565` endpoints + 2-bit interpolation weights + shared material—compressing weathered/scorched facades by 8–10x over `DIRECT` while keeping O(1) brick-local decoding, informed by Dolonius et al. 2019 and Molenaar & Eisemann 2023).
  * `PALETTE16` (`96 B`) and `DIRECT` (`256 B`, rare fallback).
  * Shared/deduplicated attribute blocks carry Copy-on-Write isolation so painting, charring, or rubble deposition never mutates unrelated bricks.
* **Procedural micro-detail:** World-locked triplanar micro-normals, mortar joints, stucco grain, asphalt aggregate, and bent-normal crevice AO (`#1560`) run in deferred shading so 10 cm voxels read with millimeter tactile detail.

### Plane 3 — Ephemeral derived caches

* Includes **multi-cascade directional filtered LOD mips**, **secondary-ray empty-space jump caches (AADF / brick SDF cascades)**, **previous-frame Hi-Z pyramids and 8x8 tile candidate lists**, and **sparse world-space radiance caches**.
* **Strict invariant:** Derived caches are **never persisted to disk**, **never transmitted over the network**, and **always incrementally rebuildable** from Planes 1 & 2. Stale caches may safely degrade performance briefly during heavy edits, but must never hide newly occupied solid geometry.

## Unified static and dynamic Sparse Brick Volumes

* **Static world:** A virtual, sparse, multi-cascade toroidal grid of `64³`-voxel chunks backed by immutable streamed packs (`BAY1`/`BAYC`/`BRK*`), with Copy-on-Write mutable bricks allocated only where edited.
* **Dynamic destructible volumes:** Detached building slabs, collapsing tower sections, rubble clusters, and player- or AI-created solid structures use the **exact same `4³` Sparse Brick Volume representation** referencing bricks inside the global GPU Brick Pool, paired with a rigid transform `(pos, rot, scale)`.
* **Collapse as a geometry transfer and re-stamp:**
  * Detaching a multi-hundred-thousand-voxel tower section transfers interior bricks from static to dynamic via O(1) reference reassignment and splits only the 1-brick-thick fracture seam's 64-bit masks—eliminating synchronous greedy-meshing stalls on collapse.
  * Falling sections immediately cast true raytraced shadows, appear in reflections and GI, retain full RGB565/PBR surfaces, and remain destructible mid-fall through the exact same compute carve kernel.
  * When slabs come to rest, settled bricks batch-stamp back into the static brick store (allocating new bricks where needed and running one dirty-cascade mip update), turning debris seamlessly back into driveable, walkable, re-destructible terrain.
* **Preserved product locks:** Player characters and NPCs remain pure skeletal meshes at every distance (`#1097`); hero and traffic cars remain shaded polygon meshes backed by their ~26 KiB 10 cm coarse structural voxel core (`#1141`, `#1612`); street-level shop displays remain real breakable voxels (`#1443`).
* **Systemic creation by talking:** Player and agent creations compile into the same Volume Stamp / CSG Intent stream—automatically inheriting lighting, shadows, structural support, physics collision, and incremental dirty-brick navigation tile updates.

## Hybrid multi-scale world and fixed-budget streaming

Following Arbore et al. (HPG/ISVC 2024), the engine uses a **hybrid multi-tier representation** across view distance rather than forcing one mutable format from 10 cm to 20 km:

| Band | Scale | Representation | Update on Destruction |
| --- | --- | --- | --- |
| **Near (`L0–L1`)** | `0–60 m` (`10–20 cm` cells) | Mutable `4³` Sparse Brick Volumes in fixed global GPU pool | Instant 1-frame GPU carve + authoritative `BrickDelta` reconciliation |
| **Mid (`L2–L5`)** | `60 m – 1.5 km` (`0.4–3.2 m` cells) | Read-mostly GPU-downsampled **directional filtered brick mips** | Incremental dirty-brick cascade propagation (`L0 -> L1 -> L2 -> L3`) in compute (`< 1 ms`) |
| **Far (`L6+` / Far Shell)** | `> 1.5 km` to horizon | Coarse skyline & terrain shell (`FAR1` evolution) | Updated lazily only when macro building silhouettes change |

### Directional filtered distant appearance

Simple isotropic averaging washes out window recesses, blends roofs into walls, and drops night-window glow into grey mud. Mid-range cascades (`L2–L5`) combine three GPU-updatable filters:

1. **6-face anisotropic color and opacity** (Crassin et al. 2009, 2011): separate directional summaries along `±X`, `±Y`, `±Z` so flat roofs never bleed onto vertical facades and recessed dark windows remain sharp from the street.
2. **SGGX / Toksvig normal-variance roughness broadening** (Heitz et al. 2015; Loubet & Neyret 2017): sub-voxel normal variance from cornices, mullions, and foliage broadens effective roughness at coarser cascades, killing distant specular shimmer.
3. **Preserved emissive energy and correlated recess contrast** (informed by Brito et al. 2023 and Zhou et al. 2024 ABSDF): emissive windows preserve total radiated energy instead of being diluted to zero by dark surround cells, keeping the night skyline vivid and temporally stable under camera motion.

### Fixed-budget ray-guided demand paging

To eliminate variable-slab fragmentation (`engine/page/world.ts`) and enforce iOS WebKit's hard memory ceiling (`< 1.3 GB` peak, `#1613`), the GPU pre-allocates **fixed-size paged pools** at boot sized strictly by the device's memory tier:

* `BrickTopoPool` (fixed 16 B slots, free-list / LRU managed).
* `AttrPool` (fixed-size page arena for 32 B / 96 B / 256 B CoW blocks).
* `CascadeIndirection` (toroidal clipmap tables across active cascades).
* **Ray-guided streaming feedback** (Crassin et al. 2009; Van Wingerden 2015; Herfst): traversal records missing visible bricks/chunks into a compact feedback buffer so workers prioritize visible streets and skip occluded interiors behind building walls.

## Execution model: zero-stall main thread, Rust authority, and GPU prediction

| Execution Unit | Authoritative Ownership | Strictly Forbidden |
| --- | --- | --- |
| **Main Thread** | Player/agent input capture, emitting compact **World Intents**, HUD/audio dispatch, WebGPU command submission | Synchronous world cell queries, per-edit sector bookkeeping, edit replay, mesh generation, structural scans |
| **Rust / Wasm Worker** | Authoritative **Copy-on-Write mutable sparse world** (touched regions only), brick-level structural connectivity + load-bearing stress, AVBD/TGS rigid-body physics, rules/AI/room materialization, persistence & multiplayer **Intent Log** | Full-sector regeneration by replaying edit history on every local change |
| **GPU (WebGPU Compute & Render)** | Paged brick/attribute pools, **1-frame subtractive edit prediction**, dirty cascade mip & acceleration cache updates, Hi-Z/tile culling, visibility-buffer raytracing, GI/ReSTIR, deferred PBR shading | Authoritative gameplay truth, physics constraint solving, network/save authority |

### Subtractive GPU prediction and unacked-intent reconciliation

Destruction must feel immediate on frame 0 (even during a multi-sector skyscraper collapse) without diverging from Rust physics or flickering under rapid overlapping blasts:

1. **Single deterministic blast specification:** One blast/carve rule owned by Rust (`engine/core`), ported to one sanctioned WGSL compute kernel held to **bit-exact cell-for-cell automated parity** across materials, sector seams, and overlapping blasts.
2. **Subtractive-only GPU prediction:** On intent dispatch `(intent_id, op)`, the GPU immediately clears affected bits in resident `BrickTopo` masks and propagates dirty flags up `L0 -> L1 -> L2` within the same frame. Limiting prediction to subtractive carving requires **no GPU brick allocator on the prediction path**.
3. **Unacked-intent replay reconciliation:** The GPU keeps a small ring buffer of unacknowledged intents (`id > acked_id`, typically 1–3 frames). When Rust's authoritative `BrickDelta` arrives—carrying `acked_intent_id`, newly allocated bricks (settled rubble, breached rooms), attribute mutations (scorch/paint), and detached volume handles—the GPU applies Rust's authoritative state and **immediately replays only the still-unacked intents (`id > acked_id`)** on top. This guarantees zero clobbering, zero pop-back flicker under rapid fire, and exact convergence.

### WebGPU baseline invariants

Every WebGPU pass in the target architecture obeys hard browser portability constraints (Chrome, Safari/iOS WebKit, Firefox):

* **Consolidated mega-buffers:** Pack metadata, indirection tables, topology, and attributes within baseline WebGPU's **8 storage buffers per shader stage** limit.
* **`atomic<u32>` only:** Zero reliance on 64-bit atomics, mesh shaders, bindless descriptor indexing, or hardware ray tracing in the WebGPU path.
* **Precision & zero-late-compile discipline:** Camera-relative `f64 -> f32` anchors (`rendering` skill Rule 3), unified infinite reversed-Z `depth32float`, `shader-f16` where supported for shading/GI math, and mandatory prewarm through the central pipeline registry (`#1610`).

## SOTA 2026 WebGPU rendering pipeline

```mermaid
flowchart LR
  Pre["Prev-Frame Hi-Z<br/>+ Frustum Cull"] --> Bin["8x8 Screen-Tile Binning<br/>(Static Chunks + Dynamic SBVs)"]
  Bin --> Vis["Pass 1: Visibility Buffer<br/>(4³ Bitmask HDDA, Zero Attr Reads)"]
  Vis --> Sort["Wavefront Direction-Binned<br/>Secondary Ray Sort"]
  Sort --> Cache["Sparse Radiance Cache<br/>(SHaRC / Split Radiance Cascades)"]
  Sort --> Res["LOD &amp; Disocclusion-Aware<br/>ReSTIR DI / GI"]
  Cache --> Shade["Pass 2: Tiled 8x8 Deferred PBR<br/>(1x AttrPool Read + Micro-Detail)"]
  Res --> Shade
  Vis --> Shade
  Shade --> Post["Crisp Temporal Upscaling (TSR/TAA)<br/>+ Bloom + GT7 Tonemap + RCAS"]
```

1. **Visibility Buffer + Hi-Z + 8x8 Screen-Tile Binning (*Aokana*, I3D 2025):** Previous-frame Hi-Z (building on [hiz-cull.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/hiz-cull.ts)) culls occluded chunks; visible coarse static chunks and dynamic moving brick-volume OBBs bin into 8x8 screen tiles so each pixel tests only the small candidate list in its tile (with conservative disocclusion fallback on fast turns and newly carved openings). Primary 4³ bitmask HDDA writes a compact Visibility Buffer `(volume_id, brick_id, local_voxel, face_normal, depth, motion_vector)` with **zero `AttrPool` fetches during traversal**.
2. **Wavefront / Direction-Binned Secondary Rays + Optional Empty-Space Cache:** Primary rays already gain large skips from Hi-Z, beam optimization (Laine & Karras 2010), roof skipping, and tile bounds; incoherent **secondary rays** (soft shadows, reflections, GI) do not. Secondary rays are sorted by spatial bin and direction in compute to preserve SIMD/subgroup coherence, and on `high`/`ultra` tiers accelerate empty-space jumps through an optional, incrementally rebuildable **6-axis AADF cache (*NAADF*, EG 2026)** or **cascade brick SDF (*AMD Brixelizer*, GDC 2024)** with safe fallback traversal whenever dirty.
3. **Sparse World-Space Radiance Caching + ReSTIR (2026 GI SOTA):** Replaces legacy voxel cone tracing (and avoids 32-frame temporal GI lag) with a **spatially hashed world-space radiance cache** (*NVIDIA SHaRC* + *Split Radiance Cascades*, Freeman et al. 2026) combined with **LOD- and disocclusion-aware ReSTIR DI/GI** (Wang et al. 2026; Hong et al. 2026). Blowing open a dark building facade immediately floods the interior with accurate multi-bounce daylight, headlights, and neon without light-leaking.
4. **Tiled 8x8 Deferred PBR & Crisp Resolution First (`#1597`, `#1598`):** Reads `AttrPool` once per pixel via specialized low-register material kernels, composites skeletal characters, polygon vehicles, and volumetrics, and resolves via high-floor temporal upscaling (`>= 0.80x` desktop, `~1.3–1.6M px` + RCAS on phones) and GT7 tonemapping.

## Structural collapse and destruction physics

Binary connected-component checks alone allow a 40-story concrete tower to hang sideways from a single surviving 10 cm voxel. The target physics pipeline in `engine/core` combines three layers:

1. **Brick-level 6-face connectivity summaries:** Each `4³` brick maintains a compact face-connectivity bitmask updated in bit-parallel instructions whenever its 64-bit occupancy changes. Graph connectivity runs across bricks (64x fewer nodes than 10 cm voxels), dropping to 10 cm voxel BFS only inside fractured seam bricks.
2. **Coarse load-bearing stress propagation:** Macro-column / brick-graph compressive, shear, and bending-moment load propagation triggers progressive buckling, tilting, shear cracking, and top-down pancaking once critical load paths fail—before the final voxel is severed.
3. **High-mass-ratio rigid-body solver (`AVBD` / Substepped TGS):** **Augmented Vertex Block Descent** (Giles, Diaz & Yuksel, SIGGRAPH 2025; building on [avbd-rubble.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/avbd-rubble.ts)) or **Substepped TGS** (Erin Catto) keeps heavy masonry stacks stable and lets massive collapsing slabs crush vehicles cleanly without solver jitter. Impact-driven recursive fracture respects strict per-tier active-body caps, routing tiny splinters into GPU particle shards (`#1568`).

## Scalable quality tiers (`min` to `ultra`) and SOTA performance targets

Every tier runs **the exact same `4³` binary brick format, authoritative Rust core, and 3-plane architecture**; quality scales cleanly by tuning pool budgets, cascade depths, secondary-ray caches, and GI/lighting passes—strictly preserving **Crisp Resolution First (`#1598`)** and **decoupling mobile memory tier from GPU shading tier (`#1573`)**.

### SOTA WebGPU performance targets

| Metric | Target (`min` iGPU / handheld) | Target (`med`–`high` laptop / desktop / flagship phone) | Target (`ultra` high-end desktop) |
| --- | --- | --- | --- |
| **Sustained frame pacing** | Locked `>= 30 fps` (`p95 <= 33.3 ms`) | Locked `60 fps` (`p95 <= 16.6 ms`, `p99 <= 16.6 ms` desktop / `<= 33.3 ms` phone) | `60–120 fps` (`p95 <= 16.6 ms` / `8.3 ms` @ 120 Hz) |
| **Visible blast latency** | `<= 1 frame` (GPU subtractive carve) | `<= 1 frame` | `<= 1 frame` |
| **Building-collapse frame stall** | `0` stalls `> 150 ms` across 10 consecutive blasts | `0` stalls `> 50 ms`; target `<= 33.3 ms` phone / `<= 16.6 ms` desktop | `0` stalls `> 25 ms`; target `<= 16.6 ms` |
| **Main-thread frame work** | `<= 4 ms` (zero synchronous world queries) | `<= 2.5 ms` | `<= 2.0 ms` |
| **High-speed streaming (150 mph)** | Zero invisible obstacle hits | `wholeAhead(L0) >= 40 m`, zero unready forward 30° cone | `wholeAhead(L0) >= 60 m`, zero unready forward cone |
| **Peak memory (iOS WebKit)** | `< 1.3 GB` total `phys_footprint` (`memoryTier: constrained`) | `< 1.3 GB` phone / bounded GPU pool on desktop | Bounded desktop VRAM pool (`<= 1.5 GB`) |

### Meaningful graphical scaling (`min` → `ultra`)

Aligned with `QualityTier` and `QUALITY_SPECS` in [perf-mode.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/perf-mode.ts):

| Subsystem | `min` (iGPU / base) | `med` (60 fps laptop / handheld) | `high` (desktop default) | `ultra` (high-end desktop) | Phone (decoupled `memoryTier: constrained`) |
| --- | --- | --- | --- | --- | --- |
| **Resolution floor (`#1598`)** | `480k px` cap, `>= 0.80x` | `1080p` cap, `>= 0.80x` + TSR/RCAS | Uncapped, `>= 0.80x` + TSR/RCAS | Uncapped, `>= 0.85x` + TSR/RCAS | `480k` min / `1.44M` med / `1.60M` high+, `>= 0.90–0.95x` + RCAS |
| **Paged GPU brick + attr pool** | `64–96 MiB`, compact `L0` radius | `128–192 MiB`, medium `L0–L1` | `256–384 MiB`, wide `L0–L1` | `512–1024 MiB`, extended `L0–L2` | Strictly capped `96–128 MiB` regardless of GPU tier |
| **Primary visibility** | VisBuffer + beam/roof skip, coarse march detail | `+` Hi-Z + 8x8 tile binning (static + dynamic SBVs) | Full 10 cm detail + Hi-Z/tile binning | Full 10 cm + fine detail + extended cascade radii | Hi-Z + 8x8 tile binning + `sparseVis` on all tiers |
| **Surface & micro-detail** | RGB565 + PBR, fast shade (no micro-bevel/triplanar) | Layered asphalt, standard hero/char PBR, upper-window parallax | Full triplanar micro-detail, brick-surface bent AO & weathering (`#1560`) | Full micro-detail + max anisotropic & detail fade distances | Scales with GPU tier (`basic` min → `standard` med/high); low-VRAM pools |
| **Distant filtered LOD (`L2–L5`)** | Area-averaged linear + top-bias mips | 6-face anisotropic color/opacity + emissive preservation | `+` SGGX normal-variance roughness broadening | Full 6-face + SGGX + correlated recess contrast across `L2–L5` | 6-face + emissive on `med+`; compact pool footprint |
| **Secondary ray acceleration** | Off (sun maps only, no GI/reflections) | Coarse split reflections + GTAO | Wavefront ray sorting + optional AADF / cascade-SDF secondary cache | Full sorted secondary rays + deeper AADF/SDF cascade | Optional lightweight reflection/shadow accel on flagship GPU only |
| **Global illumination & lights** | Sky SH + clustered direct (20 lights) | Sky SH + GTAO + 512 dyn shadows + clustered direct | **SHaRC / Split Radiance Cascades** + **ReSTIR-DI** + 1024 dyn shadows + froxel fog | High-cascade **SHaRC / Split Radiance Cascades** + **ReSTIR DI/GI** + 2048 dyn shadows + vol clouds + full V4 optics | GPU-probed GTAO (`med+`), 512 dyn shadows (`high+`); 3D GI/froxels off unless memory budget allows |
| **Destruction & collapse** | 1-frame GPU carve, lower active-slab cap, higher splinter-to-particle ratio | 1-frame GPU carve, brick-level connectivity + coarse stress, medium slab cap | Full brick-level stress + progressive buckling/pancaking + AVBD/TGS stacks | High active-slab & rubble budget, multi-stage secondary fracture | Same 1-frame GPU carve & brick stress; phone-capped active slab count |

## Migration roadmap from today's engine

Implementation sequences strictly by architectural dependency, gating every stage on real measurements:

1. **Phase 0 — Instrumentation & freeze attribution:** Fix flight-recorder stall-lap attribution and profile a real SF building rocket hit to isolate every current main-thread stall before modifying storage.
2. **Phase 1 — Global paged brick/attr pool & `BMD2` delta contract:** Replace per-sector variable slabs for near cascades with fixed-size GPU pools, brick allocation + attribute writes (supporting rubble/scorch/rooms), CoW `AttrPool` + `BC1`-like endpoint blocks, retained tight content AABBs, preserved gameplay flags, and `L0 -> L1 -> L2` cascade propagation.
3. **Phase 2 — Off-main-thread world authority:** Move world mutation and all per-edit reactions (`upperWindowMat`, lamp/far/rubble bookkeeping) off the main thread into the CoW mutable Rust worker; retire per-sector edit-history replay for live play.
4. **Phase 3 — Subtractive 1-frame GPU prediction & reconciliation:** Wire the single Rust↔WGSL parity-verified blast kernel with the unacked-intent replay ring and end-to-end cell-for-cell regression checks.
5. **Phase 4 — Unified Dynamic Sparse Brick Volumes & structural stress:** Upgrade detached collapse chunks from greedy-meshed `pieces.ts` to raytraced tile-binned dynamic SBVs (or keep a measured hybrid on `min`), add brick-level 6-face connectivity + coarse load-bearing stress propagation, and integrate AVBD/Substepped TGS + batched rubble re-stamping.
6. **Phase 5 — End-to-end rich `SurfaceAttr` & directional SGGX distant mips:** Preserve authored SF facade RGB565/PBR from `BAY1` through shading and roll out GPU-downsampled 6-face anisotropic + SGGX + emissive-preserving cascade mips.
7. **Phase 6 — SOTA 2026 GI & secondary-ray acceleration:** Integrate wavefront secondary-ray sorting, benchmark optional NAADF/Brixelizer acceleration specifically on secondary rays, and upgrade GI to SHaRC / Split Radiance Cascades + LOD/disocclusion-aware ReSTIR.

## Future expansion path: native desktop frontier application (out of scope)

<Warning>
**Explicitly out of scope for current WebGPU delivery.** No native shell, Vulkan/DX12/Metal backend, or desktop packaging work is scheduled while WebGPU remains the active platform. This path is documented solely so we avoid baking browser-only assumptions into `engine/core` and our GPU/format contracts, keeping a future native port straightforward once dedicated desktop GPU work resumes.
</Warning>

WebGPU imposes hard platform ceilings—no hardware ray tracing (`VK_KHR_ray_tracing` / DXR / Metal RT), no mesh shaders or GPU work graphs, no 64-bit GPU atomics, no universal bindless descriptor indexing, an 8-storage-buffer-per-stage baseline, and a 32-bit Wasm linear-memory ceiling (`<= 4 GiB`, much tighter on iOS WebKit). When expanding Voxelwright into a **native desktop application** to push past browser ceilings to unconstrained frontier graphics and performance, the same architecture unlocks five direct upgrades:

1. **Native GPU HAL (`Vulkan 1.3+` / `DX12` / `Metal 3+`):** Swap the WebGPU host backend behind the engine's RenderGraph / BufferPool / ComputePass interface while reusing the exact Rust `engine/core` crate, `.vxshader` compiler (`engine/shader/`), and binary `BRK*`/`BMD*` brick formats.
2. **Dedicated Hardware Ray Tracing (RT Cores):** Build native TLAS/BLAS structures over active coarse chunks and dynamic Sparse Brick Volumes, accelerating multi-bounce path tracing, crisp mirror reflections on clearcoat/glass, and large-scale dynamic building-collapse shadows with hardware ray queries.
3. **True Bindless & 64-Bit GPU Atomics:** Remove the 8-storage-buffer ceiling; unlock lock-free GPU brick allocators, optional **address-encoded occupancy** (*Modisett & Billeter, EG 2026*, cutting 13–18% geometry storage and skipping child fetches by 20–25% on dynamic scenes), and **GPU-native compressed DAG merging** (*Molenaar & Eisemann, PG 2024*) for city-scale sculpting and persistent mega-worlds.
4. **Mesh Shaders & GPU Work Graphs:** Move chunk culling, tile binning, indirect dispatch chains, and hybrid micro-geometry/distant-voxel rasterization completely onto autonomous GPU work graphs with near-zero CPU draw overhead.
5. **Native Multi-Threaded Rust Simulation & Frontier Visuals:** Run `engine/core` natively with full SIMD and multi-core thread pools (zero Wasm memory ceiling, zero structured-clone worker hops) for higher-resolution structural stress graphs, dense AVBD/TGS destruction stacks, NVMe DirectStorage streaming into multi-gigabyte VRAM pools, multi-bounce **ReSTIR PT** + deep **Split Radiance Cascades / SHaRC**, full **correlated ABSDF / virtual-mesh** distant filtering (*Brito et al. 2023*; *Zhou et al. 2024*), and native vendor upscalers/frame generation.

### Seams to protect now

* Keep `engine/core` 100% pure Rust with zero DOM, WebGPU, or browser-specific types.
* Keep world persistence, multiplayer sync, and brick delta schemas (`BRK*` / `BMD*` / Intent Log) platform-agnostic binary contracts.
* Author new visual and compute passes through the engine's RenderGraph and `.vxshader` compiler (`engine/shader/`) so WGSL/SPIR-V/MSL/DXIL backends can emit from one source.

## Research references

Every architectural decision above is grounded in primary graphics and physics literature:

| Paper / Source | Authors, Venue &amp; Year | Link | Role in Voxelwright |
| --- | --- | --- | --- |
| *Real-Time Ray Tracing and Editing of Large Voxel Scenes* | T. van Wingerden, Utrecht Univ. MSc Thesis (2015) | [hgpu.org/?p=14319](https://hgpu.org/?p=14319) | **Adopt** bounded GPU brick pool, occlusion streaming, dirty-brick async commits (retaining our `4³` bricks over `8³`). |
| *BrickMap* | S. Herfst, GitHub CUDA implementation | [github.com/stijnherfst/BrickMap](https://github.com/stijnherfst/BrickMap) | **Adopt** flat linear GPU pool indexing, demand residency, and multi-LOD brick pointers. |
| *A Voxel Renderer for Learning C/C++* | J. Bikker (2021) | [jacco.ompf2.com](https://jacco.ompf2.com/2021/02/01/a-voxel-renderer-for-learning-c-c/) | **Adopt** uniform-brick compression, fixed brick-pool allocator, and dirty-brick staging ring. |
| *Efficient Sparse Voxel Octrees* | S. Laine &amp; T. Karras, ACM I3D (2010) / IEEE TVCG (2011) | [research.nvidia.com](https://research.nvidia.com/publication/2010-02_efficient-sparse-voxel-octrees) | **Adopted** beam optimization (already in Voxelwright); explains why primary-ray gains from extra empty-space structures are bounded. |
| *GigaVoxels: Ray-Guided Streaming for Efficient and Detailed Voxel Rendering* | C. Crassin, F. Neyret, S. Lefebvre &amp; E. Eisemann, ACM I3D (2009) / PG (2011) | [hal.science](https://hal.science/inria-00345291) | **Adopt** ray-guided LRU brick paging and 6-face anisotropic directional mipmapping. |
| *VDB / NanoVDB* &amp; *Dynamic GPU-Native NanoVDB* | K. Museth, SIGGRAPH (2013, 2021); Sifakis, Museth et al. (2024–2025) | [aswf.io / OpenVDB](https://www.openvdb.org/) | **Adopt** wide-branching bitmask HDDA, linearized active-brick lists, and bit-parallel GPU topology propagation. |
| *GVDB: Raytracing Sparse Voxel Database Structures on the GPU* | R. Hoetzlein, Eurographics (2016) | [github.com/NVIDIA/gvdb-voxels](https://github.com/NVIDIA/gvdb-voxels) | **Adopt** fixed-size indexed GPU brick-pool management and dynamic sparse topology updates. |
| *GPU-Based Clay Simulation and Ray-Tracing Tech* | S. Aaltonen, GDC (2018) | [gdcvault.com](https://www.gdcvault.com/play/1025316/GPU-Based-Clay-Simulation-and) | **Adopt** fragmentation-free fixed-size GPU brick-pool free-list allocators and live compute brick updates. |
| *Voxagon Technical Blog (Sparse Voxel Objects &amp; Destruction)* | D. Gustafsson (2020–2025) | [voxagon.se](https://www.voxagon.se/) | **Adopt** unified per-object sparse voxel volumes, bitmask chunks, inherited palettes, and coarse-to-fine island splitting. |
| *The SGGX Microflake Distribution* &amp; *Hybrid Mesh-Volume LoDs* | E. Heitz et al., SIGGRAPH (2015); G. Loubet &amp; F. Neyret, EGSR (2017) | [research.nvidia.com](https://research.nvidia.com/publication/2015-08_sggx-microflake-distribution) | **Adapt** normal-variance roughness broadening into `L2–L5` directional brick mips to prevent distant shimmer. |
| *Compressing Color Data for Voxelized Surface Geometry* | D. Dolonius, E. Sintorn, V. Kämpe &amp; U. Assarsson, I3D (2017) / IEEE TVCG (2019) | [doi:10.1109/TVCG.2017.2741480](https://doi.org/10.1109/TVCG.2017.2741480) | **Adapt** endpoint-interpolated (`BC1`-like) block attribute encoding for noisy/weathered bricks. |
| *Interactively Modifying Compressed Sparse Voxel Representations (HashDAG)* | V. Careil, M. Billeter &amp; E. Eisemann, CGF / Eurographics (2020) | [doi:10.1111/cgf.13933](https://doi.org/10.1111/cgf.13933) | **Reference** for compressed-domain editing tradeoffs; fixed brick pools preferred over DAGs for high-frequency WebGPU physics. |
| *Editing Compressed High-Resolution Voxel Scenes with Attributes* | M. L. Molenaar &amp; E. Eisemann, CGF / Eurographics (2023) | [graphics.tudelft.nl PDF](https://graphics.tudelft.nl/Publications-new/2023/ME23/Editing%20Compressed%20High-Resolution%20Voxel%20Scenes%20with%20Attributes.pdf) | **Adopt** localized O(1) editable attribute block compression with independent channel encoding. |
| *Voxel-based Representations for Improved Filtered Appearance* | C. J. S. Brito, P. Poulin &amp; V. Teichrieb, HPG (2023) | [cjsb.github.io/hpg2023](https://cjsb.github.io/hpg2023/voxel-filtered-appearance.html) | **Reference / Native Frontier** benchmark for correlated directional opacity and virtual-mesh filtering; WebGPU uses cheaper GPU-recomputable 6-face + SGGX mips first. |
| *Editing Compact Voxel Representations on the GPU* | M. L. Molenaar &amp; E. Eisemann, Pacific Graphics (2024) | [publications.graphics.tudelft.nl/papers/13](https://publications.graphics.tudelft.nl/papers/13) | **Borrow pattern / Native Frontier** parallel workgroup brick updates &amp; CoW; defer dynamic GPU hash-table DAGs to native 64-bit atomics. |
| *Hybrid Voxel Formats for Efficient Ray Tracing* | R. Arbore et al., HPG / ISVC (2024) | [arxiv.org/abs/2410.14128](https://arxiv.org/abs/2410.14128) | **Adopt** hybrid multi-tier format selection across clipmap bands (`L0–L1` mutable, `L2–L5` filtered, far shell). |
| *Efficient Scene Appearance Aggregation for Level-of-Detail Rendering (ABSDF)* | Y. Zhou, T. Huang, R. Ramamoorthi, P. Sen &amp; L.-Q. Yan (2024) | [arxiv.org/abs/2409.03761](https://arxiv.org/abs/2409.03761) | **Inform / Native Frontier** correlated geometry-material aggregation for far-field architectural LODs. |
| *Global Illumination with AMD FidelityFX Brixelizer* | AMD GPUOpen, GDC (2024) | [gpuopen.com PDF](https://gpuopen.com/gdc-presentations/2024/GDC2024_GI_with_AMD_FidelityFX_Brixelizer.pdf) | **Adopt** multi-cascade toroidal brick pool invalidation and dynamic + static SDF/brick cache updates. |
| *NVIDIA SHaRC (Spatially Hashed Radiance Cache)* | NVIDIA RTXGI (2024–2025) | [github.com/NVIDIA-RTX/SHARC](https://github.com/NVIDIA-RTX/SHARC) | **Adopt** non-neural world-space spatial hash radiance caching for leak-free dynamic indirect lighting. |
| *Augmented Vertex Block Descent (AVBD)* | C. Giles, E. Diaz &amp; C. Yuksel, ACM TOG / SIGGRAPH (2025) | [graphics.cs.utah.edu](https://graphics.cs.utah.edu/) | **Adopt** high-mass-ratio rigid-body and stacked-masonry collapse solving (paired with Substepped TGS). |
| *Aokana: A GPU-Driven Voxel Rendering Framework for Open World Games* | Y. Fang, Q. Wang &amp; W. Wang, ACM I3D / PACMCGIT (May 2025) | [arxiv.org/abs/2505.02017](https://arxiv.org/abs/2505.02017) | **Adopt** previous-frame Hi-Z chunk occlusion culling and 8x8 screen-tile candidate binning for static chunks and dynamic brick volumes. |
| *NAADF: Globally Illuminated Voxel Worlds Accelerated with Nested Axis-Aligned Distance Fields* | M. Ott, J. Macho, A. Ulschmid, M. Wimmer &amp; S. Ohrhallinger, CGF / Eurographics (May 2026) | [tuwien.ac.at PDF](https://www.cg.tuwien.ac.at/research/publications/2026/ulschmid-2026-naadf/ulschmid-2026-naadf-paper.pdf) · [GitHub](https://github.com/cg-tuwien/NAADF) | **Adapt selectively** optional 6-axis AADF cache for secondary rays (`high`/`ultra`) and non-aligned dynamic overlays; skip 32-frame TAA history. |
| *Encoding Occupancy in Memory Location for Efficient and Compact High-Resolution Voxel Structures* | J. Modisett &amp; M. Billeter, CGF / Eurographics (2026) | [Eurographics / CGF 2026](https://diglib.eg.org/) | **Native Frontier** pointer-encoded occupancy optimization once bindless/native allocators replace fixed WebGPU pools. |
| *Split Radiance Cascades: Real-Time Global Illumination via Sparse Radiance Probes* | R. Freeman, A. Sannikov &amp; J. Pitt-Francis (2026) | [arxiv.org/abs/2607.20384](https://arxiv.org/abs/2607.20384) | **Adopt** sparse world-space 3D radiance cascades with ray splitting for low-noise, low-lag dynamic diffuse GI. |
| *Real-Time Level-of-Detail Rendering with ReSTIR* &amp; *Multi-Layer Reservoir Splatting for Temporal Reuse under Disocclusion* | Y.-C. Wang et al. &amp; P. Hong et al., SIGGRAPH (2026) | [research.nvidia.com](https://research.nvidia.com/) | **Adopt** LOD-consistent and disocclusion-resilient ReSTIR DI/GI reuse across clipmap cascades and newly carved openings. |

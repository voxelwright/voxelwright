---
title: Target engine architecture
description: "Voxelwright's 2026 WebGPU SOTA target engine architecture: unified 4³ Sparse Brick Volumes, 3-plane decoupling, GPU destruction with Rust reconciliation, scalable min-to-ultra tiers, research references, and the native frontier expansion path."
---

This page defines Voxelwright's **post-v1 target engine architecture** (`#1759`, adopted December 14, 2026). It sets the engineering north star for evolving today's [engine](/engine) and [cell storage](/cells) into a **2026 state-of-the-art WebGPU** open-world destructible voxel engine—delivering smooth frame pacing, responsive building-collapse destruction, rich PBR surfaces, and modern global illumination across meaningful `min` to `ultra` settings—while preserving clean seams for a future **out-of-scope native desktop application** that pushes past browser ceilings to frontier graphics and performance.

<Note>
San Francisco now defaults to the Phases 1–5 paged Sparse Brick Volume architecture (`#1794`, see [paged pools, mutable worker and measurements](/cells#paged-sf-bricks)). On local dev overlays, `?brickmap=legacy` selects the previous 16-bit `Kind` 64-tree renderer for side-by-side comparison and `?brickmap=live` selects the earlier 10 cm leaf trial. Phase 6 (`#1768`) remains opt-in behind comparison gates.
</Note>

## Core thesis: one primitive, three decoupled planes

Rather than maintaining separate pipelines for static voxel terrain, sub-voxel detail, greedy-meshed falling debris, and distant meshes, the target engine standardizes volumetric world geometry on **one universal spatial primitive—a `4³` Sparse Brick Volume (SBV)** inside a **single fixed-budget paged GPU Brick Pool**—split into **three decoupled data planes**:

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
    Phys["Authoritative AVBD / TGS<br/>Rigid-Body Solver"]
    Intent --> CoW
    CoW --> Struct --> Phys
    CoW --> Log
  end

  subgraph GPU["WebGPU Compute &amp; Render Pipeline"]
    P1["Plane 1: Hot Topology + Meta<br/>(64-bit Occ, Bounds, Traversal Flags)"]
    P2["Plane 2: Cold Tiered AttrPool + Sideband<br/>(RGB565 + PBR + Material Class + CoW)"]
    P3["Plane 3: Ephemeral Derived Caches<br/>(Directional Mips, AADF/SDF, Hi-Z, Radiance)"]
    Predict["Subtractive Prediction (Resident L0)<br/>+ Confirmed Overlay &amp; Replay Ring"]
    Vis["VisBuffer: Hi-Z + 8x8 Tile Binning<br/>(Static Cascades + Dynamic SBVs)"]
    GI["Sorted Secondary Rays<br/>Candidate GI (SHaRC / SRC + ReSTIR)"]
    Shade["Deferred PBR + Micro-Detail<br/>+ Crisp Upscaling"]
    Intent --> Predict --> P1
    P2 -. "4-bit Material Class" .-> Predict
    P1 --> P3
    P2 --> P3
    P1 --> Vis
    P3 --> Vis
    Vis --> GI --> Shade --> Present
    P2 --> Shade
  end

  Phys -- "Authoritative BrickDelta<br/>(acked_intent_id, absolute masks, alloc/stamp, SBVs)" --> Predict
  Vis -. "Ray-Guided Missing-Brick Feedback" .-> Rust
```

### Plane 1 — Hot occupancy, bounds, and traversal classification

* **Unit:** `4³` brick (64 voxels), matching our 64-way (`64³ -> 16³ -> 4³ -> 1³`) hierarchy so occupancy fits natively in two `u32` words (`occ_lo`, `occ_hi`) with zero 64-bit integer emulation on WebGPU.
* **Explicit topology memory budget:** Today's 16 B `BrickTopo` ([brickmap.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/brickmap.rs)) already fills all 16 bytes (`occ_lo`, `occ_hi`, `attr_ref`, `mip_attr`). In the target layout, tight local content bounds (preserving the flat-roof and street-canyon skip wins of `engine/core/src/tree.rs`), 6-bit brick face-connectivity summaries (CPU/structural), and compact traversal flags (`has_translucent`, `has_fine`) live in a **dedicated 4 B parallel SoA hot word (`brickMeta`, bringing hot topology to `20 B/brick`)** or an explicitly sized `24 B` topology record counted in the pool budget.
* **Traversal classification contract:** Opaque bricks (`has_translucent == 0 && has_fine == 0`) never read `AttrPool` during primary or shadow traversal. Only bricks flagged `has_translucent` (see-through glass panes, matching `engine/page/march-trace/vis.ts`) or `has_fine` (sub-10 cm refinement, matching `engine/page/march-trace/common.ts`) perform targeted lookups during traversal, keeping the opaque fast path completely free of color/PBR bandwidth.

### Plane 2 — Cold surface appearance, material class, and sparse sideband

* **Deferred shading access:** Full color and PBR unpacking runs **once per visible pixel** in the deferred shade pass from the Visibility Buffer. The GPU subtractive carve compute kernel resolves **each voxel's 4-bit material class** through the brick's `AttrPool` tier (`UNIFORM` inline, `PALETTE4`, `PALETTE16`, `DIRECT`, with `ENDPOINT` restricted to bricks sharing one physical material class) so mixed-material bricks evaluate exact per-voxel blast toughness matching Rust.
* **Target 32-bit `SurfaceAttr` record** (evolving `SurfaceAttr` in [brickmap.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/brickmap.rs)):
  * `RGB565` sRGB albedo (65,536 colors, escaping the 256-color global palette).
  * 4-bit physical material class (driving fracture toughness, audio material, fire/water rules, and procedural micro-detail shaders).
  * 4-bit **nonlinear roughness** (`sqrt(r)` quantization—a **target encoding migration** from today's linear roughness in `brickmap.rs`, requiring a codec version bump so smooth glass, wet asphalt, and clearcoat avoid banding).
  * 3-bit metallic, 3-bit HDR emissive, and 2 hot flags (`rubble`, `translucent`).
* **Explicit sparse sideband for extended metadata:** Because all 32 bits of `SurfaceAttr` are already occupied—and `FINE` sub-10 cm references require a table index rather than a 1-bit flag—`CHARGED` explosive bits, `FINE` sub-cell table indices, and coherent per-window lighting IDs (`248..255` storefronts and `242..247` sealed upper-story panes per `#1443` and `#1562`) live in a **sparse brick-level sideband pool** allocated only for bricks that contain those features (`0 B` overhead for ordinary opaque masonry/terrain bricks, budgeted explicitly inside the GPU pool).
* **Tiered `AttrPool` with Copy-on-Write:**
  * `UNIFORM` (`0 B` extra, inline), `PALETTE4` (`32 B`), `ENDPOINT` (`24–32 B`, BC1-style 2 `RGB565` endpoints + 2-bit interpolation weights for single-material weathered/scorched facades, adapted from Dolonius et al. 2019; mixed-material bricks encode as `PALETTE4`, `PALETTE16`, or `DIRECT` so per-voxel material class stays exact), `PALETTE16` (`96 B`), and `DIRECT` (`256 B`, rare fallback).
  * Per-brick O(1) independent block re-encoding is a Voxelwright design choice built on fixed `4³` bricks (inspired by the chunk-bounded `O(N)` localized attribute compression of Molenaar & Eisemann 2023). Shared/deduplicated attribute blocks enforce Copy-on-Write isolation so painting, charring, or rubble deposition never mutates unrelated bricks.
* **Procedural micro-detail:** World-locked triplanar micro-normals, mortar joints, stucco grain, asphalt aggregate, and bent-normal crevice AO (`#1560`) run in deferred shading so 10 cm voxels read with millimeter tactile detail.

### Plane 3 — Ephemeral derived caches

* Includes **multi-cascade directional filtered LOD mips**, **optional secondary-ray empty-space jump caches (AADF / cascade brick SDF)**, **previous-frame Hi-Z pyramids and 8x8 tile candidate lists**, and **candidate world-space radiance caches**.
* **Strict invariant:** Derived caches are **never persisted to disk**, **never transmitted over the network**, and **always incrementally rebuildable** from Planes 1 & 2. Stale caches may briefly degrade traversal speed or lighting accuracy during heavy edits, but must never hide newly occupied solid geometry.

## Unified static and dynamic Sparse Brick Volumes

* **Static world:** A virtual, sparse, multi-cascade toroidal grid of `64³`-voxel chunks backed by immutable streamed packs (`BAY1`/`BAYC`/`BRK*`), with Copy-on-Write mutable bricks allocated only where edited.
* **Dynamic destructible volumes:** Detached building slabs, collapsing tower sections, rubble clusters, and player- or AI-created solid structures use the **exact same `4³` Sparse Brick Volume representation** referencing bricks inside the global GPU Brick Pool, paired with a rigid transform `(pos, rot, scale)`.
* **Collapse as a geometry transfer and re-stamp:**
  * Detaching a tower section transfers interior brick references at **`O(1)` per brick (`O(N)` for an arbitrary `N`-brick island**, reducible to `O(1)` per chunk only when a full `64³` chunk or shared region handle transfers intact) and splits only the 1-brick-thick fracture seam's 64-bit masks—avoiding synchronous greedy-meshing of `64 × N` voxels on detach.
  * Falling sections cast true raytraced shadows, appear in reflections and GI, retain full RGB565/PBR surfaces, and remain destructible mid-fall through the exact same compute carve kernel.
  * When slabs come to rest, settled bricks batch-stamp back into the static brick store (allocating new bricks where needed and running one dirty-cascade mip update), turning debris seamlessly back into driveable, walkable, re-destructible terrain.
* **Preserved product locks:** Player characters and NPCs remain pure skeletal meshes at every distance (`#1097`); hero and traffic cars remain shaded polygon meshes backed by their ~26 KiB 10 cm coarse structural voxel core (`#1141`, `#1612`); street-level shop displays remain real breakable voxels (`#1443`).
* **Systemic creation by talking:** Player and agent creations compile into the same Volume Stamp / CSG Intent stream—automatically inheriting lighting, shadows, structural support, physics collision, and incremental dirty-brick navigation updates.

## Hybrid multi-scale world and fixed-budget streaming

Adapted from the level-wise hybrid representation principle of Arbore et al. (ISVC 2024), Voxelwright assigns distinct formats across distance bands rather than forcing one mutable format from 10 cm to 20 km:

| Band | Scale | Representation | Live Destruction &amp; Invalidation Contract |
| --- | --- | --- | --- |
| **Near (`L0–L1`)** | `0–60 m` (`10–20 cm` cells) | Mutable `4³` Sparse Brick Volumes in fixed global GPU pool | `L0` resident bricks carve in `<= 1 frame`; `L0 -> L1` downsamples in the same frame |
| **Mid-Near (`L2–L3`)** | `60–350 m` (`0.4–0.8 m` cells) | Read-mostly GPU-downsampled **directional filtered brick mips** | `L1 -> L2` downsamples immediately; `L2 -> L3` propagates asynchronously in budgeted compute slices (retiring independent coarse Rust blast replay for `L1–L3`) |
| **Mid-Far (`L4–L5`)** | `350 m – 1.5 km` (`1.6–3.2 m` cells) | Directional filtered brick mips | Lazy dirty-chunk invalidation and batched rebuild triggered when macro structural collapses alter `L3` occupancy |
| **Far (`L6+` / Far Shell)** | `> 1.5 km` to horizon | Coarse skyline &amp; terrain shell (`FAR1` evolution) | Rebuilt lazily only when whole-building skyline silhouettes change |

### Directional filtered distant appearance

Simple isotropic averaging washes out window recesses, blends roofs into walls, and dims night windows to grey mud. Mid-range cascades (`L2–L5`) combine three GPU-updatable filters:

1. **6-face anisotropic color and opacity** (Crassin et al., PG/CGF 2011): separate directional summaries along `±X`, `±Y`, `±Z` so flat roofs never bleed onto vertical facades and recessed dark windows remain sharp from the street.
2. **SGGX / Toksvig normal-variance roughness broadening** (Heitz et al., SIGGRAPH 2015; Loubet & Neyret, Eurographics 2017): sub-voxel normal variance from cornices, mullions, and foliage broadens effective roughness at coarser cascades, killing distant specular shimmer.
3. **Preserved emissive energy and correlated recess contrast** (informed by Brito et al. 2023 and Zhou et al. 2024 ABSDF): emissive windows preserve total radiated energy instead of diluting to zero against dark surround cells, keeping the night skyline vivid and temporally stable under camera motion.

### Fixed-budget ray-guided demand paging and WebGPU binding limits

To eliminate variable-slab fragmentation (`engine/page/world.ts`) and keep mobile memory comfortably inside **iOS WebKit's `2048 MiB` OS `WebContent` jetsam limit** (targeting **`< 1.3 GB` / `~1240 MiB`** operating footprint, compared with current `engine/test/webkit-footprint.mjs` guards of `1331 MiB` boot / `1640 MiB` play), the GPU pre-allocates **fixed-size paged pools** at boot sized strictly by memory tier:

* `BrickTopoPool` + `BrickMetaPool` (fixed slots, free-list / LRU managed).
* `AttrPool` + sparse `SidebandPool` (fixed-size page arena for 32 B / 96 B / 256 B CoW blocks).
* `CascadeIndirection` (toroidal clipmap tables across active cascades).
* **WebGPU buffer-binding negotiation:** Baseline WebGPU caps `maxStorageBufferBindingSize` at **`128 MiB`**, `maxBufferSize` at **`256 MiB`**, and `maxStorageBuffersPerShaderStage` at **`8`**. Larger desktop/ultra pools (`256–1024 MiB`) negotiate higher adapter limits at device open (extending `games/voxels-world/places/sf/main/boot.ts`) and partition into paged sub-buffer windows—or clamp resident pool size cleanly—whenever an adapter stays at the `128 MiB` baseline, preserving explicit binding headroom for lighting, UI, and post-processing passes.
* **Ray-guided streaming feedback** (Crassin et al., I3D 2009; Van Wingerden 2015; Herfst): traversal records missing visible bricks/chunks into a compact feedback buffer so workers prioritize visible streets and skip occluded interiors behind intact walls.

## Execution model: zero main-thread world stalls, Rust authority, and GPU prediction

| Execution Unit | Authoritative Ownership | Strictly Forbidden |
| --- | --- | --- |
| **Main Thread** | Player/agent input capture, emitting compact **World Intents**, HUD/audio dispatch, WebGPU command submission, existing `drawAhead` pose extrapolation (`mover.ts` already runs vehicle/character stepping off-thread) | Synchronous world cell queries, per-edit sector bookkeeping, edit replay, mesh generation, structural scans |
| **Rust / Wasm Worker** | Authoritative **Copy-on-Write mutable sparse world** (touched regions only), **one tier-invariant structural connectivity + stress + rigid-body physics policy**, rules/AI/room materialization, persistence &amp; multiplayer **Intent Log** | Full-sector regeneration by replaying edit history on every local change; diverging authoritative simulation by graphics tier |
| **GPU (WebGPU Compute &amp; Render)** | Paged brick/attribute pools, **1-frame subtractive edit prediction on resident `L0` bricks**, confirmed-brick snapshot overlay, dirty cascade mip &amp; acceleration updates, Hi-Z/tile culling, visibility-buffer raytracing, GI/ReSTIR, deferred PBR | Authoritative gameplay truth, authoritative physics constraint solving, network/save authority |

### Subtractive GPU prediction, reconciliation, residency, and rejection protocol

Destruction must appear immediately on resident geometry without corrupting confirmed state, breaking on non-resident floors, or desyncing multiplayer:

1. **Single deterministic blast specification in brick-relative `i32`:** One blast/carve rule owned by Rust (`engine/core`), reformulated from today's `i64` `saturating_mul` (`engine/core/src/scratch.rs`) into deterministic brick-relative `i32` arithmetic so the single sanctioned WGSL compute port resolves **each voxel's 4-bit material class** through the brick's `AttrPool` tier (handling mixed-material bricks identically to Rust) and passes **bit-exact cell-for-cell automated parity** across mixed materials, sector seams, and overlapping blasts.
2. **Scoped 1-frame subtractive prediction:** On intent dispatch `(intent_id, op)`, the GPU carves bits **only in currently resident `L0` bricks** and propagates dirty masks through `L0 -> L1 -> L2` in the same frame—requiring no GPU brick allocator on the prediction path.
3. **Confirmed-baseline preservation &amp; rejection recovery:** Before modifying any brick speculatively, the GPU snapshots its **confirmed occupancy mask** into a small bounded **predicted-brick overlay table** (and pins those bricks against LRU eviction while unacked). Furthermore, Rust's authoritative `BrickDelta` emits **absolute post-intent masks** for every brick touched by any accepted, clamped, or rejected intent. If Rust rejects or clamps an intent, applying the confirmed baseline + authoritative delta cleanly restores every untouched voxel—preventing permanent erasure.
4. **Monotonic ordering, stale-version rejection &amp; intent-count bounded replay ring:** Every authoritative `BrickDelta` carries a strictly monotonic `world_rev` and a monotonically non-decreasing `acked_intent_id`, while each resident GPU brick/chunk records its `confirmed_rev` (and the client tracks `last_acked_intent_id`). Any late or out-of-order delta with `world_rev <= confirmed_rev` or `acked_intent_id < last_acked_intent_id` is **rejected as stale** and never overwrites newer confirmed state; a sequence gap triggers an authoritative resync rather than partial application. Valid deltas advance `confirmed_rev` in order, commit Rust's authoritative state to the confirmed baseline, and replay only still-unacked intents (`id > acked_intent_id`) from a ring bounded by **pending intent count** (e.g., `16–32` intents, not a fixed 1–3 frame assumption, because structural collapse analysis can span multiple frames). If the ring overflows or a resync is pending, speculative prediction pauses for affected chunks until the authoritative snapshot commits.
5. **Non-resident interiors, distant upper floors, pool exhaustion &amp; detach rebase:**
   * **Unloaded interiors &amp; upper floors beyond `L0`:** Because ray-guided paging skips occluded interiors and `L0` covers `0–60 m`, breaching a facade or detaching an upper floor may expose non-resident bricks. Those bricks enqueue high-priority streaming/allocation requests and display via their coarse cascade or dark interior fallback until resident—never claiming 1-frame fine-brick fidelity for unloaded geometry.
   * **Pool exhaustion (e.g., phone `96–112 MiB` ceiling):** LRU eviction reclaims unseen cold bricks first (never bricks pinned by unacked intents). If collapse + rubble still saturates the pool, new dynamic slabs demote to coarse visual proxies or deferred allocation while preserving confirmed static solidity (never hiding newly occupied geometry).
   * **Static-to-dynamic detach rebase:** If an unacked static intent targets a brick that Rust concurrently detached into a new Dynamic SBV, reconciliation drops the stale static prediction once the detach ack arrives (or rebases the intent into the target Dynamic SBV's local coordinates in intent order).
6. **Bounded visual-vs-collision window:** Between 1-frame GPU visual carving and Rust's authoritative ack, physics continues colliding against pre-carve solid cells. Target authoritative local-blast ack latency is `<= 50 ms` (p95), and the `invisibleHit` detector (`games/voxels-world/places/sf/main/physics-bridge.ts`) must be extended to detect collisions against predicted-carved openings inside already-uploaded sectors.

### WebGPU baseline invariants

Every WebGPU pass obeys browser portability constraints across Chrome, Safari/iOS WebKit, and Firefox:

* **Consolidated mega-buffers:** Stay within baseline WebGPU's **8 storage buffers per shader stage** limit and negotiate adapter `maxStorageBufferBindingSize` / `maxBufferSize` cleanly above the `128 MiB` / `256 MiB` baselines.
* **`atomic<u32>` only:** Zero reliance on 64-bit atomics, mesh shaders, bindless descriptor indexing, or hardware ray tracing in the WebGPU path.
* **Precision &amp; zero-late-compile discipline:** Camera-relative `f64 -> f32` anchors (`rendering` skill Rule 3), unified infinite reversed-Z `depth32float`, `shader-f16` where supported for shading/GI math, and mandatory prewarm through the central pipeline registry (`#1610`).

## SOTA 2026 WebGPU rendering pipeline

```mermaid
flowchart LR
  Pre["Prev-Frame Hi-Z<br/>+ Frustum Cull"] --> Bin["8x8 Screen-Tile Binning<br/>(Static Chunks + Dynamic SBVs)"]
  Bin --> Vis["Pass 1: Visibility Buffer<br/>(4³ Bitmask HDDA, 2-Pass Disocclusion)"]
  Vis --> Sort["Wavefront Direction-Binned<br/>Secondary Ray Sort"]
  Sort --> Cache["Candidate Radiance Cache<br/>(32-bit SHaRC / Split Radiance Cascades)"]
  Sort --> Res["Candidate ReSTIR DI / GI<br/>(LOD &amp; Disocclusion Aware)"]
  Cache --> Shade["Pass 2: Tiled 8x8 Deferred PBR<br/>(1x AttrPool Read + Micro-Detail)"]
  Res --> Shade
  Vis --> Shade
  Shade --> Post["Crisp Temporal Upscaling (TSR/TAA)<br/>+ Bloom + GT7 Tonemap + RCAS"]
```

1. **Visibility Buffer + 2-Pass Hi-Z + 8x8 Screen-Tile Binning:** Adapting the static pipeline of *Aokana* (Fang, Wang & Wang, ACM I3D 2025) to editable moving volumes, previous-frame Hi-Z (building on [hiz-cull.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/hiz-cull.ts)) culls occluded chunks, a second current-frame Hi-Z pass recovers disoccluded geometry on fast turns and newly carved openings, and visible static chunks plus dynamic brick-volume OBBs bin into 8x8 screen tiles. Primary 4³ bitmask HDDA writes a compact Visibility Buffer `(volume_id, brick_id, local_voxel, face_normal, depth, motion_vector)`, fetching `AttrPool` only on bricks flagged `has_translucent` or `has_fine`.
2. **Wavefront / Direction-Binned Secondary Rays + Optional Empty-Space Cache:** Primary rays already benefit from Hi-Z, beam optimization (Laine & Karras 2010), roof skipping, and tight content bounds; incoherent **secondary rays** (soft shadows, reflections, GI) do not. Secondary rays are sorted by spatial bin and direction in compute to preserve SIMD/subgroup coherence, and on `high`/`ultra` tiers accelerate empty-space jumps through an optional, incrementally rebuildable **6-axis AADF cache (*NAADF*, Ulschmid et al., Eurographics 2026)** or **cascade brick SDF (*AMD Brixelizer*, GDC 2024)**, falling back cleanly to normal brick traversal whenever invalidated.
3. **Candidate 2026 GI Pipeline (Measured Convergence &amp; Fallback):** Rather than promising leak-free instant multi-bounce GI, Phase 6 benchmarks **candidate 2026 techniques** against measurable convergence-time and light-leakage budgets:
   * **Sparse World-Space Radiance Caching:** *NVIDIA SHaRC* (adapted from native 64-bit hash keys to a **32-bit WebGPU hash-key scheme** and accounting for its documented temporal lag) and *Split Radiance Cascades* (Freeman, Sannikov & Pitt-Francis 2026, explicitly mitigating the light leakage and interpolation bias reported in §8.1).
   * **ReSTIR DI/GI:** *Real-Time Level-of-Detail Rendering with ReSTIR* (Wang et al., SIGGRAPH 2026, requiring consistent LOD surface parameterization) and *Multi-Layer Reservoir Splatting* (Hong et al., SIGGRAPH 2026, noting that never-previously-visible interiors have no prior history to splat).
   * **Newly-exposed-interior fallback:** When a blast breaches an occluded room with cold radiance history, direct sun/sky probe lighting and clustered local lights illuminate the breach immediately while the sparse radiance cache converges over a bounded window (e.g., `<= 250 ms` to 90% steady-state irradiance, verified by automated interior-breach leakage/convergence tests).
4. **Tiled 8x8 Deferred PBR &amp; Crisp Resolution First (`#1597`, `#1598`):** Reads `AttrPool` once per pixel via specialized low-register material kernels, composites skeletal characters, polygon vehicles, and volumetrics, and resolves via high-floor temporal upscaling and GT7 tonemapping.

## Structural collapse and destruction physics

Binary connected-component checks alone allow a 40-story concrete tower to hang sideways from a single surviving 10 cm voxel. The authoritative physics pipeline in `engine/core` combines three layers—with **one deterministic simulation policy per world/realm**, strictly independent of client graphics presets:

1. **Brick-level 6-face connectivity summaries:** Each `4³` brick maintains a compact face-connectivity bitmask updated in bit-parallel instructions whenever its 64-bit occupancy changes. Graph connectivity runs across bricks (64x fewer nodes than 10 cm voxels), dropping to 10 cm voxel BFS only inside fractured seam bricks.
2. **Coarse load-bearing stress propagation:** Macro-column / brick-graph compressive, shear, and bending-moment load propagation triggers progressive buckling, tilting, shear cracking, and top-down pancaking once critical load paths fail—before the final voxel is severed.
3. **Authoritative high-mass-ratio rigid-body solver:** Standardize `engine/core`'s authoritative solver by benchmarking **Augmented Vertex Block Descent (AVBD)** (Giles, Diaz & Yuksel, SIGGRAPH 2025) against **Substepped TGS / Soft-Step** (Erin Catto 2024, building on small-steps / TGS solvers) in Rust, selecting one deterministic solver so heavy masonry stacks crush vehicles cleanly without jitter. *(Today's GPU penalty-Jacobi `engine/page/avbd-rubble.ts` remains a separate, purely visual debris/particle layer with zero gameplay collision authority.)*
4. **Tier-invariant authority vs. scalable presentation:** Authoritative structural failure, detached slab trajectories, collision, and settled rubble geometry are identical across every client preset (`min`–`ultra`) and multiplayer peer. Client quality tiers scale only **cosmetic** debris splinters, GPU particle density (`#1568`), and visual proxy/LOD rendering.

## Scalable quality tiers (`min` to `ultra`) and SOTA performance targets

Every tier runs **the exact same `4³` binary brick format, authoritative Rust core, and 3-plane architecture**; quality scales cleanly by tuning pool budgets, cascade depths, secondary-ray caches, and GI/lighting passes—strictly preserving **Crisp Resolution First (`#1598`)** and **decoupling mobile memory tier from GPU shading tier (`#1573`)**.

### Preserved Public Release 1 baseline requirements (unchanged)

These existing release requirements from [v1-vision.md](https://github.com/voxelwright/voxelwright/blob/main/release/v1-vision.md) remain binding across all target architecture work and are never weakened by tier presets:

* **Device framerate floors:** Sustained **60 fps** pacing on **MacBook (Apple Silicon), ROG Ally (handheld), and flagship iPhone**; stable **30 fps** floor on `min` for integrated desktop iGPU.
* **High-speed traversal (150 mph / 67 m/s, `#1616`–`#1618`):** Universal max single-frame hitch **`<= 25 ms`** across sector/tile boundaries and hairpins; `100–150 m` surrounding `L1`/`L2` (20/40 cm) coverage in every direction; `wholeAhead(L0) >= 40 m` ahead of the bumper with zero unready slots in the forward 30° cone and zero invisible obstacle collisions. *(Known measurement gap to close during migration: `engine/page/world.ts` currently computes `wholeAhead` along three eye-origin rays in cells rather than bumper metres.)*
* **iOS WebKit memory hierarchy:** **`2048 MiB`** OS `WebContent` jetsam limit (`engine/test/webkit-footprint.mjs`); current CI/device guards allow **`1331 MiB` (`1.3 GiB`)** at boot and **`1640 MiB`** during play; target architecture holds **`< 1.3 GB` (`~1240 MiB`)** operating footprint with **`96–112 MiB`** phone brick pool (`#1613`) and phone auto-detect capped at `med` (3D GI/ReSTIR off for jetsam safety).

### Enforced gates vs. target architecture goals

Current `engine/test/play-gate.mjs` judges frame pacing against `targetFrameMs = 1000 / targetFps`, counting a frame late at **`> 1.5× targetFrameMs`**, `stalls50 > 50 ms`, and `stalls > 150 ms` (with `engine/test/play-verdict.mjs` enforcing median/slow-frame rate shares). Target architecture goals express vsync-honest intervals (`16.67 ms` at 60 Hz, `33.33 ms` at 30 Hz, `8.33 ms` at 120 Hz):

| Metric | Target (`min` iGPU floor) | Target (`med`–`high` desktop / Ally handheld / flagship phone) | Target (`ultra` high-end desktop) |
| --- | --- | --- | --- |
| **Sustained frame pacing** | `>= 30 fps` (`p95 <= 33.4 ms`, `< 1%` late frames `> 50 ms`) | `60 fps` (`p95 <= 16.7 ms`, `p99 <= 16.7 ms` desktop / `<= 33.4 ms` phone, `< 1%` late frames `> 25 ms`) | `60–120 fps` (`p95 <= 16.7 ms` @ 60 Hz / `<= 8.4 ms` @ 120 Hz) |
| **Visible blast latency (resident `L0`)** | `<= 1 frame` (GPU subtractive carve) | `<= 1 frame` | `<= 1 frame` |
| **Authoritative local-blast ack** | `<= 50 ms` p95 | `<= 50 ms` p95 | `<= 33 ms` p95 |
| **Building-collapse stall ceiling** | `0` stalls `> 150 ms` across 10 consecutive blasts | `0` stalls `> 50 ms` (target `<= 33.4 ms` phone / `<= 16.7 ms` desktop) | `0` stalls `> 25 ms` (target `<= 16.7 ms`) |
| **Main-thread frame work** | `<= 4 ms` (zero synchronous world queries) | `<= 2.5 ms` | `<= 2.0 ms` |
| **High-speed traversal (150 mph)** | `<= 25 ms` max hitch, `100–150 m` L1/L2, zero invisible hits | `<= 25 ms` max hitch, `wholeAhead(L0) >= 40 m`, zero unready 30° cone | `<= 25 ms` max hitch, `wholeAhead(L0) >= 60 m`, zero unready cone |
| **Peak memory / VRAM pool** | Bounded GPU pool (`<= 128 MiB` baseline binding safe) | `< 1.3 GB` (`~1240 MiB`) phone target (`96–112 MiB` pool) / bounded desktop pool | Negotiated desktop pool (`<= 1.5 GiB` VRAM, paged within adapter limits) |

### Meaningful graphical scaling (`min` → `ultra`)

Aligned with `QualityTier` (`'min' | 'med' | 'high' | 'ultra'`) and `QUALITY_SPECS` in [perf-mode.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/perf-mode.ts) (noting that current mobile emergency scaling can still dip as low as `0.55` only under severe thermal/pressure recovery, while steady-state crisp floors stay `>= 0.90–0.95x`):

| Subsystem | `min` (iGPU floor) | `med` (60 fps laptop / Ally / phone cap) | `high` (desktop default) | `ultra` (high-end desktop) | Phone (decoupled `memoryTier: constrained`, auto-detect cap `med`) |
| --- | --- | --- | --- | --- | --- |
| **Resolution floor (`#1598`)** | `480k px` cap, `>= 0.80x` | `1080p` cap, `>= 0.80x` + TSR/RCAS | Uncapped, `>= 0.80x` + TSR/RCAS | Uncapped, `>= 0.85x` + TSR/RCAS | `480k` min / `1.44M` med / `1.60M` high+, `>= 0.90–0.95x` + RCAS |
| **Paged GPU brick + attr + sideband pool** | `64–96 MiB` (fits single `128 MiB` binding) | `128–192 MiB` (negotiated or 2-page) | `256–384 MiB` (negotiated / paged) | `512–1024 MiB` (negotiated / paged) | Strictly capped **`96–112 MiB`** (`#1613`) regardless of GPU tier |
| **Primary visibility** | VisBuffer + beam/roof skip, coarse march detail | `+` 2-pass Hi-Z + 8x8 tile binning (static + dynamic SBVs) | Full 10 cm detail + Hi-Z/tile binning | Full 10 cm + fine detail + extended cascade radii | 2-pass Hi-Z + 8x8 tile binning + `sparseVis` on all tiers |
| **Surface &amp; micro-detail** | RGB565 + PBR, fast shade (sky/Fresnel glass `mirrors: true`, no scene refl/micro-bevel) | Layered asphalt, standard hero/char PBR, upper-window parallax | Full triplanar micro-detail, brick-surface bent AO &amp; weathering (`#1560`) | Full micro-detail + max anisotropic &amp; detail fade distances | Scales with GPU tier (`basic` min → `standard` med/high); compact pools |
| **Distant filtered LOD (`L2–L5`)** | Area-averaged linear + top-bias mips | 6-face anisotropic color/opacity + emissive preservation | `+` SGGX normal-variance roughness broadening | Full 6-face + SGGX + correlated recess contrast across `L2–L5` | 6-face + emissive on `med+`; compact pool footprint |
| **Secondary ray acceleration** | Off (sun maps + sky/Fresnel glass only) | Coarse split reflections + GTAO | Wavefront ray sorting + optional AADF / cascade-SDF secondary cache | Full sorted secondary rays + deeper AADF/SDF cascade | Optional lightweight reflection/shadow accel on flagship GPU only |
| **Global illumination &amp; shadows** | Sky SH + clustered direct (20 lights), `512²` sun map | Sky SH + GTAO + `512²` dynamic shadow map + clustered direct | Candidate **32-bit SHaRC / Split Radiance Cascades** + **ReSTIR-DI** + `1024²` dynamic shadow map + froxel fog | High-cascade **SHaRC / Split Radiance Cascades** + **ReSTIR DI/GI** + `2048²` dynamic shadow map + vol clouds + full V4 optics | Auto-detect `med`: GTAO, 3D GI/ReSTIR/froxels OFF for jetsam; manual `high+` permits `512²` dynamic shadow map |
| **Destruction presentation (authority invariant)** | Same authoritative physics/collapse; reduced cosmetic splinters &amp; visual proxy fallback | Same authoritative physics/collapse; medium cosmetic debris &amp; particle budget | Same authoritative physics/collapse; full dynamic SBV shading &amp; debris bursts | Same authoritative physics/collapse; max cosmetic debris, smoke &amp; shard density | Same authoritative physics/collapse; memory-capped cosmetic debris &amp; coarse fallback under pool pressure |

## Migration roadmap from today's engine

Implementation sequences strictly by architectural dependency, gating every stage on real measurements:

1. **Phase 0 — Instrumentation &amp; freeze attribution:** Fix flight-recorder stall-lap attribution and profile a real SF building rocket hit to isolate every current main-thread stall before modifying storage.
2. **Phase 1 — Global paged brick/attr/sideband pool &amp; `BMD2` delta contract:** Replace per-sector variable slabs for near cascades with fixed-size GPU pools negotiated against WebGPU binding limits, adding `BrickMeta` (tight bounds + traversal flags), brick allocation + attribute writes (supporting rubble/scorch/rooms), CoW `AttrPool` + `BC1`-like endpoint blocks, sparse `SidebandPool` (`CHARGED`/`FINE`/window IDs), `sqrt(r)` roughness migration, and `L0 -> L1 -> L2` / async `L3–L5` cascade propagation. The [opt-in comparison](/cells#checking-the-comparison) uses conservative occupancy filtering in Wasm. Phase 5 adds directional GPU filtering.
3. **Phase 2 — Off-main-thread world authority.** In the opt-in [paged comparison](/cells#paged-sf-bricks), the worker applies ordered edits to copy-on-write bricks and prepares upper rooms, lamps, far exclusions, rubble floors, canopy and smoke samples. The existing mover keeps stepping and the page keeps drawing ahead while edits are pending. A road cut switches the affected tyre to the live voxel surface. [The impact check](/engine-page#measuring-impacts) measures the 79.9 ms Phase 0 regression across ten hits, including deferred effects. The main-thread limit is 50 ms. The separate frame-gap ceilings above still apply. Passing the effects check alone does not establish smooth play ([#1764](https://github.com/voxelwright/voxelwright/issues/1764)).
4. **Phase 3 — Subtractive 1-frame GPU prediction &amp; reconciliation (`#1765`, landed behind `?brickmap=paged`):** Reformulated the single blast rule in brick-relative `i32` (`scratch.rs::blast_hits_i32`, `paged-predict.ts`, `paged-predict-wgsl.ts`) with Rust↔TS↔WGSL bit-exact parity across all 5 `AttrPool` tiers, `FINE` payloads, and `UNIFORM` inline sectors; wired confirmed-brick snapshot overlay recording + 4-word-aligned non-mutating scratch tail + monotonic `world_rev` + bounded 32-intent replay ring + dirty-brick-filtered `L0 → L1 → L2` cascade + fail-closed overflow/eviction/resync/partial-residency fallbacks (`0.11–0.77 ms` Frame-0 dispatch on SF); extended `invisibleHit` to `predicted_opening` and wired rollback-safe collision (`paged_predict_blast`/`ack`/`rollback` with confirmed anchor queries and guaranteed open-air rescue). Verified by `brickmap-bmd2.mjs` (34/34) and `brickmap-predict.mjs` (25/25 on WebGPU).
5. **Phase 4 — Unified Dynamic Sparse Brick Volumes &amp; tier-invariant structural stress:** Upgrade detached collapse chunks from greedy-meshed `pieces.ts` to raytraced tile-binned dynamic SBVs (with coarse fallback under pool pressure), add brick-level 6-face connectivity + coarse load-bearing stress propagation, standardize on one authoritative Rust AVBD or Substepped TGS solver, and implement batched rubble re-stamping.
   - **Phase 4A (`#1776`, landed behind `?brickmap=paged`):** Added the 64-byte `DynamicSbvDesc` ABI (`engine/page/dynamic-sbv-desc.ts`), 2-pass Reversed-Z Hi-Z occlusion + `8×8` screen-tile binning + indirect tile-quad raytracing over the unified `4³` paged brick pool (`engine/page/dynamic-sbv-wgsl.ts`, `engine/page/dynamic-sbv.ts`, wired at `Pass 2c-sbv`), moving Dynamic SBV sun shadows composited into `sun.ts` with a 32-layer clean static depth backup (so active falling volumes cast moving shadows onto polygon cars with zero shadow trails and zero static tile starvation), and constrained/phone pool-pressure coarse brick LOD fallback (`LOD 0..3`). Verified by `dynamic-sbv-abi.mjs` (24/24) and `dynamic-sbv-gpu.mjs` (21/21 on real WebGPU, `0.773 ms` vs `pieces.ts` `0.759 ms` on 16 chunks).
   - **Phase 4B (`#1777`, landed in `engine/core/`):** Added brick-level 6-face connectivity + integer tier-invariant compressive/bending stress propagation (`support/brick_graph.rs`), generational `RegionHandle` strict `O(1)` instant/queued detach + pinned 64-byte `DynamicSbvDesc` ABI (`sbv.rs`, `abi_check.rs`, `engine/test/ffi-abi.mjs`), hardened deterministic Substepped TGS-Soft/XPBD solver (bounded active SBV caps: 64 desktop / 48 tablet / 24 phone, heavy-slab stacking stability, and bounded heavy-slab-onto-2-ton-car mass-ratio impacts), and batched rubble re-stamping back into static paged bricks (`paged_stamp_rubble`, updating `world_rev` + collision + surveyed road-spline override `#1406`). Verified by `cargo test --lib phase4b` (10/10) and `node engine/test/brickmap-phase4b.mjs` (5/5).
   - **Phase 4C (`#1778`, closing `#1766`, opt-in behind `?brickmap=paged`):** Wired 4B's live Rust `DynamicSbvDesc` (with exact COM-relative signed `local_origin` and authoritative f64 UTM position sidecar `bodies_sbv_pos_f64_ptr`), `RegionHandle` detaches, and identified-batch rubble re-stamping (`bodies_rubble_stamp_drain` / `batch_id` / `serials` / `ack` → `PagedRuntime` `rubbleStamp` → `paged_stamp_rubble`) straight into 4A's tile-binned GPU Dynamic SBV renderer and `world_rev` reconciliation (`mover.ts`, `paged-runtime.ts`, `paged-bricks.ts`, `physics-bridge.ts`, `pieces.ts`); added dynamic-vs-static domino crush carving (`engine/core/src/bodies/domino.rs`) feeding struck static pockets and `carve_body` leading-edge carves into the neighbour's `BrickGraph` stress pass (deterministic Tower-A-into-Tower-B collapse); added `120–150 mph` swept contact + oriented-OBB breakaway support impulse clamping (`5–12%` cumulative tactile speed dip without tunneling `20–40 cm` legs); and added cosmetic 3D instanced chipped GPU debris shards (`engine/page/debris-shards.ts`, `engine/page/gpu-particles.ts`: 6 pre-baked 20-tri micro-meshes rendered in one `drawIndexedIndirect` call, inherited 32-bit `SurfaceAttr`, per-shard vertex `sunMap` with drawn-tile validity mask + L2 `skySh` lighting and HDR sun glints, reversed-Z depth + legacy/paged L0 per-cell collision with `5–10 s` resting rubble, `< 1 px` compute sub-pixel culling, paired HDR sparks, and continuous `taa-reactive` weights at `~0.15 ms/frame` for 2,000 shards). Verified by `cargo test --lib phase4c` (7/7), `phase4c-gpu.mjs` (13/13 on real WebGPU + dual `engine/core`), and `wgsl-dawn-check.mjs`.
6. **Phase 5 — End-to-end rich `SurfaceAttr`, directional SGGX distant mips, and `.vxshader` Pass 2 shading (`#1767`, landed behind `?brickmap=paged`):**
   - **End-to-end 32-bit `SurfaceAttr` shading:** Calibrated `engine/core/src/paged/surface.rs` directly against `engine/page/palette.ts` + `engine/page/march/materials.ts` (keeping `surface::kind(surface::surface(k)) == k` reversible while adding `paged_encode_brick_attrs` so arbitrary 65,536-color authored RGB565 + `sqrt(r)` roughness + metallic + HDR emissive + `materialClass` bricks round-trip through `BMD2` without collapsing to the 8-bit palette); Pass 2 deferred shading (`engine/page/march-shade/lit-primary.ts`, `finish.ts`, `paged-bricks-wgsl.ts`) and Dynamic SBVs (`engine/page/dynamic-sbv-wgsl.ts`) unpack full 32-bit `SurfaceAttr` directly into linear albedo, roughness, metallic, and emissive.
   - **Plane 3 GPU 6-face anisotropic + SGGX + emissive cascade mips:** Added `engine/page/paged-cascade-mips-wgsl.ts` and `engine/page/paged-cascade-mips.ts` (`GpuCascadeMips`), carving a bounded disjoint-level mip region `[mipBase, scratchBase)` out of the unified `poolBuffer` (0 new storage bindings; disjoint L1–L5 slices keyed by exact logical `(sx, sy, sz, brickId, level, stageEpoch)` to eliminate `Share::Brick` aliasing and recycled-address staleness). Active frames encode updates once per frame onto the main `drawMarch` command encoder (`syncCascadeMips`, budget 16 desktop / 4 phone, zero extra `queue.submit()` calls, using DMA `clearBuffer` instead of `cs_invalidate_mip_slots` when no previously built sector needs invalidation) and disable mip tracking/dispatch entirely on `min` (`mipMode === 0`) so streaming never stalls 60 fps (`#1797`). In Pass 2, `sampleDirectionalMip()` skips zero-weight face axes and non-emissive tint decodes, while `cs_invalidate_mip_slots` → `cs_claim_mip_slots` → `cs_write_mip_slots` preserves Crassin (2011) front-to-back 6-face integration + hierarchical `2³` child compositing, exact SGGX orientation-moment aggregation keeping planar 4-octant glass crisp at `0.045` across `L1–L5` while broadening mullioned geometry to `0.768`, sub-pixel emissive energy + undiluted chromaticity preservation, and correlated recess contrast.
   - **Single-source `.vxshader` Pass 2 deferred surface shading &amp; mobile TBDR fast paths:** Authored `engine/shader/surface/detail.vxshader` and `engine/shader/surface/deferred.vxshader` (compiled deterministically via `node engine/shader/surface/build.mjs` into `engine/page/deferred-surface-material.ts`) with guarded material layers (`brick_masonry`, `stucco_plaster`, `stone_grain`, `wet_asphalt`, `glass_optics`, `weathering`, `recess_contrast`, `emissive_preserve`) driven by bounded `packParams` tier presets (`min`/`med`/`high`/`ultra` + constrained phone) packed into `ShadeExtra` (`0` new uniform bindings), guarded at the Pass 2 call site so inactive pixels skip `hash3i`/mortar setup and struct evaluation (`#1797`). On phones, `march-shade` sets `INLINE_REFL = 0` and `SUN_SHADOW_TRACE = 0` (dead-code-eliminating `shadeTrace`/`litReflect` from fragment pipelines), `local-lights.ts` gates `LOCAL_OCCLUDE = 1` on `activeSpec.gi` (keeping phone `high`/`ultra` at `medium` local-light quality), night moonlight (`g.day <= 0.01`) uses single-tap `sunlit()`, and `litPane` unpacks `pagedSurfaceHitAt` once per glass pixel. Verified by `cargo test --lib paged` (28/28), `phase5-surfaces-gpu.mjs` (on real WebGPU including phone `INLINE_REFL=0`/`SUN_SHADOW_TRACE=0` pipelines, single-encoder `GpuCascadeMips`, and end-to-end Pass 2 pixel readback), `brickmap-paged.mjs`, `governor-upscaler-gpu.mjs`, `brickmap-predict.mjs`, and `wgsl-dawn-check.mjs`.
7. **Phase 6 — Candidate 2026 GI &amp; secondary-ray acceleration:** Benchmark wavefront secondary-ray sorting, optional NAADF/Brixelizer secondary-ray acceleration, 32-bit WebGPU SHaRC / Split Radiance Cascades, and LOD/disocclusion-aware ReSTIR against explicit convergence, light-leakage, and frame-time budgets.

## Future expansion path: native desktop frontier application (out of scope)

<Warning>
**Explicitly out of scope for current WebGPU delivery.** No native shell, Vulkan/DX12/Metal backend, or desktop packaging work is scheduled while WebGPU remains the active platform. This path is documented solely so we avoid baking browser-only assumptions into `engine/core` and our GPU/format contracts, keeping a future native port straightforward once dedicated desktop GPU work resumes.
</Warning>

WebGPU imposes hard platform ceilings—no hardware ray tracing (`VK_KHR_ray_tracing` / DXR / Metal RT), no mesh shaders or GPU work graphs, no 64-bit GPU atomics, no universal bindless descriptor indexing, and an 8-storage-buffer / `128 MiB` storage-binding baseline—while our browser build also chooses 32-bit Wasm (`<= 4 GiB` linear memory, avoiding Memory64 portability gaps). When expanding Voxelwright into a **native desktop application** to push past browser ceilings to unconstrained frontier graphics and performance, the same architecture unlocks five direct upgrades:

1. **Native GPU HAL (`Vulkan 1.3+` / `DX12` / `Metal 3+`):** Swap the WebGPU host backend behind the engine's RenderGraph (`engine/page/render-graph.ts`) / BufferPool / ComputePass interface while reusing the exact Rust `engine/core` crate and binary `BRK*`/`BMD*` brick formats.
2. **Dedicated Hardware Ray Tracing (RT Cores):** Build native TLAS/BLAS structures over active coarse chunks and dynamic Sparse Brick Volumes, accelerating multi-bounce path tracing, mirror reflections on clearcoat/glass, and large-scale dynamic building-collapse shadows with hardware ray queries.
3. **True Bindless &amp; 64-Bit GPU Atomics:** Remove the 8-storage-buffer and `128 MiB` binding ceilings; unlock native 64-bit SHaRC hash keys, lock-free GPU brick allocators, optional **address-encoded occupancy** (*Modisett & Billeter, EG 2026*, cutting 13–18% storage vs baseline SVDAG and improving dynamic-scene ray-tracing performance by up to 20–25%), and **GPU-native compressed DAG merging** (*Molenaar & Eisemann, PG 2024*) for city-scale sculpting and persistent mega-worlds.
4. **Mesh Shaders &amp; GPU Work Graphs:** Move chunk culling, tile binning, indirect dispatch chains, and hybrid micro-geometry/distant-voxel rasterization onto autonomous GPU work graphs with minimal CPU draw overhead.
5. **Native Multi-Threaded Rust Simulation &amp; Frontier Visuals:** Run `engine/core` natively with full SIMD and multi-core thread pools (zero browser memory ceiling, zero structured-clone worker hops) for higher-resolution structural stress graphs, dense AVBD/TGS destruction stacks, NVMe DirectStorage streaming into multi-gigabyte VRAM pools, multi-bounce **ReSTIR PT** + deep **Split Radiance Cascades / SHaRC**, full **correlated ABSDF / virtual-mesh** distant filtering (*Brito et al. 2023*; *Zhou et al. 2024*), and native vendor upscalers/frame generation.

### Seams to protect now

* Keep `engine/core` 100% pure Rust with zero DOM, WebGPU, or browser-specific types.
* Keep world persistence, multiplayer sync, and brick delta schemas (`BRK*` / `BMD*` / Intent Log) platform-agnostic binary contracts.
* Keep hand-written WGSL passes clean and standard so they translate directly to SPIR-V/MSL/DXIL via `naga` or `Tint`, while evolving `.vxshader` (`engine/shader/emit-wgsl.ts`, currently WGSL-only) toward multi-backend codegen on top of `engine/page/render-graph.ts`.

## Research references

Key design choices draw on the primary graphics and physics literature below, with Voxelwright-specific extensions noted explicitly:

| Paper / Source | Authors, Venue &amp; Year | Link | Role in Voxelwright |
| --- | --- | --- | --- |
| *Real-Time Ray Tracing and Editing of Large Voxel Scenes* | T. van Wingerden, Utrecht Univ. MSc Thesis (2015) | [hgpu.org/?p=14319](https://hgpu.org/?p=14319) | **Adopt** bounded GPU brick pool, occlusion streaming, and dirty-brick async commits (retaining our `4³` bricks over `8³`). |
| *BrickMap* | S. Herfst, GitHub CUDA implementation | [github.com/stijnherfst/BrickMap](https://github.com/stijnherfst/BrickMap) | **Adopt** flat linear GPU pool indexing, demand residency, and multi-LOD brick pointers. |
| *A Voxel Renderer for Learning C/C++* | J. Bikker (2021) | [jacco.ompf2.com](https://jacco.ompf2.com/2021/02/01/a-voxel-renderer-for-learning-c-c/) | **Adopt** uniform-brick compression, circular free-brick allocation, and separate dirty-brick staging uploads. |
| *Efficient Sparse Voxel Octrees* | S. Laine &amp; T. Karras, ACM I3D (2010) / IEEE TVCG (2011) | [research.nvidia.com](https://research.nvidia.com/publication/2010-02_efficient-sparse-voxel-octrees) | **Adopted** beam optimization (already in Voxelwright); bounds primary-ray upside of additional empty-space caches. |
| *GigaVoxels: Ray-Guided Streaming for Efficient and Detailed Voxel Rendering* | C. Crassin, F. Neyret, S. Lefebvre &amp; E. Eisemann, ACM I3D (2009) | [CNLE09.pdf](https://www-sop.inria.fr/reves/Basilic/2009/CNLE09/CNLE09.pdf) | **Adopt** ray-guided LRU brick paging and visibility-driven streaming feedback. |
| *Interactive Indirect Illumination Using Voxel Cone Tracing* | C. Crassin, F. Neyret, M. Sainz, S. Green &amp; E. Eisemann, PG / CGF (2011) | [research.nvidia.com](https://research.nvidia.com/publication/2011-09_interactive-indirect-illumination-using-voxel-cone-tracing) | **Adopt** 6-face anisotropic directional color and opacity mipmapping for `L2–L5` cascades. |
| *VDB: High-Resolution Sparse Volumes with Dynamic Topology* &amp; *NanoVDB* &amp; *Dynamic GPU Sparse Grids* | K. Museth, ACM TOG (2013) &amp; SIGGRAPH Talks (2021); E. Sifakis et al., SIGGRAPH Asia (2026) | [TOG13 PDF](https://ken.museth.org/Publications_files/Museth_TOG13.pdf) · [NanoVDB](https://research.nvidia.com/labs/prl/publication/nanovdb/) · [Dynamic NanoVDB](https://research.nvidia.com/labs/prl/publication/sifakis2026dynamic/) | **Adopt** wide-branching bitmask HDDA, linearized active-brick lists, and bit-parallel GPU topology propagation. |
| *GVDB: Raytracing Sparse Voxel Database Structures on the GPU* | R. Hoetzlein, HPG (2016) | [HPG 2016](https://www.highperformancegraphics.org/2016/program/) · [GitHub](https://github.com/NVIDIA/gvdb-voxels) | **Adopt** indexed GPU brick-pool layout and dynamic sparse topology updates. |
| *GPU-Based Clay Simulation and Ray-Tracing Tech* | S. Aaltonen, GDC (2018) | [GDC 2018 PDF](https://media.gdcvault.com/gdc2018/presentations/Aaltonen_Sebastian_GPU_Based_Clay.pdf) | **Reference** for live compute sparse tile updates and SDF volume pooling tradeoffs (fixed-size brick free-list pooling is Voxelwright's own allocator design). |
| *Voxagon Technical Blog (Voxel Volumes &amp; Palettes)* | D. Gustafsson (2020–2025) | [blog.voxagon.se](https://blog.voxagon.se/2020/12/03/spraycan.html) | **Adopt** per-object voxel volumes with inherited material palettes; brick-level connectivity/stress graphs are Voxelwright's own structural design. |
| *The SGGX Microflake Distribution* &amp; *Hybrid Mesh-Volume LoDs for All-Scale Pre-filtering of Complex 3D Assets* | E. Heitz et al., SIGGRAPH (2015); G. Loubet &amp; F. Neyret, Eurographics / CGF (2017) | [SGGX](https://research.nvidia.com/publication/2015-08_sggx-microflake-distribution) · [doi:10.1111/cgf.13138](https://doi.org/10.1111/cgf.13138) | **Adapt** normal-variance roughness broadening into `L2–L5` directional brick mips to suppress distant shimmer. |
| *Compressing Color Data for Voxelized Surface Geometry* | D. Dolonius, E. Sintorn, V. Kämpe &amp; U. Assarsson, I3D (2017) / IEEE TVCG (2019) | [doi:10.1109/TVCG.2017.2741480](https://doi.org/10.1109/TVCG.2017.2741480) | **Adapt** endpoint-interpolated (`BC1`-like) block attribute encoding for noisy/weathered bricks. |
| *Interactively Modifying Compressed Sparse Voxel Representations (HashDAG)* | V. Careil, M. Billeter &amp; E. Eisemann, CGF / Eurographics (2020) | [doi:10.1111/cgf.13916](https://doi.org/10.1111/cgf.13916) | **Reference** for compressed-domain editing tradeoffs; fixed brick pools preferred over DAGs for high-frequency WebGPU physics. |
| *Editing Compressed High-Resolution Voxel Scenes with Attributes* | M. L. Molenaar &amp; E. Eisemann, CGF / Eurographics (2023) | [doi:10.1111/cgf.14757](https://doi.org/10.1111/cgf.14757) · [PDF](https://graphics.tudelft.nl/Publications-new/2023/ME23/Editing%20Compressed%20High-Resolution%20Voxel%20Scenes%20with%20Attributes.pdf) | **Inform** chunk-bounded localized attribute compression (`O(N)` per chunk, jointly fit lossy RGB); constant-time brick-local edits and independent channel encoding are Voxelwright's choices. |
| *Voxel-based Representations for Improved Filtered Appearance* | C. J. S. Brito, P. Poulin &amp; V. Teichrieb, HPG (2023) | [cjsb.github.io/hpg2023](https://cjsb.github.io/hpg2023/voxel-filtered-appearance.html) | **Reference / Native Frontier** benchmark for correlated directional opacity and virtual-mesh filtering; WebGPU uses cheaper GPU-recomputable 6-face + SGGX mips first. |
| *Editing Compact Voxel Representations on the GPU* | M. L. Molenaar &amp; E. Eisemann, Pacific Graphics (2024) | [publications.graphics.tudelft.nl/papers/13](https://publications.graphics.tudelft.nl/papers/13) | **Borrow pattern / Native Frontier** parallel workgroup updates &amp; CoW; defer dynamic GPU hash-table DAGs to native 64-bit atomics. |
| *Hybrid Voxel Formats for Efficient Ray Tracing* | R. Arbore et al., ISVC (2024) | [ISVC 2024 PDF](https://www.russelarbore.com/ISVC2024_HybridVoxelFormats_CameraReady.pdf) · [arXiv:2410.14128](https://arxiv.org/abs/2410.14128) | **Adapt** level-wise hybrid format Pareto principle into Voxelwright's distance-band clipmap tiering (`L0–L1`, `L2–L5`, far shell). |
| *Efficient Scene Appearance Aggregation for Level-of-Detail Rendering (ABSDF)* | Y. Zhou, T. Huang, R. Ramamoorthi, P. Sen &amp; L.-Q. Yan (2024) | [arXiv:2409.03761](https://arxiv.org/abs/2409.03761) | **Inform / Native Frontier** correlated geometry-material aggregation for far-field architectural LODs. |
| *Global Illumination with AMD FidelityFX Brixelizer* | AMD GPUOpen, GDC (2024) | [gpuopen.com PDF](https://gpuopen.com/gdc-presentations/2024/GDC2024_GI_with_AMD_FidelityFX_Brixelizer.pdf) | **Adopt** multi-cascade toroidal brick pool invalidation and dynamic + static SDF/brick cache updates. |
| *NVIDIA SHaRC (Spatially Hashed Radiance Cache)* | NVIDIA RTXGI (2024–2025) | [GitHub](https://github.com/NVIDIA-RTX/SHARC) · [Integration.md](https://github.com/NVIDIA-RTX/SHARC/blob/main/docs/Integration.md) | **Candidate GI** non-neural world-space radiance cache (requires 32-bit hash-key adaptation for WebGPU and interior-breach fallback for temporal lag). |
| *Augmented Vertex Block Descent (AVBD)* &amp; *Solver2D / Substepped TGS* | C. Giles, E. Diaz &amp; C. Yuksel, ACM TOG / SIGGRAPH (2025); E. Catto (2024, crediting small-steps / TGS lineage) | [AVBD PDF](https://graphics.cs.utah.edu/research/projects/avbd/Augmented_VBD-SIGGRAPH25.pdf) · [Solver2D](https://box2d.org/posts/2024/02/solver2d/) | **Evaluate &amp; standardize on one** deterministic Rust high-mass-ratio solver in `engine/core` for stacked masonry collapses. |
| *Aokana: A GPU-Driven Voxel Rendering Framework for Open World Games* | Y. Fang, Q. Wang &amp; W. Wang, ACM I3D / PACMCGIT (May 2025) | [arXiv:2505.02017](https://arxiv.org/abs/2505.02017) | **Adopt static culling / extend** 2-pass Hi-Z occlusion recovery and 8x8 screen-tile candidate binning; extending to dynamic editable volumes is Voxelwright's addition. |
| *NAADF: Globally Illuminated Voxel Worlds Accelerated with Nested Axis-Aligned Distance Fields* | A. Ulschmid, M. Ott, J. Macho, M. Wimmer &amp; S. Ohrhallinger, CGF / Eurographics (May 2026) | [TU Wien](https://www.cg.tuwien.ac.at/research/publications/2026/ulschmid-2026-naadf/) · [PDF](https://www.cg.tuwien.ac.at/research/publications/2026/ulschmid-2026-naadf/ulschmid-2026-naadf-paper.pdf) · [GitHub](https://github.com/cg-tuwien/NAADF) | **Candidate secondary-ray cache** optional 6-axis AADF cache (`high`/`ultra`) and non-aligned dynamic overlays; skip 32-frame TAA history. |
| *Encoding Occupancy in Memory Location for Efficient and Compact High-Resolution Voxel Structures* | J. Modisett &amp; M. Billeter, CGF / Eurographics (2026) | [doi:10.1111/cgf.70292](https://doi.org/10.1111/cgf.70292) | **Native Frontier** 13–18% storage savings vs baseline SVDAG and up to 20–25% RT speed gain on dynamic scenes once native allocators replace fixed WebGPU pools. |
| *Split Radiance Cascades: Real-Time Global Illumination via Sparse Radiance Probes* | R. Freeman, A. Sannikov &amp; J. Pitt-Francis (2026) | [arXiv:2607.20384](https://arxiv.org/abs/2607.20384) | **Candidate GI** sparse world-space 3D radiance cascades with ray splitting; benchmark explicitly against §8.1 light leakage and interpolation bias. |
| *Real-Time Level-of-Detail Rendering with ReSTIR* &amp; *Multi-Layer Reservoir Splatting for Temporal Reuse under Disocclusion* | Y.-C. Wang et al. &amp; P. Hong et al., SIGGRAPH (2026) | [Wang 2026 PDF](https://research.nvidia.com/labs/rtr/publication/wang2026levelOfDetail/wang2026levelOfDetail.pdf) · [Hong 2026 PDF](https://graphics.cs.utah.edu/research/projects/multi-layer-restir/MultiLayerReservoirSplatting.pdf) | **Candidate GI** LOD-consistent and disocclusion-aware ReSTIR reuse, paired with explicit fallback lighting for never-previously-visible breached interiors. |

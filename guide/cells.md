---
title: Worlds as cells
description: A world is a function plus a history of edits, stored as 10 cm cells in sectors. The formats behind it.
---

A world in [the engine](/engine) is a function plus a history, fronted by the place-agnostic `VoxelWorldSource` contract in `engine/core/src/world_source.rs` (#1505). A source (`ProceduralTown` in `city.rs`, `Podium` in `podium.rs`, or `StreamedPacks` over `BAY1`/`BAYC`, `brickmap-v1` `BRK1`/`BMD1`, `LND1` landmarks, `TUN1` tunnels, and `WRL1` rules anchored around a Place's local `(0, 0, 0)` origin via `PlaceOriginFrame`) says what every cell is before anyone touches it. The edits since then say what changed. Nothing else is stored: any sector, at any coarseness, is made again on demand from the source and the edits.

## Concepts

- **Cell.** 10 cm a side at level 0. It holds a **kind**: a 16-bit number, with the material in the low 4 bits, flags in bits 4 to 7 and the palette colour in the high byte (`engine/core/src/kinds.rs`).
- **Sector.** 64 cells a side. The unit that is made, stored on the GPU and marched.
- **Level.** A copy of the world at cells 2^level times larger. The page keeps 9 levels on a desktop and 8 on a phone (`levels` in `games/voxels-world/places/sf/main/boot.ts`), so the coarsest box has cells of 25.6 m or 12.8 m.
- **History.** The ordered edits. A shared world appends them to its world file. The page keeps a save and recovery log in `engine/page/world.ts`. The default renderer sends makers the edits that reach their column. [Paged SF](#paged-sf-bricks) sends each new edit once to the worker that owns the world.
- **Release.** A content-addressed set of San Francisco tiles and their manifest, named by the SHA-256 of the manifest. A world on San Francisco is pinned to one release ([the San Francisco release](/sf-release)).

## A kind

| Bits | Meaning | Names in `kinds.rs` |
| --- | --- | --- |
| 0 to 3 | Material, 0 to 15. 0 is air. | `EARTH` = 1 through `LAMP` = 15 |
| 4 | Rubble: loose, holds nothing up | `RUBBLE` = 16 |
| 5 | Charged: goes up in a blast when hit | `CHARGED` = 32 |
| 6 | Holds a block of finer cells. Only the core sets it; no edit from outside carries it. | `FINE` = 64 |
| 7 | Polished: mirrors and glints, a look only | `POLISHED` = 128 |
| 8 to 15 | Colour. 0 is the material's own; 1 to 15 are greys; then 24 hues in 10 tones (`colour(hue, tone)`). | `OWN`, `WHITE`, `grey`, `colour` |

## A sector as a tree

`encode` in `engine/core/src/tree.rs` writes a sector's 64³ cells as `u32` words. The answer is one of three shapes:

| Words | Meaning |
| --- | --- |
| 0 | All air. |
| 1 | All one kind; that word is the kind. |
| n | A tree of n words. |

The tree has three levels of nodes: a root that splits the sector into 4 × 4 × 4 parts of 16 cells, those split into 4 × 4 × 4 leaves of 4 cells, and each leaf holds 4 × 4 × 4 cells. Child `c` of a node is at `x + 4z + 16y` within it, and only children that hold something are stored, in that order. A node is four words:

| Word | Contents |
| --- | --- |
| 0, 1 | The 64-bit mask, low half then high half: which of the 64 children hold anything. |
| 2 | Where the children are, in words from the start of the sector (low 20 bits, `CHILD`). For a leaf, where its cells' kinds are, two kinds to a word. For a root or mid node, bits 20 to 31 hold the high corner of the box around its contents. |
| 3 | The kind seen from far off in the low 16 bits, and `UNIFORM` (bit 31) when the node is all that kind. Bits 16 to 27 hold the content box: for a leaf both corners, 2 bits a number; for a root or mid node the low corner, 4 bits a number. |

The content box lets a ray skip a whole node when it passes over a roof or a slab. With finer cells on (`FINE`), a leaf adds a pointer table for blocks of 4³ or 8³ smaller cells. Within one sector, `encode_fine` shares identical blocks, leaf tables and groups of leaves. Treat all three as immutable. Editing rebuilds the sector.

In San Francisco, a 10 cm cell supports the road. Thin slabs on intact surfaces preserve grades and diagonal kerbs in the distance. Each 20 cm street cell samples the same four columns as its 10 cm neighbours and rounds each height to 5 cm. At sharp survey jumps, each edge is limited to a 40% slope before rounding. Coarse cuts remove support before the renderer builds those slabs. At 20 cm, both sides of a sector boundary apply the same coverage test to a partial box cut. A blast can remove a raised slab directly and leave the support below it intact. A fine stroke that clears the last support removes the slab above it, even across a sector boundary. A stroke refused by the support cell’s sector leaves the slab intact. The budget accounts for earlier cuts, including those that changed its support across another sector boundary. Restoring the original material restores the slab. Authored strokes keep their own cells. At 20 cm, an authored stroke through the centre of a cell also wins when it clears a raised surface back to air. Tyres and shoes check the live ground before using the continuous road profile.

## Edits and the world file

An edit is a run of `Int32` words: a ball, a blast, or rows of cells. The table is in [the core's edit format](/engine-core#the-edit-format). Every core that applies the same edits in the same order makes the same cells.

A shared world started with `node serve.mjs --world FILE` (in `engine/`) appends the frames it keeps to `FILE`. They use the stream's binary layout: a 12-byte little-endian header (kind, number, payload length as `u32`), then the payload. The kinds are in `engine/page/frames.ts`. Two kinds are kept: `LOG` (the core's words for what changed) and `ECHO` (each ask as JSON, at the moment the world did it). Reading the file again rebuilds the world. Realms are kept the same way, one `.log` file each, in a folder beside it.

## San Francisco from tiles

On San Francisco the function is in `bay/mod.rs`, and its input is measured data. A **tile** holds what was measured of one square of the city: ground heights, what stands on the ground, building outlines, tree trunks and street fixtures. The core turns a tile into cells the same way on every machine that holds the same tiles: ordinary buildings propagate street-facing windows across faceted bay windows and porches, skip duplicate synthetic bay boxes when the footprint already traces bays, preserve pitched gables without protruding floating parapet cornices, encode coherent per-window night lighting states in `GLASS` colour indices `248..255` (keeping daytime albedo/tint identical to `OWN` while preventing world-grid slicing of individual windows), draw living green roofs as `GRASS` and glass roofs as `GLASS`, keep elevated pedestrian skybridges and street-spanning plaza bridges (1.5–15 m wide, merged across split footprint edges and refreshed across adjacent L0 tile seams) open to 4.8 m clearance over continuous asphalt (a span must run into a building at one end at least, unless the road beside it stops at its ends: a house standing alone between two roads, as in the Presidio, stays a house, #425), excavate the full 583.8 m twin-bore Robert C. Levy Broadway Tunnel beneath Russian Hill (connecting 1952 concrete portals under `1490 Mason St` east and `1200 Broadway` west with real-scale 8.0 m / 7.8 m wall-to-wall bores over a 1.6 m central pier yielding 7.0 m / 6.8 m curb-to-curb dual-lane carriageways, C1-blended East/West approach plazas, raised central dividing medians, stepped East concrete wing-walls, monumental 1952 West poured-concrete cut retaining walls with pilasters, `bay::top()` asphalt overrides suppressing stray road grass, a C1 piecewise Hermite roadbed and curbs graded to 2.5 cm quarter-cells, 2.5 cm curved portal arches, straight diagonal walls/beams/luminaires, continuous 1.25 cm sloped galvanized steel handrails, positive cover beneath Mason St, warm cream ceramic tile walls, flat suspended ventilation ceilings, and 90 m emergency cross-passages), render elevated inland ponds and lagoons as rippling reflective `WATER`, and shape trunkless canopy under 2.8 m (bushes and hedges) into mounds that fall off over their last 0.6 to 1 m to a low skirt on the ground and are broken into broad plants about 1.4 m apart, never above the measured top, so a hedge is not a box of sheer walls. Parametric landmarks (baked offline from `engine/sf/landmark-baker/src/heroes.rs` into streamed `LND1` packs, placed by `engine/sf/heroes.json`, loaded via `engine/core/src/landmarks.rs`) override cells and optionally terrain surfaces (lagoons, koi ponds, floral parterres), with up to two overlapping landmarks evaluated per column (for example Fort Point beneath the Golden Gate Bridge's south arch). In `engine/page/march.ts`, `PLASTER` walls render as smooth painted stucco with subtle course tooling rather than heavy clapboard ribs. Where no tile is held, the world is level water.

A skybridge needs road on both sides at a grade the road could plausibly continue across. The core samples the ground at both approaches and discards pairs whose grade exceeds 40%. This keeps a building between the two legs of a steep switchback solid when both legs are paved.

Tiles come in three levels (250 m, 1 km and 4 km a side). A sector made of coarse cells is made from a coarse tile, so it comes out the same whichever finer tiles happen to be loaded (`pick` and `least_step` in `bay/mod.rs`).

For buildings on fine tiles, `engine/core/src/roofs.rs` fits clean source-agnostic parametric roofs on pack decode (and serializes them in `BAYC` v2 pre-cooked buffers): flat roofs snap to one deck height with a crisp 1-cell-wide perimeter parapet ring and keep only real building-aligned rooftop boxes (`>= 1.0 m` tall and `>= 1.5 × 1.5 m`; on 0.5 m tiles anything narrower than 2.5 m that stands more than 2.5 m over the roof is removed as a mast or vent before the fit); gable, hip and shed roofs fit clean analytical planes (a hip's ridge runs along the outline's long axis, a gable's along it or, on a footprint no more than 2.2 times as long as it is wide, possibly across it, and a shed has no ridge); each fitted roof takes one uniform median aerial roof colour (with Style C's `roof_tint` layering on top); and high-residual roofs (mansards, turrets, multi-wing complexes) fall back to the cleaned lidar scan. Toggleable via `bay_roofs(on)` (default on), which governs raw tiles as they are read: a pre-cooked `BAYC` buffer keeps the roofs it was cooked with.

The frame is UTM zone 10N with its origin at 500,000 m east and 4,250,000 m north (`10n4250`). x runs east and z south, in cells. A world on San Francisco is pinned to one **release**: a pointer, a manifest named by its own SHA-256, and the tiles it lists. The binary layout of a tile (`BAY1`), the far model (`FAR1`) and the manifest are in [the San Francisco release](/sf-release). How the tiles are made is in [the city pipeline](/city-pipeline).

## Live SF brickmap (`?brickmap=live`)

Append `?brickmap=live` to the local SF game URL (for example, `/sf/index.html?brickmap=live` on the live overlay) to play SF with brickmap. Remove `brickmap=live` and reload to compare the same street. Public builds keep the default renderer.

For 10 cm sectors, the worker replays the usual edits, then writes 4×4×4 bricks into the existing GPU pool. Each brick has a 64-bit occupancy mask. A single material and colour fit inline. Mixed bricks use the same four-entry, sixteen-entry or direct attribute blocks as `BRK1`, indexed by cell position. These blocks carry exact game kinds so glass, flags and authored colours survive. The fourth word keeps the usual bounds and distant kind. Fine-detail bricks and other resolutions keep their original encoding.

The trial keeps CPU edit authority, the existing save format and the usual sector uploads. The GPU edit timings, filtered colours and delta sizes below belong to the isolated experiment. Run `node engine/test/brickmap-live.mjs` with the pinned SF tiles installed to compare GPU cell values and replay an edit after streaming. For how this trial evolves into the full unified `4³` Sparse Brick Volume, 3-plane paged pool, GPU destruction, and directional cascade design, see [Target engine architecture](/engine-architecture).

## Paged SF bricks

On the local SF overlay, open `/sf/index.html?brickmap=paged` to compare the same street with a fixed GPU pool. Reload without the query to return to the default. Public Release 1 keeps the usual renderer. The comparison starts with 10 cm cells and supports 4³ and 8³ sub-cells. Asking for a separate finer base grid (`fine=1` or `fine=2`) selects the existing grid renderer.

A world reserves one storage binding at startup. The requested sizes for `min`, `med`, `high` and `ultra` are 96, 192, 384 and 768 MiB. The device's buffer and binding limits both apply. An explicit `pool` request can use up to 1 GiB on desktop. A phone or constrained memory tier has a 112 MiB ceiling at every graphics setting. A new device negotiates the budget again.

The pool starts with a 64 KiB inverse colour table and 32 KiB of uniform surfaces. An inline sector looks up the same surface as a brick with that colour, finish and material. The rest consists of 12 KiB pages. Every page has one slot size and can change size class when empty. At capacity, a smaller block can borrow a larger slot. The entire slot counts towards memory use. A nonuniform sector has a fixed directory, and each occupied 16³ region has a compact list of pointers indexed by occupancy rank. Air and uniform sectors need only a top word. The mutable world worker owns the only Wasm arena. The page forwards changed ranges to the GPU and keeps a sparse read-only view of edited cells for immediate queries. Leaving for Studio terminates the worker and clears that view.

### What a brick holds

Each 4³ brick has a 24-byte record. Two words hold occupancy in `x + 4z + 16y` order. A third selects the attribute mode and block. `BrickMeta` holds the representative kind, tight two-bit bounds on each axis, traversal flags, the paged marker and a uniform bit. The last two words hold a representative surface and the sparse side pointer with six face-contact bits. Opaque traversal can decide occupancy from the masks alone. Glass, water, lamps, foliage and finer cells request more detail where needed.

| Attribute mode | Extra bytes | Data |
| --- | ---: | --- |
| 0, uniform | 0 | Inline surface |
| 1, palette of four | 32 | Four surfaces and two-bit indices |
| 2, palette of sixteen | 96 | Sixteen surfaces and four-bit indices |
| 3, direct | 256 | One surface per cell |
| 4, endpoints | 24 | Two RGB565 endpoints, common upper bits and two-bit weights |

Endpoints require an exactly representable ramp with identical material, finish and flags. All fields of a shared block are immutable. Changing a colour, adding rubble or opening a room replaces only the affected bricks and their directory paths. A sparse mask selects cells with `CHARGED`, `POLISHED`, `FINE` or glass window IDs 242–255. Fine blocks travel inline and receive a local address during installation. Ordinary masonry allocates no side data.

`BMD2` stores roughness as `round(15 × sqrt(r))`. The input uses the renderer’s material defaults, with a 0.22 maximum for polished cells. Shading squares the normalized value and applies the 0.045 floor. `BRK1` keeps its linear encoding. The visibility buffer still carries a game kind. Its palette colours round-trip through the inverse table. Authored RGB565 shading and directional filters come later in the [engine roadmap](/engine-architecture).

### Sending a change

`BMD2` uses little-endian 32-bit words. A packet starts with the four bytes `BMD2`, version 2, world revision, last acknowledged intent and sector count. Each sector supplies signed x, y and z, level, base and record count. A zero base patches a resident sector. A base with bit 31 set starts a snapshot filled with its low 16-bit kind, including zero for air. Bit 30 adds two packed xyz corners giving the half-open edited footprint, one byte per axis.

Records are sorted, disjoint absolute replacements. The first word holds the 12-bit brick index, three-bit mode, side-data bit and a run bit for 64 aligned identical bricks. Next come the two occupancy words, metadata, representative surface, the selected attribute block and any side data. A sparse side block contains two mask words, one word per set bit and the corresponding fine blocks in order. Zero occupancy clears a brick. No GPU address crosses the wire.

Sector makers send immutable seeds. The page checks the request and slot before forwarding the seed. The worker assigns its revision and overlays the latest changed bricks, even when the sector was evicted between edits. It never asks a maker to replay that column’s history. A cold write generates the survey once for the affected sector and saves only changed bricks. The next cold write starts from that survey plus the saved values. A partial survey can fill a temporary slot on screen. Edits and coarser levels use the complete survey so neighbouring cells in that slot cannot become permanent by accident.

The worker processes intents in order. A cut can open an upper room and remove cells in a single transaction. It reserves the replacement bricks and directory paths before releasing the old ones. An identical write or refused fine stroke acknowledges the intent without publishing a delta. An allocation failure keeps the previous root and retries the pending transaction after eviction. A missing or stale acknowledgement stops publication. The page stages the dirty ranges before the corresponding top pointers.

The worker also sends the page the absolute L0 replacements. The existing page core keeps the last cell kinds for synchronous queries, including the camera and footsteps. A separate 64-bit mask per changed brick identifies permanent damage for fitted panels. Temporary shopfronts can support objects without breaking their own trim. The mask is outside the BMD2 packet. When dynamic brick volumes settle back to rest on the ground, `bodies_rubble_stamp_drain` hands their `(x, y, z, kind)` cells to `paged_stamp_rubble` (#1777), stamping rubble into static paged bricks in a single `BMD2` delta (`world_rev` advances, collision updates immediately, and tyres drop the surveyed road spline over settled rubble so vehicles climb or bounce over debris instead of clipping through it).

L1 and L2 update with L0. Each 2³ group takes its most frequent occupied kind and preserves any occupancy. L3 through L5 follow in slices of up to 32 bricks per worker turn. Later seeds pick up the current filtered bricks. More distant survey levels stay at their original resolution. Temporary storefronts and solver groups keep before-images of the bricks they cover and a mask of the cells they own. A permanent edit also changes the covered cells. When a storefront disappears, a blast through its doorway stays open and a finer cut keeps its exact shape.

### Resident-L0 1-frame GPU prediction

In `?brickmap=paged` mode, single subtractive blasts (`engine/page/paged-predict.ts`, `engine/page/paged-predict-wgsl.ts`, `engine/core/src/paged/predict.rs`, #1765) render on Frame 0 before the world worker's authoritative `BMD2` delta returns:

- **Bit-exact brick-relative `i32` blast rule.** `scratch.rs::blast_hits_i32` / `blast_brick_mask_i32`, `paged-predict.ts`, and `PAGED_PREDICT_WGSL` share identical 32-bit integer arithmetic with zero `f32` `sqrt`/`length`/`floor` intermediates and resolve the 4-bit physical material class per voxel across all five `AttrPool` tiers (`UNIFORM`, `PALETTE4`, `PALETTE16`, `DIRECT`, `ENDPOINT`) as well as `UNIFORM` inline sectors, `CHARGED`, `FINE`, and tough materials (`STEEL`, `ROCK`).
- **Confirmed-brick snapshot overlay & non-mutating scratch arena.** A bounded scratch tail of the single unified `poolBuffer` binding holds cloned predicted bricks, tables, and directories so Rust's confirmed arena `[0 .. scratchBase)` is never mutated in place. Before modifying any confirmed brick, `cs_predict_blast` records its pre-carve `(occLo, occHi)` snapshot into `overlayBuf`, `cs_propagate_cascade` propagates conservative `2³` occupancy through resident `L1` and `L2`, and `cs_commit_top` atomically publishes predicted roots to `topBuffer` (clearing super-sector bits if a sector empties, or aborting completely on scratch/overlay overflow).
- **Ordered reconciliation & fail-closed fallbacks.** `PredictionState` tracks monotonic `world_rev`, `last_ack_intent`, and a bounded replay ring (`PREDICT_RING_CAP = 32`). Touched resident `L0` sectors are pinned against LRU eviction while unacked. Stale/out-of-order deltas are ignored; revision gaps enter resync; ring overflow, scratch/overlay overflow, forced eviction, non-resident `L0` targets, and overlapping non-blast edits fail closed cleanly to the confirmed state with zero ghost holes.
- **Collision lockstep & rollback rescue.** Local `core` and the physics `mover` receive speculative openings (`paged_predict_blast`, `paged_predict_ack`, `paged_predict_rollback`) so high-speed movement (`120–150 mph`) enters predicted openings without snagging, `physics-bridge.ts` extends `invisibleHit` detection to `predicted_opening`, and authoritative rejection restores solid cells and rescues any overlapping living body to its pre-entry safe pose without trapping it.

### Dynamic Sparse Brick Volumes (Phase 4A)

In `?brickmap=paged` mode, detached rigid voxel volumes (`engine/page/dynamic-sbv-desc.ts`, `engine/page/dynamic-sbv-wgsl.ts`, `engine/page/dynamic-sbv.ts`, `#1776`) render directly by raytracing their `4³` bricks out of the unified paged GPU pool instead of building greedy-meshed `pieces.ts` triangle buffers:

- **64-byte `DynamicSbvDesc` ABI.** Every active dynamic volume is described by `16 × u32` (`64` bytes, 16-byte aligned): `body_id`, `region_handle`, `pool_root` (`0` = empty, bit 31 set = uniform `Kind`), `flags_lod` (bits `0..3` = LOD `0..15`, bits `4..31` = `ACTIVE`, `CAST_SHADOW`, `COARSE_PRESSURE`, `TELEPORTED`, `TRANSLUCENT`), world `pos` (`f32×3` metres, with camera-relative f64 subtraction on CPU before upload; `setRawDescriptors` also accepts an f64 `originMetres` or `positionsF64` sidecar to avoid f32 quantization at UTM scale), `voxel_scale` (`f32`, `0.1` for 10 cm cells), unit `quat` (`f32×4`), `local_origin` (`i32×3` local voxels), and `extents_packed` (`10` bits per axis).
- **2-pass Reversed-Z Hi-Z culling & `8×8` screen-tile binning.** Pass 1 frustum- and Hi-Z-culls OBBs against the previous frame's Reversed-Z depth pyramid, bins visible SBVs per `8×8` screen tile in `cs_sbv_bin_tiles` (zero atomic contention per tile, `SBV_TILE_STRIDE = 16` with an overflow fallback sentinel so crowded tiles never drop chunks), and draws only active tiles via indirect tile-quad `vs_sbv_tile` / `fs_sbv_trace` (empty tiles execute zero fragments). Pass 2 rebuilds Hi-Z from the current frame's depth and recovers any disoccluded SBVs in the same frame before drawing them. Auxiliary camera renders pass `preserveHistory: true` so main-camera TAA and Hi-Z state stay intact.
- **Unified shading, Reversed-Z depth & TAA motion vectors.** `fs_sbv_trace` and `fs_sbv_trace_vel` start primary traversal at `NEAR / dot(rd, forward)` (so near-plane-straddling volumes never erase farther SBVs), traverse all five `AttrPool` tiers in local space, write clamped infinite reversed-Z `@builtin(frag_depth)` (`NEAR / viewZ`), shade with runtime-dimensioned `sunlitSbv` (`textureDimensions(sunMap)` supporting both `512` and `1024` maps), `LIGHT`, and clustered local lights, and emit jitter-cancelled analytic `rg16float` TAA motion vectors (`prevUV - jitUV`, `(2, 2)` sentinel on spawn, cut, empty-frame body-ID reuse, or `TELEPORTED`).
- **Moving sun shadows into `sun.ts`.** `DynamicSbvRenderer.castSunShadows()` maintains a 32-layer clean static depth backup (`sunStaticCacheTex`) keyed by `SunMaps.tileStaticGen()`, skipping translucent glass/fine-water voxels to match static `march-trace` rules, compositing `max(cleanStatic, sbvDist)` directly into `sunMaps.texture`, and restoring clean static tiles via GPU copy whenever casters move away or vanish without starving ordinary `SunMaps.plan()` tiles (and `plan()` reserves progress for undrawn/overdue tiles even if `spoilDynamic()` is called directly).
- **Pool-pressure coarse brick LOD fallback.** `evaluateDynamicSbvLod()` steps active SBVs cleanly across `LOD 0` (`1³` HDDA), `LOD 1` (`2³` octant mask), `LOD 2` (`4³` brick tight AABB + `mipAttr`), and `LOD 3` (`16³` mid-node proxy) under `normal` / `elevated` / `critical` GPU pool pressure on constrained/phone tiers with pre-allocated fixed-budget buffers and zero OOM or frame spikes.

### Checking the comparison

Build with `npm --prefix engine run core -- --release`, then run `node engine/test/brickmap-bmd2.mjs` (covers `BMD2` framing, worker reconciliation, Rust↔TS `i32` blast parity, deterministic state-machine stress tests, and high-speed rollback safety), `node engine/test/dynamic-sbv-abi.mjs` (24/24 checks for the 64-byte `DynamicSbvDesc` ABI, f64/UTM-scale OBB bounds and `setRawDescriptors` ingestion, synthetic paged encoding, pool-pressure LOD policy, `SunMaps.trade()` epoch handling, and non-starving `SunMaps` scheduling), and `node engine/test/brickmap-phase4b.mjs` (covers the 64-byte `DynamicSbvDesc` ABI readback, `RegionHandle` `O(1)` detach, desktop/phone SBV budgets, batched rubble re-stamping through `paged_stamp_rubble`, and brick-level structural stress). With WebGPU, run `node engine/test/dynamic-sbv-gpu.mjs` (21/21 checks covering all 5 `AttrPool` tiers with decoded RGB verification, `8×8` tile binning + bottom-right tile overflow, 2-pass Reversed-Z Hi-Z disocclusion, moving/sub-cell/down-sun/glass/512-map SBV sun shadows on polygon cars, near-plane straddling, aux-camera history preservation, empty-frame ID reuse, reversed-Z depth and TAA motion vectors, sparse-geometry pool-pressure LOD, and `pace()` frame time vs `pieces.ts`), and with the pinned SF tiles also run `node engine/test/brickmap-predict.mjs` (verifies Frame-0 GPU prediction bit-exact parity across all 5 `AttrPool` tiers, `UNIFORM` sectors, `L0 -> L1 -> L2` cascade, rapid overlapping blasts, rollback restoration, and scratch-overflow fail-closed on real WebGPU) and `npm --prefix engine run sf -- --only brickmap-paged`. [The impact test](/engine-page#measuring-impacts) measures ten consecutive hits.

On the pinned street at `52008,75,67056`, the GPU check filled 19,584 sectors in both modes on an Intel UHD 770. Default used 189.33 MiB of 256 MiB and uploaded 196.13 MiB. Paged used 88.91 MiB of 96 MiB and uploaded 99.14 MiB. The page core occupied 61.00 MiB and the world worker, including the survey and arena, occupied 153.13 MiB. The extra page receiver fell from about 111.6 MiB to zero. These figures exclude the separate maker and physics workers. A four-cell change sent 112 BMD2 bytes against 199,528 bytes for the original L0 sector tree. GPU uploads also include directories and derived levels.

For a drive, run `node engine/test/play-gate.mjs --profile desktop --prefs med --seconds 40 --query brickmap=paged --json /tmp/paged.json` and repeat without the query using a different output file. Compare `memory.page.world` at the end of each drive. Check ready and wanted counts first. Report used and reserved GPU bytes, main Wasm, extra receiver Wasm and mutable worker Wasm separately. Neither renderer met the 60 fps target in the initial comparison. Total phone memory still needs a device check.

## Brickmap R&D findings (superseded by `?brickmap=paged`)

The earlier standalone `?brickmap=1` prototype (since removed after Phase 1 `?brickmap=paged` superseded it) proved the decoupled `4³` brickmap design before locking the streamed `VoxelWorldSource` pack format:

- **Decoupled topology and attributes.** Hot ray traversal and shadow rays touch only a 16-byte `BrickTopo` (`occLo`, `occHi`, `attrRef`, `mipAttr`). Surface attributes live in a separate tiered pool (`UNIFORM` inline, `PALETTE4` 32 B, `PALETTE16` 96 B, `DIRECT` 256 B) using a 32-bit `SurfaceAttr` (RGB565 albedo + 4-bit material + 4-bit roughness + 3-bit metallic + 3-bit emissive + rubble/translucent flags), cutting authored facade colour RMSE by 7.48× over the 256-colour global palette.
- **In-place GPU edits and delta sync.** Compute shaders carve cross-sector blasts directly in `BrickTopo` and incrementally rebuild only dirty brick/mid/sector mips (`2.77 ms` GPU vs `28.92 ms` CPU full-sector rebuild across 6 sectors, verified bit-for-bit across all 24,136 bricks' 64-bit occupancy masks and dirty ID set). The `5.16 KiB` `BMD1` delta packet (`16 B/dirty brick` vs `246.5 KiB` full-sector upload) is applied end-to-end onto a receiver's `BrickTopo` and verified exact against post-blast GPU state (while the benchmark reads back full `BrickTopo` only for parity verification; mid/sector mip hierarchies are re-derived incrementally from dirty bricks).
- **Area-averaged mip LODs.** Linear-RGB + roughness/metallic/occupancy filtered mips outperform discrete majority-vote `most()` by +3.81 to +4.13 dB PSNR against 4× supersampled reference renders while keeping primary raymarch speed faster than the legacy 64-tree comparator on the same views.

## What would break if a field changed

- A change to a release's manifest or tile format is listed in [the San Francisco release](/sf-release#what-breaks-if-a-format-changes).
- A change to `tree.rs` encoding must change the WGSL reader in `engine/page/march.ts` in the same commit, because the GPU reads the words directly.

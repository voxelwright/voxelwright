---
title: Worlds as cells
description: A world is a function plus a history of edits, stored as 10 cm cells in sectors. The formats behind it.
---

A world in [the engine](/engine) is a function plus a history, fronted by the place-agnostic `VoxelWorldSource` contract in `engine/core/src/world_source.rs` (#1505). A source (`ProceduralTown` in `city.rs`, `Podium` in `podium.rs`, or `StreamedPacks` over `BAY1`/`BAYC`, `brickmap-v1` `BRK1`/`BMD1`, `LND1` landmarks, `TUN1` tunnels, and `WRL1` rules anchored around a Place's local `(0, 0, 0)` origin via `PlaceOriginFrame`) says what every cell is before anyone touches it. The edits since then say what changed. Nothing else is stored: any sector, at any coarseness, is made again on demand from the source and the edits.

## Concepts

- **Cell.** 10 cm a side at level 0. It holds a **kind**: a 16-bit number, with the material in the low 4 bits, flags in bits 4 to 7 and the palette colour in the high byte (`engine/core/src/kinds.rs`).
- **Sector.** 64 cells a side. The unit that is made, stored on the GPU and marched.
- **Level.** A copy of the world at cells 2^level times larger. The page keeps 9 levels on a desktop and 8 on a phone (`levels` in `games/voxels-world/places/sf/main/boot.ts`), so the coarsest box has cells of 25.6 m or 12.8 m.
- **History.** The ordered edits. A shared world appends them to its world file. The page holds them in `engine/page/world.ts`, and each ask to a sector worker carries the edits that reach that column.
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

## Brickmap R&D spike (`?brickmap=1`)

A standalone query-gated prototype (`engine/page/brickmap-spike.ts`, `engine/page/brickmap-spike-wgsl.ts`, `engine/page/brickmap-spike-scene.ts`, verified by `engine/test/brickmap-spike.mjs`) evaluates replacing the coupled 16-bit `Kind` 64-tree with a decoupled `4³` brickmap on a 32-sector (`256 × 128 × 256` cell) San Francisco showcase block before locking the streamed `VoxelWorldSource` pack format:

- **Decoupled topology and attributes.** Hot ray traversal and shadow rays touch only a 16-byte `BrickTopo` (`occLo`, `occHi`, `attrRef`, `mipAttr`). Surface attributes live in a separate tiered pool (`UNIFORM` inline, `PALETTE4` 32 B, `PALETTE16` 96 B, `DIRECT` 256 B) using a 32-bit `SurfaceAttr` (RGB565 albedo + 4-bit material + 4-bit roughness + 3-bit metallic + 3-bit emissive + rubble/translucent flags), cutting authored facade colour RMSE by 7.48× over the 256-colour global palette.
- **In-place GPU edits and delta sync.** Compute shaders carve cross-sector blasts directly in `BrickTopo` and incrementally rebuild only dirty brick/mid/sector mips (`2.77 ms` GPU vs `28.92 ms` CPU full-sector rebuild across 6 sectors, verified bit-for-bit across all 24,136 bricks' 64-bit occupancy masks and dirty ID set). The `5.16 KiB` `BMD1` delta packet (`16 B/dirty brick` vs `246.5 KiB` full-sector upload) is applied end-to-end onto a receiver's `BrickTopo` and verified exact against post-blast GPU state (while the benchmark reads back full `BrickTopo` only for parity verification; mid/sector mip hierarchies are re-derived incrementally from dirty bricks).
- **Area-averaged mip LODs.** Linear-RGB + roughness/metallic/occupancy filtered mips outperform discrete majority-vote `most()` by +3.81 to +4.13 dB PSNR against 4× supersampled reference renders while keeping primary raymarch speed faster than the legacy 64-tree comparator on the same views.

## What would break if a field changed

- A change to a release's manifest or tile format is listed in [the San Francisco release](/sf-release#what-breaks-if-a-format-changes).
- A change to `tree.rs` encoding must change the WGSL reader in `engine/page/march.ts` in the same commit, because the GPU reads the words directly.

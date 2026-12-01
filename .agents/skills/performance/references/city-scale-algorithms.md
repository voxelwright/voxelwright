# Algorithms at City Scale

A town or San Francisco realm holds thousands of sectors, tens of thousands of buildings, hundreds of loose bodies, and kilometres of continuous streaming. Algorithms that feel instant on a 20-entity test room fail catastrophically at city scale.

## Complexity cliffs (with Voxelwright ground truth)

| Problem | Naive cost | Voxelwright fix & measured result |
|---|---|---|
| All-pairs body collision during building collapse | O(N²): 700 lumps = ~245k pairs, **111 ms/frame** | Skip small-small pairs (<160 cells) + `SpatialHash` / flat `DynamicBvh` (`broadphase.rs`): **19 ms/frame** (`cell-engine`). |
| Street-lamp light queries per frame | O(L) over all loaded SF tiles | Bucket lamps into 125 m spatial cells (`bay.ts` `LAMP_CELL = 1250`, `lampBuckets`) for O(9) neighborhood lookup. |
| Replaying all world edits on every rebuilt sector | O(E) per sector: **20–40 ms/frame** in `world.update` during fires | Index edits per column (`World.reach`), merge contiguous rows (`merge_rows`), and size-tier compact (`World.tidy`): **3 ms/frame** (`cell-engine`). |
| Encoding large demolition waves as 1-cell `Run`s | 100k+ 5-word runs re-merged every 8 rubble edits | `BoxRun` (7 words/box, tag 5) encodes collapse waves **64–500×** more compactly (`scratch.rs:20`), and `World.tidy` preserves large merged heads until tail reaches 25% (`world.ts:530`). |
| Applying settled rubble bodies one by one | 250 bodies rebuild overlapping sectors 250 times (town stale for **15 s**) | Batch settled bodies over up to **180 ms** before applying as one edit (`cell-engine`). |
| Re-tracing every shadow when fire edits a street | Throwing away spoiled sun tiles tripled march time (**33 ms**) | Keep spoiled tiles in use until redrawn incrementally, 2 spoiled tiles/frame: **12.6 ms** (`cell-engine`, `sun.ts`). |
| Material-aware blast check calling `hash3` per voxel | O(V) hash calls across the full bounding cube | Precompute per-material inner/outer squared radii (`scratch.rs` `BlastBounds`), skipping `hash3` everywhere outside the ragged shell. |

## Spatial structures

- **Grid / spatial hash (`broadphase.rs` `SpatialHash`, `bay.ts` `lampBuckets`).** Best when objects have bounded, similar sizes (debris lumps, street lamps, parked cars). O(1) insert/query, zero tree rebalancing, cache-friendly flat buckets. Watch out for huge objects spanning many cells — put oversized objects in a separate list or BVH.
- **Flat Dynamic BVH (`broadphase.rs` `DynamicBvh`).** Best for mixed-size rigid bodies and ray/frustum queries. Store nodes in a flat `Vec` indexed by `u32` (never pointer-chased `Box<Node>`) so tree traversals stay cache-friendly and allocation-free across 120 Hz steps.
- **Clipmap / wrapped toroidal grids (`world.ts` `Level`, `sun.ts` `SunMaps`).** A fixed ring of slots indexed by `mod(coord, grid)` means camera motion only invalidates edge slices and moves zero existing data. Always track per-slot coordinates (`key` / `held`) so wrapped slots are cleanly invalidated before reuse.
- **Simulation islands (`broadphase.rs` `IslandSolver`).** Union-Find groups interacting bodies so sleeping heaps cost zero solver iterations until woken by a contact or blast.

## Incremental work and time-slicing

Every non-trivial background job must be **bounded per frame** against the active frame budget:
- **Adaptive GPU budget slicing (`main.ts` `sunMost`).** A single 64×64 sun tile casts 4,096 rays (0.4–3.5 ms); drawing 8 while moving dropped 1 in 12 frames (`cell-engine`). `sunMost` budgets `SUN_SHARE = 1 / 12` of the frame while moving, accumulating `owed` credit divided by measured `tileMs`.
- **Bounded simulation catch-up (`bodies.rs` `STEPS = 3`, `FEW_STEPS = 12`).** Clamping fixed steps per call prevents the spiral of death (slow frame → more substeps → slower frame): time beyond the cap slows motion instead of freezing the page.
- **Frame staggering (`main.ts` `resetWarmFrames`).** Spread expensive post-reset hydration (world cut, street repopulation, neighborhood load) across consecutive frames instead of spiking one frame.
- **Incremental compaction (`world.ts` `World.tidy`).** LSM-style size-tiered compaction avoids O(N²) re-merging of a 100k-run history whenever a few small rubble edits arrive.
- **Worker queue caps (`world.ts` `World.send`, `w.busy < 2`).** Keep worker queues shallow (1–2 in-flight asks) so priority order (`replan`, nearest & stale first) reacts immediately when the camera turns, instead of draining stale tasks queued 3 seconds ago.

## High-water-mark reclamation (preventing slow leaks over kilometres)

City-scale travel exposes leaks invisible in static scenes (`test/webkit-footprint.mjs` measures footprint per kilometre driven across 7 SF districts):
- **Evict by fixed tier budget (`bay.ts` `BUDGETS`).** Every spatial cache (`bytesHeld`, `packCache`, `lampBuckets`, `streetSquares`, `Ground::kept`) must enforce a byte or entry cap per tier (`phone`, `tablet`, `desktop`) with LRU or distance eviction.
- **Shrink Wasm scratch buffers after outlier spikes.** Wasm linear memory never shrinks at the OS level, but shrinking oversized `Vec`s (`edits_room` > 524,288 → 65,536; `Scratch::start_raw` `fine` > `KEPT_BLOCKS = 1024`) returns address space to `dlmalloc` so future allocations reuse it instead of calling `memory.grow()`.
- **Cap peak entity counts.** Past `DEBRIS = 120` loose bodies (and tier `maxBodies` / `maxFires` in `BUDGETS`), small fragments become dust (`cell-engine`). Never let player actions create unbounded per-frame work.

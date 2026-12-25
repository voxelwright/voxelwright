# Streaming at speed: engine principles and ours

Read before changing how the world streams round a fast eye (`engine/page/world.ts`, `engine/page/far.ts`, `engine/page/worker.ts`, `engine/page/stream-traversal.ts`), before blaming a hitch on streaming, or before adding a prefetch.

## Core open-world streaming principles

1. **Always keep a stand-in so a late asset is a softer picture, never a hole.** Hierarchical LOD chains pair every detailed block with coarser parents (and Unreal's World Partition keeps HLODs for unloaded cells via `wp.Runtime.HLOD` [UE-WP]). Never block rendering on a fine sector when a coarser stand-in exists.
2. **Lead the request with velocity and look direction.** Streaming sources carry both position and forward/velocity vectors so cells ahead of travel outrank cells behind the camera (Unreal's `FWorldPartitionStreamingSource` `Velocity` and `wp.Runtime.RuntimeSpatialHashCellToSourceAngleContributionToCellImportance` [UE-WP]).
3. **Budget streaming work in milliseconds per frame.** Cap per-frame async loading, upload bytes, and registration/eviction work (Unreal's Async Loading Time Limit, Actor Initialization Update Time Limit, and `wp.Runtime.MaxLoadingStreamingCells`, default 4 [UE-streaming, UE-WP]).
4. **Degrade detail rather than stalling frames.** When traversal outruns decode or build throughput, lower requested LOD rather than blocking the frame (the opposite of Unreal's optional "Block on Slow Streaming" [UE-WP]).
5. **Match prefetch radius to max traversal speed.** Unreal defaults to 128 m cells and 256 m loading range (3.2 s of warning at 80 m/s [UE-WP]). Cap top vehicle speed or scale prefetch lead if storage/decode throughput cannot keep the road ahead whole.

## Our streamer architecture

- **Near world (`engine/page/world.ts`, `engine/page/stream-traversal.ts`, `engine/page/sector-upload.ts`):** Nested boxes of 16×8×16 sectors (6.4 m per sector at level 0), each level twice the last, biased along camera travel (`ClipmapCenterBias`, `BreadcrumbTrail`, `TurnBurstController`, `#1617`). Workers (`engine/page/worker.ts`) build sectors in Wasm and return transferable buffers; the main thread uploads via slab-bucketed `Pool` + `SectorUploadRing`. Column edit compaction runs off the main thread via `engine/page/tidy.ts` (`planTidy`, `mergeRows`, worker `TidyAsk`).
- **Far world (`engine/page/far.ts`):** Banded tiles fetched, unpacked on a worker, and uploaded under per-frame budgets (`UPLOAD_BUDGET_MS = 3`, `UPLOAD_BUDGET_BYTES = 1_500_000`), ranked by `prefetchAway` toward where the eye is heading. Near-field `bay` L0/L1 fetches always outrank `far/*`.
- **Stand-ins & sun maps:** Any unready fine sector renders from the next coarser box, then the far model — never a hole. Moved sun-map slices redraw incrementally under `sunMost` (`SUN_SHARE = 1 / 12` in `games/voxels-world/places/sf/main/frame-budget.ts`).

## High-speed traversal targets & lessons (`#1616`–`#1623`)

- **Targets (60–180 mph through unscripted turns):** zero LOD collapse or horizon snapping, `p99 <= 16.6 ms` desktop / `33.3 ms` phone, `<= 25 ms` max hitch, `wholeAhead(L0) >= 40 m`, complete 20/40 cm architecture for 100–150 m in all directions, visual-before-collision lockstep, and smooth LOD cross-fades.
- **Bandwidth cap:** A 6 km cold cross-city drive stays `<= 45 MB` / `<= 75` requests on phone (`<= 65 MB` / `<= 110` on desktop; `0` warm requests), with OPFS caches keyed by content `sha256`.
- **Demand scaling (`engine/test/stream-sim.mjs`):** A 16-sector box moving straight and level requests ~2.5 columns/m at L0 (~5/m across levels, ~7–9/m diagonally or over hills). Keep worker queues shallow (`w.busy < 2`) so turning 180° immediately reprioritizes asks ahead of the new heading instead of draining stale work.
- **Separate streaming from GPU stalls before blaming the streamer.** Historically, hitch clusters attributed to tile swaps turned out to be GPU queue backlogs or synchronous main-thread work (such as main-thread edit compaction before moving `tidy.ts` onto makers, or main-thread tile decoding). Always verify with `node engine/test/play-gate.mjs --trace` and `scripts/stream-bench.mjs` whether late frames correlate with stream uploads or GPU/main-thread stalls.

## Sources

| Tag | Source | Status |
|---|---|---|
| UE-WP | Epic, [World Partition](https://dev.epicgames.com/documentation/en-us/unreal-engine/world-partition-in-unreal-engine) | Opened |
| UE-streaming | Epic, [Streaming settings in the project settings](https://dev.epicgames.com/documentation/en-us/unreal-engine/streaming-settings-of-the-unreal-engine-project-settings) | Opened |
| UE-API | Epic, `FWorldPartitionStreamingSource` (`Velocity`, `bUseVelocityContributionToCellsSorting`) | Snippet |

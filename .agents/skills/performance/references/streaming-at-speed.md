# Streaming at speed: how shipped engines do it, and what ours measured

Version 1, 2026-12-05 (#704, Gate 3 lane F2). Read before changing how the world streams round a fast eye
(`engine/page/world.ts`, `far.ts`, `worker.ts`), before blaming a hitch on streaming, or before adding a prefetch.
Every line cites what was opened. *(recall)* marks what was not re-read; use it as direction, never as a constant.
*(not opened)* marks a source that exists and could not be read from here.

## What the sources say

**The oldest fix is to slow the player.** Obbe Vermeij, technical director on GTA III: streaming "was the hardest
technical challenge during the development of GTA 3"; with it too slow, "players could see low-detailed buildings and
missing roads". Models were placed closer together on the disc and common ones repeated, memory was defragmented by
moving models "all the time", and when that was not enough: "The artists changed the road layout to slow the player
down" and "we increased the drag (air resistance) on the vehicles 5% or so. Hardly noticeable but it helped". Flying
was left out for the same reason [Vermeij]. GTA V still does it: planes "are way too fast for the streaming system,
that's why their speed has been greatly reduced on purpose", and "When flying, meshes are also drawn at a lower LOD
than when walking/driving to relieve the pressure on the streaming" [Courrèges]. Insomniac's Spider-Man on PS4, as
Mark Cerny put it: "No matter how powered up you get as Spider-Man, you can never go any faster than this, because
that's simply how fast we can get the data off the hard drive" [Cerny, via a search summary of Tom's Hardware;
the article and Wired's original *(not opened)*].

**A stand-in is always there, so a late asset is a soft picture and never a hole.** Vice City loaded "the detailed
versions of buildings only if the player was not flying" [Vermeij]. GTA V's map data pairs each detailed entity with
a parent of lower detail drawn past its distance (`LODTYPES_DEPTH_HD` under `LODTYPES_DEPTH_LOD`; "ChildLodDist = HD
entity LodDist") [FiveM-LOD]; community tools show the pattern going on for further, coarser levels *(recall: the
SLOD1 to SLOD4 names; the FiveM page names only HD and LOD)*. "Some really vast portions of the world are rendered in
a single draw call" [Courrèges]. Unreal's World Partition keeps HLODs for cells that are not loaded
(`wp.Runtime.HLOD`: "Set to `0` to show the world without HLODs") [UE-WP].

**The request carries where the eye is going, not only where it is.** RAGE's script API takes a velocity with the
streaming focus (`setFocusPosAndVel(x, y, z, velocityX, velocityY, velocityZ)`) and has load scenes that take a
position, a direction and a radius (`newLoadSceneStart`, seven floats) [RAGEMP]. It also has a family named for
recorded request lists (`prefetchSrl`, `beginSrl`, `setSrlTime`, `endSrl`) [RAGEMP: names and signatures only, the
pages have no descriptions] *(recall: "SRL" is read by modders as a streaming request list recorded along a
cutscene's camera and played back ahead of time)*. Unreal: "Streaming sources are components that define a position
in the world and trigger the loading of cells around them"; a source has a priority and a shape list, and
`wp.Runtime.RuntimeSpatialHashCellToSourceAngleContributionToCellImportance` weights cells by the angle between the
source's forward vector and the cell [UE-WP]. `FWorldPartitionStreamingSource` has a `Velocity` and a
`bUseVelocityContributionToCellsSorting` flag [UE-API, via a search summary; the page itself would not render].

**Work is budgeted in milliseconds a frame, and the budget is a setting.** Unreal: Async Loading Time Limit,
"Maximum amount of time to spend doing asynchronous loading, in miliseconds per frame"; Actor Initialization Update
Time Limit, "Maximum allowed time to spend for actor registration steps during Level streaming, in miliseconds per
frame"; Component Unregister Update Time Limit, the same for leaving; granularities that set how often the limit is
checked; and a Priority Async Loading Extra Time for a load that must not wait [UE-streaming].
`wp.Runtime.MaxLoadingStreamingCells`: "Limits the number of World Partition streaming cells that load at the same
time. 4 by default" [UE-WP]. RAGE's script API has budget switches by name (`setReduceVehicleModelBudget`,
`setVehiclePopulationBudget`, `setPedPopulationBudget`) [RAGEMP, names only].

**When the stream falls behind, the engine chooses what gives.** Unreal's "Block on Slow Streaming": "Blocks loading
when the cells of this partition are not loading fast enough" (a hitch chosen over a hole), per partition and per
source [UE-WP]. GTA V hides a camera jump: on a character switch "the streaming system is suddenly overloaded" and
"needs 5 seconds to sort things out and catch-up", covered by a zoom-out and zoom-in [Courrèges].

**Sizes.** Unreal's defaults: cells of 128 m ("12,800 cm by default") and a loading range of 256 m ("25,600 cm by
default") [UE-WP]: two cells of warning. At 80 m/s that is 3.2 s.

**Storage sets the ceiling, and SSDs moved it.** Playground Games on Forza Horizon 5: "we don't have to factor in the
limitations of a spinning disk"; "I don't think we'd ever pushed how much we could rely on SSDs to stream in data";
optional high-detail textures "sit outside our normal streaming portions" because "SSDs can handle these kinds of
processes better than our own streaming systems" (Gareth Harwood); on the Xbox One's drive "we had to be very
conscious of loading times" (Mike Brown) [PCGamesN]. Digital Foundry's Forza Horizon 5 interview and Playground's
own talks on streaming *(not opened: Eurogamer refuses this fetcher; no Playground streaming talk was found)*.
Insomniac's "Marvel's Spider-Man: A Technical Postmortem" (Elan Ruskin, GDC 2019) has a section on streaming, and
"Streaming in Sunset Overdrive's Open World" (GDC 2015) is its ancestor [GDC-SM, GDC-SO: abstracts only; the talks
are video and were *(not opened)*]. *(recall, from the 2019 talk: the city is cut into square zones streamed round
the player, the worst-case drive throughput set the top traversal speed, and assets were at first repeated in zones
to save seeks, which is what would not fit on the disc.)*

## Our streamer, as the code has it

- **Near world** (`world.ts`): nested boxes of 16 x 8 x 16 sectors, each level twice the last (a sector is 6.4 m at
  level 0), centred on the eye. A box's origin moves a sector at a time; the face it gains is asked of the makers
  (`replan`, nearest first; `send`, two columns in flight a maker, eight makers on a desk), made in wasm on worker
  threads (`worker.ts`), and taken in on the page's thread in `Worker.onmessage` (`take`: one `queue.writeBuffer` a
  sector into the pool). Boxes past the far model's handover are not made where the far model covers them.
- **Far world** (`far.ts`): tiles of faces in bands, fetched, unpacked on a worker, and uploaded under a budget
  (`UPLOAD_BUDGET_MS = 3`, `UPLOAD_BUDGET_BYTES = 1_500_000` a frame, #255). Their order already leads the eye:
  `prefetchAway` ranks a tile by the nearer of its distance from the eye and from where the eye is heading (#651).
- **The stand-in** is the next coarser box, then the far model: a sector not yet here is drawn coarser, never as a
  hole. The sun's maps for a box that moved are aged and redrawn a few tiles a frame under `sunMost`.
- So of the five techniques above we have the stand-in, the far model's lead and the far uploads' budget. The near
  boxes have no lead and their uploads no budget.

## What we measured

**The Gate 1 and Gate 2 races (six rings, 69,493 frames; no stream probe yet).** The hitch clusters were tagged
`TILE_SWAP`. Read again from the rings (`~/.cache/vw-704/gate1`, `gate2`):

- `TILE_SWAP` was set on 21 to 54% of all frames of a race. A frame of 2 targets or more was as likely without it as
  with it: with it 0.1 to 0.9% of frames, without it 0.1 to 1.1%, lower with the bit in three of the six races. The
  bit placed nothing.
- The lost time was not in the frame. Late frames followed about 8 ms of frame work, the run's ordinary figure;
  `tileUnpackMs` had a mean of 0.2 ms; the whole excess was in `gapMs`, between frames.
- A box's origin moving (worked out from the eye's place, for every level) was not followed by more late frames in
  the half second after it in three races at any level. In two more the rate was at most 3.4 points higher (level 4,
  q30-1). In the sixth (Gate 1's p60b) it was 5.8 points higher at level 0, but that car stood wrecked for 8,907
  frames at 1.8% late, which is what "not moving" compares against there.
- The late rate fell with speed. Over the six races, by the eye's speed over the half second before: under 1 m/s
  3.5% of frames late, 1 to 5 m/s 24.2%, 5 to 10 m/s 12.8%, 10 to 15 m/s 3.5%, 15 to 20 m/s 3.3%, over 20 m/s 3.2%.
  The stream's work is proportional to speed (4.7 columns a metre, below). The clusters are where the car crawls: the
  east portal at 3 to 7 m/s, the bus stop at 3,893 m, the pilot backing off a wall.
- The same clusters did not recur at the same metres from race to race.

So the Gate 2 clusters were not the stream's. What they were is in the bench's and the race's classes below.

BENCH

**What the stream asks for at a speed (the simulator, `engine/test/stream-sim.mjs`; the page's own planner).** Four
near boxes of 16 sectors a side ask for 4.7 columns a metre of travel (2.5 from the finest box, half as many from
each coarser), whatever the frame rate: 94 columns a second at 20 m/s, 188 at 40, 375 at 80. Eight makers can make
`8000 / ms` columns a second at `ms` a column, so the stream keeps up to `1700 / ms` m/s. Past that the finest box
suffers first: at 80 m/s with 40 ms columns it is whole only 14 m ahead of the eye (0.18 s of travel) where its reach
is 56 m. Under 1% of what the makers make is wasted on sectors that have left the box.

SIMREAL

## Each technique against what we measured

MAPPING

## Sources

| Tag | Source | Status |
| --- | --- | --- |
| Vermeij | Obbe Vermeij's posts on GTA III's streaming, as quoted in 80 Level, [GTA 3 Developer Explained Why He Had To Slow Players Down](https://80.lv/articles/gta-3-developer-explained-why-he-had-to-slow-players-down/) (26 April 2024) | Opened (the article; the posts it embeds were not in the fetched text) |
| Courrèges | Adrian Courrèges, [GTA V - Graphics Study - Part 2](https://www.adriancourreges.com/blog/2015/11/02/gta-v-graphics-study-part-2/) (2 November 2015), "Level of Detail" and "Asset Streaming". A frame analysis from outside Rockstar | Opened |
| FiveM-LOD | Cfx.re docs, [Assets manual, part 6: LODs](https://docs.fivem.net/docs/assets-manual/beginner-series/part-6/). Community documentation of GTA V's map data | Opened |
| RAGEMP | RAGE Multiplayer wiki, [Streaming::setFocusPosAndVel](https://ragemp2wiki.pages.dev/streaming-setfocusposandvel) and the pages for `newLoadSceneStart`, `prefetchSrl`, `setSrlTime`, `beginSrl`, `endSrl`, `setHdArea`, `setReduceVehicleModelBudget`, `setVehiclePopulationBudget`, `setPedPopulationBudget`. Community documentation of the game's script natives | Opened (signatures only; no descriptions on the pages) |
| UE-WP | Epic, [World Partition](https://dev.epicgames.com/documentation/en-us/unreal-engine/world-partition-in-unreal-engine) | Opened |
| UE-streaming | Epic, [Streaming settings in the project settings](https://dev.epicgames.com/documentation/en-us/unreal-engine/streaming-settings-of-the-unreal-engine-project-settings) | Opened |
| UE-API | Epic, [FWorldPartitionStreamingSource](https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Engine/FWorldPartitionStreamingSource) | Not opened (the page rendered empty); the two member names come from a search summary |
| PCGamesN | Samuel Willetts, [Forza Horizon 5's design made possible by gaming SSDs](https://www.pcgamesn.com/forza-horizon-5/gaming-ssds-graphics-design) (5 November 2021), quoting Mike Brown and Gareth Harwood of Playground Games | Opened |
| Cerny | Mark Cerny on Spider-Man's speed and the hard drive, reported by [Tom's Hardware](https://www.tomshardware.com/news/sony-demos-playstation-5-storage-spider-man,39395.html) from Wired's April 2019 interview | Not opened (the quote is from a search summary) |
| GDC-SM | Elan Ruskin, [Marvel's Spider-Man: A Technical Postmortem](https://gdcvault.com/play/1026496) (GDC 2019), [video](https://www.youtube.com/watch?v=KDhKyIZd3O8) | Abstract opened; the talk not opened |
| GDC-SO | Elan Ruskin, [Streaming in Sunset Overdrive's Open World](https://gdcvault.com/play/1022268/Streaming-in-Sunset-Overdrive-s) (GDC 2015) | Abstract opened; the talk not opened |
| DF-FH5 | Digital Foundry's Forza Horizon 5 tech interview (Eurogamer) | Not opened (the host refuses this fetcher) |

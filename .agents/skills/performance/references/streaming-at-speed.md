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
  (`replan`, nearest first; `send`, two columns in flight a maker), made in wasm on worker
  threads (`worker.ts`), and taken in on the page's thread in `Worker.onmessage` (`take`: one `queue.writeBuffer` a
  sector into the pool). A column past the far model's handover that the far model covers is not sent to a maker,
  but it is still planned and counted. Six makers on this M1 Pro (the tier's count, less two of the machine's cores).
- **Far world** (`far.ts`): tiles of faces in bands, fetched, unpacked on a worker, and uploaded under a budget
  (`UPLOAD_BUDGET_MS = 3`, `UPLOAD_BUDGET_BYTES = 1_500_000` a frame, #255). Their order already leads the eye:
  `prefetchAway` ranks a tile by the nearer of its distance from the eye and from where the eye is heading (#651).
- **The stand-in** is the next coarser box, then the far model: a sector not yet here is drawn coarser, never as a
  hole. The sun's maps for a box that moved are aged and redrawn a few tiles a frame under `sunMost`.
- So of the techniques above we have the stand-in, the far model's lead and the far uploads' budget. The near boxes
  have no lead and their makers are asked once a frame, unless the two switches of #704 are on (below).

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

So the Gate 2 clusters were not the stream's.

**The streaming bench on a quiet GPU (`scripts/stream-bench.mjs`; M1 Pro, Chrome 158, 1280 x 720 on a 60 Hz
display, Quality, every GPU turn held; one run a speed, so read differences of a few late frames as noise).**

| Speed | Frames | Late (1.5 targets or more) | 2.5 targets | Columns taken a second | Makers busy (of 6) | Pool written | GPU done, median / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 m/s | 1,353 | 0 | 0 | 0 | 0 | 0 | 26.6 / 33.7 ms |
| 20 m/s | 7,067 | 56 (0.8%) | 1 | 179 | 1.76 | 12.4 MB/s | 35.7 / 95.9 ms |
| 40 m/s | 3,524 | 42 (1.2%) | 0 | 285 | 3.01 | 21.5 MB/s | 35.6 / 98.1 ms |
| 80 m/s | 1,776 | 13 (0.7%) | 0 | 293 | 3.71 | 26.0 MB/s | 33.9 / 61.1 ms |

- Standing, no frame was late. Moving, about 1% were, at 20 m/s and at 40. (The 80 m/s row is weaker: the stream was
  behind, so the picture was coarser, and the rail's eye was inside something at 10 of 116 samples.)
- Standing was measured at the start line only, where the GPU's done time is ordinary moving too. So a stretch that
  is slow on the GPU while moving (below) is not yet told apart from GPU work that comes with moving through it: the
  next measurement is the bench standing there (`--speeds 0 --from 500`).
- A late frame was no likelier with stream work in its interval (0.7% of 4,572 at 20 m/s) than without (1.0% of
  2,494).
- The page's thread spent at most 2.5 ms of an interval taking sectors in and 2.5 ms uploading far tiles.
- The frame before a late frame took a median of 96 ms to be done on the GPU, against the run's 35.7 ms. Late frames
  sit where the GPU's done time holds near 100 ms for dozens of frames on end, with a refresh missed every eight to
  ten frames whether or not anything was streamed in them: 400 to 600 m at all three speeds (4 to 8% of frames late
  there), 3,600 to 4,000 m at two of three, 2,600 to 2,800 m. The GPU queue is behind there, bound to the place and
  not to what was streamed in those frames.
- At 40 and 80 m/s the thread was held on three late frames by a `requestAnimationFrame` callback in `bay.js`
  (36 ms late at 80 m/s): `scheduleMainTake`, the page's own core taking a tile in on the page's thread. None at
  20 m/s. It is the one place the bench saw a tile decoded on the page's thread delay a frame.
- Two frames of 84 ms at 20 m/s (1,433 m and 4,130 m) followed 57 ms in `World.update` itself, and the stretch through
  the tunnel has an update of 10 to 14 ms every eleven frames. That is the stream's, on the page's thread, in the
  frame. Timed in the later runs, it is `send`'s `tidy`: a column's edits merged on the page's thread (`merge_rows`
  in the page's own core). Over the six later passes it took 28 to 60 ms four or five times a pass between 1,000
  and 1,300 m (the approach to the tunnel) in three of them, and once near 3,970 m or 3,630 m in the other three.
  `World.update`'s parts add up to the pace ring's `tileUnpackMs` to a tenth of a millisecond. In the two races its
  most was 7.7 and 9.6 ms.
- The makers were half idle while the stream fell behind. From 40 to 80 m/s the columns taken a second stayed at
  285 to 293, with sectors wanted on 95% and 99.9% of frames and 3.0 and 3.7 of 6 makers busy. Asks left once a drawn
  frame (`update`), two a maker: twelve a frame, 360 a second at 30 fps, however fast a maker answers (10 to 13 ms a
  column).

**Two races with both probes on (`scripts/stream-bench.mjs --race`; the same machine and display, quiet GPU, one
race each way, so only the stream's own figures are read as a difference).**

| | Asked as makers answer, led (now) | Asked once a frame, by distance (before) |
| --- | --- | --- |
| Frames, late, at 2.5 targets | 10,187, 241 (2.4%), 3 | 9,355, 285 (3.0%), 3 |
| No refresh offered: the GPU queue / the compositor | 132 / 75 | 185 / 76 |
| The thread held | 32, three of them `Worker.onmessage` in `main.js` for 73 to 145 ms | 24, three of them the same for up to 136 ms |
| Late with stream work in the interval / without | 2.3% / 2.4% | 3.1% / 3.0% |
| Frames with sectors wanted | 28.9% | 50.8% |
| The finest box whole ahead of the eye, 5th percentile | 46.4 m | 41.6 m |

- A race's late frames are the GPU's: 468 of 526 had no refresh offered with the thread free, and the frame before
  took a median of 108 to 113 ms to be done on the GPU against the races' 42 to 50 ms.
- The frames of 2.5 targets were the page's thread held 73 to 145 ms in a worker's message handler in `main.js`,
  with the car at 18 to 20 m/s (the browser names the script and not the function: `main.ts` has the mover's, its
  shadow's and the smoother's; the world's makers answer in `world.js`), and one stretch at 896 m with the GPU ten
  frames behind (done after 266 to 358 ms).
- By Gate 2's clusters, every late frame counted: 2,700 to 2,800 m was late on 7.7% and 8.2% of frames in the two
  races (no refresh offered, the car at 7 to 12 m/s) and is the one cluster that recurred. 200 to 600 m and 3,600 to
  3,800 m were at the races' own rate (1.7 to 3.3%). 1,100 to 1,400 m and the east portal had 11 and 4 late frames
  in one race and none in the other.
- The late rate by the eye's speed fell as in the Gate rings: before, 16% under 5 m/s and 0.9% over 20 m/s.
- The stream cost the thread 10.2 ms in its worst interval, and a late frame was no likelier with it.

**The two switches both ways on the rail (one build, one GPU turn, the switches on first; one run each).**

| Speed | Switches | Late | Columns a second | Makers busy | Frames with sectors wanted | Finest box whole ahead, 5th percentile | GPU done p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 80 m/s | off | 13 (0.7%) | 296 | 3.54 | 99.9% | 8 m (0.08 s) | 55.8 ms |
| 80 m/s | on | 21 (1.2%) | 591 | 5.53 | 99.6% | 41.6 m (0.44 s) | 94.5 ms |
| 40 m/s | off | 28 (0.8%) | 288 | 2.88 | 94.2% | 28.8 m (0.68 s) | 90.4 ms |
| 40 m/s | on | 39 (1.1%) | 368 | 3.29 | 71.7% | 44.8 m (1.02 s) | 98.1 ms |
| 20 m/s | off | 45 (0.6%) | 172 | 1.58 | 59.3% | 40 m (1.87 s) | 97 ms |
| 20 m/s | on | 64 (0.9%) | 188 | 1.77 | 40.3% | 44.8 m (2.17 s) | 99.2 ms |

- Asked as they answer, the makers took twice the columns at 80 m/s and the finest cells reached five times as far
  ahead. That is what the switch is for, and what was predicted before the run.
- More frames were late with the switches on at every speed. The off runs agree with the first bench (13, 42 and 56
  late at 80, 40 and 20 m/s), so the off spread is 13 to 13, 28 to 42, 45 to 56, and on is above it at 80 and 20.
  It was not predicted. Two things could do it and the run does not tell them apart: the finer picture costs the GPU
  more (done p95 55.8 to 94.5 ms at 80 m/s), and `tidy` then runs in the makers' message handlers (36 to 60 ms in
  the worst interval). The on arm also ran first each time. So both switches ship off.

**What the stream asks for at a speed (the simulator, `engine/test/stream-sim.mjs`; the page's own planner).** A
box of 16 sectors a side that moves a sector gains a face of 16 columns, so a metre of straight, level travel asks
2.5 columns of the finest box and half as many of each coarser: 5 a metre for nine boxes. On Course 1 it measured 9
a metre (179 a second at 20 m/s): the course runs across the grid, and a box that moves up or down a hill gains a
whole layer. The simulator replaying the bench's own eye track (`--track`) asks 6.9 a metre. Makers that take `ms` a
column make `1000 * makers / ms` columns a second when they are never idle: 470 a second for six at 12.7 ms, against
360 asked once a frame. Past the makers' reach the finest box suffers first: at 80 m/s with eight makers at 40 ms it
was whole 11 m ahead of the eye (0.14 s of travel) of its 51 m reach. Under 1% of what the makers make is wasted on
sectors that have left the box.

## Each technique against what we measured

| Technique | Ours, and what the measurement says |
| --- | --- |
| Slow the player to the stream | Not needed at race speeds: at 20 m/s the stream keeps up with 1.8 of 6 makers. It falls behind from about 32 m/s asked once a frame (290 columns a second at 9 a metre). |
| A stand-in is always there | We have it (the next coarser box, then the far model), which is why a stream that falls behind showed no late frames, only coarser cells ahead. Keep it: never block a frame on a sector. |
| The request leads the eye | The far model had it (#651). The near boxes can order their asks by the nearer of the eye and where it is heading (`world.ts` `askAway`, `?nearlead=1`). It changes nothing until the makers are past their reach; then, in the simulator, the road ahead stays whole. Not measured alone in the browser. |
| Budgets a frame | The far uploads have one (#255) and need it: one far tile is up to 5 MB. Sector uploads measured 2.5 ms an interval at most and were not given one. The stream work that does overrun a frame has no budget: `tidy`, up to 60 ms in one call. It is the first thing to fix: merge on a maker, or keep a column's merged edits when it leaves the box so they are not merged again each pass (not yet tried). |
| Choosing what gives when behind | We give detail, never time: a late sector is drawn coarser. Unreal's "block on slow streaming" is the opposite choice, and wrong for a race. |
| Storage sets the ceiling | Not ours: tiles come from the HTTP cache and packs. Our ceiling is how often the makers are asked (once a frame: 290 columns a second) and then their time (9 to 13 ms a column on worker threads). |
| Recorded request lists along a known path | Not built. A race's line is known before the countdown; the stream could be warmed along it. Only worth it if a race needs more than the lead gives. |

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

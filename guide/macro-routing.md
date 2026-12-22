---
title: City routing for racers and police
description: How rival racers and police plan a route across all of San Francisco in under a millisecond, round craters, rain and traffic, and hand it to the cars' local driving.
---

A rival racer or a police car needs a route across the whole city, often several times a second. Searching the street graph's every bend would be too slow, so the city's roads are folded into a graph of junctions alone, and the route is planned on that. The car's own local driving still steers, changes lanes and goes round a crater it meets. The route only tells it which way to turn at each junction.

For how cars drive locally, see [living things and people](/living). For where the street graph comes from, see [the city pipeline](/city-pipeline).

## The junction graph

[junction_graph.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/junction_graph.py) reads the per-square street graphs and folds each run of road segments with one way on and one way off into one directed edge between two junctions. It needs only Python's standard library:

```sh
python3 engine/bay/junction_graph.py <folder of square graphs> <out.vjg>
```

Each edge keeps its length, its narrowest lane count, a speed class from service road (0) to motorway (7), the turns allowed at its end, and its first and last road (so a route step names the `way/a/b` road a car drives). It also keeps a line simplified to within 1.5 m, so a crater can be placed against it and a car snapped onto it. Its flags mark tunnels, bridges, alleys, one-way roads and destructible shortcuts. A destructible shortcut is a car-free carriageway, such as Market Street or a busway, or a pedestrian plaza: a road a racer or police car can force through and a civilian never takes. A car may turn round only at a dead end.

Over the 155 squares of the pinned release, 191,971 road segments fold into 19,343 junctions and 47,514 edges. With turn restrictions obeyed and closed tunnels left out, 94% of edges can reach one another. The file is `VJG1`, little-endian, with every section padded to 8 bytes. Its layout is written at the top of the Python file.

### In the release

[sf/build.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/build.mjs) folds the graph from the release's own street graphs (the street graph files its manifest lists), through [sf/junctions.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/junctions.mjs). It writes the result beside the road's marks as `<out>/bay/junctions.bin` and names it in the realm record (`street.junctions`). The fold takes about 10 s. Its result is kept in `~/.village/engine/sf/junctions/`, keyed by the exporter's source and the digests of the release's graph files, so a rebuild of the same release reuses it. A build that cannot make the graph fails. The deploy serves `bay/` files Brotli-compressed with the rest of the bay's files.

The page asks for the graph only when a race starts. `loadJunctionRouter` in [junction-graph.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/junction-graph.ts) has a worker ([junction-maker.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/junction-maker.ts)) fetch the file, read it and build the router's reachability and landmark tables, then transfer the arrays; the page's thread only adopts them (`new JunctionRouter(graph, { tables })`). The router is made once and every later caller has the same one. Without a worker it builds on the page's thread and warns that it does. `loadJunctionGraph` fetches the file once and rejects with the reason when the answer is not 200, the file is not a `VJG1` graph, or 15 s pass. A failure is not kept, so the next race asks again.

What the pinned release's graph costs, measured in Node by `junction-release.mjs` (times on a Mac busy with other checks; the bytes and memory do not depend on load):

| | |
| --- | --- |
| On the wire | 3,971,504 bytes (3.79 MiB) raw, 1,244,534 bytes (1.19 MiB) as Brotli at quality 11 |
| Reading the file | about 14 ms warm |
| Building the router (16 landmarks; tables for the shared floor and for racer, interceptor and emergency) | about 270 ms warm, about 600 ms cold, in the worker |
| Passing through the young generation while it reads and builds | 167 MiB, in the worker |
| The page's thread adopting what the worker sends | about 5 ms and 0.7 MiB |
| Held once built | 21.9 MiB: 20.1 MiB of typed arrays and 1.8 MiB of JS heap |

The street opens the Broadway Tunnel to the router (`openWays`, street.ts `BROADWAY_BORE_WAY`), as it opens the tunnel's road to its cars where the land has the bore; every other tunnel stays closed to routing.

The 21.8 MiB counts against the phone's JS budget (the `js` entry of `BUDGET`, 450 MiB, in [phone-memory.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/phone-memory.mjs)) and its page total (`total`, 1200 MiB), from the first race on: the graph and the router stay until the page closes, so later races start without a fetch.

## The router

`JunctionRouter` in [junction-graph.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/junction-graph.ts) plans routes with A*. It is guided by distance bounds to 16 landmarks, which never overestimate. It searches edge by edge, so turn restrictions hold. Costs are live:

| Input | How it is set | Effect |
| --- | --- | --- |
| Congestion | `setCongestion(edge, 0..1)` | A fully congested edge costs up to five times its free time, weighted by driver |
| Rain | `rain`, 0 to 1 | Slower on steep, narrow and unpaved roads |
| Craters and rubble | `addCrater` and `removeCrater`, or `block(edge, closed)` | Roads in the radius are closed; the rim adds seconds |
| Driver | the archetype passed to `route` | Speed, class preferences, turn costs, and whether shortcuts are allowed |

The archetypes are those of [traffic-ai.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/traffic-ai.ts) (`cautious` to `emergency`) plus `racer` and `interceptor`. Only `emergency`, `racer` and `interceptor` take shortcuts. Racers, interceptors and emergency vehicles get landmark tables of their own by default, so their searches are tightest; other drivers share one table.

A search uses weight 1.15: a route is at most 1.15 times slower than the fastest, and found sooner. A search that has not arrived after 1,200 edges restarts at 2.5 times that weight. This bounds the slowest searches, such as those congestion hides from the landmarks. On the release with rain, congestion and 24 craters live, routes come out 8% slower than the fastest on average, never more than 1.66 times in the test, and never more than 2.9 times by construction.

Where every allowed way on from an edge is closed, whether by a crater, a closed tunnel or a shortcut the driver may not take, the route turns round or takes any open exit, as the local traffic's anti-deadlock does. With no craters this happened on 8 of about 13,700 random routes, all of them turning round before a closed tunnel.

<Note>
The router allocates nothing once it is warm: no objects, no strings and no boxed numbers in the search. Results come back in typed arrays and in getters (`cost`, `nearX`, `nearZ`). Keep new code in the search that way: pass integers to calls that are not inlined, and use `Math.sqrt` rather than `Math.hypot`.
</Note>

## Racers and police

[race-ai.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/race-ai.ts) uses the router for both.

- `planRivalLines` plans up to three distinct racing lines between two junctions and spreads a pack of rivals over them by seed, so the pack splits at the first fork. A second line shares at most 80% of its length with the first.
- `updateRival` replans a rival's route when it is asked to, when a road ahead is cratered, or when one of its next four edges is more than 55% congested, at most once every 750 ms. Round a clog, a racer drives about three times as much of its route on alleys and shortcuts as a commuter.
- `InterceptPlanner` predicts the player's path from the straightest, bigger-road continuation at each junction. It sends a front unit to a junction ahead that the unit can reach at least 1.5 s before the player, a flank unit to the player's likely escape, and the rest to chase.

## Handing a route to local driving

`macroHandoff` in [traffic-ai.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/traffic-ai.ts) gives local driving the road to take at each junction on the route. Inside an edge it returns nothing, because there is only one way on. When the route's next road is cratered or congested, it hands the junction to the existing local detour planner and marks the route for a replan from wherever the detour leads. `macroEdgeOfRoad` finds the edge a car is on, so a replan can start from it.

Street traffic takes routes through `macro` on the street ([street.ts](https://github.com/voxelwright/voxelwright/blob/main/kits/open-world/street/index.ts)). The page passes `street({ junctions })`, a loader that resolves with the router for the options the street gives it (`loadJunctionRouter` on the realm's `junctions.bin` beside the road's marks). The street does not call it as street life wakes: only `macro.load()` does, which a race calls as it starts. `load` builds the router once and resolves `ready`, `off` (the realm has no graph) or `failed` (logged as a warning; asking again tries again). Calls made while it loads share that load.

```ts
await street.macro.load()                      // 'ready' | 'off' | 'failed'
street.macro.route(carId, x, z, 'interceptor') // false when routing is off, the car is not driving here, or there is no way
street.macro.clear(carId)                      // local driving only, at once
street.macro.stats()                           // state (off, idle, loading, ready, failed), routed cars, handoffs, escapes, replans, arrivals, craters, ...
street.macro.router                            // the router the street drives by, or null while routing is off
```

A race ([racing](/racing)) uses the street's own router (`macro.router`), so the craters its pursuit breakers leave are the ones the street's cars go round. Its rivals are street cars from `spawnRacer`: `pace(carId, cellsPerSecond)` tells one the speed to hold, `where(carId, out)` reads its pose, and `remove(carId)` takes a racer or an emergency car off the road at once. `spawnRacer` also takes the racer's `model` (when it is not loaded the racer is not made, never swapped for another), `emergency` for a siren and flashers, and a `line` of x, z cells: at each junction such a racer takes the road whose first 30 m keeps nearest the line, so the cruisers take the Fremont ramp in Act 0 and stay on 101 South during the highway test. `speed` starts a racer already going (cells a second) instead of standing, as a police car joining a chase at its pace does. A racer with a siren pulls away at 2.5 times the street's gather (about 4.5 m/s²), as a pursuit car does; other cars going to a call, 1.25 times.

`route` sends a traffic car, such as a police car from `spawnEmergency`, to the junction nearest a place. The default driver is `emergency` for an emergency vehicle and `commuter` for anything else. Calling it again re-aims the car, which costs one route. `StreetMacro` then picks the car's road at each junction:

- Inside an edge the car takes the one road on.
- At a junction it takes the route's road. When that road is cratered or congested, it takes the local detour's road instead and replans from the edge the detour leads onto.
- It takes a road only when the street holds it, it starts where the car's road ends, it is open and it is not cratered. At an escape the road need not be in the current road's own list of next roads. Anything else goes back to the local chooser.
- Before each junction, `updateRival` replans when asked, when an edge ahead is cratered or when one clogs, at most every 750 ms unless the way is blocked.
- At the goal the car is local traffic again.

The street keeps the router's live costs in step every frame. Rain is copied across. Each street crater (a blast's, or one a car drives into) is a router crater until it leaves the list, with its square or on a reset. Every 250 ms, each edge holding a congested or blocked road is set to 0.5 congested plus the share of its length those roads cover, up to 1. None of this allocates once warm.

## Rival packs and police pursuits

Two controllers in `engine/page/racing/` drive a race and a chase on top of `race-ai.ts`. Neither moves a car. The game writes each car's macro edge, fraction along it, speed and lane offset into typed-array columns, calls `step(nowMs)` once a frame with the integer millisecond clock, and reads the outputs back. In the page, `features/racing.ts` runs them during a race ([racing](/racing)).

[rivals.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/rivals.ts) runs a `RivalPack` of up to six rivals (a race runs four to six) through a list of checkpoint junctions. Each frame it writes each rival's target speed, its physical cap, whether it burns nitrous, and the lane offset it wants.

- **Pacing.** Each archetype drives at a share of its car's limit (`pace`). It eases off by up to `ease` when ahead of the player and pushes by up to `push` when behind, never past the limit. The bias moves at most `BIAS_SLEW` per second. The cap is the car's top speed, the corner speed at braking distance over the next two junctions, the slipstream it is really in, and the nitrous it really has in its tank. A player faster than the pack's cars still pulls away. Gaps are measured along each car's own route to its checkpoint.
- **Archetypes.** `apexRunner` takes the fastest line and has the most grip. `shortcutHunter` takes the line with the most alley and shortcut metres among those within 1.15 times the fastest line's time, the racer profile's own surcharge on shortcuts. `draftCloser` moves into the slipstream of the car ahead, then pulls out a lane and burns nitrous to pass. `brawler` leans toward the player when side by side. On the first leg the others spread over the lines as `planRivalLines` spreads them; on later legs they take the fastest line from where they are.
- **Hazards.** After the game adds a crater or a block to the router, `hazard(x, z, radius, nowMs)` replans at once every rival whose remaining route crosses a blocked edge, past `updateRival`'s four-edge lookahead and its cooldown. A rival with the hazard ahead on its own road swerves to the far side and brakes to stop 15 m short of it; one with the hazard behind it drives on. `roadsChanged(nowMs)` does the replanning alone.

[pursuit.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/pursuit.ts) is the `PursuitDirector` for up to six police units.

| State | Enters when | Leaves when |
| --- | --- | --- |
| `IDLE` | Start, reset, or escape | A cop sees the player speeding for 2.5 s, or sees a player still wanted |
| `CHASE` | Seen, rammed a cop, or a breaker took cops out | No cop sees the player |
| `EVADE` | Out of sight in a chase | Seen again (back to `CHASE`), or 6, 8 or 10 s unseen (by heat level) |
| `COOLDOWN` | Evade timer ran out; units search | Seen again, or 10, 15 or 20 s unseen: escaped, heat one level lower |
| `BUSTED` | In a chase, under 5 km/h within 15 m of a working cop for 4 s | `reset()` |

Heat is a meter whose whole part is the level, 0 to 3. In a chase, speeding where a cop sees it adds heat over time. A crash into traffic in a cop's sight or in a chase adds 0.1, and a crash into a cop adds 0.3. Each level wants more units on the road (1, 2, 4, 6 in `wanted`) and lets them see further. Sight lines are the game's: it writes 1 or 0 per unit in `sees`, and the director checks the range. Timers count at most 0.1 s per frame, so a hitch cannot bust or free anyone.

While the chase is on, the director runs `InterceptPlanner` every 500 ms, and at once after a takedown or a level change. Each working unit gets a front, flank or chase role and a macro route; in `COOLDOWN` they search toward where the player was heading. `breakerCollapse(id, x, z, radius, nowMs)` wrecks units inside a breaker's radius and disables those within 1.5 times it for 8 s. Each unit wrecked or disabled adds heat, a bounty and nitrous for the player (`takeNitroBonus`). The same breaker reported twice scores once.

The director writes two roof lamps per working unit, red and blue strobes, into `lightSpec`. `emitLights(sink)` hands them to `lights.ts` as point lights. `audio` holds the pursuit's sound state (chase, siren, evading, cooldown, busted, heat), and `audioLevel` the siren's nearness and the chase's intensity. On the frame after a breaker falls, `applyPursuitAudio` pulses the racing mix's `pursuitBreakerSmash` duck (`sound/mixer.ts`).

Neither controller allocates in a frame. The check counts the bytes of whole races, early and warm, and finds under two bytes a frame, from route costing at leg changes and code V8 has not optimized yet. `InterceptPlanner` in `race-ai.ts` boxes a few numbers in each plan until V8 optimizes it fully. In the check that took six races, about 1,700 plans, or some 14 minutes of chase at two plans a second.

## Pursuit breakers and barricaded shortcuts

[pursuit-breakers.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/pursuit-breakers.ts) builds things a car can knock down onto whoever is behind it. Each is made of the engine's own cells. There are four kinds:

| Kind | Stands | Comes down when | Falls |
| --- | --- | --- | --- |
| Giant donut on twin stilts | beside the road | either stilt is clipped at 30 km/h or more | topples across the road |
| Neon gantry arch | over the road, legs outside the kerbs | a leg is clipped at 40 km/h or more | drops after 0.45 s, behind the car that clipped it |
| Stacked container gate | beside the road | a lower container's road face is rammed at 45 km/h or more | the stack leans and the upper box goes into the road |
| Timber barricade | across an alley's mouth | any post is hit at 12 km/h or more | splinters forward |

A Roar clips every pillar within its reach, at any speed.

A blueprint is a grid in the layout of `Region` in support.rs: kinds as kinds.rs has them, with each voxel 2 cells on a side so no grid passes 50K voxels. Every voxel is labelled as one of the pillars or as the held mass. A hit cuts the pillars whose foot band it reaches. Only when too few of a mass's pillars are left does the mass come down. The fall that follows is predicted as an inverted pendulum about the hinge the cut leaves, then a free fall. That prediction gives the race three things before the world has finished falling:

- `hazardAt` answers keep-clear while the mass is coming down or lies in the road, and lethal where it is below a car's roof. `takedowns` takes each pursuer under it down once, never the car that smashed it.
- When the mass lands, its rubble is a router crater (`addCrater`, in cells) until it is cleared.
- A smash pulses `pursuitBreakerSmash` on the [racing mix](/sound) and hands a nitro refill to the car that did it.

Outside races, Act 0, North Beach and the [street dares](/gameplay#street-dares) use `looseTimber` for striped rails. At Washington Square, Civic Center and Marina Green the game remembers the sections the driver broke, so the rest of the fence still stands on a return trip. The GPS roads stay open.

Civic Center and Marina Green have a `looseScaffold` for chaining a smash after a jump. At Pier 39 and Ocean Beach, a scaffold stands on the right shoulder just before the speed trap, beside a lane that pursuing cars use. Knocking it down delays cruisers following through that corridor within 35 m for four seconds. Officers on foot and cars on other streets keep their own sight lines. The driver still has to escape. Temporary boards and scaffolding can return once the driver has left the block for another lap.

A race barricade works the other way round. While it stands, `seal` closes its alley's edges on the router. Once it is smashed, the alley is open for every later lap. Only `resetRace` closes it again.

[breakers.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/races/breakers.json) places eight breakers on the Embarcadero, Broadway, Chinatown, the Financial District, Market Street and Russian Hill. Each sits on a road line of the pinned release's street graph, in metres on the realm's frame, with a junction anchor. `validateBreakers` checks:

- the coordinates, against the anchor
- the orientation
- the clearance: a roadside breaker stands at least 0.3 m off the carriageway, and a hit at its weakest pillar lands it across at least 2 m of road; a gantry clears 4.6 m
- the spacing between breakers

In a race, `features/racing.ts` puts the breakers near its course into the world with `stampBoxes`, which writes each 20 cm voxel as one box of 10 cm cells, passes car hits to `hit`, steps the field each frame, and tells the pursuit director where each one landed (`breakerCollapse`). [Pursuit breakers](/racing#pursuit-breakers) in the racing page says how a car brings one down.

### Open-world San Francisco pursuit breakers

In open-world San Francisco free roam and police chases, [pursuit-breakers.ts](https://github.com/voxelwright/voxelwright/blob/main/games/voxels-world/places/sf/pursuit-breakers.ts) and [features/pursuit-breakers.ts](https://github.com/voxelwright/voxelwright/blob/main/games/voxels-world/places/sf/features/pursuit-breakers.ts) place twelve destructible corridor set pieces across six high-speed arterials (The Embarcadero, Market Street, Broadway/Columbus, Van Ness/Polk, SoMa, and Marina Boulevard) covering four archetypes: timber/steel scaffolding arches, giant marquee signs, elevated timber water towers, and heavy steel construction gantries.

Each trap keeps all placement, recipes, and police reactions in Layer 3 (`games/voxels-world/`) while building directly on the engine's `4³` Sparse Brick Volume `RegionHandle` O(1) detach, swept `20–40 cm` (`2–4 cell`) breakaway support legs, and batched `BMD2` rubble settling:

- **High-speed shear (`120–150 mph`):** Clipping any tagged lower support column cleanly shears that column with a tuned `5–12%` tactile speed dip without halting or tunneling, detaching the brick-aligned overhead payload so it reaches cruiser roof height and the carriageway **0.5–1.5 s** behind the player's bumper.
- **What is under it:** While a detached payload falls, the controller asks the street which cars are near (`Street.carsToStrike`: traffic, parked cars and police, with no allocation) and tests the roof and body of each, at its own length, width and height, against the solid overhead deck in the payload's exact local OBB frame. Direct roof contact wakes and wrecks the car (`crushed`). A glancing rim contact makes traffic brake for 2.5 s and drive on (`Street.startle`), and does nothing to a parked car. Each car is struck at most once at each level per fall. A car that already has a body in the solver, the player's own among them, is left out: the falling structure meets it by ordinary contact, a softer blow than a crush. Cable cars and trams keep to their rails and are not struck.
- **Cruisers & settled rubble rerouting:** Only a police car on the road is reported to [police.ts](https://github.com/voxelwright/voxelwright/blob/main/games/voxels-world/src/police.ts) (`onPursuitBreakerImpact`): a crush is a takedown, and a glancing contact slows the cruiser briefly before restoring pace (`deflected`). A deck that has lain still for a second, low over the road, is a roadblock too: on the roof of the car it caught its body never goes to sleep and no rubble comes. The car stays under it. If the deck then moves more than a metre, or turns by 15 degrees, that roadblock is lifted (`liftRoadblock`), the street looks at the road there again, and the deck is followed until it lies still or turns to rubble somewhere else. Otherwise, in paged mode, a fallen trap waits for `BMD2` rubble confirmation (`onRubbleSettled`, including retries after transient refusal) before registering a `60 s` roadblock, deduplicated router crater handle (released on TTL expiry or reset), and immediate street rubble probe. `StreetMacro` replans pursuing interceptors around the crater, while local driving (`kits/open-world/street/`) U-turns onto clear opposite or adjacent roads (verifying chord clearance against craters and solid walls) or retires boxed-in units once out of sight. Each triggered trap stays collapsed for the current physics epoch until world reset.

## Checks

```sh
uvx pytest engine/bay/test_junction_graph.py
node engine/test/junction-graph.mjs
node kits/test/street-macro.mjs
node engine/test/racing-ai.mjs
node engine/test/racing-breakers.mjs
node games/voxels-world/test/sf-pursuit-breakers.mjs
node kits/test/junction-release.mjs [--dist <a built realm>]
```

`racing-ai.mjs` needs no SF release: it builds a ten-by-ten grid of streets with shortcuts and alleys, and runs races and chases on it.

The Python test checks the folding rules on a hand-made square, and connectivity and size on the pilot squares and, where it is staged, the whole release. The node check runs on the whole pinned release and fails if it is not staged. It needs:

- p99 under 1 ms for racer, interceptor and emergency routes with rain, congestion and craters live, and for a new crater plus the reroute round it;
- routes equal to Dijkstra's at weight 1, and within the weight above it;
- every reroute round a crater valid, police fronts sent exactly when Dijkstra says a unit can make it, and local driving reaching the goal on the release's real roads;
- no garbage collection in a 1 MB young generation over 20,000 routes and the rest.

`street-macro.mjs` runs on the pilot squares. It checks which handed-off roads are taken, including escapes. It checks that routed cars reach their goal, and that a crater on the route is driven round and replanned. It checks that rain, craters and congestion reach the router and leave it again, with no allocation once warm. It also runs a police car from `spawnEmergency` to its goal inside `street()`. It checks that street life wakes without asking for the graph, that `load` asks once however often it is called, that a missing, failing or unreadable graph leaves routing off or failed without an error, and that a failed load is tried again. It checks that the street asks for its router with its dug tunnels' ways, and `loadJunctionGraph` too: one fetch per file, a 404 that says so and is not kept, and a fetch that hangs given up after its wait.

`junction-release.mjs` checks the built realm: that the build wrote the graph and the realm record names it, that it covers every square of the release, and that every course's start and gates are on it with a racer route through them. It prints the costs in the table above, with the young-generation reader's positive control beside them.

`--pilot` runs the same check on the six pilot squares, which proves no whole-city timing. [all.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/all.mjs) runs it with `--pilot-if-missing`, which falls back to the pilot squares where the release is not staged.

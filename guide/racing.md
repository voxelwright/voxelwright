---
title: Races in San Francisco
description: How to start a race in San Francisco (F6), the courses on its real streets, the race's phases, launch window, checkpoints, standings and best times, the beacons over the hills, wrecks and resets onto the racing line, and the rivals, police and pursuit breakers along the way.
---

> **Cut from Public Release 1 (post-v1):** Street Races (Quick Race and Race Tuner) are hidden from public `voxels.world` builds and deferred past Public Release 1 (`release/v1-vision.md`). They remain available in local development builds only.

A race is a course on the city's real streets and a set of racers driving it. The racing modules in [engine/page/racing](https://github.com/voxelwright/voxelwright/tree/main/engine/page/racing) hold the rules and draw the beacons. They move no car, read no key and draw no HUD. One feature, [features/racing.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/features/racing.ts), puts them together in the San Francisco realm: it owns the car, the keys and the HUD while a race runs.

## Loading a course

Quick Race warms the starting area, the next two checkpoints and up to 600 m of the routed line before the countdown. The start uses the same sector and collision readiness checks as arrival. If the course list fails to load or contains invalid data, open Quick Race again to retry. Requests made while the same list is loading share one download. During the race the road graph also feeds side streets and short routes that reconnect with the course. Ending the race clears the route so an unscripted chase can continue using steering, camera direction, braking and nearby roadblocks.

Press F6 during setup to cancel. You can start another race immediately. When the old requests finish, they cannot move your car, place pursuit breakers or clear the new race’s route.

## Playing

| Key | What it does |
| --- | --- |
| F6 | Opens the Quick Race menu, and closes it. During a race it ends the race. |
| Enter | Starts the race picked in the menu. Escape closes the menu. |
| R | While racing, puts the car back on the course (respawn on track, see [Wrecks and resets](#wrecks-and-resets)). In the countdown and on the finish card, restarts the race from the grid. R wins over repairing the car while a race runs, and repairs again once the race has ended. |
| Shift | Fires a nitrous charge while racing. |
| X | Fires the special ability picked in the menu (Zone, Roar or Agro) once its meter is full. |
| R, N, F on the finish card | Race again, the next course, or free roam. |

The menu offers the courses in [sf-courses.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/races/sf-courses.json) by their own ids and names, the hour, the weather, the special ability, and how much traffic and police there are. Start hands its config to the feature's one start path: the course id goes to `courseById`, the player's car is put on the first grid slot facing the start's heading (warming the ground there first; from a car already driven, the start's land is fetched and the car goes there before the world round it is waited for, so the count begins over the start), and `createRace` makes the race. A course id the file does not have starts nothing and says so. Races run only on a page that runs its world alone, not in a shared world. The traffic setting scales how many cars the street makes while the race runs (Low 0.33, Medium 0.66, High 1; see Race traffic below).

From the moment a race starts until it ends, the free-roam chrome is hidden: the plates that sit where the race's plates are (the drive panel's speedometer, the stunt banner and the controls card), the phone's key and its toasts, the street's name over the corner map, and the neighbourhood's title. Radio stays, and by touch the Settings gear (on a desk the gear is put away as in any driving, and `Esc` opens Settings), and the race's HUD and its layer on the corner map are shown. The top-left plate shows Position only when there is more than one racer, and Lap only on a circuit, so a sprint alone has no plate there. The split delta stands under it, clear of the corner map, and appears at the first gate of a run that has a best run to compare against (before that there is nothing to read, so there is no plate). The arrow over the top follows the road: it points at a look-ahead point on the racing line, 40 m ahead standing and 80 m ahead from 108 km/h (and never past the gate it leads to), and its distance is the route's to that gate, not the straight line's. Driving west through the Broadway tunnel it points ahead along the bore, though the next gate (Washington Square) lies east of it. Off the line (a shortcut, a spin), past a gate not taken, on an open course or with no street router, it is the straight line to the gate again. The Quick Race menu takes its own keys while it has the focus (the page gives no key to a focused dialog), so Enter starts the race and F6 closes the menu from inside it. Alone, the finish card says Finished instead of a place. While a race is up the hints of walking (the Make key, the held tool's key and the tool and walk keys) are hidden too, so a player put on foot by a wreck never sees them drawn under the speedometer; opening the Make bar still shows it. At the line the race's plates, the arrow and its distance are put away and the finish card stands in the middle of the picture alone with the corner map: the place (or Finished when racing alone), the total time, the best lap on a circuit only (a sprint runs once, so it has none), the cops wrecked, and the buttons Retry, Next Race and Free Roam in one row. Each button carries its key once, as a cap before its words (R Retry, N Next Race, F Free Roam), and nothing is written under the buttons. On desktop, the Radio button hides its N cap while the finish card is open. A notice stands under the arrow plate, not behind it, so "A new best time." reads whole. Ending the race in any way (F6, free roam, busted) takes away the rivals, the police, the beacons, the stamped breakers and the HUD, gives the car its own boost back, and puts the hour and the weather back as they were. The race's speedometer reads in the player's unit (`vw.speedUnit`, read when the race starts: miles per hour by default, km/h when saved as `kmh`; Settings has no switch for it yet), and its distances follow it (feet and miles, or metres and kilometres).

### Wrecks and resets

A race never puts the player on foot. From the countdown until the race ends, the page asks the core to keep the player's car (`alive.race.keep` in [living.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/living.ts), `living_keep` in the core). A blow that would break any other car leaves a kept one whole and marks it wrecked instead. Free roam is unchanged: there a hard enough crash still breaks the car and sets the driver down beside it.

Damage still counts. A crash dents the car, costs it wheels and panels, and wears its chassis down until a blow wrecks it. A blow is judged by the speed the car closed on what it met along its face, so a wall or kerb grazed at speed is a scrape and not a wreck, and the same speed head on still wrecks a car that cannot take it (see [Gameplay](/gameplay)). A wreck stops the car for 1.5 s, held where it came to rest, with "Wrecked!" said once at the top of the picture, where "A new best time." stands on the finish card; the arrow plate is put away while it is said, so nothing covers it. Then the race puts it back on the course. The reset place lies on the racing line, the route through every gate that the rivals and the race pilot drive (`racingLine`). It is the point on the line nearest the wreck, between the last gate taken and the next, so a reset neither takes a gate nor loses one. The car stands in the street's lane that runs the race's way (`racerGrid`), clear of the street's cars, facing along the line, still. Where the street has no lane slot there (its squares not all in, or a junction too close), the car stands on the racing line, which already keeps to the race's half of a two-way road. Without a routed line (the gates' straight lines) it goes out from the graph's line to the middle lane of the race's half; on a one-way road it stays on the line. On a tunnel edge of the graph (the Broadway Tunnel) it goes on the bore's floor, and on a street above a bore it stays on the street. Its wheels and panels come back and its fire goes out, but half its crumple reserve stays spent (`RESET_WEAR`), so the next big hit wrecks it sooner. The race clock runs through the hold and the reset, which is the penalty: a wreck costs a few seconds and not the race. Without the junction graph there is no racing line, only the gates, whose straight chords cross city blocks, so the car is put back where it is, facing its next gate.

R, the car's own repair (and its Repair button), does not repair the car whole in a race: the race's repair is the reset, which leaves half the wear. Out of a race R repairs the car whole as before.

R while racing does the same at once: a car on its roof, stuck, or down a wrong turn goes back on the line. A held R does not reset again, and R does nothing while a wreck's reset is under way. A car that is gone in the middle of a race (the player on foot after all) counts as a wreck, and the reset gives them a car on the course. A race starts with the car whole: one driven to the grid dented and smoking is mended there, as a restart mends it. The finish mends the car, so it does not burn on the finish card, and every way out of a race mends a wrecked car before letting the core break it again. The feature counts `wrecks` and `resets`, and `scripts/frame-pace.mjs --race` reports both.

The race clock runs on world time, so the Zone, which slows the world, does not cost race time. The Zone's slow-down is folded into the page's one world pace (`worldPace` in `main.ts`), and the racing mix hears the Zone from that pace alone. Near misses come from the street's one detector (`onNearMiss`); nitrous pays for the ones it is told of.

### Rivals and police

Rivals and police need the street's junction-graph router (see [macro routing](/macro-routing)). The SF build folds the graph from the release's own street graphs into `<out>/bay/junctions.bin`, and the first race to start fetches it (`street.macro.load()`); free roam never does. A later race reuses the graph. If it cannot be fetched or read, the race starts anyway with the player against the clock and the best time, and one notice says the city's roads did not load. The next race tries again. With the graph, four rivals start on the grid behind the player as street cars (`spawnRacer`), each in its own colour of the coupe (white, black, silver, blue), none in the player's red: [rivals.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/rivals.ts) sets each one's speed and the street's routing takes it to the junction past its next gate.

Every rival stays in the race from the grid to the finish or a restart. The street's traffic lives only near the eye: it lets a car go once it is 325 m away (200 m on a phone) or stuck out of sight, and never freezes a race's car in sight to retire it. A rival the street lets go is driven on by `RivalPack` along its route on the junction graph, at the speed it wants and never past its car's limit, and reported to the standings from there (at the bore's floor in the Broadway Tunnel). It is given a street car again once it is within the street's reach and out of sight. A rival's street car that makes less than 3 m of headway in 12 s of racing while it wants to go (stuck in a knot of traffic the street cannot untie in sight) is taken off the street and driven on the same way.

The grid is the street's (`racerGrid`): the race puts the car on the course's start, waits until the street holds every square near it and the ground under it is made, then lays the grid back from the start in the lanes that run the race's way, every car's footprint on asphalt (kerbs and medians are paving) and off the kerbside parking spaces, clear of the junctions, two lanes taken by turns where two are clear. A lane a kerb, median or parking space shuts nearer the line stays shut behind it: a car back there would launch into what shut it. The player's car goes on the first slot, square to its lane; the rivals go on the rest before the countdown starts. Where the start's road is one-way against the race (Neon Alley Circuit's Grant Avenue in the pinned release), the grid stands on it facing the race's way, and the rivals, which no street car can carry against a one-way road, start from the graph and join the street once their road runs their way. From the grid to GO the street's own traffic is held off the grid and the 100 m ahead (`holdGrid`): its cars on those roads go when the race puts the player there, none is made there, and none turns onto them or through a junction on them. GO, a restart's GO, and every way out let them back. The police are the street's emergency cars, sent where [pursuit.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/pursuit.ts)'s planner says, up to the number the menu allows. Sight lines are not cast yet: a cop in range sees the player. Busted ends the race.

### Race traffic

From the grid until the race is cleared, the street runs its own traffic for the race (`raceTraffic`, #704). Traffic is a hazard the player can read, never a wall:

- **Density.** The menu's Traffic scales how many cars the street makes: Low 0.33, Medium 0.66 (the default), High 1. Medium is the default: two thirds of the street's number still puts cars in most blocks to weave past, and leaves fewer stretches with every lane filled. High is the street's own number, for players who want the city at its busiest.
- **Tunnels.** The tunnels on the racing line (the Broadway Tunnel's bores) are held for the whole race, as the grid is held until GO. The roads that lead only into them are held too. The street makes no car there and none turns in. Cars already inside go once out of sight, and one in sight drives out, since a two-lane bore has no way round.
- **No staged robotaxi freeze.** No robotaxi starts its 22 to 38 s freeze in a junction, and one frozen when the race starts drives on.
- **Rivals are not wrecked by a crash.** A race's car struck while a race runs is struck as a bus is: whoever hits it bounces off, and it races on.
- **Wrecks go once unseen.** A car woken by a crash goes a second after it was last in sight.
- **Wrecks leave the line.** A wreck that comes to rest within 4.5 m of the racing line is shoved aside after a second, a slide of two or three metres towards the nearer side, and is cleared if it is still in the way 2.5 s later (`raceWreckRule`). Rivals see a wreck as a stalled car and go round it while it stands.
- **Marshalled junctions.** While a racer (the player or a rival on the street) is within 150 m of a junction the racing line goes through, the junction is marshalled. The street's own cars along the line, either way, go through its sign or lights and do not stop for a turn. A car on the line's opposite side that turns across the race's way waits, and so does every car crossing the line, at its stop line ('marshal'). Once the racers are past, the junction keeps its own sign and lights again.
- **Marshals do not hold for good, and rings of queued cars go.** A car crossing the line waits at the marshal for 15 s at most (`RACE_MARSHAL_WAIT_S`); after that the junction's own sign and lights take it. A street car near a racer that stands in a queue behind queued cars, or frozen to retire out of sight but in it, goes after 20 s (`RACE_GRIDLOCK_S`), as a car locked with a race's car already did. A queued car is never counted as stuck, so a ring of them through a junction box waits on itself for good unless cleared.
- **No bus stops on the line.** A bus on the line, running the race's way, does not pull up at its stops while the race runs.
- **The line keeps right.** The racing line (`racingLine`) runs in the middle of the race's half of a two-way road, half its lanes right of the centre line, not on the double yellow (`keepRightCells`). On a one-way road, a shortcut, an alley, a plaza or a passage it keeps to the graph's line. Where two edges meet it is mitred. The rivals, the race pilot, the route arrow and resets all use this line.

### Pursuit breakers

The breakers in [breakers.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/races/breakers.json) within 120 m of the course's route are put into the world when the race starts. `stampBoxes` in [pursuit-breakers.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/pursuit-breakers.ts) writes each 20 cm voxel of a blueprint as one box of 10 cm cells, turned to the road, through the world's box edit. The blueprints are 736 to 44,460 voxels at 20 cm and 5,888 to 355,680 cells at 10 cm; the stamp walks only the filled 20 cm voxels, so the dense 10 cm grid is never made. A box covers its voxel's 20 cm footprint on both axes, so neighbouring boxes leave no hole at any bearing.

The player's car clips a pillar by driving into its weak band fast enough, and a Roar clips any pillar in its reach. The clipped pillar is cut out of the world, and the world's own support brings the rest down. Where the fall lands, the police inside it are wrecked and those at its edge disabled (`breakerCollapse`), its rubble becomes a crater on the street's router, and the racing mix is pulsed. Each smash refills nitrous.

## Courses

[sf-courses.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/races/sf-courses.json) holds three courses. Points are `[x, z]` in world metres in the realm's frame, the frame of the [corridor cameras](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/corridor-views.json). The renderer's 10 cm cells are those numbers times ten.

| Course | Kind | Gates | Route |
| --- | --- | --- | --- |
| Bay to Broadway | Sprint | 5, then the finish | From the grid on the northbound Embarcadero in front of the Ferry Building, past the Embarcadero at Broadway, the Broadway Tunnel's east portal and its bore, and North Beach at Columbus and Union, then west on Chestnut Street and right onto Hyde Street at its cable-car rails. The finish is down Hyde at Beach Street, by the cable-car turnaround and Aquatic Park, with Alcatraz ahead. About 6 km. |
| Neon Alley Circuit | Circuit, 2 laps | 6, then the line | Grant Avenue in Chinatown, Montgomery at California, Market at Drumm and at Sutter, the Dragon Gate, and out of the Stockton Tunnel. Waverly Place, Commercial Street, Leidesdorff Street and Belden Place are listed as alley shortcuts. |
| Hillcrest Free-For-All | Open | 5 in any order, then the finish | The top of crooked Lombard, Lafayette Park, Alta Plaza, the Pacific Heights crest at Broadway and Divisadero, and Marina Boulevard at Baker, then the Golden Gate approach |

Every gate records the drivable road it stands on, taken from the pinned release's street graph: the road's name, its highway class, whether it is a tunnel, and the nearest graph segment. [courses.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/courses.ts) `validateCourses` uses that record, so it needs no release on disk. It checks the file's shape and that every point is inside San Francisco's box. It checks that every gate is within 15 m of its road. It also refuses a tunnel gate without a floor height and two gates close enough to be taken in one pass. `crossCheckRoads` checks the same points against a live street graph. The file's `release` field names the pinned release (`engine/sf/pilot/current.json`) whose graph the gates were read from, and `racing-core` fails when the pin moves past it. When the pin moves, stage the new release (`node services/deploy/data.mjs fetch`), run `racing-core`, and set `release` to the new pin. If the graph changed under a gate, the same run names the gate that is off its road; fix its `at` and `road` and bump the course's `rev`, rather than only the stamp.

Downtown Market Street is car-free in the street graph, so the circuit's Market gates stand on its drivable east end. The Broadway Tunnel bore lies under surface Broadway. Its gate therefore has `floorM` (the bore's floor, from the tunnel's own shader) and `bandM`, and counts only for a car within 8 m of that height. It stands on the shader's axis between the two bores, with a radius of 12 m that covers both. A course's `rev` is part of the best-time key, so moving its gates and bumping `rev` starts a new record.

Bay to Broadway's route between gates is the router's shortest, so a gate steers it. The Hyde Street gate (`chestnut-hyde`) is what sends the course west on Chestnut and then down Hyde: without it the shortest way from Columbus to the finish at Beach Street is along Columbus itself, past Hyde. Hyde Street is a two-way road with cable-car rails, and the race drives it on its right, northbound. No course has its own countdown camera: the countdown, like the race, is seen from the player's own view, so the start's heading and position are all that frame the Ferry Building.

## The race

[race-core.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/race-core.ts) `createRace(course, { racers, storage, listeners })` returns a race. The caller drives it with a millisecond clock:

```ts
race.step(nowMs)                    // every frame
race.report(racerId, x, z, y)       // every car, every frame, in metres
race.throttle('player', down)       // throttle edges, for the launch
restartKey(race)(keyEvent)          // R: true when it restarted
```

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> countdown: start
  countdown --> racing: GO, 3 s later
  racing --> finished: the player finishes
  countdown --> aborted: abort
  racing --> aborted: abort
  finished --> aborted: abort
  countdown --> countdown: restart
  racing --> countdown: restart
  finished --> countdown: restart
  aborted --> countdown: restart
```

- **Countdown.** The countdown begins at the first `step` after `start` or `restart`, so a clock not stepped for a while does not count it down in one frame. `countdown` fires 3, 2 and 1 a second apart, then 0 for GO. `controlsLocked` is true until GO. A long frame announces every count it stepped over, and the race clock starts exactly at GO.
- **Launch.** A throttle that goes down from 250 ms before GO to 100 ms after it is a perfect launch (boost 1). Up to 350 ms after GO is a good launch (0.5). A throttle held from earlier is an early launch, and a late or missing one gets nothing. The boost lasts 1.5 s at the strength given. The car module applies it.
- **Gates.** A gate is taken when the path between two reports passes within its radius, at the time the path entered it, so a fast car cannot jump one. A jump of more than 150 m is a respawn and takes nothing. Sprints and circuits take their gates in order. A circuit's line counts only after the lap's other gates, so crossing it at the start is not a lap. Open races take their gates in any order and the finish last.
- **Standings.** Finished racers come first, by time. The rest are ranked by gates taken, then by distance to the nearest gate they may take next.
- **Splits and best times.** Each `checkpoint` event has the split, the sector time and, for the player, the best run's split at that gate and the delta to it. The best total and its splits are stored when a run beats them, and the best lap as soon as it is driven. Every course's best is kept in the save under one setting, `voxelwright.race.best.v1`, a map from `<course>@<rev>` keys to runs ([What the game remembers](/gameplay#what-the-game-remembers)); a best kept under its own `localStorage` key by an earlier build is still read until it is beaten. A corrupt entry is ignored. A refused write leaves the race running and reports `saved: false` in `finish`.
- **Restart.** `restart` clears every racer's gates, launch and position and starts the countdown again. The next report after it is taken as the car being put back on the grid (`gridSlots`), not as driving.

Events are `countdown`, `launch`, `checkpoint`, `lap`, `finish`, `reset` and `phase`, through `race.on(type, fn)` or the `listeners` option (`onCountdown`, `onCheckpoint` and so on). A listener that throws is logged, and the race and the other listeners carry on.

R is also the page's key to repair a car while driving (and reload a firearm on foot, [keys.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/keys.ts)). While a race runs, the race takes R first.

## Beacons

[checkpoints.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/checkpoints.ts) draws:

- a column of light and smoke 52 m tall over each gate the player may take next;
- a fainter column over the gate after it;
- a ring on the road as wide as the gate;
- a chevron over the next gate pointing on to the one after;
- a burst of light, 0.7 s long, when a gate is taken: a ring spreading on the road and a column that thins as it fades. The racer who took the gate is inside it, so the column fades near the eye as a standing one does, and neither is bright enough to bloom by night (at 2 and 1.5 it whited out the picture at the Broadway Tunnel's east portal).

A column is nearly as bright at its top as at the street, since the top is the part seen over a hill. It fades out over its last fifth. The next gate is cyan and the finish is amber. In an open race every remaining gate glows, the nearest brightest. A covered gate, such as the tunnel bore, gets a 4.5 m beacon on the bore's floor rather than a column through Russian Hill. Far away, a column widens so its core stays about 2.5 pixels wide. Close up it fades: from 32 m away, and gone at 8 m.

`beaconLooks`, `createFlares` and `buildBeaconMesh` are plain logic. `bindFlares(race, flares, racerId, now)` bursts the gates a racer takes and puts the bursts out on a restart. It times them on the page's clock, because the race clock stops at the finish. `checkpointBeacons(device, format)` uploads the triangles and draws them as [tracks.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/tracks.ts) draws skidmarks: depth-tested against the world without writing depth, with additive blending, and with no GPU work when nothing is shown. A hill therefore hides the foot of a column and not its top. The street height comes from a `ground(xM, zM)` callback. A gate whose ground is not loaded yet is not drawn. In the realm the beacons are recorded into the frame's shared overlay pass, after the crumbs and before the glass.

## Checks

```sh
node engine/test/racing-core.mjs
node engine/test/racing-feature.mjs
node games/voxels-world/test/racing-keys.mjs
node kits/test/racing-traffic.mjs
node engine/test/racing-line.mjs
node kits/test/junction-release.mjs [--dist <a built realm>]
```

`junction-release.mjs` reads a built SF realm (`engine/dist-sf` by default) as the page does. It fails when the realm record names no junction graph, when `bay/` lacks the file, or when the graph covers fewer squares than the release lists. It also fails when a course's start or any of its gates is more than 60 m from the graph (the snap rivals use), when a racer has no route from the start through every gate, or when that route misses a gate's radius (a rival off the street drives the graph's line). It measures what the page's thread pays to adopt the router the worker builds against building it there, and fails when a router made from the worker's tables routes differently. `npm --prefix engine run sf` runs it as `sf-junctions`, after the build.

`racing-grid.mjs` reads the same built realm and makes each course's grid as the page does, from the release's street-life roads and the surface the core makes from its tiles and kerbs. It fails when five cars do not fit, when any corner of a car (4.6 m by 1.9 m, 30 cm to spare) lies on the pavement side of a surveyed kerb (the realm's kerb lines, [sf/kerbs.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/kerbs.mjs)) or within 30 cm of one, when a car stands on a kerbside parking slot, when a car does not face the race's way in a lane running that way, or when two cars overlap. It holds the player's slot from the course alone (the page without street life) to the same kerbs, and fails unless four rivals the street never carries, driven by the pack from their slots, finish every course. `npm --prefix engine run sf` runs it as `sf-grid`.

`racing-rivals.mjs` runs a sprint made on the pilot squares with the real street and the real feature, the eye parked on the grid. It fails unless the four rivals start as street cars in four colours none of them the player's, none of the street's cars is on the held roads from the countdown to GO, every rival stays in the race and finishes within two and a half minutes, and R puts every rival back on the grid as a street car.

`racing-traffic.mjs` runs the real street on the pilot squares with the Broadway bore dug and the eye in it. It checks that the bore carries traffic with no race and stays held under `raceTraffic`, that Low scales traffic to at most half, that frozen robotaxis drive on within two seconds, that marshalled stop signs pass racing traffic without holding cars, that `raceWreckRule` shoves and clears wrecks on the line, and that Columbus/Chestnut gridlock clears queued cars within 30 s. The race pilot (`scripts/race-pilot.mjs`) waits behind a blocked car for 8 s before backing off and retrying (`test/race-pilot.mjs`).

`racing-line.mjs` walks Bay to Broadway's racing line every 5 m on the staged release's junction graph, checking that two-way road samples stay at least 1 m right of the centre line (outside 15 m of junctions) while one-way roads and shortcuts follow the graph line, and verifies that four pack rivals finish via the Chestnut gate and Hyde Street. The police (`PursuitDirector`) read no course: they take the router and the player's place.

`race-pilot.mjs` runs the race pilot in a stand-in page, checking tunnel-bore clearance (`>= 1 m` from wall and kerb at 60 km/h) and open-street tracking. `cargo test grazes` in `engine/core` verifies that shallow wall grazes scrape cleanly without dead-stopping or wrecking a car while head-on impacts still wreck.

`racing-keys.mjs` checks that the SF race bindings do not replace another keyboard shortcut in the game or engine, and exercises grid cancellation and rapid restarts.

`racing-feature.mjs` runs the feature with stand-ins for the page, the GPU and the street, covering F6/R, missing junction graphs, unknown course IDs, shared worlds, countdown holds, world-time clocks, pursuit breakers, setup cancellation, restarts, and hiding/restoring free-roam HUD chrome.

`node engine/test/sf-race-hud.mjs` (needs `engine/dist-sf`; it builds it unless given `--no-build`) starts Bay to Broadway with F6 and Enter pressed as a player presses them, then Neon Alley Circuit, in the release at 1280 x 720. It fails when the menu does not open or the race does not start, when the controls card is seen on any frame of a race, when anything outside the race HUD meets a race plate or two plates meet, by the page's own boxes, when a sprint shows a lap, when a race alone shows a position, when anything but the race HUD, the corner map, Radio and the Settings gear is seen in a race, when a plate (its face or the kit's solid) runs past the picture's edge, when the eye is more than 40 m from the start on any frame of a count (the circuit is started from the car the sprint left), when the player's car is more than 1.5 m or 3 degrees off its grid slot on any frame of a count, or when R from down the course does not bring the car back to the start by GO. `--shots` saves the countdown and the race to `~/.village/engine/sf/race-hud`.

### A race's pace, with no human

```sh
node engine/sf/build.mjs --fast --reuse engine/dist-sf --out /tmp/sf-qa      # the realm, from this branch
node scripts/frame-pace.mjs --race bay-to-broadway --mode quality --dist /tmp/sf-qa --out out/race
```

This starts the course with F6 and Enter, drives it from the countdown to the finish with the race pilot on the racer's route through every gate, and writes the frame-pace report and its strip into `--out`. The report holds the finish time, the gates taken and every racer's standing. Each hitch names the race events in its frame (a gate taken, a breaker knocked down, a rival or police car spawned or taken back, the HUD laid out again) with its distance along the course and its SF x and z. A race the pilot does not finish is a failed run. The [frame-pace probe](/engine-page#the-frame-pace-probe) has the details. On a GPU shared with other work, a run is a smoke test and its frame times are not measurements. `--stall 5` adds a screenshot and the ring's frames for every stall over 5 s, and `--bench` measures the race's cost at a fixed 1920×1080 backbuffer and a pinned scale, with vsync off.

The check runs in [all.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/all.mjs) without a GPU or a browser. It validates the three courses and holds `SF_WORLD_BOX` to the projection in `engine/sf/places.mjs`. It checks every gate, start and shortcut against the whole staged release's street graph, or against the pilot squares in the repository where no release is staged. A gate outside the squares it read is counted as unchecked. It also covers:

- the phases and countdown, and the launch window's grades;
- ordered, circuit and open gates, the swept and teleport cases, and the tunnel's height band;
- standings, splits and best times with a stand-in storage, a corrupt record and a refusing one;
- restart and the R key, and listeners;
- the beacons' heights, colours, widths, chevron direction, bursts and triangle budget;
- a straight-line drive through each real course to its finish;
- Bay to Broadway's two ends: the start within 60 m of the Ferry Building (from `engine/sf/heroes.json`), and the finish on Hyde Street more than 300 m north of the Chestnut gate (`chestnut-hyde`), so it is a descent to the Bay and not the old climb to Lombard. The check also builds the old course's start and finish and fails them.

### Auditing a course's corridor

```sh
node scripts/audit-course.mjs bay-to-broadway --no-images   # the geometric pass: CPU only, about a second
node scripts/audit-course.mjs bay-to-broadway --dist DIR    # plus one headless Chrome session and a contact sheet
node scripts/audit-course.mjs bay-to-broadway --reanalyse DIR   # the image detectors over frames a run kept, no browser
node engine/test/audit-course.mjs                           # every detector on a planted defect and a clean control
```

[audit-course.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/audit-course.mjs) takes a course id from `sf-courses.json`. It routes the start and gates on the street graph with the junction router the rivals drive, then numbers stations in drive order: one every 50 m, every gate, each Broadway Tunnel mouth (read from the route's tunnel edges) and each pursuit breaker within 25 m of the route. It writes `audit-<course>.json` (stations and flags with type, station, x and z, measured value and threshold, and a summary line per type) and, with images, `contact-sheet-<course>.png` beside it, into `.check/audit/<course>` unless `--out` says otherwise. It reports and never fixes. A detector that could not run says why in the report: zero flags means it looked.

Corridor-shots (`engine/sf/corridor-shots.mjs`) owns the cameras and the browser driver. The audit reuses its MCP client, its PNG codec and its sheet drawing, with a camera of its own at each station: car height, looking along the course, noon, clear. In a tunnel the height comes from the running engine: `engine.tunnelY`, the core's own bore floor, read at each station. A tunnel station outside the bore, such as a mouth, keeps the tiles' ground and says so in its notes. The geometric detectors read the pinned release's street graphs and level-0 tiles, so they need the staged release under `~/.village` (or `--release`); on the pilot squares alone the road detectors run and the building detectors say they were skipped.

| Flag | What it measures | Threshold and where it comes from |
| --- | --- | --- |
| `DEAD_END` | A drivable road end within 40 m of the course with no onward road | The street graph carries no cul-de-sac mapping, so none is exempt. An end whose line, carried on 30 m, leaves the loaded squares ran off the data and is not flagged. An end on another level than the course where it passes (a street over the Broadway Tunnel while the course is in the bore) is set aside as `otherLevel`, and one with a building footprint within 3 m straight on from it (an alley closed by a back wall or a garage) as `closedByBuilding`; a road that runs out into open ground is still flagged. On release `00de7c87` these took Course 1 from 23 flags to 11: 7 streets over the bore and 5 alleys closed by a building. |
| `DISCONNECTED` | A road piece within 40 m in another component than the gates' | Undirected, so a one-way street is not a break. |
| `FLOATING_BUILDING` | A footprint's base above the lowest ground under it, and, where the core is built (`npm --prefix engine run core`), air under the building in the cell world the page draws | 0.5 m. The core fills each footprint column from its own ground and uses the base only to place storeys, so a base over the low ground is a plinth. With the core built, a building is flagged only where a column inside its footprint, within 2 m of its lowest ground, has at least 0.3 m of air under a cell standing at the base; the rest are counted as `filledToGround`. On release `00de7c87` that is 8 flags where the base alone gave 99. Without the core the report says so and flags by the base alone. The report prints the spread of every building's gap: a median off zero would be a datum fault, not floating buildings. |
| `BREAKER_CLIP` | A breaker's world box sinking into a footprint, or its box (a gantry's legs) too near the carriageway | A cell (10 cm) of sinking; `KERB_GAP_M` (0.3 m) of clearance and `GANTRY_CLEARANCE_M` of clear height from `pursuit-breakers.ts`. The carriageway is the manifest's measured width. |
| `KERB_SEAM` | Two kerb ends within 1 m, running toward each other, that miss by a gap or a step | 5.3 cm: the kerb simplifier's 2.8 cm Ramer-Douglas-Peucker tolerance plus its 2.5 cm quantisation in `sf/kerbs.mjs`. The asphalt edge in the tiles is not read (it needs the core). |
| `FRAME_BLACK` | A station's frame with 90% of its pixels under 12/255 in every channel: the camera inside something solid, or nothing drawn there | Neither number has a source in the repository. |
| `CAMERA_BURIED` | How far the engine's ground straight under the eye (a `game_pick` looking down) lies below it | Under 0.65 m, half a car's eye; no source. It reads the engine, not the picture: an eye inside rock draws black or a flat brown depending on the build. On the first Course 1 run the camera held the bore gate's `floorM` (46.2 m) through the whole Broadway Tunnel. The bore climbs 15 m from east to west, so stations 36 and 37 stood in its ceiling and 42 to 47 under its floor, and their frames came out black (#704). |
| `MARKINGS_MISSING`, `MARKINGS_LOW_CONTRAST`, `MARKINGS_UNREAD` | The paint the street graph says belongs under each station, by the rule the page draws by (`sf/marks.mjs` `paintPlan`): the yellow centre line of a two-way street the rule paints, along the graph's own centre lines (not the lines the page was given), or a one-way street's white lane dashes where the graph knows its lanes. Projected into the frame and read for yellow (or grey-white), then against the asphalt beside it | Missing below half the centre-line samples yellow, or below 12% of the dash samples white (a dash is 3 m in 9); low contrast under 1.5:1. Unread when paint belongs under the camera and the frame gives fewer than 12 samples of it, or no road of the graph runs under the camera. Every other station is set aside with its reason: in the bore (a `portal-in` station too: it stands at the mouth looking down the bore), a street nobody counted the lanes of (`unmarked`), one carriageway of a divided street, rails down the middle, a one-lane one-way. The report's `coverage` line adds judged, unread and set aside up to the stations. Before #704 the auditor measured only the lines the page was given, so where the page drew none (Chestnut Street) the station had no reading: 49 of Course 1's 100 stations. Neither threshold has a source in the repository: both were set on the first Course 1 frames, where sound lines measure 1.9 to 3.0:1. WCAG 2.1 1.4.11 asks 3:1; the report counts how many stations fall short of it (all of them on the first run, so it is not the flag). The tiles' ground can lie off the road, so the height is searched 0.8 m either way. Only marks running along the view are judged. |

The frames are kept (`frames/<station>.png` and its `.json`) with the camera and the raw coverage and contrast of every station, so a threshold can be moved with `--reanalyse` and no browser run. The release the courses were read from and the one the audit read are both in the report. The page it photographs must be a build of that release (`node engine/sf/build.mjs --fast --out DIR`).

---
title: Races in San Francisco
description: The race courses on real San Francisco streets, the race's phases, launch window, checkpoints, standings and best times, and the beacons that show the way over the hills.
---

A race is a course on the city's real streets and a set of racers driving it. The racing modules in [engine/page/racing](https://github.com/voxelwright/voxelwright/tree/main/engine/page/racing) hold the rules and draw the beacons. They move no car, read no key and draw no HUD. Whoever owns the car, the keyboard and the HUD steps the race, reports where each car is, and listens to its events.

<Warning>
Nothing calls these modules yet. The page's `main.ts` does not create a race or draw beacons, so no race can be played in the realm. The beacon shader passes naga's WGSL validation but has not been compiled or drawn in a browser.
</Warning>

## Courses

[sf-courses.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/races/sf-courses.json) holds three courses. Points are `[x, z]` in world metres in the realm's frame, the frame of the [corridor cameras](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/corridor-views.json). The renderer's 10 cm cells are those numbers times ten.

| Course | Kind | Gates | Route |
| --- | --- | --- | --- |
| Bay to Broadway | Sprint | 4, then the finish | The Embarcadero at Broadway, the Broadway Tunnel's east portal and its bore, North Beach at Columbus and Union, and a finish at the Russian Hill crest (Hyde and Lombard) |
| Neon Alley Circuit | Circuit, 2 laps | 6, then the line | Grant Avenue in Chinatown, Montgomery at California, Market at Drumm and at Sutter, the Dragon Gate, and out of the Stockton Tunnel. Waverly Place, Commercial Street, Leidesdorff Street and Belden Place are listed as alley shortcuts. |
| Hillcrest Free-For-All | Open | 5 in any order, then the finish | The top of crooked Lombard, Lafayette Park, Alta Plaza, the Pacific Heights crest at Broadway and Divisadero, and Marina Boulevard at Baker, then the Golden Gate approach |

Every gate records the drivable road it stands on, taken from the pinned release's street graph: the road's name, its highway class, whether it is a tunnel, and the nearest graph segment. [courses.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/courses.ts) `validateCourses` uses that record, so it needs no release on disk. It checks the file's shape and that every point is inside San Francisco's box. It checks that every gate is within 15 m of its road. It also refuses a tunnel gate without a floor height and two gates close enough to be taken in one pass. `crossCheckRoads` checks the same points against a live street graph.

Downtown Market Street is car-free in the street graph, so the circuit's Market gates stand on its drivable east end. The Broadway Tunnel bore lies under surface Broadway. Its gate therefore has `floorM` (the bore's floor, from the tunnel's own shader) and `bandM`, and counts only for a car within 8 m of that height. It stands on the shader's axis between the two bores, with a radius of 12 m that covers both. A course's `rev` is part of the best-time key, so moving its gates and bumping `rev` starts a new record.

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
- **Splits and best times.** Each `checkpoint` event has the split, the sector time and, for the player, the best run's split at that gate and the delta to it. The best total and its splits are stored when a run beats them, and the best lap as soon as it is driven. The key is `voxelwright.race.best.v1/<course>@<rev>` in `localStorage`. A corrupt entry is ignored. A refused write leaves the race running and reports `saved: false` in `finish`.
- **Restart.** `restart` clears every racer's gates, launch and position and starts the countdown again. The next report after it is taken as the car being put back on the grid (`gridSlots`), not as driving.

Events are `countdown`, `launch`, `checkpoint`, `lap`, `finish`, `reset` and `phase`, through `race.on(type, fn)` or the `listeners` option (`onCountdown`, `onCheckpoint` and so on). A listener that throws is logged, and the race and the other listeners carry on.

R is already the page's key for rain and, while driving, the radio ([keys.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/keys.ts)). Whoever wires races in decides which wins while a race is running.

## Beacons

[checkpoints.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/racing/checkpoints.ts) draws:

- a column of light and smoke 52 m tall over each gate the player may take next;
- a fainter column over the gate after it;
- a ring on the road as wide as the gate;
- a chevron over the next gate pointing on to the one after;
- a burst of light, 0.7 s long, when a gate is taken.

A column is nearly as bright at its top as at the street, since the top is the part seen over a hill. It fades out over its last fifth. The next gate is cyan and the finish is amber. In an open race every remaining gate glows, the nearest brightest. A covered gate, such as the tunnel bore, gets a 4.5 m beacon on the bore's floor rather than a column through Russian Hill. Far away, a column widens so its core stays about 2.5 pixels wide. Close up it fades: from 32 m away, and gone at 8 m.

`beaconLooks`, `createFlares` and `buildBeaconMesh` are plain logic. `bindFlares(race, flares, racerId, now)` bursts the gates a racer takes and puts the bursts out on a restart. It times them on the page's clock, because the race clock stops at the finish. `checkpointBeacons(device, format)` uploads the triangles and draws them as [tracks.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/tracks.ts) draws skidmarks: depth-tested against the world without writing depth, with additive blending, and with no GPU work when nothing is shown. A hill therefore hides the foot of a column and not its top. The street height comes from a `ground(xM, zM)` callback. A gate whose ground is not loaded yet is not drawn.

## Checks

```sh
node engine/test/racing-core.mjs
```

The check runs in [all.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/all.mjs) without a GPU or a browser. It validates the three courses and holds `SF_WORLD_BOX` to the projection in `engine/sf/places.mjs`. It checks every gate, start and shortcut against the whole staged release's street graph, or against the pilot squares in the repository where no release is staged. A gate outside the squares it read is counted as unchecked. It also covers:

- the phases and countdown, and the launch window's grades;
- ordered, circuit and open gates, the swept and teleport cases, and the tunnel's height band;
- standings, splits and best times with a stand-in storage, a corrupt record and a refusing one;
- restart and the R key, and listeners;
- the beacons' heights, colours, widths, chevron direction, bursts and triangle budget;
- a straight-line drive through each real course to its finish.

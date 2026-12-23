# Facts about this engine (npc-ai skill, checked against the code, 2026-12-01)

Every line names a file and a symbol. Hot files (`street.ts`, `main.ts`, `world.mjs`) are cited by symbol only;
their line numbers move daily. When a fact here and the code disagree, the code wins: fix this file.

## Units and clocks

- A cell is 10 cm. Speeds are cells/s (10 cells/s = 1 m/s = 3.6 km/h), accelerations cells/s². `G = 98.0`
  cells/s² and the body solver's `STEP = 1/120` s are in `engine/core/src/bodies.rs`; `about.mjs` repeats
  gravity as `PULL = 98`. San Francisco sits around x 516 000, z 664 000 cells (`engine/sf/realm.json`
  arrival), where an `f32` holds about 6 mm (see `simulation-numerics`).
- **Metre boundary.** `engine/page/nav-data.ts` (`MapData`: road nodes, buildings, places) is in metres;
  `parseMap` multiplies cell headers by 0.1. The camera `pose` in `main.ts` and `neighborhood.ts`
  (`SHOP_RADIUS`, `PLAZA_RADIUS`) are metres too. Everything AI-side below is cells.
- **Time units differ by module.** `statetree.mjs`, `smart-objects.mjs`, `stimulus.mjs`, `sight.mjs` and
  `living-city.mjs` take milliseconds; `memory.mjs`, `dispatch.mjs` and `barks.mjs` take seconds
  (`living-city.mjs` converts with `toSec`). The page passes seconds.
- **Clocks.** Page: variable frame `dt`, clamped to at most 0.1 s by `stepFrameClock` (`engine/page/steer.ts`);
  `folkClock.now()` is `Date.now()/1000` alone or the world's clock when joined. `street.ts` additionally keeps
  `simTime += dt` and reads `performance.now()/1000` for robotaxi, horn and spawn timers. World: `world.mjs`
  moves actors on a `setInterval(…, 100)` (10 Hz) with a wall-clock `dt`, runs rule `tick` at 2 Hz, steps the
  living city every third actor tick (about 3.3 Hz), and has its own `simNow()` scaled by `world.clock`.

## What runs where

| Module | Runs in a solo page | Runs in `world.mjs` | Notes |
|---|---|---|---|
| `kits/open-world/street/index.ts` (traffic, SF pedestrians, robotaxis) | SF solo only (`LOCAL?.street && lively && !far` in `main.ts`; zahynailo.dev's front page is a module of its own with no street life) | No | Shared and realm pages have no ambient traffic or SF walkers |
| `engine/page/traffic-ai.ts` | Through `street.ts` | No | Driver profiles, lane-clear checks, detours, siren yield, crosswalk buffer |
| `engine/sf-walks.mjs` (`createWalkGraph`) | Through `street.ts` | Yes, when `GROUND` is set | Shared SF pages load it server-side but draw no walkers unless a rule takes one |
| `engine/page/residents.ts` (procedural town) | Yes, when `!LOCAL?.street && !WORLD?.release` | Yes, without `GROUND` | Pure function of place and time |
| `engine/page/people.ts` | Draws every figure | No | Rendering and animation only |
| `engine/page/social.ts` | Inline 0 ms barks on local walkers | Calls `POST /world/social`, `GET /world/city` when joined | Re-implements `barks.mjs` for the page |
| `engine/about.mjs` | No | Yes, every 100 ms | Moves rule actors and seats: straight line, `nav_find_path`, JS A* fallback `way()`, ORCA |
| `engine/rules/sight.mjs` | No | Yes (`eyes`, player against actor) | `living-city.mjs` runs a second instance, actor against actor |
| `engine/rules/living-city.mjs` and its `statetree`, `smart-objects`, `stimulus`, `memory`, `dispatch`, `barks` | No | Yes, created lazily on the first stimulus, made thing with affordances, `world.smartObject`, social call or `/world/city` read | Observes `folk`; social calls can make an actor speak (`utter`), but its intents never move anyone |
| `engine/rules/things.mjs` (`world.drive`) | No | Yes | Rule-driven living vehicles, 10 Hz waypoints |
| `engine/mind/think.mjs`, `form.mjs`, `door.mjs` | No | Yes / server | A model never runs here |
| `engine/mind/voice.mjs`, `model.mjs` | No | No: the helper process | Runs the model |
| `engine/core/src/nav/` heightfield, tiles, `rvo.rs` | Through `street.ts` | Through `about.mjs` | |
| `engine/core/src/nav/flow.rs` (panic field) | Through `street.ts` | No: `about.mjs` wraps it in `setThreats`/`fleeVector`, which only a test calls | |
| `engine/core/src/nav/astar.rs` (`nav_find_path`) | No (`street.ts` never asks for a path) | Through `about.mjs` | |
| `engine/core/src/perception.rs`, `eqs.rs` | No | No | Exported from `lib.rs`; only `engine/test/eqs-perception.mjs` calls them |

`about.mjs` returns `setThreats` and `fleeVector` (panic flow field); nothing in `world.mjs` calls them.

## Pedestrians

- **Procedural town.** `residents(land, eye, reach, t, hour, …)` and `whereabouts(land, home, t)` in
  `residents.ts` name everyone from 32-bit hashes (`chance`, `Math.imul`) of block and time: nothing is stored
  or sent. Blocks `BLOCK_X = 1280`, `BLOCK_Z = 800`; people per block by kind `LIVE = [0, 0, 24, 40, 64, 16]`,
  scaled by `out(hour)`. Speed `11 + 4 * chance(…)` = 11 to 15 cells/s. They avoid players with an analytic
  sidestep (`round`), no ORCA and no navmesh. A blast knocks the near ones down for seconds, makes the further
  ones flinch, then they hurry (1.7x) until they are back where the rule says they should be.
- **San Francisco.** `createWalkGraph` (`sf-walks.mjs`) reads sidewalk polylines and signalled crossings
  (`CYCLE = 60`, `GREEN = 26`, `AMBER = 3`, `WALK = 16` s), with six archetypes and hourly curves. Base speed
  is also 11 to 15 cells/s, scaled per routine and clamped to 8 to 26. Three rings around the eye:
  `RING1_RADIUS = 350`, `RING2_RADIUS = 1100`, `RING3_RADIUS = 3000` cells; rings 1 and 2 get ORCA, ring 3
  only advances along its route. The page asks for walkers only to `REACH = 1400` cells; 1400 to 3000 is
  counted (`countRing3`) for telemetry, not drawn.
- **Panic.** In `street.ts`, ring 1 and 2 walkers near a blast or crash split by hash into flee (on the flow
  field from `nav_flow_sample`), shelter (to an awning found by `findAwningNear`), film and glance. Every ring 1
  and 2 walker is stateful (`crowdAgents`) for ORCA; calm ones steer back to where `sf-walks.mjs` puts them,
  panicked or sheltering ones leave it.
- **ORCA.** `rvo.rs`: `MAX_AGENTS = 512`, `MAX_NEIGHBORS = 14`, `GRID_BUCKETS = 1024`, 2D half-planes with
  `linear_program2`/`linear_program3`, walls from cached nav tiles, then `resolve_overlaps` and
  `clamp_to_nav_tile`. The time horizon is the third argument of `crowd_step`: 1.4 s from `street.ts`, 1.8 s
  from `about.mjs`. Both write absolute world positions into the `f32` buffer from `crowd_agents_ptr`
  (`soa[CROWD_POS_X * cap + i]`, `soa[FIELD_POS_X * cap + i]`); `nav_find_path` and `nav_flow_*` take absolute
  `f32` coordinates too. `street.ts` steps it every frame with the frame `dt`; parked and nearby cars enter as
  wall segments and static circles (player-driven cars stay in ORCA up to `ROLL_YIELD_MAX_SPEED = 42` cells/s,
  where Ring 1 walkers also run `evaluateRollingCarYield` from `vehicle-pedestrian.ts` to step aside or wait at
  driveways before resuming; above 42 cells/s the car skips ORCA so `strikePedestrians` resolves high-speed knockdown,
  and Ring 1 and 2 walkers run `evaluateCarThreat` from the same file for each car they can see: look, flinch, escape,
  watch, by seconds to contact and side gap. It never moves anybody out of a hit they had no time for).
  Ring 1 normal walking also runs proactive multi-angle forward obstacle probes (`isPedSpotClear`: full `+3..+17`
  height column, shoulders, slow/parked vehicle OBBs, and props), smooth preferred-velocity acceleration and body-yaw
  alignment, and strict post-RVO swept collision clamping (`isPedStepClear`) with tangential sliding and post-clamp
  pair separation (#1133, #1134, #1177); player static radius is 6 cells (10 in panic). Only overlap inside 6.35 cells is resolved
  at once; the push out to the 7-cell comfort distance (9.5 in panic) is bounded per frame (#1132).
- **Rule actors** (`about.mjs`): `PACE = 13` cells/s; up to `WASM_SEARCHES_PER_TICK = 12` `nav_find_path`
  calls a tick, else the JS grid A* `way()` (`GRID = 4`, `LOOKED_MOST = 900`, greedy weight 1.3). ORCA only
  when two or more moving actors are within 140 cells.

## Navigation (`engine/core/src/nav/`)

- Tiles of `TILE_CELLS = 64` (6.4 m) sampled every `NAV_STEP = 4` cells: `TILE_COLS = 16`, 256 columns. Each
  column holds layered `NavSpan`s (floor height, clearance, material, `SPAN_RUBBLE`), so bridges, roofs and
  interiors stack. An agent needs `AGENT_TALL = 18` cells of headroom. Moves: walk up to `STEP_MAX = 2`,
  vault `VAULT_MAX = 10`, drop `DROP_MAX = 30`, climb `CLIMB_MAX = 64`, enabled by `NAV_ALLOW_*` flags.
- `TileCache` (`tiles.rs`) keeps at most `MAX_CACHED_TILES = 512` tiles, evicting the furthest; edits mark
  tiles dirty and `nav_rebake_budget` rebakes a few per call near a focus. Portals between tiles are at most
  `MAX_PORTAL_WIDTH = 8` columns.
- `astar.rs` `find_path`: under 3 tiles apart, a fine A* (`MAX_FINE_EXPANSIONS = 16_384`); further, an A* over
  border portals (`MAX_PORTAL_EXPANSIONS = 4_096`) to choose a corridor of tiles, then the fine A* inside it.
  Smoothing is `string_pull`, a greedy line-of-sight pass with `walk_line_of_sight` checking both shoulders on
  diagonals: not a funnel over polygons, since there are no polygons.
- `flow.rs`: a Dijkstra away from threats, at most `MAX_THREAT_RADIUS = 500` cells and 12 x 12 tiles, rebuilt
  on threat change; `flow_build` bakes no cold tiles while tiles exist, so a blast never stalls the frame.

## Traffic (`street.ts`, `traffic-ai.ts`)

- Kinematic: cars ride arc length `s` along OSM polylines with lanes `LANE_WIDTH_CELLS = 33` wide, drawn as
  pieces. They become physics bodies (`living.ts`) only when woken: a player on foot near a parked car
  (`FOOT_PARKED_CAP = 4`), entering one, a blast, or a crash (`MAX_CRASH_LIVING = 6`).
- Speed limits by road (`limit`): 240 cells/s motorway, 140 motorway link, 130 multi-lane, 110 ordinary, 70
  small.
- **Car following is the Intelligent Driver Model** in `drive`, δ = 4, with `GATHER = 18` cells/s² and
  `BRAKE = 30` cells/s² scaled by the driver profile and rain:
  `want = minGap + v·headway + v·(v − lead) / (2·√(a·b))`,
  `acc = a·(1 − (v/v0)^4 − (want/gap)^2)`, then
  `v = max(0, min(1.05·v0, v + max(−3b, acc)·dt))`, and `if (gap < 5) v = min(v, 2·gap)`. Semi-implicit Euler
  on the frame `dt` (velocity first, then `s += v·dt`); a clamped stop adds nothing to `s`. Trams use the same law with `GATHER * 0.6`.
- **A car's pose is a pure function of its roads, lanes and `s`** (`lane-path.ts`, #2323): the lane's mitred line averaged
  with a triangle of ±90 cells; heading is the direction that point moves. Roads must be known 180 cells either way
  (`Car.passed`, `Car.plan`), or a road coming into reach moves the car. `bendRate` caps speed so yaw stays under 1.6 rad/s.
- **Lane changes are not MOBIL.** They start when the lane is blocked (crater, stalled car or robotaxi) for a
  per-driver reaction time; `isLaneClear` checks the target lane with oriented-box gaps and a time to
  collision, `stepLateralShift` slides across with Ackermann forward-speed coupling (`<= 0.40 * v`), lateral velocity
  approaching its target at 26 cells/s² (a falling forward-speed cap can still cut it at once), and smoothed `steerYaw` (#1177). `planLocalDetour` searches a few junctions (budget 16 to 24
  expansions, depth 4, cached).
- Junctions: deterministic signals (`lightFor`: 60 s cycle, 26 s green, 3 s amber), stop signs with an
  occupancy map `holds`, left turns yield to `oncoming`. Many timeouts recycle a stuck car (`stuck > 9.5`,
  `11.5`, `42` s), and robotaxis freeze on purpose (`rtStuck`, 22 to 38 s): satire, not a bug.
- `driverProfile(seed, …)` gives six archetypes from the car's seed. Randomness is a seeded xorshift
  (`random`, seed `0x2545f491`), but spawning depends on the eye, the frustum and frame `dt`, so two pages
  never see the same traffic, and none of it runs in `world.mjs`.

## Perception

- `sight.mjs`: `SIGHT = 600` cells, `WIDE = -0.2` (cosine of the half angle: about 203° in front),
  `NOTICED = 25` cells in any direction, results kept `KEPT = 400` ms. Line of sight marches the world one cell
  a step from eyes (16 cells up) to head and chest; air, water and glass (`kind & 15` 0, 5, 11) are clear.
  `sight.mjs` has optional LOD rings (400 and 1200 cells, checked every 400 and 1200 ms), but neither caller
  turns them on: `world.mjs` passes no `lod`, and `living-city.mjs` pins every NPC's `lod` to 1.
- `stimulus.mjs`: a ring buffer of events (`maxEvents = 256`) in 128-cell tiles. `STIMULUS_SPECS` gives each
  kind a radius, loudness, linear decay and threat (blast 900 cells, 8 s, 0.95; horn 340, 2.5 s, 0.22).
  Salience is loudness x `(1 − d/r)^1.5` x `exp(−Σ absorption)` along a one-cell march through
  `MATERIAL_ATTENUATION` x age decay; under 0.02 is not heard, at most 8 results.
- `perception.rs` repeats both in Rust with an exact DDA and a batch of 256 observers, and `eqs.rs` finds
  cover, shelter and vantage points; neither is called outside its test.
- Speech carries `EARSHOT = 300` cells in `world.mjs`, through walls.

## Decisions

- `statetree.mjs`: a typed blackboard (`createBlackboard`, 4096 bytes), utility curves (linear, quadratic,
  logistic, step, inverse) with a 0.12 bonus for the current action, and a state tree with per-state tick
  intervals (150 to 600 ms). `createCityNpcTree`: Routine, SmartActivity, WeatherShelter, ReactStimulus,
  Converse. Reactions come from `chooseReaction` with five traits hashed from the seed.
- `smart-objects.mjs`: six slot kinds (`sit`, `shelter`, `browse`, `cover`, `spectacle`, `queue`), reservations
  with a lease (`defaultTtlMs = 30_000`), a recently-used penalty (0.72 over 120 s).
  `scanGeometricAffordances` has no caller outside tests.
- `dispatch.mjs`: witnesses go spotting (1 s), reporting (4 to 8 s, interruptible), reported; police units are
  state records only, no bodies. `memory.mjs`: bounded per-actor memory, trust −10 to 10, two-hop gossip,
  district reputation (−10 to 10) with a 600 s half-life; heat (1 to 5) lives on `dispatch.mjs` lookouts.

## Language models (`engine/mind/`)

- A rule asks `world.think` or `world.read` on an event, never per tick. `think.mjs` checks the ask and hands
  it to `door.mjs`, which a single helper long-polls; the helper (`voice.mjs`) runs Claude Code once per reply
  (`model.mjs`: no tools, no MCP, no settings, no session, an empty folder, `sonnet` by default) and streams the
  first sentence back early. The world process never runs a model.
- Limits: `THOUGHT_MOST = 20_000` ms per thought, 8 in flight and 40 a minute per rule (`think.mjs`); the
  helper refuses past 40 a minute and runs 3 at once, killing a run after 30 s (`model.mjs`); 32 asks queue at
  the door, which fails in 1 s when no helper is there. `voice.mjs` totals tokens; `model.mjs`
  returns each reply's `total_cost_usd`, which nothing adds up. Neither is capped.
- Output is data: `form.mjs` quotes every input as JSON under labels, reads only what follows `SAY:`, refuses
  address- or tag-shaped words, and coerces each note to the asked kind or null; `BEHAVIOR_NOTES.intent` is one
  of `stay, flee, follow, report, confront, help, use_object`. `think.mjs` checks again.
- `talk.rule.js` answers greetings and unvoiced worlds with 0 ms barks and sends open or escalated talk to
  `world.think`; on failure it lets the taken resident go. `barks.mjs` sets `escalateToMind` on greeting step
  3, antagonize steps 2 and 3, and a drawn weapon.

## Budgets

`BUDGETS` in `engine/page/bay.ts` by tier (`maxLiving` 6 phone, 16 tablet, unlimited desktop; `streetRadius`
4 500, 12 000, 15 000 cells). Traffic drives within `TRAFFIC_DRIVEN` (1900 phone, 2600 desktop) cells and caps
at about 70 to 88 cars. ORCA holds 512 agents, `street.ts` keeps 96 of them for players and vehicles. World:
`ACTORS_MOST = 64` actors per rule, `PEOPLE_MOST = 256` people a rule is told of, `TAKEN_MOST = 128` taken
residents.

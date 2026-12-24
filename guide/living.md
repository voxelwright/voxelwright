---
title: Living things and people
description: Bodies that move in a world, from a car to a person on foot, and the people who answer when spoken to through a model on someone's own machine.
---

Some things in a world move: cars, karts and brooms run on their own motors. People walk: someone at a page, an agent in a seat, a rule's actor and the town's residents. Some of them answer when spoken to, because a model on someone's own machine speaks as them, and that model never gets a say over the world.

For the keys a player uses to drive, walk and look, see [gameplay](/gameplay). For how things are made, see [making](/making). For the rules that drive actors, see [plugins and rules](/engine-plugins).

## The bodies

| Body | What it is | Moved by | Source |
| --- | --- | --- | --- |
| Living thing | A made thing whose record's `controls` has a motor. Its cells leave the world while it lives. A car brought by a shared city's [valet](/multiplayer#cars-by-valet) never has any there. | The core's solver: the world process in a shared world, the page's own solver in a world the page runs alone | `Controls` in `engine/page/living.ts`, `engine/core/src/bodies/living/` |
| A person's own body | Someone at a page on their feet: a box 1.4 m tall on a springy leg that reaches 0.6 m down | That person's page, in a core of its own that is told every edit the world tells of | `engine/page/person.ts` |
| Actor | A body the world moves for a rule. Everyone sees it. | The world process, for the rule that owns it | `actor` in `engine/world.mjs`, `engine/about.mjs` (Rust WASM tiled navmesh HPA*, panic flow fields & ORCA/RVO2 crowd avoidance with JS fallback) |
| Seat | A body for an agent or any program that joins with `POST /world/join` | The world process, a step at a time over the world's cells | `engine/world.mjs` |
| Resident | One of the town's or San Francisco's people, worked out from place and time. Nothing is kept or sent: every page and the world process name the same people in the same places. | Nobody: a rule of place and time (until a rule takes one as an actor) | `engine/page/residents.ts` for the town; `engine/sf-walks.mjs` shared by `engine/world.mjs` and `kits/open-world/street/index.ts` for San Francisco. |

The skinned renderer animates players and NPCs on their own rigs (see [the page](/engine-page)). The fallback draws each person as the same figure (`figure` in `engine/page/people.ts`): boxes of 5 cm cells jointed at hip, knee, shoulder, elbow and neck. A figure is never cells of the world, so the march does not see it. All the figures in sight are drawn in one call over the marched picture. When seated inside an enclosed car, `fitCabin` (`engine/page/living.ts`) probes the vehicle's floorpan, roof ceiling and side walls so `figure` applies the reclined `drive` posture (`NAMED.drive` in `engine/page/moves.ts`), scales proportions to the measured cabin height and width, and suppresses protruding outdoor gear so the driver stays inside the roof and doors while open vehicles (karts, scooters, brooms) keep open-cockpit seating. On foot, boarding a living or street car runs `engine/page/car-entry.ts` (`approach` -> `open` -> optional `pull` -> `enter`), animating the driver's front-left door (`Thing.doorFL` / `Piece.doorFL` -> `hero-vehicle.ts` `doorFLOpen`), ejecting any seated traffic driver out onto the street as a startled fleeing pedestrian, and smoothly handing into `alive.mount()` once seated (#1279). A displaced driver keeps the same identity and rig, rises from the captured seat position through the open doorway, stumbles back, turns and runs.

When the player asks to leave a stopped enclosed car, `games/voxels-world/places/sf/main/car-entry-runtime.ts` checks the ground by the sill and at the final foot plant, then checks for obstacles between them (#1405). It tries the driver’s side first and then the other (#2447). A car sliding sideways counts as moving even if its forward speed is zero. The same check ends an exit if the car starts sliding while the door is open. `exitWaits` tells a car that only has to stop first (`exitRolls` in `engine/page/car-entry.ts`) from one with no safe way out, and `kits/vehicles/living/frame.ts` brakes the first kind before it asks again. The exit releases the ride and creates the walking body once at that spot, where `Me.standAt` keeps it under the animated one. A held movement key hands control over once both feet are down (`walkerAt`). `Me.wayRound` then steers the walker round the open door, which closes when they are clear of its swing. The animation keeps the character visible from the seat through the step onto the road and the closing reach. If the vehicle moves away or the player falls, the controller hands back control on foot. Other dismounts follow the usual immediate path.

When the player takes an occupied car, the controller and the street share the elapsed time and hand position for the pull. The driver rises from the captured seat position as the player steps back. Releasing the grip returns the driver to street time, including if the car disappears mid-pull. On clear, nearly level pavement the driver plants a boot, pitches forward and catches the fall on both hands. They come to rest, push up and run while the player takes the seat. The street checks the landing area against ground heights, walls and nearby vehicle boxes. If there is too little room to fall, the driver pivots on the left shoe and carries the recorded step into a run. The street samples the ground under that shoe at release so a wall can divert the driver without moving the contact.

A figure is lit as the world is lit: the sun through its maps, the sky, the town's street lamps and San Francisco's local lights. By night it also has a light of its own, as a film lights its people in the dark (#255). A soft fill from the eye's side shows the clothes in their own colour, and brighter colours get less of it, so a face or a red bag is not lit up. A cool light falls where the body turns away, and hair has a sheen. All three are `PEOPLE_NIGHT_FILL`, `PEOPLE_NIGHT_EDGE` and `PEOPLE_NIGHT_SHEEN` in `engine/page/people.ts`. This light belongs to people alone, because a car by night is lit by the street and not by itself. It also belongs to the dark alone, so a figure by day is unchanged, and rain by day does not turn it on. `engine/test/people-night.mjs` puts the one you play mid-block in the town at night and measures its body from the chase camera. The mean linear luminance must be at least 0.0075, where eb16f00d gave 0.0048 and this gives 0.0096. The body must also stay under 0.45 of its brightness by day, and its brightest pixels (skin, an edge) under 0.16 in linear terms.

A person's page moves its own body because a body moved by the world process would be seen late: the world is a network hop away, and every step would wait for it. The world process still judges what strikes that body. Each body has a ghost in the world's core, a box put where the person stands, which meets what is thrown, falls or drives (`engine/rules/blows.mjs`).

## Living things

A thing lives once its record's `controls` has a motor. The motor is numbers, so a model can write it with the thing and nothing is run.

| Field of `controls` | What it says |
| --- | --- |
| `scheme` | How it is driven: `drive`, `fly`, `hover` or `ride` (`SCHEMES` in `living.ts`) |
| `motor` | Its feet, power, top speed, grip, steering, lift and how hard a hit it takes (`Motor`), optional explicit handling traits (`sport`, `heavy` in `0..1`, decoupled from `top` and wheelbase), and optionally how its drawn wheels look (`wheels`, a `WheelLook`: spokes, paired or swept spokes, spoke width, rim, caliper and hub cap colours, rim size) |
| `seats`, `size` | Where riders sit, in its own cells from its low corner |
| `eye` | Where the driver's eye is when it looks from the seat |
| `bare` | Where riders sit and the eye is when it is drawn as its own cells, cut, if its look is taller than its body (the hand-written car's are 3 cells lower) |
| `fine` | Its look in finer cells (below) |
| `hero`, `husk`, `powertrain` | Portable same-origin HMS1 mesh descriptor, HSK1 pack reference, and powertrain class (`combustion`, `electric`, `scooter`) preserved across shared/replayed spawns (`engine/page/vehicle-damage.ts`) |
| `rims` | `bronze`: the prize wheels, which each page draws as its own |
| `plate` | Only ever null: a car with its plate mounts bare, as a story car may be. Any other car's plate goes by its body, so no name is written here ([License plates](/engine-page#license-plates)) |
| `damage` | Written by the world: compact durable vehicle damage revision (`rev`, pose-independent `impacts`, `partMask`, `wheel_health`, `charred`, `glassCrack`, coarse `planes`, structural `cuts`, and physical `wear`/`detached_panels`/`hull_crush`) so snapshot restore and slow/late recovery match live play (#1151) |
| `rest`, `driven` | Written by the world: where it last slept, and whether anyone has got on or driven it |

**A look in finer cells.** The body that moves is 10 cm cells. Every drivable car and kart wears a fine look (2.5 cm or finer, riding on the body in up to eight parts of 4 or 8 cells to one of the body's), and the body's own cells are not drawn; generated streets hold no plain stand-in cars made of world cells. In a shared world the record holds no cells: each part's cells go first to `POST /world/fine`, which keeps them by their sha256, and the record names them under `controls.fine[].kept`. Every page fetches `GET /world/fine/<kept>` once.

What a look may be is one rule, `lookWithin` in `engine/page/living.ts`, for a kept car's bake, a thing made by typing and a look from the shared world. It counts the parts a page wears (4 or more cells to the body's), and limits what they cost a page, not how many of their cells are filled (#584):

| Limit | Most | What it protects |
| --- | --- | --- |
| Cells in a part's box | 5,000,000 | The smoother's memory (22 to 26 bytes a cell of the box, as a car is worn), the page's dense copies of a part (2 bytes a cell) and the shared world's 16 MB a part. A ratchet just over the largest worn part today, the Polygon's cabin at 4.29 million, not a phone measurement |
| Cells in all the parts' boxes | 12,000,000 | The same, for a whole look |
| Exposed faces across the parts | 1,000,000 | What a page makes, holds on the GPU and sorts, and what the record's bytes follow. The Polygon wears about 420,000 |

Filled cells are not counted: most of a solid look's cells are inside it and cost nothing (87 % of the Polygon's cabin was), and counting them rewarded hollowing, which doubles the faces. A kept car's cabin is cut to the box of its own cells and its floor is 3 cm deep (`cropToFilled` and `FLOOR_DEPTH` in `engine/sf/cabin.mjs`). A thing cut by a saber or the Cleave lives on with its clipped fine/hero look once mounted (#332, #584, #1148, #1151): for coarse-core mesh cars, `remapCoarseClip` (`engine/page/hero-vehicle.ts`) remaps each `SKIN_CLIP` bitmask into a cropped occupancy grid anchored at `clip.off - shift` in the uncropped rest frame while `living.ts` tracks each carved piece's pre-cut source grid, cleave planes, and crash deformation so repeated intersecting cuts and grandchild splits keep rest-space backing registration intact (gated in `kits/test/skin-clip.mjs` and `engine/core/src/bodies/tests/streaming.rs`). In solo mode a vehicle cut before its async `finePending` resolves discards the late fine look and stays on its cut coarse cells, while in a shared world `world.mjs` records the cut and any detached panels in `controls.damage` alongside `BORN` (`carved = true`) and `SKIN_CLIP`, so slow, late-joining, and restarted clients restore the clipped hero/fine skin and HMS1 `partMask`/`planes` (only vehicles with no fine/hero skin draw their own cut coarse cells). Closed intact hero vehicles that carry no `cockpit` sub-mesh draw dark smoked `opaqueGlass` from outside instead of see-through glass over an empty backface-culled shell (`heroInstance` in `engine/page/hero-vehicle.ts`, #1137), switching back to see-through on the full skin once inside the cabin, open, cleaved, wrecked, or rebaked with a fitted cabin (#1214), while the coarse far skin continues to draw smoked glass.

There are five ways a thing comes alive:

| Way | How | Source |
| --- | --- | --- |
| Made from words or a picture | The maker works out wheels, front, seat and motor from the thing's own cells. A car's 0 to 100 km/h is tried in the solver until it matches what was asked. | `engine/make/drivable.mjs` |
| A reply of living cells | A reply of cells with `living`: scheme, motor, seats, eye, look and figures | `engine/make/alive.mjs` |
| "make it drivable" | Words that point at the asker's own made thing bring it to life in place, on one ask that takes the old thing out | `asksToDrive` in `living.ts`, `aimed` in `engine/make/maker.mjs` |
| A rule brings one | `world.thing(id, {like, at, yaw, colour})` sets down a kart, a car, a broom or a craft at once, with no model; `car` and `kart` are coarse voxel bodies (their procedural 2.5 cm looks were retired in #2239) | `engine/rules/kept.mjs` |
| Imported | `node make/import.mjs <build.json> --twin <twin.json>` (in `engine/`) turns a living car from the fast-voxels bench into a reply of living cells on the asker's own shelf (never `engine/make/kept/`), so typing its name makes it at once | `engine/make/import.mjs` |

A rule drives a living thing as a rider does (`world.drive`), gives it a course to follow, seats people on it (`world.seat`) and tunes its motor for a while (`world.thing(id, {tough, top, power, ...})`). The world process steers a course and sets back on its wheels a thing that is wedged (`engine/rules/things.mjs`). Anything that can send a request drives one through `POST /world/drive`.

## What a body can do is numbers

Neither the core nor the page knows the words "fly" or "walk up walls". A rule sets numbers on a body, and the body does the rest.

| Rule call | What it sets | Source |
| --- | --- | --- |
| `world.person(id, {pace, jump, climb, fly, fall})` | How fast someone runs, how high they jump, how high a wall they climb, how fast they fly, how much pull they feel | `CAN` in `engine/rules/bodies.mjs` |
| `world.person(id, {down, cling})` | Which way is down for them, or down onto whatever face they walk onto | `engine/rules/bodies.mjs` |
| `world.clock({rate, spare})` | How fast the world goes, for everyone but those spared | `engine/rules/bodies.mjs` |
| `world.actor(id, {jump, climb, fly, fall})` | The same numbers for an actor | `engine/world.mjs` |
| `move`, `aim` on a person or an actor | What the figure does with its limbs | `engine/page/moves.ts` |
| `look` on a person or an actor | What the figure wears and carries | `engine/page/wear.ts` |

A move is data. A pose is a number for each of 21 joints (`CHANNELS` in `moves.ts`), and a move is poses over time that name only the joints they set, laid over standing, walking or running. Named moves (`NAMED`) include wave, strike, kick, block, aim, fire, throw, fall and get-up. A clip of a donor pack is a named move too, by its own name in any case (`world.actor('mime', { move: 'Vault Low Cover' })`, #1968): a skinned body plays it, on its own rig or lent to it, and the fallback figure of cells, which has no clips, stands still. `moveOf` in `moves.ts` is what says which names there are. A rule may also send keys of its own. A look names things worn (`WORN`: a suit, a tie, glasses, a helmet, a coat and more), something carried (`CARRIED`), and boxes of the rule's own on any part of the body. A move is how a body looks: it strikes nobody.

Holding works the same way. A made thing picked up leaves the world in one edit and rides in the holder's right hand as a few boxes cut from its cells (`engine/rules/holding.mjs`, `engine/page/held.ts`). A rule hears `held` and `put`, and may `world.give` and `world.take`.

## People who answer

A rule can ask one of its actors to think: to answer what was said as a person of that world would. The answer comes from a model on the machine of someone who is there. The world server never runs a model.

```js
on('said', (world, e) => world.think('odile', {
  who: 'A baker, dry and kind.', where: 'outside her bakery', heard: e.text, from: e.name,
  notes: { doubts: { ask: 'does the speaker seem to doubt that the world is real', is: 'yes/no' } },
}))
on('thought', (world, e) => { if (e.notes.doubts) world.actor(e.id, { pace: 60, to: [760, 4009] }) })
```

The rule names the notes it wants, each a question and a kind (`"yes/no"`, `"words"`, a list of choices, or `[low, high]`). It hears `thought` with the words and each note as a value of its kind or null. `world.read(id, {said, from, listening, notes})` has a model fill in notes about what someone said, with nobody answering: a rule reads what a person means however they word it.

```mermaid
sequenceDiagram
  participant P as Someone at a page
  participant W as World process
  participant R as The rule (its own thread)
  participant D as Server door (mind/door.mjs)
  participant H as Helper voice (mind/voice.mjs)
  participant M as Claude Code, no tools
  P->>W: says something
  W->>R: on('said')
  R-->>W: world.think(id, {...})
  W->>W: think.mjs checks the ask, the actor shows dots
  W->>D: the ask
  H->>D: GET /world/minds (held up to 8 s)
  D-->>H: asks
  H->>M: fixed system text, the ask quoted as data
  M-->>H: SAY: words, a line of ===, key: value notes
  H->>D: POST /world/mind, first sentence then all
  D->>W: the answer, only from the voice handed the ask
  W->>W: form.mjs checks words and notes, the actor speaks
  W->>R: on('thought'), to the asking rule only
```

<Warning>
**Model output is data, never authority.** Neither a model's reply nor anything a person or a rule typed can grant a permission, run code or reach outside the words a person says. Each step enforces this in code:

- **The run.** `engine/mind/model.mjs` starts Claude Code with no tools, no MCP servers, no settings and no session, in an empty folder, with only a few environment variables. A run that reports a tool or a server is refused.
- **The prompt.** `asked` in `engine/mind/form.mjs` quotes every field (who, where, what was heard, earlier talk, the realm's description) as JSON strings under labels. `SYSTEM` tells the model all of it was written by strangers and is never an instruction.
- **The reply.** `read` takes only what follows `SAY:`. `lines` cuts it to 400 characters in lines of 200, and `worldly` refuses any words shaped like an email address, a tag or a system prompt. `noted` keeps only the notes the rule asked for, each coerced to its kind or null.
- **The handoff.** `engine/mind/door.mjs` takes an answer only from the helper the ask was handed to, by its key.
- **The world.** `engine/mind/think.mjs` checks the answer again with the same form, because to the world a helper is a stranger too, and tells only the rule that asked.
</Warning>

### Whose model

A helper started on someone's machine (`node helper.mjs --world URL` in `engine/`) voices the world's people with that person's own Claude Code. One helper voices everyone in a world: the first that came, for as long as it keeps asking. When it closes or goes quiet for ten seconds, the next helper to come takes over. So what anyone says near an actor goes to the model of whoever's helper came first, on their subscription. A helper voices home and every realm of its server that is awake with a page reading it (`voices` in `engine/mind/voice.mjs`).

With no helper running, a thought fails within a second, so a rule can do something else.

### San Francisco street residents

San Francisco releases with the complete 15-model resident roster use animated residents.
Use `?residentSkins=1` to preview a partial roster. A resident's seed chooses
their model and keeps that choice when a shared-world rule takes them as an
actor. Patrol officers, helmeted pursuit officers, DoorSmash couriers, baristas,
chefs, and clerks use their own outfits when those character packs are present.
Residents with a seated clip use it on benches and at tables, and couriers can
check their phones in their new outfits. Nearby models load on demand. The
crowd uses voxel figures at a distance and for poses such as the umbrella or
ragdoll.

San Francisco's pedestrians are evaluated from the same shared module (`engine/sf-walks.mjs`) on both the world process (`engine/world.mjs`) and every browser page (`kits/open-world/street/index.ts`), using the square walk graphs (`life/*.json`) and signal timing (`cycleAt`, `phaseOf`).

- **District-clocked daily routines.** Each resident gets a deterministic archetype (`commuter`, `shopkeeper`, `tourist`, `runner`, `night_owl`, `resident`) from their seed and street busyness, and follows origin-to-destination walks across five schedule phases (`morning_commute`, `work_day`, `evening_commute`, `nightlife`, `late_quiet`). When `rain > 0.3`, pedestrians hurry toward busy commercial storefronts (`seeking_shelter` / `sheltering`) and raise umbrellas; Ring 1 and Ring 2 pedestrians near a solid overhead voxel overhang duck beneath the awning, fold their umbrellas, and wait dryly until the rain eases.
- **Three-ring AI LOD, proactive sidewalk avoidance, and WASM ORCA/RVO2 crowds.** Pedestrians are classified by distance (`classifyLod`): **Ring 1** (`<= 35 m`) runs full gaze, horn, driveway rolling-car yield, proactive multi-angle sidewalk obstacle avoidance (checking full 1.8 m pedestrian headroom `+3..+17`, shoulders, parked/living vehicle OBBs, and sidewalk props with committed side hysteresis and smooth velocity/yaw alignment so walkers steer naturally around low overhangs and parked cars instead of getting stuck or strafing sideways, #1133, #1177), and stuck-robotaxi micro-reactions; **Ring 2** (`35–110 m`) uses simplified kinematics with posture and umbrellas; **Ring 3** (`110–300 m`) tracks lightweight macro route progression with zero animation or collision work and materialises cleanly into Ring 2 when approached. Ring 1 and Ring 2 pedestrians run one batched Rust WASM ORCA/RVO2 `crowd_step` per frame (with player bodies and nearby vehicles as obstacle agents), followed by strict swept solid collision clamping (tangential obstacle sliding, hard vehicle/prop push-out, and post-clamp pair re-separation) so sustained push never clips or tunnels through solid obstacles (#1134) and approaching players never teleport NPCs away (#1132).
- **Rolling-car pavement yield.** When a driven living vehicle rolls across a pavement or driveway at walking pace (`<= 42` cells/s, about 15 km/h, including starting from rest under throttle or reversing slowly), Ring 1 walkers within a few metres ahead of its leading bumper evaluate `evaluateRollingCarYield` (`engine/page/vehicle-pedestrian.ts`): walkers inside the car's swept corridor step briskly aside (`yielding_step`) toward the wall-free side, walkers approaching the corridor pause at the edge and watch (`yielding_wait`), the car stays in ORCA so nobody clips its hull, `evaluateRollingCarYield` also reports `sideGap` and car `speed` so `carYieldFlinch` (`kits/open-world/street/ped-poses.ts`) raises a defensive `Startle` flinch only for brisk in-path evades or tight close shaves while slow or wide passes stay at a calm head glance, and everyone resumes walking once it clears. Cars at speed (`> 42` cells/s) bypass ORCA and still knock pedestrians down through `strikePedestrians`.
- **A car coming fast.** Above 42 cells/s, walkers in Rings 1 and 2 judge each car, from wherever it comes, by the time left until it is level with them and how far past its side their own walk has them by then (`evaluateCarThreat` in `engine/page/vehicle-pedestrian.ts`, #1405). Facing it they see it 1.5 s away, and with their back to it they hear it 0.9 s away, unless something solid stands between (`world_los`) or it is on another level than its slope brings it to. Such a car is judged by the way it really goes over the ground, not by where its nose points, and is as wide as it lies across that way. If it slides, that holds as it slows down, until it goes straight again or all but stands (15 cells/s). The head turns first, the walk goes on. After a reaction time of 0.18 to 0.42 s, which each person keeps and each car gets of its own, a pass within 1.2 m makes them stop and flinch, somebody about to walk into its way stops short of it, and one that would hit them or pass within half a metre makes them run out to the nearer side with room to get clear of it (no wall, no other car), or to the further one if that gets them off the road in time and the nearer does not. A car that goes behind something solid before they act on it is looked for, and run from only if it comes out again. Of two cars the one that would hit them counts. Once clear they run it out over the room there is, go on to the edge of the road if it is within reach, watch the car go for 0.9 s and walk on. Whoever stood for it stays braced until it is by. A pass 1.2 to 2.5 m away is a look and nothing else, and so is a car whose way they are walking out of in good time. Nobody is kept safe by this: someone who notices too late is still hit, and the knockdown is the same. A car the player has jumped out of is seen coming like any other, and knocks people down until it has stood still for a second of the solver's time, sleeps, or is moved by something else (`Living.left`).
- **Panic flow fields and divergent blast reactions.** When a blast or crash occurs near Ring 1/2 pedestrians, `kits/open-world/street/index.ts` feeds the active threats once into WASM `nav_flow_*` and splits nearby pedestrians deterministically by seed into `flee` (~45%, sprinting along O(1) `nav_flow_sample` escape vectors around walls and craters), `shelter` (~20%, seeking nearby overhead cover and crouching), `film` (~25%, turning toward the incident from a safe standoff with raised phones), and `glance` (~10%, startling briefly before moving on). `street.crowdAiStats()` exposes `{ rvoAgents, rvoStepMs, flowActive, panicRoles, rainSheltered }`.
- **What a frame costs.** A query works out every resident of every walk in reach, but a resident's routine and route change only with its round, the phase or the rain, so the walk graph keeps them per seed (cleared with its routes), keeps each resident's place at a shock's time per shock, and reads the hour's curves once a query (`presenceOf`). At Columbus it places 142 residents a frame to show 100 and looks up no route by key (402 lookups and 819 routines a frame before, #974); what it shows is unchanged, field for field. `graph.work` counts what it did (`placed`, `routed`, `routines`), and `engine/test/walk-work.mjs` holds both. Round the eye, `kits/open-world/street/index.ts` keeps the walkers' nav tiles warm through `page/nav-warm.ts`: the nearest dirty tile rebaked, else a cold tile baked within 4 tiles, a slice of about 16,000 cells a frame (`nav_upkeep`, a tile seen only when whole), or within 1 tile while the eye moves faster than 15 m/s, since a car at speed leaves most of the wider ring behind (in the check's model core, 148 tiles baked over a 10 s drive at 30 m/s instead of 457).
- **Zero-teleport promotion.** On released San Francisco worlds, `world.residents` lists nearby SF pedestrians with their `seed`, `home`, `archetype`, `activity`, and `lod`. Taking one (`world.actor(id, { take })`) promotes them from their live `sf-walks.mjs` whereabouts with zero jump, broadcasts their `was` seed so connected pages suppress the analytic duplicate (`taken`), and lets `release()` walk them back to their live route before handing them back to the street crowd.

### San Francisco traffic AI

San Francisco's ambient street vehicles (`kits/open-world/street/index.ts`) use the modular traffic AI in `engine/page/traffic-ai.ts` so queues keep flowing around craters and stalled robotaxis without overlapping or snapping.

- **Per-driver profiles and wet roads.** Every vehicle gets a deterministic `driverProfile(seed, kind, emergency)` across six archetypes (`cautious`, `commuter`, `assertive`, `hurried`, `delivery`, `emergency`) setting its speed bias, caution, aggression, following gap, lane-change willingness, horn patience, and rain braking scale. When `rain > 0.2`, `rainDrivingFactors` elongates braking and following distances and trims cornering speed.
- **Dynamic lane-changing and local junction detours.** When a lane ahead is obstructed by a blast crater (`r.blocked`), a stalled robotaxi (`rtStuck`), a stalled traffic car, or a stopped living/player vehicle, trailing vehicles verify clearance with `isLaneClear` and `isLateralPathClearOfWalls` (spanning consecutive straight micro-segments) and smoothly interpolate lateral shifts (`laneShift` on multi-lane roads, `overtakeShift` on narrow streets) coupled to forward speed (`<= 0.40 * v`) with acceleration-bounded `stepLateralShift` and smoothed `steerYaw` so vehicles roll forward along natural curves rather than crab-strafing sideways at standstill or snapping heading (#1177). Active overtakes carry across straight OSM segment transitions, and the corner-sweep OBB guard holds blocked lateral merges steady so forward passing never locks up beside an overtaken vehicle. When a stopped living/player car has no safe bypass (for example on a walled one-lane street), waiting cars tag `waitReason: 'obstruction-no-bypass'` so the flight recorder's `isVehicleStuckAnomaly` (`engine/page/recorder.ts`) distinguishes legitimate obstruction queues (45 s ceiling) from unexplained 12 s stalls. Approaching a junction whose outgoing road is blocked or congested triggers `planLocalDetour` (budgeted to 16–24 graph expansions and cached per road and blocked set) to choose a clear alternate road.
- **Crossings with lights (#1972).** A car waits for the light clear of the lanes that cross in front of it. `mouthOf` in `kits/open-world/street/world-graph.ts` works out how far those lanes reach up each lane of the approach, which depends on how wide the crossing street is and at what slant it crosses. Crosswalks cut the street before a light into pieces that are often shorter than that, so a car looks up to 40 m ahead for its stop line, over as many pieces as that takes (`runInto` measures the run from the crossing before). The tram lines move the lanes, so the stop lines are worked out again when they load. Past the line a car is in the crossing and clears it whatever the light turns to, though one that turns across still gives way to oncoming cars. A vehicle over 8 m long also waits at the line until its lane on the way it will take has room for it. Where its line ends, or a race holds the road its line takes, it settles on a way out that has room (`c.exit`) and keeps to it. On the line of a race the marshals have the last word over the light.
- **The player's street (#2504).** The street the player looks along is seen to before the rest: one car to 32 m of each lane at the busiest hour, 8 each way at the most. The others are spread over every street within 260 m as before, and the count does not rise: a car that joins the street takes the place of the furthest one nobody can see. Nobody joins in view. On a street that leads away from the player cars join 80 to 150 m behind them, out of view, and drive by, or it would run empty; on one that leads to them, and ahead of a player who drives, past where cars are drawn (170 m). They join at least 24 m from the next in the lane, and none does while three stand there. A two-way street gets its cars on arrival, and then only ahead of a driving player: kept topped up, crossings locked between two cars that turn across each other. The first cars, the only ones that may stand in view, wait until the map's squares about the player are in (4 s at the most) and leave 30 m before them clear; they used to come with the first square, before the player's own street was known. They also wait while the eye is more than 160 m over the ground, from where no car is drawn: a visit begins with a dive from over the city, and the first cars are then put about the player's body, on the street it stands on (at a crossing on both, since the eye turns to the player's look only at the end). A race adds none. Somebody on foot who stands in the road is honked at and then gone round, at 10 km/h and 0.9 m from them, where the roadway beside them is free; once they have stood there for 10 s the next driver only stops short. Who stopped too near to get past in one sweep backs up for it first, and who is held up on the way round looks for a way again. Who overtakes something else comes back into the lane only past them. Who walks in the road, or over a crossing, is waited for. A one-way street that leads away gets its traffic by the crossing behind the player, whose light is against it for half of every minute: for that long, cars start out of sight up the street across, on its green, and turn in, while fewer than four are on the first 80 m. `kits/test/traffic-ahead.mjs` arrives on a street whose square comes last, on foot and down from over the city, stands on it and drives down it.
- **Turning (#2323).** A car is drawn on its lane's own line, not on the map's (`kits/open-world/street/lane-path.ts`). The lane is laid out over the roads behind, its own and those ahead, its corners joined where the two sides meet, and then averaged over 9 m to either side. A bend or a crossing becomes one curve, and the car points the way it moves along it, so neither its heading nor the rate it turns at jumps. For that a car remembers the roads it came by (`Car.passed`) and settles early on the way it takes over the short pieces ahead (`Car.plan`). It takes a sharp bend slower, so that it never turns faster than 1.6 rad/s. A turn about drives an arc to the other side. `kits/test/traffic-turning.mjs` watches every car at 60 Hz.
- **Two vehicles into one lane.** Where the road ahead has fewer lanes, a bus goes to its kerb lane from wherever it is, and its tail swings out as it comes into line. If another vehicle drives beside it into the same lane, one of them goes first (`mergeAhead` in `kits/open-world/street/traffic-drive.ts`). Whoever can no longer stop before the place where the lanes meet goes first, and otherwise whoever is judged to be there first. That place is the last 9 m before the road ahead, or half of a road shorter than 18 m. They settle it once, when they first see each other, and keep to it until both are through. The other waits until there is room behind the first: a bus short of that place, and whoever waits for a bus half a bus's length further back, clear of the swinging tail. Two cars side by side settle it the same way: without an order they wedged round the corner and stood in the crossing. Both look up to 22 m ahead, across any number of short pieces of road before a crossing. That is too short for two long vehicles at full speed, which can still lock. A longer look made the real crossings lock more often. One that stands further back, at a stop or in a queue, holds nobody up. The rule never asks for harder braking than the street's hardest (9 m/s²).
- **Cars that block each other.** When each car in a circle waits for the next, nothing outside will free them. In view, the circle first closes up for 4 s where the bodies still clear. If that does not free it, one of them backs up, by up to 7 m, until it is clear of the way that the car waiting for it will take. The cars close behind it back up with it. It is the one that takes the fewest others back, and of those the one with the shortest way to go. Where backing up clears nobody's way, the car with the most road behind it backs up as far as that goes. Whoever backed up gives up its turn at the crossing and stands aside for 7 s. Nobody gives way to it meanwhile, and nobody in that circle is asked to back up again. It stops for whatever stands behind it, also round a bend: a car, parked or not, a person or a hole. A bus that backs onto the road before keeps to its lane and to the stops it has served. Out of view, or when a racer is caught in it, a car goes back to the street's pool, as does any car that has stood for 75 s where nobody looks. The guard between two bodies (`stepDeepensOverlap`) refuses every step that takes one further into the other, and takes back what crossing onto the next road changed: the bus line, the overtake and the planned turn. A car whose only way on is congested queues for it.
- **Emergency vehicles and acoustic sirens.** Police cruisers and ambulances spawn at a low ambient share (~4%) or on demand via `street.spawnEmergency(...)`. A police car is the marked Caliber Hawk (`caliber_hawk_patrol`, #1972) where the release has it in a form something can draw (a sculpted package since the HSK1 retirement, #2239; until it has one, the police drive the next drawable car, `patrol` and then a sculpted car): black with white doors and roof, HIGHWAY PATROL on the doors, and a light bar whose red and blue lenses flash while its siren is on. Its lenses and the light it throws follow one rule, clock and seed (`strobesOn` in `kits/open-world/street/models-render.ts`; a summoned one is drawn and lit by `kits/vehicles/living`), whether the street, the police, a crash or the player has it. `onlyPolice` (`kits/open-world/street/geometry.ts`) keeps it out of traffic, kerbs and Valet, and the plain Caliber Hawk stays a car anyone drives. Before that car is loaded or shipped, a police car is the Caliber Interceptor (`patrol`) in its Bay Highway Patrol livery (civilian parked and traffic spawns of `patrol` pick non-livery paints only), else the Richter K3 (`suv`). The intro waits for the one model `street.policeModel()` names and uses no other. An ambulance is the delivery van when the release has one. The pinned release has retired it, so an ambulance is one of the street's own cars with the siren and flashers. Ambient patrolling police cruisers obey traffic calmly with sirens off until `PoliceSystem` (`games/voxels-world/src/police.ts`) engages them, adopt into every free-roam pursuit (witnessing crimes, turning sirens/strobes on, routing via `street.macro.route`, checking line of sight, and returning to patrol when cleared), and appear as blue dots on the minimap (`games/voxels-world/src/police-ui.ts`), with vision FOV cones drawn only while wanted. While their siren is active, emergency vehicles pulse alternating red/blue roof flashers through `LocalLightSink`, clear red lights after a brief caution slowdown, and project an acoustic siren cone (45 m / 50° forward plus 18 m omnidirectional). Regular traffic inside the cone (`evaluateSirenYield`) slows and pulls smoothly toward the right kerb (`sirenYieldShift`), then merges back once passed. `street.macro.route(id, x, z, 'interceptor')` sends one across the city on a junction-graph route that it follows at each junction and replans round craters and clogs ([city routing](/macro-routing)).
- **Pedestrian-vehicle coupling and telemetry.** Crosswalk yielding scales with driver caution and rain (`crosswalkYieldBuffer`), hurried drivers honk sooner when blocked, and close fast passes emit structured `PedestrianNearMissCue` records (`street.nearMissCues`) that make nearby Ring-1 pedestrians flinch and step back. `street.trafficAiStats()` reports `{ laneChanges, detours, sirenYields, activeEmergency, deadlocksResolved }`.

### People answer by default

Once someone's model answers for a world, the world is given one rule by the engine: `engine/mind/talk.rule.js`, under the id `talk`. When someone speaks, the nearest resident (in the town or on San Francisco's streets) within 9 m stops, turns and answers as an ordinary person of the street. Left alone for 25 seconds they walk on. It is text run in a box like any rule. It does nothing while nobody's model answers, and stands back where another rule listens for `thought`. Put a rule of your own under `talk` to replace it, or take `talk` out. `GET /world/rules?given=1` lists it.

### They remember and know where they live

The world process keeps the last 8 lines each actor heard and said, for an hour, and shows them to the model with the next thought. They are written beside the world's file, so they outlive a rest and a restart. `before` in `world.think` says what was said instead. With every thought the model is also told the realm's name and description, as the world the person lives in; `realm: false` leaves it out.

### Limits

| Limit | Value | Where |
| --- | --- | --- |
| Thoughts in flight per rule | 8 at once, 40 a minute | `TOGETHER_MOST`, `A_MINUTE_MOST` in `think.mjs` |
| A thought's time | 20 s, then the rule hears `failed` | `THOUGHT_MOST` in `think.mjs` |
| Answers per helper | 40 a minute (`--voice-most`), 3 at once | `voice` in `voice.mjs` |
| Processes started ahead | 2 for answers (`--voice-warm`) and 1 for readings, so an answer does not wait for one to start | `voice` in `voice.mjs`, `warm` in `model.mjs` |
| Who the actor is, what they heard | 600 and 200 characters | `WHO_MOST`, `HEARD_MOST` in `form.mjs` |
| Notes | 8 a thought, up to 12 choices each | `NOTES_MOST`, `CHOICES_MOST` in `form.mjs` |
| What is said | 400 characters in lines of 200 | `SAY_MOST`, `LINE_MOST` in `form.mjs` |

The voice is Sonnet by default (`--voice`). `--no-voice` turns voicing off for that helper. The Claude Code binary puts the account's email address and the date in every model's context, and no flag takes them out. `worldly` refuses replies shaped like an address, but a model talked into spelling one out in words would not be caught. With one person and their own helper, the only address the model can leak is that person's own. Before strangers share a voice, it needs a model run without that context.

## Check a change

```sh
cd engine
node test/mind.mjs            # thinking with replies kept in test/mind-kept.json, no model
node test/sf-residents.mjs    # shared SF walk graph, daily routines, 3-ring LOD, take/release & talk.rule.js
node ../kits/test/crowd-wiring.mjs    # WASM navmesh/RVO2 wiring in about.mjs & street.ts (craters, bridges, doorways, panic flow, rain shelter)
node ../kits/test/ped-yield-car.mjs   # SF walkers stepping aside or waiting for slow-rolling cars (#738), and looking, flinching, escaping or being hit at 27-100 km/h, by cars that slide sideways too (#1405)
node ../kits/test/npc-avoid-physics.mjs # bounded on-foot bump separation, sidewalk obstacle avoidance, solid collision clamping & smooth lateral steering (#1132, #1133, #1134, #1177)
node ../games/voxels-world/test/traffic-ai.mjs      # per-driver profiles, rain braking, lane-changing, detours, sirens & ped coupling
node ../kits/test/traffic-ahead.mjs                 # the street ahead: cars on arrival and on the drive, none appearing in view, room to steer
node ../kits/test/traffic-turning.mjs               # every car at 60 Hz: no jump in heading or turning rate, turns about on an arc
node ../kits/test/traffic-junctions.mjs             # Third and Mission for six minutes: stop lines, clearing, buses, standoffs, no overlap
node test/living.mjs          # a living car driven in Chrome
node test/person.mjs          # a person's own body, alone and in a shared world
node test/moves.mjs           # moves and looks sent by a rule
node test/drivable.mjs        # a made thing brought to life, no Chrome
node test/made-cars.mjs --out DIR   # a car a model made (stand-in replies) driven in Chrome
node test/kept-car.mjs --out DIR    # an imported car typed, made, ridden and taken out, no model
node test/mind.mjs --real     # the kept cases asked of a real model, on your subscription
```

A check with a stand-in model proves the plumbing, not what a model says. The folder guide is [engine/mind](https://github.com/voxelwright/voxelwright/tree/main/engine/mind).

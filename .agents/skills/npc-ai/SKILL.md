---
name: npc-ai
description: How Voxelwright's non-player characters perceive, decide and move (pedestrians and crowds, traffic and car following, lane changes and junctions, steering and ORCA avoidance, city-scale navigation on layered nav tiles and flow fields, sight and hearing, state trees, utility and smart objects, AI level of detail, who decides in a shared world, and where a language model belongs in a character's loop and what it costs), with the root mistakes that grow into chains of bugs and a review rubric. Load before writing, tuning or reviewing kits/open-world/street/index.ts's traffic and walkers, traffic-ai.ts, residents.ts, engine/sf-walks.mjs, engine/about.mjs, engine/rules/ (sight, stimulus, statetree, smart-objects, living-city, dispatch, memory, barks, things), engine/page/social.ts, engine/core/src/nav/, perception.rs, eqs.rs, or engine/mind.
---

# NPC AI

Version 1, 2026-12-01 (#358, #304). A discipline skill: the methods and the engineering judgment, not a library's
API. How the model binary is run is `claude-code-headless`; fixed steps, clocks, `f32` at city scale and
determinism are `simulation-numerics`; hot loops and budgets are `performance`; a woken car's handling is
`vehicle-dynamics`; ragdolls are `rigid-bodies`; how a figure is drawn (`people.ts`) is not here.

Every number below comes from a page that was opened and is listed in [sources.md](sources.md). Depth lives in
`references/`; read only the file the task needs:

- [references/facts.md](references/facts.md): our code today, file by file, with every constant. Read first.
- [references/movement.md](references/movement.md): steering, ORCA, nav tiles against navmeshes, path search
  and smoothing, flow fields, crowds.
- [references/traffic.md](references/traffic.md): the Intelligent Driver Model, MOBIL, junctions, gridlock.
- [references/decisions.md](references/decisions.md): state machines, behaviour trees, state trees, utility,
  GOAP, smart objects, perception and awareness.
- [references/scale-and-authority.md](references/scale-and-authority.md): AI level of detail, budgets,
  determinism, who decides in a shared world.
- [references/language-models.md](references/language-models.md): characters driven by a model, what the
  papers measured, latency and cost, what stays classical.

## Not a rulebook

Shipped engines (Recast and Detour, Unreal's StateTree and Mass, RVO2) and the papers behind them are the
reference, not the goal. Our walkers live on 10 cm cells that players carve, in a browser, on phones, in worlds
that several people share; their constants assume metres, navmesh polygons and one machine. Every comparison
below is converted into cells first. Each rule says what breaking it costs and when it does not apply to us. To
challenge a rule, show the case in our code where it is wrong and propose changing this file. What does not
bend: the models' equations (IDM, ORCA's half-planes) mean what they say, and units are cells, seconds and
kilograms.

**Not built is not a defect.** Several pieces are written and not wired (below). The owner's living-city plans
(real events, small talk, daily jobs, radio hosts) are design talk; this skill proposes nothing to build for
them. A reviewer judges what runs, and a claim (a comment, a doc, a test name) that says more than runs.

## Our ground truth

- **Units.** A cell is 10 cm; times are seconds unless a module says ms. `G = 98.0` cells/s², body `STEP = 1/120`
  s (`engine/core/src/bodies/mod.rs`). San Francisco sits near x 516 000, z 664 000 cells, where one `f32` step is
  0.0625 cells.

  | Real | Ours |
  |---|---|
  | 1 m, 1 m/s, 1 m/s² | 10 cells, 10 cells/s, 10 cells/s² |
  | Walking 1.1 to 1.5 m/s (`residents.ts`, `sf-walks.mjs`) | 11 to 15 cells/s |
  | IDM highway set (Treiber 2000): v0 120 km/h, T 1.6 s, a 0.73, b 1.67 m/s², s0 2 m, car 5 m | 333 cells/s, 1.6 s, 7.3 and 16.7 cells/s², 20 cells, 50 cells |
  | traffic-simulation.de: realistic a 0.8 to 2.5 m/s², b about 2 m/s², T 0.8 to 2 s | 8 to 25, about 20 cells/s² |
  | Ours: `GATHER = 18`, `BRAKE = 30` cells/s², gap `followGapCells` 18 to 38 | 1.8 and 3.0 m/s², 1.8 to 3.8 m |
  | MOBIL: b_safe 4 m/s², threshold 0.1 m/s², bias 0.3 m/s² | 40, 1, 3 cells/s² |
  | Recast: human radius 0.4 m, cell size r/2 to r/3 | 4 cells, 1.3 to 2 cells (ours samples every `NAV_STEP = 4`) |

- **What runs where.** `far` in `main/physics-bridge.ts` is set for a joined, `?realm=` or `?shared` page.

  | Piece | Solo SF page | Shared world (`world.mjs`) |
  |---|---|---|
  | Traffic, robotaxis, SF walkers, panic (`kits/open-world/street/index.ts`, `traffic-ai.ts`) | Yes | No, and joined pages draw none |
  | Procedural town walkers (`residents.ts`) | Outside SF | Outside SF (no `GROUND`), same rule on server and pages |
  | Rule actors: path, A*, ORCA (`about.mjs`) | No | Yes, 10 Hz |
  | Rule-driven vehicles (`rules/things.mjs`, `world.drive`) | No | Yes |
  | Sight (`rules/sight.mjs`) | No | Yes, player against actor |
  | Living city: state tree, smart objects, stimulus, memory, dispatch, barks | No (`social.ts` repeats barks inline) | Built on first use; observes, moves nobody |
  | Model replies (`engine/mind`) | No | Asked by rules; run by a helper, never by the world |
  | `perception.rs`, `eqs.rs`, `about.mjs` `setThreats`/`fleeVector` | Tests only | Tests only |

- **Three walker stacks.** SF walkers: rule from place and time (`sf-walks.mjs`), plus ORCA and a panic flow field
  in rings 1 and 2, never a path search. Town walkers: rule from place and time and an analytic sidestep, no ORCA
  and no nav. Rule actors: `nav_find_path` or a JS A*, plus ORCA. Name the stack before judging a line.
- **Clocks.** Page AI steps on the frame `dt` (at most 0.1 s); `kits/open-world/street/index.ts` also reads `performance.now()` for
  robotaxi, horn and spawn timers and `folkClock` (wall clock, or the world's) for lights and walkers. The world
  moves actors every 100 ms on a wall-clock `dt`; `living-city.mjs` and `sight.mjs` take `Date.now()` ms, while
  `memory.mjs`, `dispatch.mjs` and `barks.mjs` take seconds.

## Rules

1. **Name the method and the stack that run.** Comments here promise more than the call graph delivers:
   `living-city.mjs` calls itself "ready for `world.mjs` and rules to drive", but nothing reads its intents back
   into movement; `perception.rs` and `eqs.rs` are exported and called only by a test. *Broken:* a reviewer
   tunes code that never runs, or files a play bug against it. *Spot:* trace every export to a live caller
   (`main/street-kept.ts`, `kits/open-world/street/index.ts`, `world.mjs`, `about.mjs`) before judging it. *Does not apply:* never.

2. **Keep the three layers apart: choose, steer, move.** Reynolds splits motion into "action selection,
   steering, and locomotion". A decision says where and why; steering turns that into a wanted velocity;
   locomotion moves the body within its limits. *Broken:* a decision that writes positions skips avoidance and
   walls; steering that decides (a flee inside the avoidance solver) cannot be overridden by the story. *Spot:*
   a decision module writing `at`, or ORCA's preferred velocity set from anything but the path or flow field.
   *Does not apply:* the rule-from-place walkers, whose "decision" is the rule itself.

3. **One clock per simulation, and say which.** Sim time (scaled, pausable) and wall time (`Date.now`,
   `performance.now`) drift apart whenever the world is slowed, paused or the tab sleeps. *Broken:* a timer on
   wall time expires during a pause (a frozen robotaxi recovers while nobody watched; a witness "reports" while
   time stood still); ms passed where seconds are read makes a 30 s window last 8 hours. *Spot:* `Date.now()` or
   `performance.now()` inside an AI step that also integrates on `dt`; any call crossing the ms/s boundary in
   `living-city.mjs` without `toSec`. *Does not apply:* shared signals and walkers on `folkClock`, which are
   meant to agree with the wall and with other pages.

4. **A crowd made by rule stays a rule, or says how it returns.** Town and SF walkers are a pure function of
   place and time (`chance`, `Math.imul`), so every page and the world name the same person in the same place.
   Any per-page state (ORCA velocity, panic, shelter) breaks that agreement until it is reconciled; ours do it
   with a 1.7x catch-up after a blast. *Broken:* two players see the same resident in two places; a taken
   resident pops when released. *Spot:* a new stateful field on an ambient walker with no way back to the
   rule's position. *Does not apply:* solo-only state the world never asks about, as long as it rejoins.

5. **In a shared world one process decides, and pages only show.** Fiedler: state synchronisation needs no
   bit-exact determinism but sends state; lockstep sends only inputs and needs every bit the same, and
   Age of Empires' authors describe a desync that grows from "a deer slightly out of alignment" into a villager
   coming home with no meat. *Broken:* a page-only car or walker that can hit, block or witness a player
   diverges for good. *Spot:* gameplay reading anything from `kits/open-world/street/index.ts` or another page-only simulation while
   `far` is set. *Does not apply:* cosmetic crowds nobody can touch; traffic today, which is off when joined.

6. **Steering is a velocity with limits, and arrival slows down.** Reynolds' vehicle truncates the steering
   force and the speed; seek alone overshoots and orbits "like a moth buzzing around a light bulb"; arrival
   ramps speed down inside a slowing distance; wander keeps state rather than drawing a new random push each
   frame ("twitchy"). *Broken:* jitter at goals, orbiting a waypoint, sideways teleports. *Spot:* preferred
   speed not capped by distance over `dt` (`about.mjs` does cap it); fresh randomness per frame. *Does not apply:*
   kinematic cars on lanes, which follow IDM instead.

7. **ORCA assumes everyone reciprocates; tell it who does not.** Each agent takes half the avoidance (van den
   Berg 2011). Players, cars and scripted actors do not, which Sunshine-Hill says is "constantly violated" in
   practice; in dense crowds the linear program is infeasible and ORCA falls back to the "safest possible"
   velocity; it can deadlock rather than swap sides; and it plans no route (RVO2's own docs). *Broken:* walkers
   push into players, freeze in doorways, or slide through walls to escape. *Spot:* a non-reciprocating body
   entered as an ordinary agent (ours: cars as static circles and walls, climbers as `CROWD_FLAG_IGNORE_WORLD`);
   no stuck detection; no route under the preferred velocity. *Does not apply:* the sparse SF pavements today.

8. **Simulate near the walker, not at the city's origin.** Crowd positions enter `rvo.rs` as absolute `f32`
   (`soa[CROWD_POS_X…] = st.x`). At z ≈ 664 000 a step is 0.0625 cells; a walker at 11 cells/s on a 120 Hz frame
   moves 0.09 cells, about 1.5 steps, so slow movement and any velocity derived from positions quantise.
   *Broken:* walkers creep in steps, idle ones shiver, ORCA sees phantom relative velocities. *Spot:* world
   coordinates handed to Wasm crowd, nav or flow calls without a local origin. *Does not apply:* the procedural
   town near the origin. Depth: `simulation-numerics`.

9. **A path is a promise about a world that changes.** Players carve cells; `nav_mark_dirty` and
   `nav_rebake_budget` rebake tiles a few at a time, so a path found before an edit can cross a new crater.
   Every search has a budget (`MAX_FINE_EXPANSIONS = 16_384`, `MAX_PORTAL_EXPANSIONS = 4_096`, JS
   `LOOKED_MOST = 900`), and running out is a failure to handle, not a straight line. *Broken:* walkers stride
   into holes or walls, or all search on the same tick and stall it. *Spot:* a fallback that heads straight for
   the goal; a stored path never checked against dirty tiles; searches without a per-tick cap (ours: 12 a tick).
   *Does not apply:* the rule-from-place walkers, which follow pavements, not paths.

10. **Size the walkable grid to the walker.** Recast samples at a third to a half of the agent's radius
    (Mononen: "Usually good value for cs is r/2 or r/3") and erodes by the radius; we sample columns every
    `NAV_STEP = 4` cells against a walker radius of about 3 (`PED_RVO_RADIUS = 3.05`) and do not erode.
    `string_pull` smooths on that grid, not through polygon portals (Mononen's funnel). *Broken:* gaps narrower
    than a walker look open, door frames clip shoulders, smoothed lines cut corners. *Spot:* any claim that a
    path keeps a walker off walls that does not check width. *Does not apply:* the 1.8 m headroom
    (`AGENT_TALL = 18`), which is checked per column.

11. **Use the published car-following law, and keep its guards.** IDM: `a·[1 − (v/v0)^4 − (s*/s)^2]`, with
    `s* = s0 + vT + vΔv/(2√(ab))`. Treiber: "any update time steps below 0.5 seconds will essentially lead to
    the same result", so frame `dt` is fine; the one required guard is never driving backwards (clamp v at 0
    and stop at the stopping point); a red light is a standing vehicle of length 0. Ours clamps v at 0 (without
    the stopping-point advance), treats stop lines as standing obstacles, and adds clamps the model does not
    have (`−3·effBrake`, `1.05·v0`, `v ≤ 2·gap` under 5 cells, one for oncoming left turns). *Broken:* each extra clamp hides a wrong
    gap or lead speed; drivers then brake late and stop dead. *Spot:* a new clamp after the IDM line; a gap
    measured centre to centre instead of bumper to bumper. *Does not apply:* robotaxi freezes, which are satire.

12. **A lane change needs a reason and a safe follower.** MOBIL: change only if the new follower need not brake
    harder than `b_safe` (4 m/s², 40 cells/s²) and your gain, minus politeness `p` times the others' losses,
    beats a threshold (0.1 m/s²) that stops "frantic lane hopping". Ours changes only around an obstruction,
    after `isLaneClear` (box gaps and time to collision). *Broken:* cut-ins that make the car behind stop hard;
    queues behind a slow leader that nobody passes. *Spot:* a lane change gated on space alone, with no braking
    demand on the new follower. *Does not apply:* single-lane SF streets, where there is nothing to change to.

13. **Every recovery from gridlock is either invisible or explained.** Timeouts that recycle a stuck car
    (`stuck > 9.5 s`, `11.5 s`, `42 s`) are a shipped trick; a car that vanishes on camera is a fault the player
    sees. *Broken:* pops, holes in queues, the same deadlock re-forming at once. *Spot:* a recycle or teleport
    with no visibility or distance check; a timeout that resets without changing what caused it. *Does not
    apply:* a robotaxi's staged freeze, which is meant to be seen.

14. **A choice holds until something better clearly wins.** Graham: re-scoring every frame makes two equal
    options flip, fixed by an inertia bonus or a cooldown; Dill ranks options into categories before weighing;
    Unreal's perception loses sight at a larger radius than it gains it. Ours: `scoreAction` adds 0.12 to the
    current action; the weather shelter enters at `rainThreshold` and leaves at `rainClear`. *Broken:* walkers
    twitch between benches, enter and leave shelter each tick, spot and lose a target forever. *Spot:* any
    threshold used both to start and to stop. *Does not apply:* one-shot reactions to a blast.

15. **A claimed object is released on every way out.** Smart objects hold data and hand behaviour to the user
    (Unreal: they "do not contain execution logic"); the Sims picks what to do from what objects advertise. A
    claim needs a lease and a release on finish, interrupt, despawn and failure (`claim`, `release`, lease
    `defaultTtlMs = 30_000`). *Broken:* benches nobody sits on because a vanished walker still holds them.
    *Spot:* a `claim` without a `release` in the interrupt path. *Does not apply:* slots nobody contends for.

16. **Perception costs rays: budget them, and do not be omniscient.** Crytek limits active agents to 16 because
    every pair is a ray; Splinter Cell rays to eight bones and fills an awareness meter over time instead of
    deciding at once, and measures sound by propagation, not straight distance. Ours: one-cell marches;
    `sight.mjs` has distance rings (400 and 1200 cells) that no caller turns on today; sound is attenuated by the
    materials on the straight line (a design choice). *Broken:* frame spikes with crowds; guards that react through walls or before they
    could know. *Spot:* a pair loop without a ring or a cap; AI reading the player's position without a sight
    or a stimulus. *Does not apply:* staged scripted reactions the player is meant to see.

17. **Spend AI by budget, and keep state across tiers.** Sunshine-Hill: no distance threshold respects a
    budget, so trade tiers by cost; Assassin's Creed Unity drove 10 000 on-screen walkers with 40 full AIs and
    120 detailed models. Ours: rings at 350, 1100 and 3000 cells with caps of 48, 96 and 240. *Broken:* a walker
    promoted from ring 3 to 2 jumps or forgets what it was doing; budgets by distance fail in a crowded square.
    *Spot:* a tier change that rebuilds state from scratch. *Does not apply:* our town walkers, whose state is
    the rule.

18. **A language model never sits in the frame loop.** Replies take seconds: 2.6 to 15 s from cloud models in
    the 42 papers Mian reviewed; Sonnet's first word 0.6 to 0.7 s when started ahead (`claude-code-headless`).
    Generative Agents' 25 agents for two game days cost "thousands of dollars". So the fast path answers first
    (barks, 0 ms), a model is asked on events and escalations, and its reply is data coerced to a few intents
    (`BEHAVIOR_NOTES`). *Broken:* a tick that awaits a model stalls everyone; free text read as an id or a
    position lets a reply steer the world; a failed reply leaves an actor held. *Spot:* `await` of a model in a
    step; model output reaching `at`, ids or permissions; no timeout path (ours: 20 s, then the rule lets go).
    *Does not apply:* offline authoring (`engine/make`), where a person waits on purpose.

## Review rubric

This list is a floor: the least to check, not the list of what to look for. Read the whole function before
judging a line, and look past the rubric.

1. Runs where: for each finding, say solo SF page, shared world, both, or tests only, with the call chain. Not
   wired means not visible in play.
2. Units and clocks: convert every constant to cells, seconds and kilograms; name the clock (sim, wall,
   `folkClock`) and the unit (ms or s) at every boundary. Rules 3, 8.
3. Layers and authority: who decides, who steers, who moves; in a shared world, who is believed. Rules 2, 4, 5.
4. Movement: steering limits, ORCA's non-reciprocating bodies and stuck cases, path budgets and invalidation,
   grid width. Rules 6 to 10.
5. Traffic: the IDM line and its guards, gap and lead definitions, lane-change safety, recovery visibility.
   Rules 11 to 13.
6. Decisions and perception: hysteresis, claims and releases, ray budgets, no omniscience. Rules 14 to 16.
7. Scale and minds: tier changes, per-tick caps, model calls off the tick, model output as data. Rules 17, 18.
8. Hot loops (allocation in per-agent loops, the JS/Wasm boundary) belong to `performance`; cite it.

Report each finding as: `file:symbol`, where it runs, the class, the rule, the evidence (quote the line), what a
player would see, the smallest fix, and how sure you are. Classes:

- **bug**: wrong now, visible or measurable in play.
- **chain risk**: works now, and is the kind of shortcut that breeds special cases or breaks with the next
  feature (a shared world, a phone, a denser crowd, a carved street).
- **design choice**: a deliberate simplification worth revisiting; name what would replace it.

A finding you could not tie to a symbol is a question, not a finding. A test that fails on the old code is the
strongest evidence.

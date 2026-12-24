---
name: rigid-bodies
description: "Rigid bodies, voxel contacts, sequential impulses, joints, fracture, structural support, and debris. Load before editing core/src/bodies/ or solver."
---

# Rigid bodies, contacts and destruction

Version 1, 2026-12-01 (#304). A discipline skill: the mechanics and the engineering judgment, not a library's
API. Jolt appeared only in the retired Village home (see `jolt-physics`); the active engine uses none. For tyres,
suspension and car handling see `vehicle-dynamics`; for wasm hot loops see `rust-wasm-core`; fixed steps, float
determinism and performance budgets have their own discipline skills (#304) and are only touched here.

Every number below comes from a page that was opened and is listed in [sources.md](sources.md). Lines marked
*(recall)* are textbook knowledge not re-read for this version: direction, never constants. Depth lives in
`references/`, read only the file the task needs:

- [references/state.md](references/state.md): mass properties, inertia frames, quaternion steps, gyroscopic
  terms, damping, sleeping and waking.
- [references/contacts.md](references/contacts.md): broadphase, voxel point contacts, manifolds and their
  persistence, tunnelling, speculative contacts.
- [references/solvers.md](references/solvers.md): sequential impulses, warm starting, Baumgarte against split
  impulse against soft step, TGS, XPBD, AVBD, restitution, friction, mass ratios, joints.
- [references/destruction.md](references/destruction.md): structural support, fracture, cells into bodies,
  debris budgets and lifetimes, and staying consistent across clients.

## Not a rulebook

Shipped engines (Box2D, Jolt, PhysX) are the reference, not the goal. Voxelwright's bodies are boxes of 10 cm
cells that meet the world at their corners and turn back into world cells when they stop, in a browser, on
phones. Their constants assume their own units, steps and shapes; ours differ, so every comparison below is
converted into cells first. Each rule says what breaking it costs and when it does not apply to us. To challenge a
rule, show the case in our code where it is wrong and propose changing this file. What does not bend: momentum
is conserved through contacts and splits unless the code says where energy comes from, and units are cells,
seconds and kilograms.

## Our ground truth

- **Road contacts (#1418).** Only an intact asphalt column can support the surveyed road profile.
  Test a coarse cut both before and after an independent fine edit, including a sector boundary.
  In `living.rs`, pooled water reduces each wheel's grip and adds rolling resistance proportional
  to squared speed relative to 278 cells/s. Use `bodies/road_tests.rs` to check braking and
  suspension response. Visual road slabs stay out of the body solver.

- **Leaves give way (#1447).** `Ground::solid` says a cell is there; `Ground::stops` says it stops a body, and is
  what contacts, feet (`ray_hit`), wheels (`vehicle.rs`), ragdoll bones, the anti-tunnel back-out
  (`first_solid_along`), rest and sleep support, and laying a body back as cells read: a block at rest in a hedge
  takes the leaves' place, and the Bay's and the town's nav scans read leaves as air (`heightfield::walked`): a hedge is
  room over the road, a crown no floor. Rubble still heaps on
  leaves (`settle.rs` `full`): laid into a crown it cut it apart, and a tower felled into a tree never came to rest.
  A body made of leaves that catches in a crown's forks, with nothing under it, is shed as dust at `OLD`, not `OLD × 3`. A cell stops a body unless its stuff has a `gives_way` rate in `kinds.rs` (leaves, 2 a second),
  told from the sector's fuel bits as fast as `solid`, and from the column cache on an unedited Bay column. A point
  in leaves makes no touch: the step slows the body by `rate × (its points in leaves / all its points)` a second
  (`Live::brush` slows a walk the same share, by `WADE`), a car over `TEARS` (40 cells/s) clears the leaves round
  each such point (`TORN` a step, across every pass for what woke; one edit a body, so its wake stays near it), and a `DUST` record of the leaf's kind every `RUSTLE` seconds rustles and throws
  leaves on the page. `bodies/tests/foliage.rs` holds a car through a hedge against concrete, a walk through a
  bush against wood, and a brick and a person through a crown.

- **Vehicle crash faces.** `Bodies::meetings` uses the solved impulse to pick one impact per car per step, scaling
  loose-body hits by the car's actual velocity change at the struck point (so light debris never crushes a hull or
  shears a wheel) and gating normal upright road landings and driveable ramp entries under `BELLY_CRUSH_FROM` (120
  cells/s). A hard hit on standing cells or heavy loose bodies can shorten a hull face, and the sampled collision
  points move inside it. `Hull::keep_crush` carries the face through a carve's change of corner and mass centre.
  Hull pairs keep their face support during car-to-car knocks. `living_repair` rebuilds contact points, restores
  the hull from the surviving cells, and backs the car clear of any wall the restored face would penetrate.

- **A car along a street's front (#2590).** `wall_face` reads 0.4 m round a point, so by itself every pilaster, door jamb and
  house's end is a wall across the car's way. `Front` (`vehicle.rs`) looks out level from the car to what is near each touch,
  lays one line through it, and turns the touches on what stands out of that line by up to 0.7 m (`FRONT_RELIEF`) to the way
  out of the line; what stands out further keeps its own face. Along an even wall (`FRONT_EVEN`) the line also sets right the
  few degrees by which a wall drawn off the grid reads wrong: Clay St runs 9.4 degrees off it, and cars stood nose in there.
  `meet_whole` has a wall as high as the car's middle push it at that height, not at the bumper that came first half a metre
  lower, which threw cars on their side. Along a wall higher than its middle a car scrapes at under 50
  degrees and breaks nothing (`SCRAPE_SIN`; a lower one gives way from 30, `GLANCE_SIN`, or the car goes over it). A wheel whose
  hub is in the wall stands on the road beside it (`BESIDE`). A blast shoves a car that was told its weight by that weight and
  the side it turns to it (`BLAST_ON_CARS`). `bodies/tests/knocks.rs` holds all of it, `walls_table` there prints speeds by angle,
  and `node engine/test/crash-lab.mjs` drives the launch cars into the real Clay St.
- **A car against a tree (#2590).** `meet_trunks` (`trunk.rs`) runs before a step's contacts, beside `knock_down`: it looks for a
  stem with the sides of the car's box, since one of three cells goes between a car's points. A stem takes a wooden pole's 160 kJ
  by the cube of its thickness, and counts no thicker than a 25th of its tree's height: a 4 m sapling goes at 20 km/h, a 9 m
  tree at 65, a 12 m one stops a car of 1.4 t up to 100. What breaks is paid for by what the car weighs and its crown is tipped aside; what
  does not stands, is not emptied by the crash, and holds the car off as a post does.
- **A nose held by a wall (#2590).** Thrust presses a nose flat on a wall harder than the front tyres can push it aside, so
  `steer_off` (`living/vehicle/steering.rs`) turns the car for a driver who holds the throttle and steers. It is help, not a
  tyre: only for a player's or a plain driver's hands, under 16 km/h along the wall, and over once the car goes along it.

- **Units.** A cell is 10 cm; times are seconds. `G = 98.0` cells/s² and `STEP = 1/120` s in
  `engine/core/src/bodies/`. A cell is a litre, and `weighs` in `engine/core/src/kinds.rs` is its mass against
  water, so masses are kilograms (a steel cell 7.8 kg). Inertia is kg·cell², impulses kg·cells/s.

  | Real | Ours |
  |---|---|
  | 1 m, 1 m/s, 1 m/s² | 10 cells, 10 cells/s, 10 cells/s² |
  | 1 kg·m/s, 1 kg·m² | 10 kg·cells/s, 100 kg·cells² |
  | One cell per step at 120 Hz | 120 cells/s = 12 m/s = 43 km/h |
  | Box2D and Jolt restitution threshold, 1 m/s | 10 cells/s |
  | Box2D sleep threshold 0.05 m/s; Jolt 0.03 m/s | 0.5 and 0.3 cells/s |
  | Box2D push-out cap `contactSpeed` 3 m/s | 30 cells/s |
  | Jolt penetration slop 0.02 m; speculative distance 0.02 m | 0.2 cells |

- **The step.** `Bodies::advance` keeps an accumulator (`owed`) and runs `Bodies::step` at `STEP`, at most
  `STEPS = 3` steps a call with more than `MANY = 48` bodies awake, `FEW_STEPS = 5` for vehicles or more than two awake bodies (`8` for up to two non-vehicle bodies), while `world_dt` caps at `0.1` s; time beyond
  that is dropped and the world slows. In `step`: motors (`living.rs`), buoyancy, incremental `DynamicBvh`
  broadphase sync (`broadphase.rs`, zero cost for sleeping bodies), world touches (each body point inside a
  solid cell, pushed out by `ride_slope_contact` on sloped terrain for rolling vehicles, then `way_back`,
  `way_deep` up to 8 cells for fast vehicles, plus 3D Amanatides-Woo DDA swept TOI speculative contacts in
  `vehicle.rs` `sweep_world_point` for fast points so cars/debris at 150 km/h never tunnel 10 cm walls,
  fences, or glass), body pairs from `DynamicBvh::query_active_pairs` (cell points + fast `Body::ray_cell`
  speculative CCD, `hull::meet` / `hull::meet_speculative` for vehicles, `hull::meet_body` for figures),
  `keep` keeps all of a body's world touches or a pair's touches up to 16 (`KEPT`; filtering each face to real
  touches whenever present; of many on one face of a vehicle, also the place across the car from each it picks), then `IslandSolver` partitions awake bodies, contacts, and `JointSet` constraints
  into connected islands solved together per island with adaptive substepped TGS-Soft/XPBD (retiring the
  legacy 56-round `PILE_ROUNDS` / `PILE_WORK` pass, #1496): per substep, external gravity + spin damping
  `1.0 - 0.4 * h_sub`, contact + joint warm-starting (`ManifoldCache`), graph-colored 4-wide `wasm32::simd128`
  contact batches (`WorldContactBatch4` / `ContactBatch4` in `simd.rs`, plus `push_touch_vel_fast` tail on
  32-byte L1-resident `SolverVel` records, with single-body static-world islands batched 4-wide together and
  zero-`libm` transcendentals in `math.rs`) interleaved with `JointSet` velocity iterations under a hard
  4,096 per-island push ceiling (`island_solver_schedule`), substep position + quaternion integration, unified
  XPBD position projection (joints + grounded shock-conditioned contacts, or face-grouped easing on
  single-step islands), joint zero-bias velocity relaxation and break checks, followed by breaking, rest, and
  per-island sleep (`sleep.rs`).
- **Which solver runs where.**

  | What | Where | Step | Method |
  |---|---|---|---|
  | Debris, props, cars, people & joints (unified islands) | `Bodies::step`, `bodies/solver_step/mod.rs`, `simd.rs` + `joints/solver.rs` | `STEP`, fixed (1–6 adaptive substeps per island) | Unified per-island substepped TGS-Soft/XPBD solving graph-colored 4-wide `wasm32::simd128` contacts (`WorldContactBatch4` / `ContactBatch4` + `push_touch_vel_fast`) and `JointSet` interleaved, 32-byte `BvhHotNode` incremental `DynamicBvh` with 4-wide `AabbPacket4` queries, swept TOI CCD, zero-`libm` `math.rs` transcendentals, warm start for non-living pairs (`ManifoldCache`), 4,096 per-island push ceiling (#1496) |
  | Ragdolls | `ragdoll/mod.rs`, from `step_ragdolls` | fixed 240 Hz accumulator (`RAGDOLL_STEP = 1/240 s`); inter-ragdoll collisions and sleep checks every 4th substep (60 Hz) | Its own XPBD solver |
  | Projectiles | `ballistics.rs`, from `step_ballistics` | shared capped `world_dt`, substeps | Swept rays |
  | Eye-candy rubble | `engine/page/avbd-rubble.ts`, GPU | world time owed, stepped once 1/240 s is owed, at most 1/30 s; none while time is stopped | Penalty Jacobi, AVBD-inspired; never read back; a 64 x 64 floor tile per burst; pushed off whoever is on foot (`stand`) |
  | What stands | `support/mod.rs`, `SupportJob` (wired from `release_box_below` for blasts, fuses and crushes; impact boxes run synchronously only when non-overlapping with every queued `SupportJob` and either `<= 40 000` cells (`AT_ONCE_CELLS`) or `<= 250 000` (`CRUSH_CELLS`, a heavy fall's `48×96×48`) once the queue holds `min(limit, 5) - 2` jobs (two on a phone, three on a desktop), so a falling wall's box otherwise queues like a blast's and two places stay for blasts (#1924), never gated on `kept` cache warmth, and explicit `bodies_release` stays synchronous) | Per 60 Hz tick (`QUEUE_TICK = 1/60 s`) via fractional `support_owed` accumulator fed by `dt.min(STEP * FEW_STEPS)` (ceiling `6` desktop / `4` phone / `3` Bay slices per call, reset to `0` when idle): deferred column-major gather (`1` cold Bay sector per slice — `2` under queue pressure, capped at `1..2` / `<= 3` per call with no solve stacked after cold Bay work — or `6` desktop / `4` phone generic-city sectors; `24` fast sectors; skips `kept` eviction while later jobs are queued; repairs sectors overlapped by mid-gather `is_fill` mutations before `Gather -> Solve`) + bounding-box-pruned solve (`550 000` desktop town / `800 000` desktop Bay / `250 000` phone ops, `<= 2` Bay solve slices/call), volume-checked overlapping unstarted box merging up to `192×224×192` desktop / `80×112×80` phone keeping the wider `shove` radius and larger `max_bodies` with hard queue cap `8` desktop / `4` phone, `Ground::edit_gen` + bounded `recent_mutations` revalidation (covering middle-inserted edits and `forget_columns`/`world_regrow`) via `revalidate_loose` on solidity with live cell kind and forwarded `shove`/`max_bodies` (#259, #332); one heavy release per `advance` call (#1924): a wide `Far` box is decided (`far: solve` + `parts`, region dropped) in one call and let go (`recheck_loose` against edits since, then `take` and its waves) in the next (a fill, regrowth or lost edit history within a cell of what it found, since the box first asked which blocks stand, asks the box again, decided and let go in one call that time and at most twice at deciding; a wave restarts a box that has found or decided, even with an impact it already had), support slices skip both calls but at most two in a row (`support_waited`) and no next box is gathered in them, a support job letting `>= 8 000` cells go (bodies and dust) ends that call's support and far work (unused slices stay owed) and holds a wide box back at most `FAR_HELD = 2` calls in a row | Integer reach, load and topple rule (with below-hinge reachability re-check) |

  `solver.rs` holds what the step keeps between steps (`ManifoldCache`, `ManifoldKey`, `WORLD_BODY_ID`,
  `DEFAULT_WARM_START_SCALE`, `RESTING_WARM_START_SCALE`) and `ContactSoftCoeffs` (`CONTACT_SOFT_HZ`,
  `CONTACT_SOFT_ZETA`). Judge the code that runs.
- **Who owns what.** `Body::new` (and again `carve::rebuild_physics`) owns mass, centre of mass, inverse inertia
  in the body's own axes and contact points; `Body::turn_resist` turns it into the world frame each use.
  `support/mod.rs` decides what falls; `Bodies::take` and `shatter` turn cells into bodies; `Bodies::rest` turns them
  back into cells (keeping an unsnapped pose when `squared` would bury cells into solid ground or cost a stiff
  body its support), and asks `sitting` of every big body what holds it up (#420): a stopped piece with nothing
  under it is wrong whatever it is made of. What it is made of decides only whether it is stiff: under half
  masonry by its cells (`mostly_masonry`, all masonry together; `Body::stuff` is the commonest single stuff and
  decides how the body breaks and pours), `stiff_stays_whole` runs first before Voronoi partitioning and keeps
  it whole when vertical support (ground or a grounded resting loose body) — plus non-pinched leaning wall
  contacts when tilted — covers its middle; otherwise it is taken as chunks like masonry. What cannot be a body
  again is laid as rubble (`spilt`, `lay_spilt`, counted as 1 active queue job in `busy`), deflecting clear of
  active cars/bodies and climbing or searching outward around newer builds.
  `bodies/sleep.rs` owns who is held and who may sleep (#370, #477): `holds` finds what holds each
  body from a step's touches, `settle` puts down, sleeps (by island, from `recent_contacts` and joints, requiring
  unilateral ropes to be taut and plumb/bracketing) or lets go as dust, `rouse`, `wake_in_aabb`, `wake_in_water`,
  `lets_go`, `take_out` and `ground_came` are every wake, and `asleep_unsupported` checks it transitively with cycle
  detection.
  Budgets: `max_bodies` by tier (`set_budget`), `DEBRIS` (by tier in `debris_small_limit`), `MOST`,
  `CRASH_LUMPS`, `WHOLE`, `OLD`.
- **Who is believed.** In a shared world `engine/world.mjs` runs the one core everyone sees; pages apply its
  records (`MOVES`, `BORN`, `GONE`, `EDIT`). The `bodies/mod.rs` header says motion "is not the same on every machine
  to the last bit"; the `support/mod.rs` header says what stands is decided "in whole numbers, the same on every
  machine".

## Rules

1. **Mass properties have one owner, computed in the body's own axes.** Inertia is fixed in body space and turned
   into the world as `R I⁻¹ Rᵀ` (Baraff, eq. 2-39). Each cell adds its own cube term (m/6 per axis for a unit
   cube) plus the parallel-axis term. *Broken:* a second copy of the formula drifts (a different material table,
   a missed self term), and a carved body then spins differently from a born one of the same shape. *Spot:* any
   new loop summing `weighs` outside `Body::new`; today `carve::rebuild_physics` repeats it. *Does not apply:*
   never; share the function. *Check:* a test that builds the same cells both ways and compares `inv_inertia`.

2. **Integrate in a fixed order with a fixed step.** Velocity from forces, then position from the new velocity
   (semi-implicit Euler, Catto 2011), at `STEP`, with leftover time carried. *Broken:* anything stepped with
   frame time behaves differently at 30 and 120 fps: jumps, stack height, how far debris flies. *Spot:* a
   `dt` from the page reaching a force or a contact (ragdolls, `avbd-rubble.ts` and ballistics take frame time).
   *Does not apply:* cosmetic systems that never feed the world, if they say so. Depth: the numerics skill.

3. **Renormalise the quaternion every step, and know what the angular state is.** We store world-frame angular
   velocity (`spin`) and integrate `q += ½·h·ω·q`, then normalise. Holding ω instead of angular momentum drops
   the gyroscopic term: a free plank keeps its spin axis rather than precessing (Baraff: angular momentum "is
   conserved in nature, while angular velocity is not"). *Broken:* adding a naive explicit gyroscopic term
   gains energy and blows up fast spinners *(recall)*. *Does not apply:* our choice is the common stable one
   (PhysX makes gyroscopic forces optional). Revisit only if tumbling props must precess. *Check:* every write
   to `rot` is unit: normalised in `step` and `set_pose`, built exactly from axes in `squared`.

4. **Damping is a rate with a unit, applied once.** Ours: spin `× (1 − 0.4·h)` per step, about 0.4/s; no linear
   damping, so only contacts, rolling resistance, aerodynamic/overspeed/off-road drag and overrun engine braking in
   the `living.rs` wheel loop, and water take speed away. *Broken:* damping per frame, or in
   two places, changes with frame rate or doubles quietly; damping used to hide jitter hides a solver fault.
   *Spot:* `scale(b.vel, …)` or `scale(b.spin, …)` outside `step`'s gravity line. *Does not apply:* the page rubble's own damping
   (`exp(-k·dt)`), which is frame-rate safe and cosmetic.

5. **Clamp the accumulated impulse, not the increment.** Catto: "When we clamp the impulse, we should clamp the
   total impulse, not the impulse computed for the current iteration." `Bodies::step` does (`pushed`, `rubbed`).
   *Broken:* clamping increments loses the ability to take back an early overshoot; stacks jitter and resting
   contacts bounce. *Does not apply:* never for inequality contacts. *Check:* in `push_touch` the clamp reads the
   total (`(was - …).max(0.0)`, and `next` scaled back to `most`), never the increment alone.

6. **Warm start from persistent features, scaled.** Reusing last step's impulse is what lets a few iterations
   hold a stack (Catto 2005: three boxes without caching slid and fell; "With contact caching, a stack of ten
   boxes is stable."). The key must survive small motion. `contact_feature_key` rounds the body-local point to
   half a cell and adds the face; for a body's own corners that is fixed, but for a pair touch told from the
   other side the point is the partner's corner in this body's axes, so it changes at least every half cell of sliding. We
   scale by 0.85 and skip living bodies and fresh impacts (`t.closing > -40.0`). *Broken:* a key that changes
   with sub-cell motion starts cold every step; a stale impulse after a load leaves makes things hop (Catto
   2014). A key is loaded once a step (`ManifoldCache::warm`), and of two big bodies the one with the lower id is
   first, so a pair's keys outlive a reshuffle of the list. *Does not apply:* living bodies, whose contacts change
   every step. *Check:* count cache hits on a resting stack (`ManifoldCache::warm_hits` against `warm_misses`; a
   touch that pushed nothing keeps nothing, and counts as a miss).

7. **Restitution comes from the approach speed before the solve, held as a target.** Box2D stores the normal
   velocity before solving and applies restitution after; Müller 2020 uses "the normal velocity before the PBD
   velocity update"; Jolt and Box2D need 1 m/s (10 cells/s) of approach. *Broken:* computing the bounce from the
   current round's velocity lets the next round cancel it; one contact at −100 cells/s ends round 0 at +12 and
   round 1 at 0, which `Bodies::step` did for everything but vehicles until #335. `rebounds` is now set once
   from `closing`, before warm starting: 0.1 for vehicles over 50 cells/s, 0.12 over 40 for touches of bodies
   that do not live, and none for a touch of anything else that lives (someone's legs take a landing up). *Does
   not apply:* never; set the bounce to zero instead if dead landings are wanted. *Check:*
   `contacts::what_lands_hard_bounces` drops a block at 100 cells/s and reads its upward speed;
   `contacts::someone_who_lands_does_not_bounce_as_a_shot_does` drops a person.

8. **Fix overlap without making speed, with a slop and a cap.** Feeding depth into velocity (Baumgarte) pumps
   energy into deep overlaps; soft step, split impulse or a position pass do not (Catto 2024: soft constraints
   are "an evolution of Baumgarte"). Ours moves `pos` by `(depth − 0.05)·0.2` up to 0.3 cells a step (36 cells/s),
   translation only, once for each face of a pair's touches, by the deepest (summed over every touch, a box on
   eight touches was lifted off the road). Compare Jolt (slop 0.2 cells, Baumgarte 0.2) and Box2D (push-out at
   most 30 cells/s).
   *Broken:* no rotation in the ease props leaning wedges up by their corners; a cap too low leaves cars inside
   walls, too high launches debris. *Does not apply:* `hull::ease` for vehicle pairs, which has its own cap.
   *Check:* no `depth` or `ease` term feeds `vel` or `spin`; convert the cap to cells/s before comparing.

9. **Friction is bounded by the same touch's normal impulse.** Coulomb: the tangent impulse within μ·λn. Ours
   holds the two tangents together to that circle (`push_touch`). Clamped one by one they make a pyramid, and a
   slide along its diagonal holds up to √2 times more than along an axis *(recall: the pyramid's known
   anisotropy)*, as ours did until #335.
   *Broken:* friction against a stale normal (before this round's push) lets things creep or stick. *Does not
   apply:* `rubs` values (0.7 masonry, 0.24 vehicles, 0.03 people) are tuning, not physics; tyres are in
   `living.rs`. *Check:* the tangent clamp's `most` is `rub * now`, the push after this round's change to it.

10. **Iterations and substeps must match the mass ratios that touch.** Catto 2014: iterations for 95 % convergence ≈
    3·ratio + 2. Our unified per-island solver (`bodies/solver_step/mod.rs`, #1496) retires the old 56-round `PILE_ROUNDS`
    hack and instead runs 2–6 adaptive TGS-Soft/XPBD substeps per coupled multi-body/jointed/hull/CCD island (with
    grounded shock-propagation conditioning for heavy-over-light stacks and interleaved `JointSet` rows), bounded
    by a hard 4,096 per-island push ceiling so dense 32-car pileups stay O(1)-bounded while 200:1 stacks and
    pinched car-crate-wall chains converge cleanly.
    *Broken:* heavy things sink into light ones, stacks squash and jitter, joints stretch or fight contacts. *Spot:* new pairings across
    classes (`is_big`, `lump`, `live`). *Does not apply:* lumps never meet lumps (`SMALL`, `lump`), which is our
    main defence. Remedies, cheapest first: keep classes apart, substeps (Müller 2020), soft step, AVBD.

11. **A point sampled at 120 Hz tunnels at 120 cells/s without swept CCD.** A point crosses a one-cell (10 cm) wall
    in one step at 43 km/h, and cars reach 417 cells/s (150 km/h = 3.47 cells/step). `Bodies::step` now pairs discrete
    contacts with 3D Amanatides-Woo DDA swept TOI speculative contacts (`vehicle.rs` `sweep_world_point` for thin
    walls, fences, glass, and high-speed impacts; `hull::meet_speculative` and `Body::ray_cell` for fast body pairs)
    and drops un-triggered speculative candidates after the solve so they never pollute holds, footing, or breaking
    (#1496). *Broken:* fast debris and cars pass thin walls, glass and fences, or `way_back` pushes them out the far
    side. *Does not apply:* slow debris (`< 1.05` cells/step); projectiles, which march swept rays and spheres
    (`dda_ray_ex`, `swept_sphere_dda`). *Check:* speed × `STEP` against the thinnest wall it can meet.

12. **Nothing sleeps without support, anything that loses its support wakes, and one file decides both.** Box2D:
    "Sleeping must be done per island, not per body." `bodies/sleep.rs` owns it (#370, #477). A body is held by the
    world under it, a held body under it, or a joint at rest (a unilateral rope only when taut and hung plumb, or
    several taut upward ropes bracketing the centre of mass); what holds it is found afresh from each step's
    touches (`holds`), never carried over, and `settle` sleeps an island only when every member is held and
    quiet. A loose piece is put down as cells only where it lies on the world and neither on nor against anything
    that may move off (`lies`, walking `on`/`beside` transitively with an unbounded reusable scratch queue and O(1) stamp table),
    so never on a car, a crate, a raft or a ghost, nor leaning on or propped through loose pieces onto one. *Broken:* each of these was a body asleep in the
    air or cells hung where a roof had been, and patching them one path at a time (#354) closed one case and
    opened the next: a counter filled while something was under a body (`still`, `quiet`, `apart`) is stale the
    step after it goes. *Spot:* a new `.asleep =` write, a removal from `self.list`, or a rest rule outside
    `sleep.rs` (wake with `rouse`, remove with `take_out`); a new way of standing on something (a foot, a hover)
    that `holds` does not read; a path that edits world cells without `change` or `wake_in_aabb` over the box; a
    water flood path that changes water without `wake_in_water`; a
    body pulled out of the solver (`take_held`) or moved with `rouse` alone and no `lets_go`; a kept place that
    `recentre_on` does not move.
    *Does not apply:* a living thing that flies and is in the air (`Live::holds_itself_up`), which sleeps where
    it hangs. Nothing afloat sleeps (including on a slack or horizontal mooring rope). *Check:* `Bodies::asleep_unsupported` reads 0 (every test in
    `bodies/contacts.rs` and `bodies/sleeping.rs` asks after its steps, and the soaks file it as the
    `asleep_unsupported` anomaly, which fails them: `engine/test/soak-faults.mjs`). It looks transitively at where
    sleepers are (with cycle detection, underside-only world support, and slack/free-joint checks) and shares nothing
    with `Hold`; what it genuinely cannot tell of (evicted Bay tiles, vertical/limited hinges) it counts apart (`unjudged`).

13. **Solvers that share bodies must not fight.** Contacts, then joints, then integration, then the joints' own
    position pass: a joint can pull a body into the world after contacts were solved, and nothing pushes back
    until the next step. *Broken:* winched or welded bodies jitter on the ground or sink into walls. *Spot:* a
    new constraint type solved in its own loop. *Does not apply:* bodies with no joints. *Check:* a jointed body
    resting on the ground for 10 s keeps its depth under the slop.

14. **Destruction is decided once and told; only the support rule is exact.** What stands is integer
    (`support/mod.rs`) and fracture seeds come from `hash3`, but what triggers a break is float (`knock > takes`,
    `push > HARD`: a body's hardest touch, for a vehicle all it pushed on that face of one wall), so a page and the world process can disagree about whether something broke. In a shared
    world only `world.mjs` decides, and sends cells and bodies (Fiedler: "Because we send state, we don't need
    perfect determinism"). Teardown goes further and makes the breaking itself exact: "destruction done
    deterministically, while most other things use state synchronization". *Broken:* a client deciding a break from its own float motion diverges for good.
    *Spot:* gameplay reading anything the page simulates alone (`avbd-rubble.ts`, `crash-opening.ts`). *Does not
    apply:* a page alone offline, which is its own world process.

15. **Cells that become a body keep their momentum, unless the code names the energy it adds.** A piece cut from
    a moving body moves at `v + ω × r` and keeps ω (`carve.rs`, `shatter`). `shatter` adds 6 cells/s outward to
    each part: a deliberate source, so say so beside it. *Broken:* pieces born at rest, or at the parent's centre
    velocity, stop in mid-air or fly off a spinning wreck the wrong way. *Does not apply:* pieces of the
    standing world, which start at rest or are thrown by `throw`. *Check:* the carve test that sums linear and
    angular momentum over the pieces; extend it to any new split.

16. **Every debris path has a budget, a lifetime and a way out.** `max_bodies` by tier, `DEBRIS` small ones by tier,
    `CRASH_LUMPS` per crush, `WHOLE` below which nothing breaks, `OLD` after which a body is put down,
    `rest_budget` per 60 Hz queue slice, `retire_oldest_debris_for` (retiring eligible sleeping loose debris cleanly via `pick_retire_debris`/`take_out_retired_sleeper` without waking parked cars below, #477, and never a body the same call or cut made: past a phone's cap `take` retired the piece it had just made, #332). *Broken:* a new path that skips the budget owner wins on a
    desktop and kills the phone tab (#255). *Spot:* `self.list.push` outside `take`, `shatter`, carve and
    spawn. *Does not apply:* living things, which do not spend the debris budget.

17. **Name the method that runs.** `solver.rs` called itself a "Warm-started TGS-Soft contact solver" while the
    step used sequential impulses, until the unwired solver was deleted (#335). `avbd-rubble.ts` is a penalty Jacobi without AVBD's per-contact stiffness ramp and
    colouring (AVBD: β = 10, α = 0.95, γ = 0.99, graph-coloured). *Broken:* a reviewer or builder trusts the
    name and tunes the wrong thing. *Spot:* doc comments naming an algorithm that no call site uses. *Does not
    apply:* a comment that says "inspired by" and lists what was left out.

## Review rubric

Run these in order over the code in scope. Read the whole of `Bodies::step` before judging a line in it.

1. Units: convert every constant you cite to cells, seconds and kilograms, and every outside number with the
   table above. Name the step the code runs at (`STEP`, frame time, substeps).
2. Rules 1, 15: list every place mass, centre of mass, inertia or velocity of a new piece is set. Is there one
   owner, and is momentum kept?
3. Rules 2 to 4: find every `dt` and `h`. Which are fixed, which frame time? Every write to `vel`, `spin`, `pos`,
   `rot`: through an impulse, the ease, or a direct set? A direct set needs a reason in the code.
4. Rules 5 to 10: in the contact loop, check the clamp (accumulated), the warm-start key and gate, the bounce
   (pre-solve approach, held), the ease (slop, rate, cap, rotation), friction's normal, and the mass ratios of
   pairs that can now meet.
5. Rule 11: for each body class, the highest speed it reaches (cars 278 cells/s at 100 km/h) × `STEP` against
   the thinnest solid it meets.
6. Rules 12, 16: for every new path that edits cells or makes bodies, show the wake and the budget.
7. Rules 13, 14: list every solver the changed bodies pass through and their order; anything the page decides
   alone must not reach the world.
8. Hot loops: allocation and libm in per-point and per-touch loops belong to `rust-wasm-core`; cite it.

Report each finding as: `file:line`, the class, the rule, the evidence (quote the line), what a player would see,
the smallest fix, and how sure you are. Classes:

- **bug**: wrong now, visible or measurable in play.
- **chain risk**: works now, and is the kind of shortcut that breeds special cases or breaks with the next feature
  (a new material, a faster car, networking, a phone budget).
- **design choice**: a deliberate simplification worth revisiting; name what would replace it.

A finding you could not tie to a line is a question, not a finding. A test that only passes with the new code, or
fails on the old, is the strongest evidence.

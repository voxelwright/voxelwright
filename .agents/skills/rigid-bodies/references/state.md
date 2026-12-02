# Body state, integration, damping and sleep

Numbers are from opened sources in [../sources.md](../sources.md) unless marked *(recall)*. Code is
`engine/core/src/bodies.rs` unless named.

## What a body holds

`Body` keeps `inv_mass`, `com` (from its own low corner, in cells), `inv_inertia` (inverse inertia in its own
axes), `pos` (centre of mass in the world), `rot` (quaternion `[x, y, z, w]`), `vel` (cells/s) and `spin`
(world-frame angular velocity, rad/s). Its contact `points` are cell corners that are not buried (`n != 0 && n !=
8` corner counts), at most `POINTS = 160`, lumps `LUMP_POINTS = 36`; sharp corners take five eighths of the room.

Baraff's state is position, orientation, linear momentum and angular momentum, with derived quantities
"v(t) = P(t)/M; I(t) = R(t) Ibody R(t)ᵀ and ω(t) = I(t)⁻¹ L(t)" (notes D, eq. 2-42). We store velocities instead of
momenta. That is the usual game choice: impulses change velocity directly *(recall)*.

## Mass properties

- Mass: the sum of `weighs(material)` per cell, in kilograms (a cell is a litre; `weighs` is density against water:
  steel 7.8, rock 2.6, concrete and glass 2.4, asphalt 2.2, brick 1.9, earth and plaster 1.6, wood 0.6, leaves
  0.15). `set_weighs` can change a material later; a body already made keeps its mass.
- Inertia about the centre of mass: per cell, `m·(r·r + 1/6)` on the diagonal and `−m·rₐ·r_b` off it. The 1/6 is
  a unit cube's own term: a box's `I = m(b² + c²)/12` (Baraff's block, notes D p. D24, written there as M/12 times the sum of the squared sides) with sides 1 gives m/6.
- `invert` returns a zero matrix if the determinant is under 1e-9. A zero inverse inertia means "cannot turn".
  That cannot happen for real cells (the smallest eigenvalue is at least m/6), but the f32 determinant
  overflows near `I ≈ 7·10¹²` kg·cell², about a solid 45 m cube of concrete; the largest Cleave lifts
  (`LIFT_CELLS`, 200 000 cells) are far below that.
- Two owners: `Body::new` and `carve::rebuild_physics` each run the same three passes. A change to one (say, a
  hollow cell counting as air) must reach the other.

## Integration

Per step, in `Bodies::step`: `vel.y -= G·h`; `spin *= 1 − 0.4·h`; buoyancy; contacts change `vel` and `spin`;
the ease moves `pos`; joints; then `pos += vel·h` and `q += ½·h·(ω, 0) ⊗ q`, renormalised. Velocity before
position is semi-implicit (symplectic) Euler, which Catto calls "the integrator of choice for most physics
engines" (GDC 2011) and which keeps a spring's energy bounded. His rule for springs: "take at least 4 time steps
per period of oscillation", so at 120 Hz nothing explicit may ring faster than 30 Hz.

Baraff on why quaternions: they "experience far less drift than rotation matrices", and drift "is easily
correctable by renormalizing the quaternion to unit length". We renormalise every step. If a quaternion is ever
built from an un-normalised source (a pose from the page, `set_pose`), normalise at the door.

### The gyroscopic term

With ω as state and no torque, ω stays constant; the true motion keeps L = Iω constant, so ω precesses for any
body that is not a sphere. Baraff: "even if the angular momentum of a body is constant, the body's angular velocity
may not be!" PhysX leaves the choice to the user ("option to include or exclude gyroscopic forces"). An explicit
`−ω × Iω` term gains energy at speed *(recall)*; an implicit one costs a small solve per body *(recall)*. For thrown planks and car wrecks, nobody sees it. For a
spinning top or a wheel modelled as a body, they would.

## Damping

- Bodies: angular `1 − 0.4·h` per step (about 0.4/s); no linear damping. The ease and contacts remove energy;
  `living.rs` has its own drag for vehicles and people.
- Page rubble (`avbd-rubble.ts`): `exp(-0.45·dt)` linear and `exp(-1.6·dt)` angular per frame, frame-rate safe,
  plus speed clamps of 1200 cells/s and 36 rad/s.
- PhysX notes a historical default maximum angular velocity of 7, raised to 100 in PhysX 4. We have no cap; a
  high spin on a long body moves its far points fast, which feeds tunnelling ([contacts.md](contacts.md)).

## Sleep and rest

`bodies/sleep.rs` owns all of this (#370). The rule: nothing sleeps without support, and anything that loses its
support wakes.

**Held.** A body is held by the standing world under it, by a body under it that is itself held, or by a joint at
rest. `holds` finds it afresh in every step from that step's touches: a touch whose push on the body is within 60°
of straight up (`UP = 0.5`) is the world (`Hold::ground`) or the body under it (`Hold::on`, up to four ids), and
a living thing's foot on the world counts (`Live::on`). Nothing is carried over from the step before. A sleeper
takes no steps, so its hold is kept as it was when it slept and ends only by waking it. `settle` then works out
who is held from the world up. A living thing that flies and is in the air holds itself up
(`Live::holds_itself_up`); nothing afloat is held.

**Three ends for a still body**, decided in `settle` and nowhere else:

- **Rest as cells** (a loose piece: not alive, not `persist_sleep`, not on a joint). It must lie on the world and
  on nothing that may move off (`lies`, walking `Hold::on` and `Hold::beside` transitively with an unbounded reusable
  scratch queue and O(1) stamp table): a plank from the road to a car's bonnet, or to another loose plank
  resting on a movable crate, does not. Then `still >=
  STILL_FOR = 0.3` s puts it down, where `still` counts while it is under `STILL_SPEED = 4.0` cells/s and
  `STILL_SPIN = 0.35` rad/s, touching something or held, and for big bodies (`count >= 1500`) with the centre over
  the footing. After 2.5 s the thresholds grow by 0.8 per second of age. `OLD = 8` s and `stuck` put a slow one
  down too, and `OLD × 3` any that lies. `rest_budget` limits how many become cells per call (2 to 6 by tier and
  count). Then `rest` snaps a nearly square body to the grid or pours masonry as a heap.
- **Sleep as a body**, with its island (`recent_contacts` and joints), when every member is held and quiet: a
  living thing idle and under 1.5 cells/s for `QUIET = 1` s; a `persist_sleep` body, or a loose piece that lies on
  a body, `still` for `STILL_FOR`; what hangs on a joint under `HUNG_SPEED = 0.5` cells/s and `HUNG_SPIN = 0.05`
  rad/s for `HUNG_FOR = 1` s (or `still >= HUNG_FOR` while pressed against a world wall opposing a taut upward
  rope's pull), where a unilateral rope (`Distance` with `min_dist == 0`) holds only when taut and hung plumb
  (`rope_plumb`), when several taut upward ropes bracket the centre of mass in XZ (`anchors_bracket`: segment
  distance for 2 anchors, 2D convex hull for 3+), or when braced against a wall opposing its pull, while active rigid
  rods (`min_dist > 0`) hold directly (#477) — a slack rope never holds, so a body on one sleeps only where it rests
  on ground or another held body. A loose piece waiting to be put down keeps its island awake until it is.
- **Gone as dust.** A loose piece `OLD × 3` (24 s) that lies on nothing that stays: on a car that moves, afloat,
  or never landed. It leaves through `rest`'s `passing` branch.

Slow is not at rest for what hangs: at the end of a swing `a` off straight, a weight is under `HUNG_SPEED` for
`2·HUNG_SPEED / (G·sin a)` s, which reaches a second only under 0.6°, and one that never swings faster is at most
`HUNG_SPEED·√(rope / G)` from plumb (a quarter of a cell on 20 cells of rope). With `STILL_SPEED` and `STILL_FOR`
instead, a plank swinging 10° slept 9.6° off after 0.7 s.

A lump's touch on a body that does not live is no part of that body's `footing` and does not reset either's
`apart` (#335): with every lump about a storey counted as its footing, one that hung out past the wall under it
was at rest there. The lump is still held by the body (`Hold::on`), so it sleeps on a sleeping crate, and is never
put down there.

Compare: Box2D sleeps under 0.05 m/s (0.5 cells/s) per body def, by island; Jolt under 0.03 m/s (0.3 cells/s)
at three points of the body for 0.5 s; PhysX when kinetic energy stays under a threshold "for a certain time".
Our rest thresholds are about ten times looser, which is right for "a heap is the world" and wrong for anything
meant to come to rest on a slope slowly: it freezes mid-slide. The age ramp makes that worse on purpose.

Box2D: "If you put a body to sleep but not the whole island then you will see shapes begin to overlap and joints
begin to dislodge." Waking is by island too, and all of it is in `sleep.rs`:

- `Body::rouse` is the only way a body is set awake: it clears what it had counted and what held it, and
  `propagate_wakes` wakes the rest of its island as the next step begins.
- A touch from something awake wakes a sleeper and its island (`step`). The woken have their turn in that same
  step: their motor and pull, their touches on the world, and the pairs of two sleepers that were passed over.
  Woken with no turn, a struck crate was driven into the road and the one on its roof 0.38 cells into it.
- An edit to world cells wakes sleepers near it (`wake_in_aabb`, called by `change` with 2 cells of padding, by
  `blast`, `crush` and the Cleave). A living sleeper is near it as far down as its legs reach (`LEGS`, the
  longest foot and half a cell): someone standing asleep on a walkway a cell thick has their box four cells over
  it, and slept on in the air when it burnt away (#424 review).
- `take_out` is the only way out of the list, and `lets_go` runs before a body is taken out or put elsewhere
  (`vanish`, `retire_oldest_debris`, a carve to nothing, `place`, `set_pose`, a car shoved out of the way by
  `hull::clear`, a lift by the Cleave `hang_above`, `capture_orbit`): its island wakes, and transitively whatever
  sleeps on it or leaning against it (`Hold::on`, `Hold::beside`, walked via an unbounded reusable scratch queue,
  #477), so taking the bottom out of a restored three-high stack wakes both middle and top in the same step.
  `propagate_wakes` also wakes any number of islands in one pass (no 32-island cap) and cascades across
  `on`/`beside` for directly woken bodies. `rouse` alone is not enough for a body about to leave the list:
  `take_held` has it out before a step can wake its island.
- Water that arrives or rises in a step (`Water::take_gained`, capped at `DIRTY_CAP = 8` merged boxes plus a
  per-layer `gained_gen` epoch) wakes sleepers and ragdolls whose boxes actually overlap a layer that gained water
  in that column and vertical span (`wake_in_water`, #477), ignoring untouched pools under merged `DirtyBox`es and
  overhead roof puddles, and skipping stationary sunken sleepers that water cannot materially lift, slide, or tip
  (recording water force at sleep to prevent continuous-flow sleep↔wake thrashing).
- A touch from the side holds nothing up, but a loose piece that leans against something that may move off
  (alive, `persist_sleep`, on a joint) is kept as `Hold::beside` and is not put down (`lies`): a plank leaning on
  a parked car's side was made cells there, a slant of them left when the car went. What lies on top of a piece
  is not something it leans against.
- `retire_oldest_debris_for` (`pick_retire_debris` + `take_out_retired_sleeper`, #477) frees body slots at `max_bodies` (especially on phones, `max_bodies = 48`, across `take`, `lumps_from_map`, `carve`, and `shatter`, with `debris_small_limit` counting awake loose debris so sleeping debris never starves small fragments). It retires eligible sleeping loose debris first (never living, `persist_sleep`, spared/cutting, held, jointed, burning, or bodies directly/transitively supporting a living/awake/persistent/jointed/held/burning/evicted-Bay body), ranked deterministically by leaf-first, furthest 32-cell world-coordinate band from `focus`, then oldest `id`, falling back to oldest eligible awake loose debris. `take_out_retired_sleeper` wakes only bodies that actually rest on or lean against the retired body (cascading across dependents so `asleep_unsupported` stays 0), never waking unrelated lower bodies in the same `island_id` — so a parked car under a retired plank stays asleep even over an evicted Bay tile.
- A fine pack of the Bay that arrives wakes what sleeps over its columns (`ground_came`, from `bay_load`;
  `world_regrow` wakes likewise where the fine pack is held), and only an island every one of whose boxes stands
  wholly over held fine packs (`known_under`, all four corners): a car across the seam of a tile that came and
  one that did not slept tilted on the coarse ground at its back, and a car over the other tile, in one island
  with a car over the one that came, fell to it. A coarser pack that comes, and any pack that leaves, wakes
  nothing: woken by either, a parked car fell to the coarser pack (2 m in the test world) and was 43 cells under
  the road when its tile came back, or with no pack left fell out of the world. What the solver kept of those
  columns is forgotten whatever pack comes: a sector made from a coarser pack (a column with an edit, asked by
  the check) and kept was what a car woken there stood on, nine cells in the road.
- A ghost put somewhere else (`place`) is noted in `moved` (`GhostMove` with old/new boxes, positions and rotations) only when it went `GHOST_MOVED = 0.25` cells or turned from where it last woke anything. `stir_about_moved` runs once per `advance`: what slept on it where it was wakes, and every sleeper overlapping the swept trajectory from old pose to new pose wakes via segment-stepped sub-AABB broadphase, an O(1) Minkowski segment-AABB slab cull (so fast diagonal moves never wake off-path sleepers inside a giant AABB), and gap-free `<= 0.5`-cell solid-cell overlap steps (`ghost_sweep_hits`, #477; sleeping ragdolls along the slab also stir). `busy` does not count the notes: `bodies_count` runs `busy_now`, which stirs first and counts what woke, so a ghost that woke nothing does not have the world's process step and tell everyone where each sleeper lies. `recentre_on` moves every queued `GhostMove`'s boxes and endpoints plus `Hold::at` with every other place.

`Bodies::asleep_unsupported` checks the result in O(V + E) (component BFS + monotone fixed-point propagation over
`Hangs < Unjudged < Held`) and shares none of `Hold`: for each sleeper (`under`) it looks for world cells under an
underside/lower-face corner (testing each incident exposed face individually via `corner_down_inward_local` and
checking solid world directly underneath rather than grazing a vertical wall, so 45°–59° tilted ledge sleepers,
top-flange ledges above COM, and truly buried sleepers read as held while vertical-wall grazing and ceiling-only
contact are rejected) or feet, another body's cells under it walked transitively with
cycle detection (catching mutual-support pairs in mid-air and stacks on floating bodies), or a joint it hangs at rest
from (`eval_joints`): a weld, taut ropes hung plumb, convex-hull bracketed in XZ, or braced against a solid wall
opposing their pull (all-slack ropes and slack ropes from an unjudged body hang), and rejecting free non-vertical
hinges off-plumb, free ball joints off-plumb, and free non-horizontal sliders (#477). Any count above 0 is a fault.
What it genuinely cannot tell of is `unjudged` and no fault: active rigid rods (`Distance` with `min_dist > 0`),
vertical or limited hinges, horizontal/limited sliders, springs, bodies held through them when their own joint could
hold, and a column of the Bay whose fine pack is not held (checked first so as not to make coarse ground).
`asleep_unsupported_some(n)` looks at `n` sleepers a call and reports the more of the last whole pass and this
one so far; the page asks that while things move (`engine/page/sleep-watch.ts`). Native release: 1,200 crates
whole 6.2 ms before the broadphase and 0.81 ms after, a look at 48 of them 0.03 ms; 306 cars 0.70 ms and 0.04
to 0.11 ms.

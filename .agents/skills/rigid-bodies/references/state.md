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

Two ends for a still body:

- **Rest as cells** (most debris). `STILL_SPEED = 4.0` cells/s, `STILL_SPIN = 0.35` rad/s, held `STILL_FOR = 0.3`
  s, touching something (`apart < 0.1`), and for big bodies (`count >= 1500`) with the centre over the footing.
  After 2.5 s the thresholds grow by 0.8 per second of age, so a body 8 s old counts as still under 21.6 cells/s.
  `OLD = 8` s and `stuck` put a slow body down; `OLD × 3` puts anything down. `rest_budget` limits how many become
  cells per call (2 to 6 by tier and count). Then `rest` snaps a nearly square body to the grid or pours masonry
  as a heap.
- **Sleep as a body** (`persist_sleep`, vehicles and other living things). `settle_islands` sleeps an island only
  when every member is ready; it zeroes `vel` and `spin`.

A lump's touch on a body that does not live counts for neither: it is not part of either's `footing` and resets
neither's `apart` (#335). With every lump about a storey counted as its footing, one that hung out past the wall
under it was at rest there. With the body counted as the lump's, a lump on a raft afloat or on a sleeping crate
was made cells of the world there, and the raft, against those cells, was then frozen at the waterline. A lump
on such a body stays a body until what is under it is the world (or it is `OLD`, which is #370's). Who is held and who may sleep is #370's to give one owner.

Compare: Box2D sleeps under 0.05 m/s (0.5 cells/s) per body def, by island; Jolt under 0.03 m/s (0.3 cells/s)
at three points of the body for 0.5 s; PhysX when kinetic energy stays under a threshold "for a certain time".
Our rest thresholds are about ten times looser, which is right for "a heap is the world" and wrong for anything
meant to come to rest on a slope slowly: it freezes mid-slide. The age ramp makes that worse on purpose.

Box2D: "If you put a body to sleep but not the whole island then you will see shapes begin to overlap and joints
begin to dislodge." Waking must also be by island (`wake_body_and_island`, `propagate_wakes`), and an edit to world
cells must wake bodies near it (`wake_in_aabb`, called by `change` with 2 cells of padding, by `blast`, `crush`
and the Cleave). A body resting on another body that becomes cells is held up by cells now; one resting on cells
that are carved must be woken by the carve.

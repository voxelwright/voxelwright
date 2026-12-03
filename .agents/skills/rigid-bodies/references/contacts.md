# Collision: broadphase, voxel contacts, manifolds, tunnelling

Numbers are from opened sources in [../sources.md](../sources.md) unless marked *(recall)*. Code is
`engine/core/src/bodies.rs` unless named.

## Broadphase

`broadphase.rs` holds a `SpatialHash` (`HASH_CELL_SIZE = 32` cells; a body wider than `OVERFLOW_SPAN = 64` cells
along any axis, or touching more than 27 hash cells, goes on an overflow list instead), a flat `DynamicBvh` for
queries and rays, and `IslandSolver` (union-find). `Bodies::step`
rebuilds the hash each step (`rebuild_broadphase_hash`) from `Body::world_aabb`, a box round the turned cell box
plus 0.05 cells. Then per pair: skip if neither is big (`is_big`: at least `SMALL = 160` cells and not a lump, or
persistent, or living), skip two sleepers, skip if the bounding spheres
(`radius`) miss.

A grid's cell should be on the order of the objects in it *(recall: Ericson, Real-Time Collision Detection, ch. 7)*.
At 32 cells (3.2 m) a car (48 cells long) spans two to eight hash cells and a building chunk goes on the overflow list; small
debris never pairs, so the hash mostly holds big things.

## Voxel point contacts

A body meets the standing world at its `points` (cell corners), each tested with `ground.solid`. Inside a solid
cell, the way out for general bodies is `way_out` / `way_back`: the nearest open cell within three along the six axes,
so normals are axis-aligned and depth is the distance to that face. For living bodies `way_back` refuses exits along
the direction the point sticks out from the middle (a car nose half into a wall is pushed back, not on through).
Things that ride step up a 1-cell riser low down instead of being stopped by it. For deeper terrain touches on
rolling vehicles (`#364`), `ride_slope_contact` samples the local heightfield within 3 cells horizontally (up to 8
cells below the surface, skipping ceilings hit from below and sheer >= 3-cell vertical walls/barriers) to recover the
continuous slope normal and perpendicular depth instead of snapping a hill or ramp to a 90° riser; when that returns
`None`, `way_back` is followed by `way_deep` (4 to 8 cells) and then a coherent opposite-velocity or dominant-axis
fallback so symmetric front corners never pinch inward along ±Z (`unit(-r)` inflated knock by ~1.2× and turned a 21%
hill into a wall). Other bodies shut in deeper than three cells still push toward the body's middle with depth 1.

Body against body: each of `a`'s turned points is mapped into `b`'s cells (a rotation matrix built once per pair)
and pushed out of `b`'s solid the same way. Two vehicles instead meet as hulls (`hull.rs`): a box per height
range, one normal for the whole pair.

What this buys: any shape, no convex decomposition, cost linear in points. What it costs: non-vehicle world normals
are only the six axes (a non-vehicle body on a 45° slope of cells sees a staircase); contact depth is quantised by the
probe; and contacts are samples, so nothing finds a contact between samples.

## Manifolds

Gregorius (GDC 2015): "four points are usually enough for fast, stable and robust contact simulation", and "in 3D
we need at least four contact points". He builds contacts from the same features frame after frame because "the
solver likes coherent contact points as this improves stability". Incremental manifolds (one new point a frame)
need "a minimum of four frames" to become stable; one-shot manifolds (clip the touching features) find them in
one.

Ours: `keep` runs on each body's world touches and on each pair's touches. It keeps all of them when there are
at most 16 (`KEPT`). Otherwise it sorts them into faces by normal (within 37°, at most 6 faces) and keeps of each
face its deepest touch and the furthest out along 8 ways across the face, in the first body's own axes: the 4
corners, then the 4 edge middles (9 a face, or 5 when there are more than two faces). A tie goes to the touch
nearest the face's middle, so a symmetric face keeps a symmetric set. Until #335 it kept the furthest along 14
fixed directions plus the deepest with no regard to the normal, which could leave a face one touch at one end.
They are rebuilt from scratch every step; only the
warm-start cache (`solver::ManifoldCache`, keyed by body ids and `contact_feature_key` of the body-local point and
face) carries anything over. Consequences:

- The number of touches a pair has changes as a body rocks, and with it how a pair's impulse is shared. Anything
  that reads a single touch's impulse (`t.pushed > HARD` in the crush test) depends on that count; read the pair's
  sum instead, or the threshold changes whenever `keep` does.
- Up to 16 points against Gregorius's 4 is more work per iteration and more redundant rows, which converge more
  slowly in Gauss-Seidel *(recall)*. Measured in #335: a car struck between two others, 9 touches a pair, kept a
  turn of 0.2 rad/s after 8 rounds and none after 64.
- Living bodies are not warm-started at all.
- The cache key (`contact_feature_key`) rounds the body-local point to half a cell. A body's own corners sit at
  fixed local places, so their keys hold; a pair touch told from the other side carries the partner's corner in
  this body's axes, and its key changes at least every half cell of sliding.

Jolt keeps a contact's warm-start impulse while the point moves under 1 cm (0.1 cells, `mContactPointPreserveLambdaMaxDistSq`)
and combines manifolds of different sub-shapes of one body pair whose normals are within 5°
(`mContactNormalCosMaxDeltaRotation`).

## Tunnelling, CCD and speculative contacts

Catto (GDC 2013): "If you ignore the missed collision you can get tunneling." His options: ignore it (fine "if two
pieces of debris pass through each other quickly"), make the floor thicker and limit speed, speculative contacts,
or time of impact. Speculative contacts "limit the velocity towards the speculative contact point", but
"restitution needs special handling" and they "may be invalid and cause ghost collisions where an object may
appear to hit an invisible wall".

What engines do:

- Box2D v3: CCD against static bodies by default; "Normally CCD is not used between dynamic bodies"; bullets are
  the exception. "Bodies are moved to their first TOI at the end of the time step."
- Jolt: speculative contacts within 0.02 m (0.2 cells), with the warning that too big a distance gives ghost
  collisions; `LinearCast` motion quality sweeps a body that moves more than 0.75 of its inner radius in a step.
- PhysX: sweep CCD per body above a velocity threshold, or speculative CCD, which "can catch missed contacts
  generated by fast angular motions" but "can fail to ensure objects do not pass through each-other".

Ours: none in `Bodies::step`. Points are sampled at `STEP`, so the speed that crosses one cell between samples is
120 cells/s (43 km/h). Probing three cells deep helps a point find the near face of a thick wall, and hurts on a
thin one: a point that is two cells into a two-cell wall is nearer its far face. Cars ride at 278 cells/s at 100
km/h, a body's far points add `spin × radius`, and blasts throw debris faster than either. Where a fix is needed,
cheapest first: cap the speed of small debris; sweep only living bodies against the world along their velocity
(they are few); speculative world contacts for fast bodies, with the ghost-collision cost; substeps for bodies
over the limit.

## Contact data the rest of the engine reads

- `Touch::closing`: the approach speed. It is first stored from velocities before any impulse, then overwritten in
  round 0 for non-vehicle touches after warm start and earlier touches have acted. Code that wants the approach
  speed of an impact should read the first value.
- `Body::knock`: the hardest knock in the step, as a speed change (cells/s): a face's whole push over mass, over
  how many places carry it (`Body::carried`, 1 for a corner to `FLAT = 3.5` for a whole face), compared with
  `breaks_at` (glass 14 cells/s, steel 500) for non-living bodies.
- `meetings` and `STRUCK`: what struck what, for sound, damage and the page.

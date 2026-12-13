---
name: game-math
description: The math of Voxelwright's engine beyond numerics - our coordinate frame, handedness and angle conventions, linear algebra for games, transforms and quaternions (layout, composition order, interpolation, traps), geometry and intersection (rays, boxes, voxel grid traversal, closest points), curves and splines, interpolation and easing, noise and randomness for procedural generation, and sampling and filtering basics. Load before writing or reviewing code that turns, aims, moves along a path, casts a ray, walks a grid, converts between frames or units, eases, or makes noise or random numbers, in engine/core or engine/page.
---

# Game math

Version 1, 2026-12-01 (#362, part of #304). Math is not up for debate; how we apply it is. Floating point,
integration, time steps, quaternion renormalising, the hemisphere check, angle wrapping, rate-independent
smoothing and city-scale `f32` precision are `simulation-numerics`; this skill points there instead of repeating
it. Physics math in context is `rigid-bodies` and `vehicle-dynamics`. Language craft is `code-craft`. Shaders,
depth buffers and anti-aliasing passes belong to the rendering skills (#357); only the sampling basics are here.

Every formula and number below comes from a source that was opened and is listed in [sources.md](sources.md),
or from the code. Depth is in `references/`; read only the file the task needs:

- [references/frames.md](references/frames.md): our frame and every angle convention in the code, matrices,
  points against directions against normals, quaternions and composition order, Euler angles.
- [references/geometry.md](references/geometry.md): rays against boxes (slabs), voxel grid traversal
  (Amanatides and Woo), closest points, tolerances in cells.
- [references/curves-noise.md](references/curves-noise.md): splines and continuity, arc length, easing,
  noise (value, gradient, fBm, warping), random numbers, sampling and aliasing.

## Not a rulebook, except the math

The textbooks pick conventions (left- or right-handed, row or column vectors, `w` first or last). Ours are
fixed below; when a source uses another, convert before copying a formula. Each rule says when it does not
apply. Challenge a choice by showing the case in our code; the identities themselves are not up for challenge.

## Our ground truth

Checked against the code at `f6c6b401` (2026-12-01). The code wins if it has moved.

- **The frame.** `engine/core/src/bay/mod.rs` (header): a cell is 10 cm; **x is east, z is south**, counted from UTM
  zone 10N (500,000 m E, 4,250,000 m N); **y is up**. `cross(east, up) = south`, so the frame is
  **right-handed**. San Francisco sits around x 516,000 and z 664,000 cells (`engine/sf/realm.json` arrival
  `[516466.6, 859.8, 664022.6]`); city-scale `f32` precision is `simulation-numerics` rule 7.
- **Units.** The core and the mover work in cells (10 cm), seconds and radians; `G = 98.0` cells/s², physics
  step `STEP = 1/120` s (`bodies/mod.rs`). `games/voxels-world/places/sf/main.ts` keeps the camera `pose` in **metres** and converts
  with `M = 10` cells per metre, a constant declared separately in 19 page files. A number crossing between
  `pose` and the core changes unit.
- **Angle conventions in use** (each confirmed in the code; see [frames.md](references/frames.md)):

  | Name | Where | Forward at angle `a` | 0 faces | + turns, seen from above |
  |---|---|---|---|---|
  | camera yaw | `main.ts` `pose.yaw`; read back as `atan2(f.x, -f.z)` in `drive-cam.ts`, `explore.ts`, `ragdoll-bridge.ts`, `delivery.ts`, `minimap.ts` | `(sin a, 0, −cos a)` | north (−z) | clockwise (north → east) |
  | walk heading | `living_walk(heading)` (`lib.rs`), `living.rs` | `(cos a, 0, sin a)` | east (+x) | clockwise (east → south) |
  | `yawQuat(a)` | `neighborhood.ts`, `interiors.ts`, `walkin-interiors.ts` (three copies) | turns north to `(−sin a, 0, −cos a)` | — | counter-clockwise (north → west) |

  Camera yaw and walk heading differ by a quarter turn; `yawQuat` turns the other way from both. Another form
  appears in `build-tools.ts` (`atan2(fx, fz)`).
- **Quaternions** are `[x, y, z, w]`, Hamilton product (`joints/math.rs` `quat_mul`). Rotate-a-vector helpers are
  written separately in at least nine files (`bodies/mod.rs` `turn`, `solver.rs`, `joints/math.rs`, `ragdoll/math.rs`,
  `sports.rs`, `beams.rs`, `fire.rs`, `melee/math.rs`, `water.rs`), and vector helpers (`cross`, `dot`, `unit`, …) in
  eleven.
- **Matrices to the GPU.** `engine/probe/gpu.ts` `viewProjection`: 16 floats **column by column**, a
  right-handed view looking down −z, infinite reversed-Z clip depth **1 at near to 0 at infinity** (`NEAR = 1`, `depth32float`).
  `camera()` builds `right = cross(forward, +y)`, which is zero when looking straight up or down.
- **Voxel traversal** (Amanatides and Woo's grid walk) is written separately in at least `ballistics.rs`
  (`dda_ray_ex`), `perception.rs`, `beams.rs`, `broadphase.rs`, and on the page in `march-trace.ts`, `gi.ts`
  and (in 2D) `volumetric-clouds.ts`.
- **Hashes and noise.** `engine/core/src/hash.rs`: an integer hash of `(x, z, seed)` (multiply by three
  constants, then two xor-shift-multiply rounds), `unit` = top 24 bits / 2²⁴, `pick` by modulo, and `noise` =
  value noise on an integer lattice with the cubic fade `3t² − 2t³`. Its header: no sine, "whose last digit
  differs between machines". `engine/probe/gpu.ts` `chance` is the same hash in TypeScript but divides all 32
  bits by 2³², so it returns a slightly different number (by less than 2⁻²⁴) from `hash::unit`. WGSL `hash3` in `gpu.ts` `SHADE` is a
  `fract`-based float hash. `engine/page` calls `Math.random()` 123 times.

## Rules

Each rule: why, the chain it prevents, how to spot the root mistake, when it does not apply.

1. **Every vector has a frame and a unit, and the code says which.** World cells, world metres, a body's own
   axes, a sector's local cells, screen pixels, clip space. *Chain:* a metre added to a cell puts a thing a
   tenth of the way there; a body-local offset added in world axes is right until the body turns. *Spot:* a
   `pose.*` value passed to the core without `* M`; a variable named `at`, `pos` or `p` with no hint of frame;
   `[number, number, number]` used for both. *Does not apply:* inside one short function where every value is
   in one frame and the function name says it.

2. **One angle convention per meaning, converted in one place.** A yaw is meaningless without its zero and its
   sense; we have at least three (table above). *Chain:* a car spawned with a camera yaw drives 90° off; a
   building turned with `yawQuat(cameraYaw)` mirrors left and right; each fix flips a sign locally, and the next
   caller inherits two wrongs. *Spot:* `atan2` with arguments in an order not used elsewhere; `+ Math.PI / 2` or a
   sign flip with no comment; an angle passed across a module or the wasm edge. *Do:* name it (`bearing`,
   `heading`) and convert through a named function. *Does not apply:* never.

3. **Know which side you multiply on.** With `v' = q v q⁻¹`, `q₁ q₂` turns by `q₂` first, then `q₁`. Turning by a
   rotation given in world axes multiplies on the left; in the body's own axes, on the right. The inverse of a
   unit quaternion is its conjugate; of any other, it is not. *Chain:* a camera that rolls when it should only
   yaw and pitch; a wheel that spins about the world's axle after the car turns. *Spot:* a product whose order
   was "fixed" by swapping until it looked right; `quat_conj` used as an inverse on an unnormalised value.
   *Does not apply:* two turns about the same axis, which commute.

4. **Points, directions and normals transform differently.** A point takes the translation (`w = 1`), a direction
   does not (`w = 0`), and a normal takes the inverse transpose of the linear part. A transform with negative
   determinant (a mirror) flips handedness: cross products and triangle winding reverse. *Chain:* a scaled
   prop lit as if its faces leaned the wrong way; a mirrored building drawn inside out. *Spot:* normals passed
   through the model matrix; `scale` with a negative component. *Does not apply:* rotations and uniform scale,
   where the normal matrix is the rotation (rescale after).

5. **Store orientation as a quaternion or a matrix; keep Euler angles at the edges.** Yaw and pitch from input
   and the camera are fine as angles. Composing, interpolating and integrating happen on quaternions. Euler
   triples lose a degree of freedom at gimbal lock. *Chain:* a camera that spins wildly at the top of a loop; a
   look-at whose basis collapses to zero at pitch ±90° (`camera()`'s `cross(forward, +y)`). *Spot:* `atan2`/`asin` to
   recover angles, change them, and rebuild; `pitch` clamped to exactly ±90 then fed to a look-at. *Does not
   apply:* a first-person camera with pitch clamped short of ±90°.

6. **Interpolate in the space where the thing lives.** Positions linearly, rotations by slerp or normalised
   lerp on the near hemisphere (`simulation-numerics` rule 10), angles through the shortest wrap, colours in
   linear light (rendering skills), and smoothing toward a target with `1 − exp(−k·dt)` (`simulation-numerics`
   rule 5). *Chain:* a lerp of yaw from 179° to −179° that turns the long way round. *Spot:* `a + (b − a) * t` on
   angles or quaternions. *Does not apply:* angles that never cross the wrap (a pitch clamp).

7. **Rays meet boxes by slabs, and the edge cases are the test.** Use `1/d` with IEEE infinity for zero
   components, the near-far overlap of three slabs, and decide what a ray starting inside or exactly on a face
   returns. *Chain:* a shot that passes through a wall it grazes; a pick that misses a box when the ray is
   axis-aligned and starts on its face (`0 · ∞ = NaN`). *Spot:* `if (d.x == 0)` special cases; no test for a ray
   on a face. *Does not apply:* never.

8. **Walk a grid with one well-tested traversal.** Amanatides and Woo: per axis, the step sign, the `t` to the
   first boundary and the `t` per cell; then always step the axis with the smallest `t`. Every hand copy gets
   the start cell for negative coordinates (floor, not truncation), the zero-direction axis, ties at corners,
   and the step limit right, or not. *Chain:* bullets skip diagonal corners; sight lines see through a wall at
   x = −0.5; one of ten copies differs and only that system misbehaves. *Spot:* `as i32` or `| 0` where
   `floor` is meant; a new hand-written DDA. *Does not apply:* a sphere march on a distance field, which is a
   different algorithm.

9. **Tolerances have units.** An epsilon is a distance in cells, an angle in radians, or a fraction; pick it
   from the scale of the problem, never `1e-6` by habit. *Chain:* a closest-point test that works near the
   origin and fails at San Francisco coordinates where one `f32` step is 0.0625 cells (`simulation-numerics`).
   *Spot:* bare `1e-6`/`1e-9` in geometry; `==` on computed points. *Does not apply:* integer cell math.

10. **A curve's parameter is not distance.** Equal steps in `t` are not equal steps along a spline; uniform
    Catmull–Rom can cusp or loop where control points bunch; continuity (C¹, G¹, C²) decides whether motion
    along it jerks. *Chain:* a car on a lane speeds up and slows down between control points; a camera rail
    kinks. *Spot:* `t += speed * dt` on a spline; Catmull–Rom without a stated parameterisation. *Does not
    apply:* short decorative curves nobody moves along.

11. **Noise is a design: lattice, fade, octaves, hash.** Value noise shows its grid; a cubic fade has a jump in
    the second derivative that shows in lighting from noise normals; octaves summed at a fixed ratio show the
    ratio. For anything that must match across machines, hash integers (as `hash.rs` does). *Chain:* terrain
    whose slopes show the lattice; a `sin`-based hash with no cross-machine promise deciding where trees
    stand, so two players may see different trees. *Spot:* `sin` inside a hash that feeds world content; a
    `3t² − 2t³` fade under noise whose slope is shaded. *Does not apply:* cosmetic shimmer nobody compares.

12. **Randomness is a function of a seed and a place, not a hidden state.** For anything that must repeat
    (generation, replays, two players), draw from `hash(position, seed)`; `Math.random` has no seed. Map to a
    range without modulo bias when the range is large. *Chain:* a world that differs on reload; a replay that
    diverges at the first random choice. *Spot:* `Math.random` in generation, simulation or anything sent over
    the network. *Does not apply:* cosmetic effects on one screen.

13. **Detail finer than a pixel is noise; filter it or fade it.** A pattern sampled less than twice per period
    aliases into false patterns that crawl as the camera moves. *Chain:* shimmering windows and moiré on distant
    facades; a TAA pass blamed for it. *Spot:* procedural detail with no distance or footprint term. *Does not
    apply:* detail the renderer filters already (mipmapped textures).

## Review rubric

The rubric is a floor, not the list of what to look for. Read the code as a whole first; in batch 1, reviewers
handed a checklist found fewer defects than reviewers given none (#304, the `sports.rs` test of
2026-12-01). Then check at least:

1. **Frames and units:** for every vector that crosses a function, module, worker or the wasm edge, its frame
   and unit on both sides (rules 1, 2). Write the convention down if the code does not.
2. **Rotations:** layout, product order and side, inverse, and how angles turn into rotations and back (rules
   3, 5). Do a hand check with a quarter turn: does north go where the comment says?
3. **Transforms:** points against directions against normals; any mirror (rule 4).
4. **Geometry:** each ray, box and grid walk against its edge cases: zero direction, start inside, start on a
   face, negative coordinates, corners, far from the origin (rules 7 to 9).
5. **Curves, easing, noise, randomness:** parameterisation, continuity, seeds and determinism, aliasing (rules
   10 to 13).

Report each finding as `file:line`, the class (**bug**: wrong now; **chain risk**: works now, breaks with the
next feature; **design choice**: deliberate, worth revisiting), the rule, the quoted line, what a player would
see, the smallest fix, and how sure you are. Prove a math bug with a worked number (a quarter turn, a ray on a
face); a finding without one is a question.

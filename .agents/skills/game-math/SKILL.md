---
name: game-math
description: "Coordinate frame, handedness, quaternions, ray/voxel traversal, curves, and noise. Load before writing turns, aiming, rays, or transforms."
---

# Game math

Coordinate frame, angle conventions, quaternions, transforms, ray/voxel traversal, curves, and noise in Voxelwright. Related skills own stepping/precision/renormalization (`simulation-numerics`), physics (`rigid-bodies`, `vehicle-dynamics`), code hygiene (`code-craft`), and rendering (`rendering`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/frames.md](references/frames.md): coordinate frame, angle conventions, matrices, point/direction/normal transforms, quaternions, Euler angles.
- [references/geometry.md](references/geometry.md): ray-AABB slabs, Amanatides-Woo DDA traversal, closest points, tolerances in cells.
- [references/curves-noise.md](references/curves-noise.md): splines, arc length, easing, value/gradient noise, hashing, sampling/aliasing.

## Ground truth

- **Coordinate frame (`engine/core/src/bay/mod.rs`):** `1 cell = 10 cm`; **+x = east, +y = up, +z = south** (`cross(east, up) = south`, **right-handed**), counted from UTM 10N `(500,000 m E, 4,250,000 m N)`. SF arrival (`engine/sf/realm.json`) sits near `[516466.6, 859.8, 664022.6]` (`f32` `ULP = 0.0625 cells` in `z`, see `simulation-numerics`).
- **Units:** `engine/core` and `engine/page/mover.ts` use cells (10 cm), seconds, and radians (`G = 98.0 cells/s²`, `STEP = 1/120 s` in `engine/core/src/bodies/mod.rs`). Camera `pose` (`games/voxels-world/places/sf/main/camera.ts`) uses **metres** (`M = 10` cells/m). Convert explicitly at every page <-> core boundary.
- **Angle conventions (verify before mixing):**
  | Convention | Where | Forward at `a` | `0` faces | `+` turns (from above) |
  |---|---|---|---|---|
  | Camera yaw | `pose.yaw`, `atan2(f.x, -f.z)` (`drive-cam.ts`, `explore.ts`, `minimap.ts`) | `(sin a, 0, -cos a)` | north (`-z`) | clockwise (N -> E) |
  | Walk heading | `living_walk(heading)` (`engine/core/src/ffi/living.rs`, `bodies/living/mod.rs`) | `(cos a, 0, sin a)` | east (`+x`) | clockwise (E -> S) |
  | `yawQuat(a)` | `games/voxels-world/src/neighborhood.ts`, `walkin-interiors.ts` | `(-sin a, 0, -cos a)` | north (`-z`) | counter-clockwise (N -> W) |
- **Quaternions & GPU matrices:** Quaternions are `[x, y, z, w]`, Hamilton product (`engine/core/src/math.rs`, `joints/math.rs`). `engine/probe/gpu.ts` `viewProjection` builds column-major 16-float matrices, right-handed looking down `-z`, infinite reversed-Z (`1` at `NEAR = 1` to `0` at infinity, `depth32float`). `camera()` computes `right = cross(forward, +y)`, which degenerates at pitch `±90°`.
- **DDA & hashes:** Grid traversal (Amanatides-Woo) runs in `ballistics.rs` (`dda_ray_ex`), `perception.rs`, `beams.rs`, `broadphase.rs`, and `engine/page/march-trace/`. Deterministic integer hashing and cubic-fade lattice noise live in `engine/core/src/hash.rs` (`unit = top 24 bits / 2²⁴`, zero `sin`/`libm`); `engine/probe/gpu.ts` `chance` mirrors it over 32 bits (differs `< 2⁻²⁴`).

## Rules

1. **Tag every vector with its frame and unit.** Distinguish world cells, world metres (`* M`), body-local axes, sector-local cells, and clip space; never pass `pose.*` metres directly into core cell functions.
2. **One angle convention per meaning; convert in one named helper.** Camera yaw and walk heading differ by 90°, and `yawQuat` turns opposite both. Name angles explicitly (`bearing`, `heading`) and never stack ad-hoc `+ Math.PI / 2` or sign flips.
3. **Verify quaternion multiplication side.** Under `v' = q v q⁻¹`, `q₁ q₂` applies `q₂` then `q₁`: left-multiply for world-axis rotations, right-multiply for body-local rotations. Use `quat_conj` as inverse only on unit quaternions.
4. **Transform points, directions, and normals distinctly.** Points take translation (`w = 1`), directions ignore it (`w = 0`), and normals use the inverse transpose of the linear part (only rotations and uniform scales preserve normals directly). Negative scale flips winding and handedness.
5. **Keep orientations as quaternions/matrices; confine Euler angles to input/camera edges.** Never recover Euler angles via `atan2`/`asin` just to modify and rebuild; keep look-at pitch strictly short of `±90°` to prevent `cross(forward, +y) == 0`.
6. **Interpolate in the native space.** Linearly for positions, shortest-arc slerp/nlerp for quaternions (`simulation-numerics` Rule 10), shortest-wrap for angles, linear light for colours (`rendering`), and `1 - exp(-k·dt)` for smoothing.
7. **Test ray-box slabs on all edge cases.** Use IEEE `1/d` slab overlap and explicitly verify rays starting inside the box, axis-aligned rays lying on a face (`0 * Inf = NaN`), and grazing hits.
8. **Use one tested DDA grid walk.** Prefer shared `dda_ray_ex` over new hand-written DDAs; verify `floor` (never `as i32` / `| 0` truncation) on negative coordinates, zero-direction axes, corner ties, and step caps.
9. **Give tolerances explicit units and scale.** Never default to `1e-6` on world coordinates (at SF `z ≈ 664k`, `1 ULP = 0.0625 cells`); pick epsilons in cells/radians scaled to the domain.
10. **Parameter `t` is not arc length.** Parameterize splines explicitly (e.g. centripetal Catmull-Rom to avoid cusps/loops) and re-parameterize by distance when constant travel speed matters.
11. **Choose deterministic integer hashes and filter sub-pixel detail.** Never use `sin`-based hashes or unseeded `Math.random()` in worldgen, replays, or networked code (use `hash.rs` with place + seed), and fade/filter procedural patterns finer than a pixel to prevent aliasing and moiré.

## Review rubric

Read the changed transform or geometry code whole, then verify with worked numbers (e.g. a quarter turn, a ray on a face):
1. **Frames & angles (Rules 1–2):** unit and frame on every cross-boundary vector; angle zero and turn sense checked with a 90° example.
2. **Rotations & transforms (Rules 3–6):** multiplication side, unit-quaternion inverse, normal inverse-transpose, gimbal guards, shortest-arc/shortest-wrap interpolation.
3. **Geometry, curves & noise (Rules 7–11):** zero-direction/negative-coord/on-face ray & DDA edge cases, SF-scale tolerances, spline parameterization, deterministic integer hashing, and anti-aliasing fades.

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, worked numerical proof, player effect, smallest fix, and confidence.

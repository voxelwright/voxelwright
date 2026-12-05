# Frames, angles, matrices and quaternions

Read with [../reference.md](../reference.md) rules 1 to 6. Renormalising quaternions, the hemisphere check before a blend,
and wrapping angles without loops are `simulation-numerics` rule 10; they are not repeated here.

## Our frame

- Right-handed, **x east, y up, z south**, 1 cell = 10 cm (`bay.rs` header). Looking down from above with north
  at the top of the page, +x points right and +z points down the page.
- A right-handed turn about +y by a positive angle is **counter-clockwise seen from above**: it takes east (+x)
  to north (−z). Checked numerically: the quaternion for +90° about +y sends `(1, 0, 0)` to `(0, 0, −1)`.
- Camera space (`engine/probe/gpu.ts` `viewProjection`) is right-handed and looks down −z, with +y up and +x
  right on screen; clip depth runs 0 at near to 1 at far.

## Every angle convention in the code

All three conventions below are rotations about +y; they differ in zero and sense. Checked numerically with the
quaternion helpers' formulas.

| Convention | Forward | As a rotation about +y | Convert |
|---|---|---|---|
| camera yaw `y` (`main.ts`) | `(sin y, 0, −cos y)` | north turned by **−y** | `y = atan2(f.x, −f.z)` |
| walk heading `h` (`living_walk`, `living.rs`) | `(cos h, 0, sin h)` | east turned by **−h** | `h = y − π/2`; `h = atan2(f.z, f.x)` |
| `yawQuat(a)` (`neighborhood.ts` and copies) | north turned to `(−sin a, 0, −cos a)` | **+a** | `yawQuat(−y)` faces where camera yaw `y` faces |

The right-hand vector that goes with each forward is `forward × up`: for the camera `(cos y, 0, sin y)` (as
`main.ts` writes it), for a walker `(−sin h, 0, cos h)` (as `living.rs` writes it).

Spot a mismatch: an angle that crosses from one table row to another without the conversion in the right
column, or an `atan2` whose argument order matches none of them.

## Points, directions, normals

- In homogeneous form, a point is `(x, y, z, 1)` and a direction `(x, y, z, 0)`: a 4×4 transform moves the
  first and only turns the second (3D Math Primer; PBRT, see [../sources.md](../sources.md)).
- A surface normal is transformed by the inverse transpose of the 3×3 linear part, then renormalised. For a
  pure rotation the inverse transpose is the rotation itself.
- A linear part with negative determinant mirrors: it swaps the handedness of the frame, so cross products
  point the other way and triangle winding reverses (PBRT).

## Matrices and memory

- `viewProjection` returns 16 numbers column by column. WGSL `mat4x4f` is stored column by column too, so the
  array goes to a uniform as is. A matrix built row by row and uploaded without a transpose draws the
  transpose: rotations turn the wrong way and translation lands in the bottom row.
- Whether a text writes `M v` (column vectors) or `v M` (row vectors) flips the order of a chain of transforms.
  Convert before copying a formula; our TypeScript and WGSL use column vectors (`M v`).

## Quaternions

- Layout `[x, y, z, w]`; a turn of `θ` about unit axis `n` is `[n sin(θ/2), cos(θ/2)]`. `q` and `−q` are the
  same rotation.
- Hamilton product as `joints.rs` `quat_mul`. Rotating `v` is `q v q*` for unit `q`; `bodies.rs` `turn` writes
  the same thing without building the product: `t = 2 (u × v)`, `v' = v + w t + u × t` with `u = (x, y, z)`.
- **Order.** `q₁ q₂` applies `q₂` first. Checked numerically: with `Y` = +90° about +y and `X` = +90° about +x,
  `(X Y)` sends +z to +x, which is `Y` (+z → +x) and then `X` (+x stays). For a body with orientation `q`, a turn
  `r` in world axes is `r q`; the same turn in the body's own axes is `q r`.
- **Inverse.** For a unit quaternion the inverse is the conjugate `[−x, −y, −z, w]`. For any other it is the
  conjugate divided by the squared length; `quat_conj` alone is wrong on an unnormalised value.
- **Difference.** The rotation that takes orientation `a` to `b`, in world axes, is `b a*`.

## Euler angles

- Three angles about fixed axes in a fixed order. At the middle angle's ±90° the first and third axes line up
  and one degree of freedom is lost (gimbal lock, 3D Math Primer). Recovering Euler angles from a rotation near
  that point is ill-conditioned.
- Yaw and pitch for a camera are fine if pitch stays short of ±90°. A look-at built as `cross(forward, up)`
  (`gpu.ts` `camera()`) returns a zero vector when `forward` is parallel to `up`. Its `unit` guards with `|| 1`, so `right` and
  `up` come back as zero vectors and every point projects to the screen centre, with no error. An unguarded
  normalise would give NaN instead.
- Turning a body by changing Euler angles and rebuilding the quaternion is a root mistake: compose the turn as
  a quaternion instead.

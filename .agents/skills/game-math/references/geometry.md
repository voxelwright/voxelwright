# Rays, boxes, grids and closest points

Read with [../reference.md](../reference.md) rules 7 to 9. Quotes are from sources in [../sources.md](../sources.md).
Float comparison in general is `simulation-numerics` rule 8; this file is about geometric predicates.

## Ray against box: the slab test

A ray `o + t·d` meets an axis-aligned box when the three intervals of `t` inside each pair of parallel planes
(slabs) overlap: per axis `t1 = (min − o) · inv_d`, `t2 = (max − o) · inv_d`, then `tmin = max` of the near ends
and `tmax = min` of the far ends; hit when `tmin ≤ tmax` and `tmax ≥ 0`.

- **Zero direction components.** Precompute `inv_d = 1 / d`. "If we can rely on the IEEE 754 floating-point
  properties, this also implicitly handles the edge case where a component of the direction is zero": inside the
  slab the two `t`s are infinities of opposite sign, outside they share a sign and force a miss (Barnes 2011).
- **Negative zero.** Testing `d.x >= 0` to pick the near plane fails for `−0.0`, "(−0 == 0 is true in IEEE
  floating point)", giving the empty interval `(+∞, −∞)`. Test the sign of `inv_d` instead, since `1/−0 = −∞`
  (Williams et al. 2005).
- **On the face.** "If the ray lies exactly on a slab … we'll have … 0 · ∞ = NaN" (Barnes 2015). With
  `min(x, y) = x < y ? x : y`, "when either argument is NaN, the second argument is returned". Barnes's fix keeps
  one argument non-NaN: `tmin = min(max(t1, tmin), max(t2, tmin))`, `tmax = max(min(t1, tmax), min(t2, tmax))`
  (Barnes 2022). Our two languages differ from that ternary and from each other: Rust's `f32::min` "Returns
  the minimum of the two numbers, ignoring NaN" (the other argument wins), while JavaScript's `Math.min(1, NaN)`
  and `Math.min(NaN, 1)` both return `NaN` (checked in Node 26). The same slab code ported between Rust and
  TypeScript therefore answers differently on a face. Test a ray that starts on a face with a zero component.
  Picking and shooting along walls and floors, which are cell faces, hit this case on purpose.
- **Transformed boxes.** To bound a box after a general transform, "transform all eight of its corner vertices
  and then compute a new bounding box" (PBRT).

## Walking a voxel grid (Amanatides and Woo)

From the paper (opened; the 3D loop quoted in the notes):

1. Start in the cell holding the origin; "if the ray origin is outside the grid, we find the point in which the
   ray enters the grid and take the adjacent voxel".
2. Per axis: `step` = sign of the direction (±1); `tMax` = the `t` at which the ray crosses the first cell
   boundary on that axis; `tDelta` = how far in `t` the ray moves to cross one whole cell on that axis.
3. Loop: step the axis with the smallest `tMax`, add its `tDelta`, check the new cell. The paper's loop compares
   with strict `<`, so on a tie one axis steps first and the other next time: the walk passes through an edge
   neighbour rather than jumping diagonally. Cost: "two floating point comparisons, one floating point addition,
   two integer comparisons and one integer addition per iteration".

What the paper leaves to the implementer, and where copies go wrong:

| Detail | Right | Wrong, and what it does |
|---|---|---|
| Start cell | `floor(o)` per axis | `as i32` / `\| 0` truncate toward zero: at `x = −0.5` the walk starts in cell 0, not −1 |
| `tMax` for a negative step | `(floor(o) − o) / d` (to the cell's low face) | using the high face: first step comes one cell late |
| Zero component | `tMax = tDelta = ∞` for that axis | dividing and getting NaN: comparisons with NaN are false, so the walk steps that axis forever or never |
| Ties | step one axis per iteration, or test both neighbours if a diagonal leak matters | stepping two axes at once: the walk jumps through a corner, so a shot passes between two touching wall cells |
| End | a maximum `t` and a maximum number of steps | only a `t` check: a NaN `t` never ends the loop |
| Origin far from 0 | work in a local origin (`simulation-numerics` rule 7) | `tMax` built from `f32` world positions near 664,000 cells loses the fraction within a cell |

We have at least seven hand-written walks (see SKILL ground truth). A change to one of them is a chance to check it
against this table and against a shared test: rays along each axis both ways, rays through an exact corner, a ray
starting on a face and at a negative coordinate, and a ray with a zero component.

## Closest points

- **Point to segment** `B + t·M`, `t ∈ [0, 1]`: `t0 = M · (P − B) / (M · M)`, clamped to `[0, 1]`; "defer the
  division as late as possible" (Eberly). A zero-length segment makes `M · M = 0`: handle it first.
- **Point to plane** `p · n = d` (unit `n`): `q' = q + (d − q · n) n` (3D Math Primer).
- **Point to triangle**: minimise the quadratic `Q(s, t)` over `s ≥ 0, t ≥ 0, s + t ≤ 1` (Eberly), which comes
  down to checking the interior and then each edge and vertex region.
- A box against cells is cheaper as integer math on cell indices; save these for things that are not
  axis-aligned (cars, ragdoll limbs, ropes).

## Tolerances

- Ericson: "The absolute tolerance test fails when x and y become large, and the relative tolerance test fails
  when they become small"; combine them as `|x − y| ≤ max(absTol, relTol · max(|x|, |y|))`.
- His robustness slides list three tools: "(Correct) use of tolerances; Sharing of calculations; Use of fat
  primitives." For us, *sharing calculations* means two neighbouring tests that must agree (is this point in cell
  A or cell B?) compute the boundary once; *fat primitives* means treating a cell face as a slab a little thicker
  than zero when a ray must not slip through the seam between two cells.
- Pick tolerances in cells: a contact slop, a pick radius, a "same point" distance. A bare `1e-6` near 664,000
  cells is far below one `f32` step there (`simulation-numerics` rule 7), so it means "exactly equal".

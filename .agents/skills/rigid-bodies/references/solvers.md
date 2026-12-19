# Solvers: impulses, position error, restitution, friction, mass ratios, joints

Numbers are from opened sources in [../sources.md](../sources.md) unless marked *(recall)*. Code is
`engine/core/src/bodies.rs` unless named. All outside numbers converted at 1 m = 10 cells.

## The family, in one table

| Method | Velocity | Position error | Strengths | Costs |
|---|---|---|---|---|
| Sequential impulses / PGS (Catto 2005) | Iterate constraint rows, clamp accumulated impulses | Baumgarte: feed `β·C` into the velocity target (Catto 2005 used β 0.1) | Simple, cheap, warm-startable | Adds energy on deep overlap; iterations grow with mass ratio |
| Split impulse / position pass (Jolt: `mNumPositionSteps = 2`, `mBaumgarte = 0.2`) | As above, no bias | Separate pass moves positions, no speed made | No pop-out energy | A second pass; still iteration-bound |
| Soft step, "TGS Soft" (Box2D v3) | Substeps, soft constraints by frequency and damping ratio, then a relax pass with no bias | Soft bias inside substeps, capped (`contactSpeed` 3 m/s) | Stable stacks and ratios at low cost | More passes; tuning in Hz |
| XPBD (Macklin et al. 2016; Müller et al. 2020) | Velocity from position change | Constraints solved on positions, compliance `α̃ = α/Δt²` | Stiffness independent of iteration count and step; substeps cheap | Restitution and friction need a velocity pass |
| AVBD (Giles, Diaz, Yuksel 2025) | Per-body block descent on positions, graph-coloured | Augmented Lagrangian: per-constraint stiffness ramps (`β = 10`), dual warm start (`γ = 0.99`), error stabilisation (`α = 0.95`) | Hard constraints, high mass and stiffness ratios, GPU-parallel | Newer; per-body 6×6 solves; tuning α, β, γ |

Catto's own judgment (Solver2D, 2024): "TGS refers to preferring sub-stepping over iteration", soft constraints
are "an evolution of Baumgarte Stabilization", and Box2D v3 ships `TGS Soft`, renamed "Soft Step". Müller et al.
(2020) find "the best choice in terms of accuracy of the simulation is to choose the maximum number of substeps
with one iteration each", which also "reduces the chances of missing collisions via tunneling".

## What runs in `Bodies::step`

Sequential impulses with accumulated clamping (`pushed ≥ 0`, the two `rubbed` together within `rubs · pushed`),
8 rounds (`ROUNDS`) over all touches in list order (`push_touch`), then up to 56 more (`PILE_ROUNDS`) over every
touch of a pile of vehicles that met (whatever touches one of them, and whatever touches that, with the world's
touches on each), until a round changes no meeting speed by 0.05 cells/s (`SETTLED`) or `PILE_WORK = 1024` pushes
have been made in the step (whole rounds: 17 touches get all 56, 290 get 3), effective masses (`weights`) and angular responses (`spins_a`, `spins_b`) computed once per
step ("nothing turns while the pushes are shared out"). Warm start from `solver::ManifoldCache` at 0.85 for
non-living pairs approaching slower than 40 cells/s. Position error is then removed by moving bodies (`ease`), not
by a velocity bias: closest to a one-pass split impulse, translation only.

`solver.rs` once also held `TgsContactSolver` (soft contacts at 30 Hz, ζ = 1, 4 iterations plus a relax pass,
restitution over 10 cells/s, push-out capped at 30 cells/s: Box2D's defaults converted), with tests and SIMD
kernels. `Bodies::step` never called it, and it was deleted in #335; it is in the history before that. If
contacts move to a soft step, every number in rule 7 and 8 of the skill changes.

## Position error

| | Slop | Rate | Cap | Turns? |
|---|---|---|---|---|
| Ours (`ease`) | 0.05 cells | 20 % of depth a step | 0.3 cells a step = 36 cells/s | No |
| Jolt | `mPenetrationSlop` 0.02 m = 0.2 cells | `mBaumgarte` 0.2 | `mMaxPenetrationDistance` 0.2 m = 2 cells a position iteration | Yes |
| Box2D v3 | — | `contactHertz` 30, `contactDampingRatio` 10 | `contactSpeed` 3 m/s = 30 cells/s | Yes |
| PhysX | contact and rest offsets (`contactOffset` 0.02 m) | — | `setMaxDepenetrationVelocity`, "to a reasonable value" | Yes |

Translation-only correction pushes a body out along the touch normal at its centre of mass. A long beam pinned
at one end into a wall is moved whole; the rotation that would free the corner never comes from the ease, only
from impulses. On stacks of tall pieces that reads as slow sinking or creeping.

Catto's rule for soft constraint stiffness: "we should keep the Hertz at 30Hz or below for a 60Hz time step", so
under half the step rate; at our 120 Hz, under 60 Hz. `joints.rs` uses `Softness::RIGID` at 50 Hz, `CABLE` 40 Hz,
`MOTOR` 8 Hz, all ζ = 1. Its `coeffs` match Box2D's `b2MakeSoft` for `hz > 0` (`ω = 2π·hz`, `a1 = 2ζ + hω`,
`a2 = hω·a1`, `a3 = 1/(1+a2)`, bias rate `ω/a1`, mass scale `a2·a3`, impulse scale `a3`). For `hz = 0` they
differ on purpose: Box2D returns zeros (no spring), ours returns a rigid row with no bias.

## Restitution

- Box2D: `restitutionThreshold` 1 m/s (10 cells/s); restitution runs as its own stage after relax, armed only
  when `relativeVelocity < -threshold` and the contact pushed, with `relativeVelocity` stored before the solve.
- Jolt: `mMinVelocityForRestitution` 1 m/s (10 cells/s).
- Müller 2020: target `−e·v̄n` from the velocity before the position solve; `e = 0` when `|vn| ≤ 2|g|h`, which at
  our `G` and `STEP` is 1.6 cells/s.
- Ours: `rebounds` holds each touch's target through all rounds, set once from `closing` before warm starting:
  `−closing · 0.1` for vehicles over 50 cells/s, `−closing · 0.12` over 40 where neither body lives, and nothing
  for a touch of anything else that lives. Until #335 the
  second was computed from the current round's `closing`. Worked by hand for one contact closing at −100 cells/s:
  round 0 set the impulse to `112/w`, leaving +12 cells/s; round 1 saw +12, the gate was off, and the impulse fell
  to `100/w`, leaving 0. Debris never bounced. `Body::knock` is read after the rounds, as each face's push over how
  many places carry it (`Body::carried`, by the span of the touches that pushed): shared among the touches kept, up to sixteen of them, a block that
  landed flat never broke.

## Friction

Coulomb's limit is a cone, `|λt| ≤ μ·λn`; clamping each of two tangents separately is a pyramid *(recall)*.
`Bodies::step` builds the tangents from `cross(n, up)` (or `x` for near-vertical normals), so on flat ground they
are world-aligned, and a pyramid's corners make diagonal slides hold up to √2 times more than axis-aligned ones
*(recall)*: ours did until #335. `push_touch` now uses the cone clamp (it scales both tangents down together when
their length exceeds `μ·λn`), which costs one square root per touch per round. PhysX: "TGS applies friction throughout all position and all velocity iterations, while PGS by default applies
friction throughout the last 3 position iterations and all velocity iterations". Jolt needs at least 2 velocity steps "in order
for friction to work (friction is applied using the non-penetration impulse from the previous iteration)".

## Mass ratios and iterations

Catto 2014: "the number of iterations needed is 3 times the mass ratio plus 2" for 95 % convergence. Catto 2005:
with "a mass ratio of 1%", without contact caching "the top box sinks into" the light one. Our 8 rounds cover
about 2:1 at that bar; warm starting carries resting loads further. Pairings and their ratios, with masses from
`weighs`:

- A car against a brick lump of 50 cells (95 kg). A car weighs what its cells weigh (`Body::new`), 7.8 kg a steel
  cell: the pileup test's SUV (`shell` of 48×16×22, floor rows and side windows removed) is about 2 600 steel
  cells, some 20 t, so over 200:1. A real SUV is about 2 t *(recall)*.
- A person (`figure`) against a car: tens to one; legs handle people's grip, at friction 0.03.
- Two lumps: never paired (`lump` and `SMALL`), which is what keeps rubble cheap and stable.

The AVBD paper notes that VBD, being a primal method, "can also easily handle high mass ratios", and that AVBD
improves convergence "in the presence of high stiffness ratios"; the page rubble does not use its ramp or
colouring, so it inherits neither. Before pairing a new class of light bodies with heavy ones, measure: drop the heavy one on the light
one and read penetration after 2 s.

## Joints next to contacts

Per step: contacts (8 rounds), break test, `joints.solve_velocities` (default 6 iterations, warm start 0.85),
integrate, `evaluate_plastic_yield`, `joints.solve_positions` (2 iterations, slop 0.008 cells, at most 2 cells and
0.5 rad a pass). The two systems never see each other's rows: a joint's velocity pass can undo a contact impulse,
and its position pass can move a body into the world after contacts were found. Box2D and Jolt solve joints and
contacts in the same iterations *(recall)*. If jointed bodies jitter on the ground, that order is the first
suspect.

Ragdolls (`ragdoll.rs`) are a third solver, stepped by frame time in chunks of at most 1/30 s with 2 to 8
substeps (at least 240 Hz). They meet the world through `ground.solid` and each other through
`collide_ragdolls`, not through `Bodies::step`. A car is solid to them cell by cell, and it moves by whole steps:
its contacts carry its surface's velocity (`WorldContact::put_out`), and the way out of it is the way it goes
(`out_of_car`), not the nearest face (#1405). Position correction that becomes velocity is the trap here: XPBD derives
a bone's velocity from how far it was put, so a deep contact resolved in one substep is a launch. The velocity pass
therefore takes back what the correction alone gave (`WorldContact::left`), and a bone squeezed between a car and the
world gives way into the car (`settle_contacts`): pressed into the road, it was kicked up as it came out from under.
A car's step may leave its nose in a wall. A cell that is both is the world's, and the car's side of a wall counts as a
way out of it, or somebody held there comes out on the wall's far side.
Judge a change over a spread of cars, places and grades with
`cargo test run_down_by_the_fleet -- --ignored --nocapture` (1,080 starts): one case tells nothing, the outcome turns on
a tenth of a cell.

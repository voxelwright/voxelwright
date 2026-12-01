# Chassis, suspension and powertrain

Numbers are from opened sources listed in [../sources.md](../sources.md) unless marked *(recall)*.

## Weight transfer

Steady state, rigid body, CG height h, wheelbase L, track t:

- Along (braking, accelerating): `ΔFz = m·a·h / L` from rear to front when braking (Beckman part 1; Michelin).
  Beckman's example: 3200 lb car, CG 20 in, wheelbase 100 in, 1 g braking moves 640 lb to the front.
- Across (cornering): `ΔFz = m·a·h / t` to the outside wheels (Michelin). Michelin's example: 1400 daN car,
  h 0.5 m, 1 g: about 233 daN per outer wheel at a 1.5 m track (their printed 250 daN fits a 1.4 m track).
- Transfer depends only on CG height, wheelbase or track, and acceleration. Springs and anti-roll bars decide how
  it divides between front and rear axles, and so the balance *(recall)*.
- Beckman, part 7: with the circle of traction, the most a tyre can take is μ·g whatever the car's mass.

In a sprung simulation transfer emerges when tyre forces act above the ground, through the springs. Do not add
it a second time as torque.

## Springs and dampers

- Natural frequency `f = (1/2π)·√(k/m)`; static sag `x = m·g/k`, so `f = (1/2π)·√(g/x)` *(recall)*. Road cars
  run roughly 1 to 1.5 Hz, sports cars higher *(recall)*.
- Damping as a fraction of critical: `c = 2·ζ·√(k·m)`; ζ around 0.2 to 0.4 for comfort and up to about 0.7 for
  control *(recall)*.
- Explicit integration needs the spring period well above the step: PhysX asks `period / timestep > 5`. At
  `STEP = 1/120` s that means a period above 42 ms, a frequency under 24 Hz, which ride springs meet easily;
  bump stops and stiff tyre springs may not.
- Bump stop: a much stiffer spring at the end of travel, often progressive. Its contact must be damped or it
  bounces the car *(recall)*.
- A ray suspension should follow the road under the wheel as a wheel does: a rigid ray that snaps up each 10 cm
  step of a voxel road kicks the car. Filtering the road height under each wheel is the voxel-specific fix.

## Anti-roll bars

A bar couples left and right on one axle: it adds roll stiffness without stiffening the ride. More front roll
stiffness moves load transfer to the front and pushes the car toward understeer; more rear toward oversteer.
This only works if grip is load-sensitive (see tyres.md) *(recall)*.

## Powertrain

- Engine torque is a curve over rpm, not a constant; power is torque × angular speed *(recall)*.
- Gears multiply torque and divide wheel speed; a launch in first gear is torque-limited by the tyres, and top
  speed is where drive force meets drag and rolling resistance *(recall)*.
- Differentials: an open differential gives both wheels equal torque, so the wheel with less grip caps the
  pair (one wheel spins on ice). A limited-slip differential shifts torque to the gripping wheel *(recall)*.
  Jolt solves engine, clutch and differential together and sets wheel angular velocities from them.
- Brakes are torques; brake bias splits them front to rear. With load moving forward under braking, too much
  rear bias locks the rear first and the car spins *(recall)*.

## Resistance

| Quantity | Typical | Source |
|---|---|---|
| Aerodynamic drag | `0.5·ρ·A·cd·v²` | Chalmers eq. 3.3 |
| cd, passenger car | 0.31 | Chalmers |
| Frontal area | 2 m² (Volvo XC90 2.78, S60 2.27) | Chalmers |
| Rolling resistance coefficient | 0.01 N/N | Chalmers |
| Air density | about 1.2 kg/m³ *(recall; Chalmers's table printed "1")* | — |

At 100 km/h drag on a 2 m², cd 0.31 car is about 0.5 × 1.2 × 2 × 0.31 × 27.8² ≈ 290 N; rolling resistance on a
1500 kg car is about 150 N. Drag grows with v², so it sets top speed.

## Benchmarks to test against

| Test | Value | Source |
|---|---|---|
| 100 to 0 km/h, dry, best of 16 summer tyres | 35 m | ADAC 2024 via Continental (opened) |
| Implied mean deceleration | about 11.0 m/s² (1.12 g) | derived |
| Worst of the same 16 | 40.9 m, about 9.4 m/s² | tyrereviews (snippet only; do not use as a constant) |

Convert to cells (× 10) before comparing with the engine.

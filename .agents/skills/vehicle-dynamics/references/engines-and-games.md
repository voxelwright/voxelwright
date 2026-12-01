# What engines and games actually do

All from opened sources in [../sources.md](../sources.md) except where marked. Use these as precedent for a
choice, not as proof that a choice is right for us.

## Bullet: `btRaycastVehicle` (rung 1)

- Lateral: `resolveSingleBilateral` computes the impulse that cancels sideways velocity, times
  `sideFrictionStiffness2` (1.0). No slip curve.
- Forward: engine force × dt, or rolling friction clamped by the brake value.
- Friction limit: `maximp = suspensionForce · timeStep · frictionSlip`. If `(0.5·fwd)² + side² > maximp²`, both
  impulses scale down. The forward part is half-weighted, and only wheels with a nonzero side impulse are checked.

## Jolt: `WheeledVehicleController` (rung 2)

- Wheels have angular velocity; brakes go through `ApplyTorque` (`ω += torque·dt / inertia`, default inertia
  0.9 kg·m², angular damping 0.2). Engine, clutch and differential are solved together.
- Friction from piecewise-linear curves: along against slip ratio, across against slip angle in degrees (defaults
  in tyres.md). Slip denominator clamped to at least 1e-3.
- Default `TireMaxImpulseCallback`: each axis capped separately at friction × suspension impulse. No friction
  circle. Longitudinal constraint first, then lateral.
- "Combined friction" in Jolt means tyre × ground (geometric mean), not along × across.

## PhysX 5 vehicles (rung 2)

- Slip with floors on the denominator (0.1 / 4.0 / 1.0 m/s, see tyres.md); defaults tuned for 60 Hz.
- Sticky tyre: below 0.2 m/s for 1.0 s on an axis, tyre force becomes a velocity constraint
  (`PxVehiclePhysXConstraintComponent`); damping 1.0 along, 0.1 across.
- Wheel spin blends to rolling speed below 5 m/s forward (`thresholdForwardSpeedForWheelAngleIntegration`).
- Suspension: spring period over timestep above 5. Substeps via `beginSubstepGroup`.

## Edy's Vehicle Physics Pro (rung 2 to 3)

- Friction against slip velocity in m/s; curve points adherent 0.95, peak 1.1 at 1.5 m/s, limit 0.8 at 6 m/s.
  Models: flat, linear, smooth, parametric, Pacejka.
- Internal substeps: 8 recommended, 20 maximum, "1000 Hz (20 x 50hz)". At least 2 substeps, 2 per driven axle on
  multi-axle vehicles.
- Driving aids: traction control limits throttle (street keeps adherent slip, sport allows peak slip); steering
  limit narrows steering with speed and relaxes toward counter-steer in a slide; steering help steers toward
  counter-steer, help ratio 0.8 to 0.9 for keyboard and touch, 0.4 to 0.6 for wheels; "prefer drifting" keeps
  sideways velocity.

## BeamNG (rung 4)

- Vehicles are node-beam soft bodies: nodes carry mass, beams are massless springs with spring and damp values
  and a `beamDeform` force for permanent deformation. No twisting forces through beams.
- 2000 Hz physics (0.5 ms steps), computed in batches per frame; below 20 FPS the simulation goes slow-motion.

## Rates in sims

| Title | Physics rate | Source |
|---|---|---|
| BeamNG | 2000 Hz | BeamNG docs |
| Edy's VPP | up to 1000 Hz internal | vehiclephysics.com |
| iRacing | 360 Hz, the whole multibody | iRacing blog 2018 |
| Live for Speed | 100 Hz public, 1000 Hz in testing | lfs.net |
| Assetto Corsa / ACC | 333 / 400 Hz | snippet only, unverified |
| Voxelwright | 120 Hz (`STEP`), up to 3 steps per call | `engine/core/src/bodies.rs` |

## Assists in shipped games

- Forza Motorsport: normal steering "dampens certain physical effects"; simulation steering removes damping and
  steering-speed help. Stability control: "the onset of oversteer triggers the stability management system to
  apply braking force to individual wheels". Traction control cuts drive power.
- Forza Motorsport 7: steering modes from Super Easy (steers by itself) to Simulation.
- Unreal Chaos Vehicles has arcade controls (`FArcadeControlConfig`, torque, target-rotation and stabilize
  configs) *(snippet only)*.
- Rocket League: 120 Hz ticks and tuned non-physical forces are widely repeated but no primary source was opened
  (the GDC 2018 talk page has only a blurb). Do not cite it as fact.

Pattern: shipped assists act through steering, per-wheel brakes or throttle, the same channels a driver uses.

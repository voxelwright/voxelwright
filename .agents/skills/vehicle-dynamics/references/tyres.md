# Tyres

Numbers are from opened sources listed in [../sources.md](../sources.md) unless marked *(recall)*.

## Slip, three ways

- **Slip ratio** (along): `(ω·r − v_long) / |v_long|`. Positive when driving, negative when braking, −1 locked.
  Used by Jolt, PhysX and Marco Monster's article. Divides by forward speed.
- **Slip angle** (across): the angle between where the wheel points and where its contact patch moves,
  `atan(v_lat / |v_long|)`. PhysX computes `atan(latSpeed / (|lngSpeed| + minLatSlipDenominator))`; Jolt uses
  `acos(|v_long| / |v|)` in degrees and returns 0 below 1e-3 m/s.
- **Slip velocity** (both): the patch's speed relative to the road in m/s, a 2D vector. Edy's Vehicle Physics
  plots friction against it. No division by speed, so no low-speed singularity, and the 2D vector gives combined
  slip for free.

## The curve

Force per unit load rises roughly linearly from zero slip, peaks, then falls toward sliding friction.

| Quantity | Value | Source |
|---|---|---|
| Peak slip ratio, car tyre | 5 to 15 % (racing tyres 2 to 3 %); falls as speed rises | Michelin |
| Peak slip ratio, measured on roads | about 7 to 20 % | VTI 911A |
| Peak slip angle | 4 to 7° cars, 6 to 10° trucks | Michelin |
| Peak over sliding μ, dry asphalt | about 1.07 to 1.2 | Wong via hpwizard |
| Peak over sliding μ, snow / ice | about 1.33 / 1.43 | Wong via hpwizard |
| Locked wheel drops from peak to locked μ | in about 0.2 s | Michelin |
| Jolt default curves | along (0, 0), (0.06, 1.2), (0.2, 1.0); across (0°, 0), (3°, 1.2), (20°, 1.0) | Jolt source |
| Edy's VPP defaults | adherent 0.95, peak 1.1 at 1.5 m/s slip, limit 0.8 at 6 m/s | vehiclephysics.com |

Marco Monster's article puts the lateral peak near 3° and the longitudinal peak near 6 %: both are lower than
Michelin's ranges and suit a responsive game car. A TRB snippet (not opened) claims peak is 50 to 100 % above
sliding; Wong's table says 7 to 20 % on dry asphalt. Do not use the TRB figure.

Pacejka's Magic Formula (`D·sin(C·atan(B·x − E·(B·x − atan(B·x))))`) and the brush model are the standard
analytic curves *(recall)*. A piecewise-linear curve like Jolt's is easier to tune and cheaper in wasm.

## Combined slip

Total horizontal force is bounded by about `μ·Fz`: `(Fx/Fz)² + (Fy/Fz)² ≤ μ²` (Chalmers compendium, eq. 2.43).
Tyres are not isotropic, so the limit is an ellipse. Michelin: drive or brake torque cuts lateral grip much more
than a slip angle cuts longitudinal grip; past 15 % slip lateral force falls sharply; ABS cycling at 10 to 20 %
slip keeps about 50 % of lateral force.

How engines handle it:

- Jolt (default `TireMaxImpulseCallback`): each axis clamped separately to friction × suspension impulse. No
  circle. Longitudinal is solved first, then lateral.
- Bullet `btRaycastVehicle`: side impulse from a rigid constraint, forward impulse from engine force; if
  `(0.5·fwd)² + side² > max²`, both are scaled down. The forward part is half-weighted.
- Edy's VPP: slip velocity is a 2D vector, so one curve gives combined slip; "forward slip reduces the tire's
  sideways grip".

## Load sensitivity

Grip per unit load falls as load rises. Michelin's lateral coefficient τ: about 0.74 at 100 daN, 0.68 at
350 daN, 0.62 at 600 daN (read from its graph); Michelin says the longitudinal μ barely depends on load.
Milliken's race-tyre data (via Wikipedia) shows peak Fy/Fz 1.10, 1.08, 0.97 at 900, 1350, 1800 lbf, about −12 %
for double the load, and says longitudinal behaves similarly. The two sources disagree on the longitudinal part.
Consequence for a game: total axle grip drops when load moves across the axle, so roll stiffness front vs rear
moves the car toward understeer or oversteer.

## Relaxation

Force builds over a distance of travel, not instantly: a first-order lag with time constant
`relaxation length / (r·ω)`. Chalmers: about 25 to 50 % of the tyre's circumference (0.47 to 0.94 m at
r = 0.30 m). Pacejka (via Wikipedia): of the order of the wheel radius. The time constant grows as speed falls,
so a relaxed tyre is well-behaved at speed and needs care at low speed. Rung 3 only.

## The low-speed problem

Slip ratio and slip angle divide by forward speed. Near standstill a slip-based tyre oscillates between pushing
forward and back, creeps on slopes, or blows up. PhysX's comment: "the tire model has a tendency towards
instability and oscillation at low speed". What shipped code does:

- **Floors on the denominator** (PhysX `PxVehicleTireSlipParams`): `minActiveLongSlipDenominator` 0.1 m/s when
  drive or brake torque acts, `minPassiveLongSlipDenominator` 4.0 m/s when none does, `minLatSlipDenominator`
  1.0 m/s. Defaults are tuned for 60 Hz; larger steps need larger floors. The source accepts "a potential
  temporary oscillation" as "the least worst compromise".
- **Sticky tyre** (PhysX): after both speeds stay below 0.2 m/s for 1.0 s, tyre forces are replaced by velocity
  constraints that hold the car.
- **Slip velocity** (Edy's VPP): no ratio, no division; adherent friction fades out below `maxAdherentSpeed`.
- **Kinematic turning** at parking speed (Marco Monster): `R = L / sin δ`, yaw rate `v / R`; Monster also clamps
  engine rpm to at least 1000 to start moving.
- **Substeps** at low speed with the sticky thresholds off (PhysX's alternative).

## Sketch of a rung-2 wheel (untested; recall plus the sources above)

Per wheel, per step, all wheels read the same body state, then apply together, then iterate:

1. Suspension: spring and damper give `Fz ≥ 0` from compression and its rate.
2. Contact velocity at the patch, split into along `v_x` and across `v_y` the wheel's heading.
3. Wheel spin: `ω += (T_drive − T_brake·sign(ω) − Fx_prev·r) / I_wheel · dt`. Brake torque must not reverse ω
   in one step: clamp so it can stop the wheel, not spin it backwards.
4. Slip velocity `s = (ω·r − v_x, −v_y)`.
5. `μ(|s|)` from a piecewise-linear curve scaled by surface and load sensitivity; force `F = −μ·Fz · s/|s|`,
   capped so it cannot reverse `s` within the step (this is what keeps low speed stable).
6. Apply `F·dt` at the contact point (or at roll-centre height, a tuning choice), and `−Fx·r` back onto the wheel.

Step 5's cap is the important trick: at low speed the force needed to zero the slip in one step is small, so the
tyre behaves like rung 1's constraint, and at speed it follows the curve.

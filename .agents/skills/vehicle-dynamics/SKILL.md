---
name: vehicle-dynamics
description: "Tyre slip, friction circle, load transfer, suspension, drivetrain, brakes, and wet/dry grip. Load before tuning engine/core/src/bodies/living/."
---

# Vehicle dynamics

Discipline skill for tyre, suspension, drivetrain, brake, and handling mechanics in `engine/core/src/bodies/living/`. Related skills own Wasm hot loops (`rust-wasm-core`), rigid bodies & crashes (`rigid-bodies`), driving audio (`game-sound`), and touch/pad controls (`game-hud`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/tyres.md](references/tyres.md): slip curves, combined slip, load sensitivity, relaxation, low-speed guard.
- [references/surfaces.md](references/surfaces.md): dry/wet friction, water depth/speed, hydroplaning.
- [references/chassis.md](references/chassis.md): weight transfer, springs/dampers, anti-roll, drivetrain, differentials, brakes, drag.
- [references/engines-and-games.md](references/engines-and-games.md): reference physics-engine vehicle architectures and assists.

Non-negotiables: unit consistency (cells, seconds, kilograms), momentum conservation through contacts, and fixed `1/120 s` stepping.

## Ground truth

- **Units (`engine/core/src/bodies/mod.rs`):** `1 cell = 10 cm`, `G = 98.0 cells/s²`, `STEP = 1/120 s` (`STEPS = 3` when > `MANY` awake, `FEW_STEPS = 5` with vehicles or > 2 awake, `8` otherwise). `1 m/s` = `10 cells/s`; `100 km/h` = `278 cells/s`; `1 g` = `98 cells/s²`; `35 m` dry stop from `100 km/h` = `350 cells` (`~110 cells/s²`, ADAC 2024).
- **Module layout (`engine/core/src/bodies/living/`):** `Live::step` (`mod.rs`) dispatches by typed `Archetype` (`Vehicle(Box<VehicleState>)`, `Walker`, `Flyer`, `WallClinger`) to `vehicle.rs`, `walker.rs`, and `flyer.rs` — car changes never touch walkers or flyers. `surface.rs` reads live ground via `Ground::live_kind_no_alloc` with per-foot `(cell, edit_gen)` caching (`material_base_grip`, `surface_slide_ratio`, `wet_surface_factor`, `Asphalt`/`Curb`/`Offroad`/`Water`), applying speed-dependent rain/hydroplaning from core `Bodies::rain_intensity` (`bodies_set_env`, reconciled via `max` with per-vehicle `drive_aux` wetness). Host FFI (`engine/page/mover.ts`): `living_motor` (including explicit `0..1` `sport`/`heavy` traits, never inferred from `top`/`wheelbase`), `living_mass` (curb weight + front axle balance, sizing each axle's springs to its load), `living_drive` (clears `boost_ask`), and `living_drive_aux` (omitted `NaN` wetness/`HOLD`/sleep/`living_place` reset wetness to follow core rain).
- **Current fidelity (Rung 2 — wheel-spin dynamics):**
  - Each wheel (`WheelDyn` in `living/vehicle/state.rs`) integrates angular velocity `omega`, rolling radius, and reflected drivetrain inertia semi-implicitly with the chassis (`m_coupled`), feeding slip ratio and slip angle into a combined-slip Brush/Pacejka envelope (`brush_tyre_envelope`, `PEAK_SLIP_RATIO = 0.10`, `PEAK_SLIP_ANGLE = 0.115 rad`) with concave load sensitivity (`load_sensitivity`), combined-slip friction ellipse projection inside the `GRIPS` Jacobi loop, open/LSD split-μ torque biasing, closed-loop ABS, and closed-loop TC (bypassed on burnout/launch).
  - `suspension::road_plane` fits `(road_grade, road_cross)` across grounded attached feet (holding previous plane on diagonal 2-wheel contacts) and applies 3D inclined-plane gravity proportional to spring support.
  - Continuous longitudinal model (zero `go == 0.0` discontinuity): drive torque meets `ROLL_RESIST = 0.01` and quadratic `AERO_DRAG = 2.5e-5` at `top`; closed-throttle overrun (`ENGINE_BRAKE = 30.0 cells/s²`, scaled by `1 - u_same` with `DEMAND_THROTTLE = 0.05`); standstill/hill hold (`HOLD_SPEED = 6.0`, `HOLD_RELEASE = 0.004`). Stack scratch buffers (`MAX_FEET = 16`, zero per-step heap allocs).
  - Load transfer (squat, dive, roll) emerges purely from physical suspension force heights and left/right anti-roll bars — zero scripted `b.spin` lean. Assists (counter-steer rack, yaw settle, airborne tumble damp) act through bounded inertia-tensor impulses gated on driven (`told`) cars outside post-impact cooldown (`b.apart`, `b.touched`, `impact_cool`). Handbrake slides (`VehicleState::slides`) lower rear grip only while holding steering into the slide, fade on straighten/lift/opposite-lock/impact, and trigger front-wheel catch past `9°` rear slip.
  - Nitrous splits +40% thrust into +22% wheel torque + 18% chassis jet thrust so tyres stay within `μ·N`.
  - Ride height & wheel damage: `page/wheel-spec.ts` `footStart` sets ray origin from tyre radius so hubs rest at tyre radius (changing wheel size changes ride height and visual spin, never gearing/top speed). Sheared wheels drop suspension/drive shares and hide via `LIVE` mask; Solo Repair restores crash-detached wheels unless mounts were carved away.
  - Telemetry & verification: `WHEELS` (`WheelDyn::told` -> `page/living/tyres.ts`) drives feedback (`node kits/test/drive-feedback.mjs`). Verify handling changes with `node engine/test/fleet-handling.mjs` and `node engine/test/drive-lab.mjs --table` / `--ab` / `--sweep`.

## Fidelity ladder

| Rung | Model | Buys | Costs |
|---|---|---|---|
| 0 | Kinematic velocity from input | Total control | No real contact/crash feel |
| 1 | Ray suspension + velocity-constraint tyres (no wheel spin) | Cheap, stable at 0 speed | Binary grip; drift/ABS/TC require special cases |
| 2 | Slip curves + combined-slip ellipse + wheel `omega` + load sensitivity *(ours)* | Emergent understeer/oversteer, power slides, ABS/TC, wet grip | Low-speed guard, per-car balance tuning |
| 3 | Rung 2 + tyre relaxation, camber, temperature, multibody, aero | High-rate sim transients | 300–1000 Hz CPU per car |
| 4 | Soft-body node-beam chassis (2000 Hz) | Unified damage & handling | Beyond browser fleet budget |

Moving up a rung is an issue decision, not a review defect. Name the rung before judging a line.

## Rules

1. **One grip budget per tyre.** Share `μ·Fz` across longitudinal and lateral impulse via the combined-slip friction ellipse (`(J_long / long_cap)² + (J_lat / lat_cap)² <= 1`) rather than independent full-μ clamps or stacked situational grip hacks.
2. **Force comes from slip.** Tyre force rises with slip to a peak (`5–15%` ratio, `4–7°` angle) and falls smoothly to a lower sliding value so breakaway and drift recovery feel progressive.
3. **Guard the low-speed singularity.** Never divide slip by unguarded `v_forward` (`atan2` / `x / v_forward` without a floor or low-speed clamp causes standstill jitter and slope creep).
4. **Load transfer has one owner.** Let sprung wheels + force application heights + anti-roll bars transfer weight; never stack scripted acceleration-based pitch/roll torques onto live springs. Match each axle's spring, damper, and max force to its front/rear mass share (`living_mass`).
5. **Load-sensitive grip.** Grip per unit load falls as vertical load rises (concave `load_sensitivity`), letting weight distribution and roll stiffness genuinely tune understeer/oversteer balance.
6. **Drive and brakes act as torques on spinning wheels.** Integrate wheel `omega` so wheelspin, lock-up, ABS, and TC emerge from one physical state rather than faked separate logic.
7. **Assists act through inputs or bounded physical impulses, never direct velocity/spin overwrites.** Never lerp `vel` or `spin` directly (which breaks crash momentum and networking); gate assists on active driver input outside post-impact cooldown.
8. **Keep suspension periods well above `STEP`.** Check `2π·√(m/k) / STEP > 5` and tie damping to critical `ζ·2√(k·m)` so explicit springs never buzz or explode at 120 Hz.
9. **Wet grip depends on water depth and speed, not a flat flag.** Combine surface class, rain/puddle depth, and speed-dependent hydroplaning (`~94 km/h` onset at `220 kPa`) rather than one static multiplier.
10. **Pin handling to automated measurements.** Guard stopping distance, 0–100, top speed, slalom, wet grip, and 1 s handbrake catch via `drive-lab.mjs` and `fleet-handling.mjs`, plus live driving sign-off.
11. **Damage alters parameters, not separate scripted handling.** Lost/bent wheels or damaged mounts act through the wheel loop, never ad-hoc outside shakes.
12. **Top speed comes from opposing drag.** Always balance drive torque with rolling resistance and aerodynamic drag so boost, hills, and blasts naturally decay back to terminal speed.
13. **Inputs are continuous and side channels expire.** Never branch on exact `go == 0.0`; ensure boosts, wetness, and overrides reset cleanly on release, sleep, or driver exit.
14. **Wheel solve order must be symmetric.** Gather all wheel impulses from the same body state and iterate coupled limits together (`GRIPS` Jacobi loop) so wheel iteration order never pulls a car sideways.

## Review rubric

Read the entire vehicle step before judging a line:
1. State the rung and verify units (`cells`, `cells/s`, `cells/s²`, `kg`) on every constant.
2. Rules 1–7: audit combined-slip clamping, slip floors, single-owner load transfer/balance, wheel-torque integration, and flag any direct `vel`/`spin`/`rot` write outside impulses.
3. Rules 8, 14: verify spring period vs `STEP = 1/120 s` and order-independent wheel solving.
4. Rules 9–13: verify speed-dependent wetness, terminal drag balance, continuous inputs/side-channel expiry, and `drive-lab.mjs` coverage.
5. Confirm car changes leave `walker.rs`/`flyer.rs` untouched and defer Wasm alloc/`libm` checks to `rust-wasm-core`.

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence.

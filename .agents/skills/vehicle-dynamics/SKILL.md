---
name: vehicle-dynamics
description: How a car makes and loses grip (tyre slip, the friction circle, load transfer, suspension, drivetrain, brakes, road surfaces wet and dry) and how shipped engines simplify it, with the pitfalls that turn into chains of handling bugs and a review rubric. Load before writing, tuning or reviewing anything that drives on wheels in engine/core/src/bodies/living/, its motor numbers, surfaces and weather, driving assists, or car damage that changes handling.
---

# Vehicle dynamics

Version 6, 2026-12-05 (#584): a hero's ride height comes from its tyre size (Wheel size and ride height). Version 5, 2026-12-02 (#307): closes the remaining four #307 handling boxes — true combined-slip friction ellipse (`project_friction_ellipse` inside the `GRIPS` Jacobi loop), collision-safe bounded-impulse assists gated on `told` and post-impact cooldown (no un-driven yaw settle or airborne damp), physical load-transfer anti-pitch/roll-center force heights plus spring-coupled left/right anti-roll bars (zero scripted `b.spin` lean), and explicit `sport`/`heavy` traits on `Live` / `Motor` (`living_motor` optional trailing `[sport, heavy]` + `living_traits`) decoupled from `top` and `wheelbase`. Earlier: single-owner core `rain_intensity` wetness across all vehicles (`drive()` clears `boost_ask`), uncapped 3D road-plane hill gravity, live per-wheel `Ground` surface grip sampling with split-mu and hydroplaning, and continuous longitudinal model in `Live::inner`. Rules 12 and 13 and the rule 4 variant came from the pilot review (#304). A discipline skill: it holds the physics and the engineering judgment, not one
library's API. For Jolt's vehicle classes see `jolt-physics`; for wasm hot loops see `rust-wasm-core`; for how a
drive sounds see `game-sound`; for touch and pad driving controls see `game-hud`.

Every number below comes from a page that was opened and is listed in [sources.md](sources.md). Lines marked
*(recall)* are textbook knowledge that was not re-read for this version: use them as direction, never as constants.
Depth lives in `references/`, read only the file the task needs:

- [references/tyres.md](references/tyres.md): slip, force curves, combined slip, load sensitivity, relaxation, the
  low-speed problem, and a sketch of a slip-based wheel.
- [references/surfaces.md](references/surfaces.md): friction by surface, water depth and speed, hydroplaning, cold.
- [references/chassis.md](references/chassis.md): weight transfer, springs and dampers, anti-roll, drivetrain,
  differentials, brakes, drag and rolling resistance.
- [references/engines-and-games.md](references/engines-and-games.md): what Jolt, PhysX, Bullet, Edy's Vehicle
  Physics, BeamNG and shipped games actually do, including their assists.

## Not a rulebook

Real tyres are the reference, not the goal. Voxelwright's cars are arcade cars on a 10 cm grid in a browser, and
the handling target is the owner's call. Each rule says what it costs to break it, so a break is a choice made
with eyes open. When our constraints make a rule wrong for us, say so in a review and propose changing this file.
What does not bend: units, conservation of momentum through contacts, and a fixed step.

## Our ground truth

- **Units.** A cell is 10 cm. Positions and lengths are cells, speeds cells/s, accelerations cells/s².
  `G = 98.0` cells/s² and the solver step is `STEP = 1/120` s, both in `engine/core/src/bodies/mod.rs`. A call to
  `advance` takes at most `STEPS = 3` steps with more than `MANY` bodies awake and `FEW_STEPS = 5` for vehicles or more than two awake bodies (`8` for up to two non-vehicle bodies);
  time beyond that is dropped and things move slower. Convert every real-world number:

  | Real | Ours |
  |---|---|
  | 1 m | 10 cells |
  | 1 m/s (3.6 km/h) | 10 cells/s |
  | 100 km/h | 278 cells/s |
  | 1 g (9.8 m/s²) | 98 cells/s² |
  | 35 m stop from 100 km/h (best of 16 tyres, ADAC 2024) | 350 cells, mean 110 cells/s² |

- **Where it lives.** `Live::step` in `engine/core/src/bodies/living/mod.rs` dispatches by explicit typed `Archetype`
  (`Vehicle(Box<VehicleState>)`, `Walker(WalkerState)`, `Flyer(FlyerState)`, `WallClinger(WallClingerState)`, #1497)
  to `living/vehicle.rs`, `living/walker.rs`, and `living/flyer.rs`, with shared road/material sampling in
  `living/surface.rs`. A change for cars cannot touch walkers or flyers. Each grounded foot's suspension ray (`ray_hit`) returns
  its hit cell; `surface_kind_at` reads the live `Ground` material via `Ground::live_kind_no_alloc` with per-foot
  `(cell, edit_gen)` caching (honoring edits without allocating 512 KB `Ground::kept` sectors and keeping unedited
  procedural town 1-cell street risers on `city::top`), `material_base_grip` / `surface_class` map it to a dry factor
  and surface class (`Asphalt`, `Curb`, `Offroad`, `Water`), and `wet_surface_factor`
  applies speed-dependent rain/hydroplaning grip loss from core `Bodies::rain_intensity` (`bodies_set_env`, the
  single owner of rain for player, resident, and traffic vehicles, reconciled via `max` with any explicit
  per-vehicle `drive_aux` wetness override) to both live ground and explicit `surface_grip` overrides. The page
  sends motor numbers with `living_motor`, optional curb mass / ballast specs with `living_mass` (its `front` is the
  share of the weight on the front axle, and each axle's springs are made for what it carries, #2017), controls with
  `living_drive` (which clears `boost_ask`), and boost / optional overrides with `living_drive_aux` (`engine/page/mover.ts`);
  omitted wetness (`NaN`), `HOLD` expiry, sleep, and `living_place` clear `veh.wetness` back to `0.0` (follow core
  `rain_intensity`), while an omitted `surface_grip` (`NaN`) leaves the surface override as it was.
- **The rung we are on.** See the ladder below. Cars now run **Rung-2 wheel-spin dynamics** (#1497): each wheel carries
  angular velocity `omega`, rolling radius, and rotational inertia (`WheelDyn` in `living/vehicle.rs`, with reflected
  drivetrain inertia on driven wheels), coupled semi-implicitly to the chassis (`m_coupled`), driving real slip ratio
  and slip angle into a combined-slip Brush/Pacejka friction envelope (`brush_tyre_envelope`, `PEAK_SLIP_RATIO = 0.10`,
  `PEAK_SLIP_ANGLE = 0.115 rad`) with concave load-sensitive friction `load_sensitivity(Fz / Fz_nom)`, surface-dependent
  post-peak sliding ratios (`surface_slide_ratio`) and extra curb/off-road rolling resistance (`surface_extra_rr`),
  open-vs-LSD split-μ differential torque biasing, closed-loop ABS (holding peak slip while retaining steering
  authority, vs locked-wheel steering loss with ABS off) and closed-loop TC (trimming excess torque on runaway
  wheelspin while bypassed during burnout/launch control). `step_vehicle` fits a 2×2 road plane `(road_grade, road_cross)` across
  grounded attached feet (holding/decaying the previous plane on diagonal rank-1 two-wheel contacts so straight
  grades never fabricate phantom cross-slope) and applies uncapped 3D inclined-plane gravity `-dv_load * (rg·flat + rc·right) / (1 + rg² + rc²)`
  proportional to actual vertical spring support (never double-counting vertical `-G·h`), uses a continuous
  longitudinal model with no `go == 0.0` branch:
  drive torque calibrated to meet Chalmers rolling resistance (`ROLL_RESIST = 0.01`, `0.01·Fz`) and quadratic
  aerodynamic drag (`AERO_DRAG = 2.5e-5`, ~1.93 cells/s² at 100 km/h) at `top`, closed-throttle overrun engine braking
  (`ENGINE_BRAKE = 30.0` cells/s², ~0.31 g, scaled down for `heavy`, independent of `power`, and scaled by throttle
  closure `1 − u_same` with `DEMAND_THROTTLE = 0.05` so wide-open throttle post-boost adds zero engine braking; a 0.25 knee braked part-throttle cruise, a moped 18% slow at go 0.2), and a
  normal-load standstill/hill-start hold (`HOLD_SPEED = 6.0`, `HOLD_RELEASE = 0.004`) fourth-order complementary to
  overrun so vehicles stop cleanly downhill, hold against bumper nudges, never roll back on light throttle, and release
  smoothly in the commanded direction. Wheel scratch buffers live on the stack (`MAX_FEET = 16`, zero heap allocations
  per step). For forward manual steering with TC, the dry bicycle-model angle limits lock at speed and rear slip
  feeds counter-steer through the rack (#1816). Only a handbrake-initiated slide adds the driven rear grip cut
  in that mode. Such a slide is the driver's (#2017, `VehicleState::slides`): `drift` begins with the handbrake and lives
  while they steer the same way on the throttle (`drift_way`). It fades in a third of a second once they straighten, lift
  or steer against it, and at once on a blow. Steered the other way under the handbrake it fades first, and then that side
  begins from nothing. The rear angle it may reach grows with the steering (`SLIDE_LEAST` to
  `SLIDE_MOST`, wider for `heavy`), and past that the front wheels catch it, under the handbrake too. The catch acts on any
  slide past 9 degrees of rear slip, also one that rain began. It steers for the car's whole speed and not for what is
  along its nose, which is next to nothing when the car is side on. A pull of a second is caught at 60 to 160 km/h and any
  throttle; one of a second and a half is not always. The handbrake pushes no yaw. The one thing that acts on
  yaw is the damping a centred wheel always had, and opposite lock now gets it while the car still turns into the slide.
  Without the handbrake, nothing under 9 degrees changes, and the drive lab holds that to the bit. Test powered turn-in and
  recovery with `node engine/test/fleet-handling.mjs`, and look at a change
  with the drive lab, `node engine/test/drive-lab.mjs` (#2017): `--table` runs the standing drives (launch, brake,
  slalom, lane change, slide, catch, wet, crest) on the five launch cars, `--ab <preset.json or core.wasm>` runs each
  twice from the same state and prints what differs, `--sweep` shows where a longer handbrake changes how a slide ends.
  A car weighs what its model says (`page/living/motor.ts` `CURB`). What the tyres do reaches the page as `WHEELS`
  (`WheelDyn::told`, read by `page/living/tyres.ts`): slip is read after the solve, so a gripping tyre reads near 0 of
  its best slip, ABS 0.8 and a slide 1 and over. `node kits/test/drive-feedback.mjs` holds the cues made from it. Nitrous boost keeps tyres
  strictly within `μ·N` by splitting its +40% thrust into +22% driven-wheel torque plus +18% direct rear arcade
  plasma-jet thrust on the chassis (not limited by tyre grip, scaled by grounded wheel share). Upright two-wheelers
  damp sub-0.06 rad riser-straddling tilt oscillations near rest so they sleep cleanly on stepped hills. Each grounded tyre projects its desired `(want_long, want_lat)` impulses jointly onto its combined-slip friction ellipse `(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1` inside the `GRIPS` Jacobi loop (C0-continuous everywhere; braking weights `(1.5, 1.0)` for Michelin ABS ~83%/55% sharing, drive weights `(1.0, 1.8)` for traction-controlled ~90–96% lateral retention). Launch squat, braking dive, and cornering roll emerge purely from physical suspension load transfer (anti-pitch and roll-center force application heights plus spring-coupled left/right anti-roll bars, zero scripted `b.spin` lean); drift-assist, yaw-settle, and airborne tumble damping are gated on actively driven (`told`) cars outside post-impact cooldown (`b.apart`, `b.touched`, `impact_cool`) and applied via bounded inertia-tensor impulses; and `sport`/`heavy` are explicit `0..1` traits on `Live`/`Motor` (never inferred from `top` or `wheelbase`). Name the rung before judging a line.

- **Wheel size and ride height (#584).** The core has no wheel radius: a foot is a ray from `at` down `reach`, and
  standing still it settles `reach * (1 - SAG)` (0.6 of reach) under its start. A hero's feet start where its wheel
  spec puts them (page/wheel-spec.ts `footStart`) so the hub rests its tyre's radius over the road; reach (spring rate
  and travel) stays the bake's. A tyre size changes ride height and the drawn wheel's spin, never top speed or
  gearing (those are motor numbers). Before, every hero's hub rested 3.30 cells up whatever its wheel (reach 5.5).
- **Wheel damage.** A hard contact near a hub can shear off a wheel. A lost wheel casts no suspension ray,
  stops counting toward suspension and drive shares, and is hidden by the wheel mask in `LIVE`. Solo Repair
  restores crash-detached wheels and leaves wheels with carved-away mounts off.

## The fidelity ladder

| Rung | Tyre and wheel | What it buys | What it costs |
|---|---|---|---|
| 0 | Kinematic: velocity set from input | Total control, no physics surprises | No contact response, no crashes worth having |
| 1 | Ray suspension per wheel; the tyre is a velocity constraint capped by grip × load; no wheel spin state (Bullet's raycast vehicle) | Stable at any speed, cheap, no low-speed problem | On or off grip; drift, wheelspin, lock-up, ABS and traction loss all need special code |
| 2 | Force from a slip curve with a combined-slip limit; wheels have angular velocity driven by engine and brake torque; load-sensitive grip | Understeer, oversteer, power slides, lock-ups and wet behaviour emerge from one model; assists become real systems | The low-speed singularity, substeps, per-car curves to tune |
| 3 | Rung 2 plus tyre relaxation, camber, temperature, multibody suspension, aero | Sim-grade transients | 300 to 1000 Hz (iRacing 360 Hz, Edy's VPP 1000 Hz internal), expertise, CPU per car |
| 4 | Soft-body chassis (BeamNG: node-beam at 2000 Hz) | Damage and handling are one model | Far beyond a browser budget for many cars |

Moving up a rung is a design decision for an issue, not a review finding. A review says what the current rung
is paying for its shortcuts, and where special cases are standing in for a missing rung.

## Rules

Each rule: the mechanism, the chain of bugs that follows when it is broken, how to spot it, and when it does not
apply.

1. **One grip budget per tyre.** A contact patch has one limit, roughly μ·Fz, shared between driving or braking
   and cornering (the friction circle, really an ellipse). Braking hard leaves less to turn with; ABS at 10 to
   20 % slip keeps about half the side force (Michelin). *Broken:* a tyre that brakes and corners at full grip at
   once never understeers on the brakes or slides under power, so drift and power oversteer get bolted on as
   per-situation grip multipliers, each one interacting with surfaces, assists and the others; tuning becomes
   whack-a-mole. *Spot:* separate clamps along and across a wheel that each use the full μ·N; grip multipliers
   keyed to handbrake, throttle or steering. *Does not apply:* an arcade car may choose per-axis limits (Jolt's
   default does, and Bullet only half-counts the forward part). Then keep every drift and slide rule in one
   place, and know that the special cases are the price.

2. **Force comes from slip.** Real tyre force rises roughly linearly with slip, peaks (5 to 15 % slip ratio
   along, 4 to 7° slip angle across for car tyres) and falls to a lower sliding value (dry peak to slide about
   1.07 to 1.2 in Wong's table). A velocity constraint that cancels sideways speed up to a cap is a tyre with
   infinite cornering stiffness and no peak. *Broken:* grip is all or nothing, there is no warning before
   breakaway and no lower sliding force to hold a drift on, so slides need assists to be controllable.
   *Spot:* an impulse of `-v_across × mass share` clamped to a cap. *Does not apply:* this is rung 1 by design,
   and it is stable at standstill, which a slip curve is not.

3. **Guard the low-speed singularity.** Slip ratio divides by forward speed; at a standstill a slip-based tyre
   jitters, creeps down slopes or explodes. Shipped fixes: minimum denominators (PhysX: 0.1 m/s with torque
   applied, 4 m/s without, 1 m/s across), a "sticky tyre" switch to a velocity constraint after 1 s below
   0.2 m/s (PhysX), or slip measured as a velocity in m/s instead of a ratio (Edy's VPP), which avoids the
   division. *Spot:* `x / v_forward` or `atan2(v_across, v_forward)` with no floor. *Does not apply:* rung 1.

4. **Load transfer has one owner.** Springs at each wheel already move load to the outside and the front when
   forces act above the ground: ΔFz = m·a·h/L along, m·a·h/track across (Beckman, Michelin). *Broken:* adding
   scripted pitch or roll torques from measured acceleration on top of sprung wheels counts the transfer twice:
   more roll, then roll clamps, then a car that tips or feels floaty depending on which correction wins. The
   common variant: the force point is raised to stop tip-overs, which removes most of the real moment, and lean
   is then scripted back in. The lean now lives in physics state: it moves spring loads and where the hull meets
   things, the same for a scooter and a bus. *Spot:* torques computed from smoothed acceleration and added to
   angular velocity while the springs are live; a force application point moved to cure a tip-over. *Does not
   apply:* body lean drawn on the render side only, which touches no physics state.

   *Balance and springs go together (#2017):* every wheel's spring used to be made for an even part of the weight, so a
   car whose middle of mass was moved back to 43 % front stood 1.1° nose-up, 5 cm over its wheelbase. Moving it also
   shortens the longest handbrake pull a rear-drive car comes back from: the Toro at 160 km/h off the throttle, 1.07 s
   with 51 % on the front axle, 1.0 s at 46 %, and at 41 % a pull of one second takes it right round. Choose the share
   by the car's layout, and read `drive-lab`'s one-second pull before its 0 to 100. Whatever is shared out evenly over
   the wheels has to follow: the spring, its damper (or a level drop lands nose-first) and the most a wheel may press.

5. **Grip per unit load falls as load rises.** Michelin's lateral coefficient drops from about 0.74 to 0.62 as load
   goes from 100 to 600 daN; race-tyre data shows about −12 % when load doubles. That is why load transfer costs
   total axle grip and why roll stiffness front versus rear tunes understeer and oversteer. *Broken:* with grip
   exactly μ·N, moving load between wheels changes nothing in total, so anti-roll bars and weight distribution
   cannot tune balance, and balance gets tuned with special multipliers instead. *Spot:* lateral limit linear in
   spring force with no curve. *Does not apply:* rung 1 cars tuned by hand.

6. **Drive and brakes are torques on a spinning wheel.** The engine and brakes turn a wheel with inertia; the
   tyre turns the wheel's slip into force on the car. *Broken:* with no wheel speed state there is no wheelspin,
   no lock-up and nothing for ABS or traction control to act on, so burnouts, launch control and lock-ups are
   faked separately and drift apart from the car's real motion. *Spot:* a wheel rotation that is only drawn
   (accumulated from ground speed), throttle and brake applied as forces on the body. *Does not apply:* rung 1.

7. **Assists act through inputs or through forces with an owner.** Shipped assists steer, brake one wheel or cut
   throttle: in Forza, "The onset of oversteer triggers the stability management system to apply braking force to individual
   wheels"; Edy's steering help steers
   toward counter-steer (help ratio 0.8 to 0.9 for keyboard and touch). *Broken:* writing the body's velocity or
   spin directly (a lerp toward a wanted yaw rate) bypasses momentum: a car struck mid-drift shrugs off the hit
   or spins in place, contacts gain energy, a networked or replayed run diverges where the override kicks in,
   and every new assist must know about the others. *Spot:* `spin[i] += (want - spin[i]) * k` or a velocity
   blend in the vehicle step. *Does not apply:* a deliberate game action outside driving, such as flipping a
   stranded car upright, gated so it can never run during normal contact.

8. **A spring must be slow next to the step.** An explicit spring-damper is stable only when its period spans
   several steps: PhysX asks for the suspension period over the timestep to stay above 5. Damping is set as a
   fraction of critical (ζ). *Broken:* a stiff spring at 120 Hz oscillates, the car buzzes on flat road, then
   damping gets raised until it floats, then the bump stop is made harder. *Spot:* spring stiffness from sag
   with no check of `2π·sqrt(m/k)` against `STEP`; a damper coefficient not tied to `sqrt(k·m)`. *Does not
   apply:* an implicit or constraint-based suspension.

9. **Surfaces depend on water depth and speed, not a wet flag.** Dry asphalt peaks at about 1.0 (Chalmers) to
   1.3 (Michelin); 0.2 mm of water at 90 km/h gives about 0.6, 2 mm of puddles about 0.05 (Bosch, new tyre).
   Hydroplaning starts near 9·√p knots with p in psi (NASA, Horne), about 94 km/h at 220 kPa. Ice is 0.05 to 0.3.
   No authoritative grass value was found: grass grip is a design choice. *Broken:* one wet multiplier gives
   rain that feels the same at 30 and 130 km/h and no aquaplaning puddles. *Spot:* a constant wet factor with no
   speed term. *Does not apply:* when the game wants rain as mood, not hazard. Say which in the code.

10. **Pin handling to measurements.** The cheapest guard against drift in tuning is a test that measures it:
    the best of 16 summer tyres in ADAC's 2024 test stopped from 100 km/h in 35 m on dry road, a mean of about
    110 cells/s² (the worst, about 41 m, is from a snippet only). A
    test that drives the car and checks stopping distance, top speed, time to 100 km/h and a steady circle stops
    a change to one constant from quietly breaking the feel. *Spot:* tuning constants with no test that reads
    them through the car's motion. *Does not apply:* never; an arcade target is still a number.

11. **Damage changes parameters, not the model.** A lost wheel removes a contact and moves the centre of mass; a
    bent wheel adds toe and pulls to one side; a broken spring lowers ride height. These are cheap at rung 1 or 2.
    Full deformation that drives handling is rung 4 (BeamNG, 2000 Hz). *Broken:* damage as separate scripted
    behaviour (shakes, forced pulls) that does not go through the wheels. *Spot:* a damaged car whose handling
    code checks damage flags outside the wheel loop. *Does not apply:* cosmetic damage.

12. **Something must take speed away.** Top speed is where drive force meets drag and rolling resistance
    ([references/chassis.md](references/chassis.md)). If the drive only fades to zero at `top` and nothing else resists, any outside push (boost,
    a downhill, a blast, a ramp) raises speed for good, and the speedometer's top is a suggestion. *Spot:* a
    drive term clamped at zero above top speed, drag gated to some surfaces, a solver that damps spin but not
    velocity. *Does not apply:* never on the ground; in the air, ballistic flight is right.

13. **Inputs are continuous and expire.** A branch keyed on an exact input value (`go == 0.0`) flips behaviour at
    the first millimetre of an analog trigger: coasting drag and hill hold vanish at once. State set by a side
    channel (boost held, wetness, a surface override) must expire like the main controls or be reset when the
    driver leaves, or the next caller inherits it. *Spot:* `== 0.0` on an input; fields set by one call and
    cleared by none. *Does not apply:* digital-only inputs, until a gamepad or touch slider arrives.

14. **Order must not matter.** Wheels applied one after another each see the body the previous wheel left, and
    the first wheel wins: a car pulls to one side. Gather every wheel's impulse from the same state, apply
    together, then iterate the coupled limits a few times (projected Gauss-Seidel style). `Live::inner` already
    does this; keep it so when changing the loop.

## Review rubric

Run these in order on the code in scope. Read the whole step before judging a line.

1. Name the rung and the units of every constant you cite. A number with no unit is a finding only if its unit
   cannot be worked out.
2. Rules 1 to 7: for each special case (a multiplier, a timer, an override), find which missing rung it stands
   in for and what else it touches.
3. Rule 7: list every place the vehicle code writes `vel`, `spin` or `rot` directly rather than through an
   impulse at a point. For each, say what happens if a contact or another assist acts in the same step.
4. Rules 8 and 14: stability and order. Compute the spring period at a typical mass and compare with `STEP`.
5. Rules 9, 10 and 12: compare each grip, brake and top-speed figure with the numbers above after converting
   units, and check what stops a car going faster than its top speed.
6. Hot loop: per-step allocation and libm calls in the wheel loop belong to `rust-wasm-core`; cite that skill,
   don't duplicate it.
7. Rule 13: trace each input and side channel from the page to the step and back to rest.
8. Shared code: check that a change for cars leaves `legs` and `flies` paths alone.

Report each finding as: `file:line`, the class, the rule number, the evidence (quote the line), what happens
in play, and the smallest change that fixes it. Classes:

- **bug**: wrong now, visible or measurable in play.
- **chain risk**: works now, and is the kind of shortcut that breeds more special cases or breaks with the next
  feature (damage, networking, a new surface, a new vehicle).
- **design choice**: a deliberate simplification worth revisiting; name the rung that would remove it.

Say how sure you are. A finding you could not tie to a line is a question, not a finding.

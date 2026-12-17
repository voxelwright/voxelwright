---
name: simulation-numerics
description: How a simulation advances in time and stays right in floating point (time integration, fixed timestep, accumulators, step caps, rate-independent damping, f32 precision at city scale, NaN and infinity guards, quaternion drift, angle wrapping, cross-platform wasm determinism, units and dimensional checks), with the bug chains they prevent and a review rubric. Load before writing, tuning or reviewing stepping loops, integrators, timers, floating-point math, determinism or coordinate handling in engine/core, engine/page/mover.ts, games/voxels-world/places/sf/main.ts or engine/world.mjs.
---

# Simulation numerics

Version 1, 2026-12-01 (#304). A discipline skill: it holds the numerical methods and floating-point engineering
judgment, not one crate's API. For building and calling `engine/core` as Wasm see `rust-wasm-core`; for how the
voxel world and bodies work see `cell-engine`; for wheeled vehicle physics see `vehicle-dynamics`.

**Tested as a review aid, and it did not widen reviews.** In a blind A/B on the former sports module (#304), reviewers given
this skill, its checklist or only its ground truth found 8 to 10 defects, against 13 and 14 for reviewers with no
skill. Only the reviewers given the San Francisco extent sized the worst precision bug correctly (#317). In a
sweep, reviewers load no skill and the judge gets the facts. Use the rules as reference when building.

Every external number below comes from a source opened and listed in [sources.md](sources.md). Lines marked
*(recall)* are textbook knowledge not re-read for this version: use them as direction, never as constants.
Depth lives in `references/`, read only what the task needs:

- [references/integration-and-stepping.md](references/integration-and-stepping.md): integrators (explicit,
  semi-implicit, Verlet, RK4, implicit, TGS-Soft, XPBD), spring stability limits, substeps against iterations,
  accumulators, render interpolation vs extrapolation, and damping laws.
- [references/floating-point-at-scale.md](references/floating-point-at-scale.md): `f32` precision at San Francisco
  and Earth coordinates, velocity stall thresholds, local-delta XPBD, float clocks, comparisons, cancellation,
  NaN/Inf/Rust `min`/`max`/`clamp` traps, denormals, quaternions and angle wrapping.
- [references/determinism-and-wasm.md](references/determinism-and-wasm.md): the four determinism levels,
  server-authoritative vs lockstep/rollback, Wasm NaN propagation and Relaxed SIMD, FMA, `libm` vs pure arithmetic,
  hash maps, sorting and CI tests.

## Not a rulebook

Numerics are a budget, not a religion. A browser game running a 10 cm city cannot pay double precision everywhere or
lockstep every debris lump. Each rule states the failure mechanism and the chain of bugs it prevents so breaking a
rule is a deliberate trade with eyes open. When our constraints make a rule wrong for us, say so in a review and
propose changing this file.
What does not bend: unit consistency, finite state (no NaN or infinity entering persistent state), and a fixed step
for coupled dynamics.

## Our ground truth

- **Units.** 1 cell = 10 cm (`0.1 m`), time in seconds, mass in cell-water units (`kinds.rs` `weighs`: water = `1.0`,
  so 1 cell = 1 dm³ = 1 kg of water), angles in radians, quaternions as `[x, y, z, w]`. `games/voxels-world/places/sf/main/camera.ts` holds
  camera `pose` in metres (`M = 10` cells/m) while `engine/core` and `engine/page/mover.ts` use cells.

  | Quantity | Core unit | Real equivalent |
  |---|---|---|
  | Gravity `G` (`bodies/mod.rs`) | `98.0` cells/s² | `9.8 m/s²` |
  | Solver step `STEP` (`bodies/mod.rs`) | `1/120` s (`8.333 ms`) | 120 Hz fixed step |
  | Water step `TICK` (`water.rs`) | `1/60` s (`16.667 ms`) | 60 Hz shallow-water pipe step |
  | Fire step `TICK` (`fire.rs`) | `0.1` s (`100 ms`) | 10 Hz cellular spread |
  | Contact slop (`bodies/solver_step/mod.rs`) | `0.05` cells | `5 mm` |

- **Where the clocks and steppers live.**
  - `engine/core/src/bodies/solver_step/mod.rs`: `Bodies::advance(dt)` is the single owner of the simulation step cap: it guards non-finite/negative `dt`, delegates `dt == 0` to `Bodies::flush()` (`bodies_flush`, emitting pending poses/events without pumping queues), and accepts up to 100 ms of new time in the streamed city on desktop and tablet (12 rigid steps plus any carried fraction left in the accumulator). Elsewhere the world clock accepts 100 ms unless over 48 bodies are awake (25 ms), with rigid steps capped at 3 above that threshold, 5 with vehicles or over two bodies and 8 otherwise. It records `last_dt` (`bodies_last_dt`), and feeds that same `world_dt` to every coupled subsystem (rigid bodies at `STEP = 1/120 s` bounded by the step budget, 60 Hz `QUEUE_TICK` queue slices, at most `QUEUE_SLICES = 2` a call so 30 FPS keeps pace, with what is owed beyond that carried up to `QUEUE_BACKLOG = 0.5 s` and `rest_budget` refilled per slice, ragdolls, ballistics, beams, fire, and water). Cleave gathering (`lift_step`/`cleave_box`) runs on the wall clock in `Bodies::hang_tick(real_dt)` (`bodies_hang_tick`, the same slices: at most 2 a call, the rest carried, preserving emitted words into the next `bodies_advance`/`bodies_flush` response). `Bodies::step(STEP, ...)` updates incremental `DynamicBvh` proxies for awake bodies only, gathers discrete + swept speculative contacts, partitions awake bodies/contacts/joints via `IslandSolver`, and solves contacts and `joints/` interleaved per island using adaptive substepped TGS-Soft/XPBD (1–6 substeps, accumulated local `accum_dp` added once per step to preserve `Origin` precision, #1496).
  - `engine/core/src/joints/` (`mod.rs`, `math.rs`, `types.rs`, `contraptions.rs`, `solver.rs`): Erin Catto TGS-Soft (`Softness::coeffs`, with `Softness::RIGID` at 50 Hz,
    `CABLE` at 40 Hz and `MOTOR` at 8 Hz, all ζ = 1) and XPBD position projection, solved per island alongside contacts (`prepare_island_substep`, `solve_island_velocity_iter`, `solve_island_positions_iter`, `relax_island_velocity_iter`). `engine/core/src/solver.rs` holds `ManifoldCache` (`DEFAULT_WARM_START_SCALE`, `RESTING_WARM_START_SCALE`) and `ContactSoftCoeffs`. `joints::quat_integrate` (`joints/math.rs`) uses exact SO(3) `exp` when `|ω|·dt ≥ 1e-6`; `wrap_pi` is O(1) and guards non-finite inputs; XPBD position projection recomputes `inv_inertia_world` from `inv_inertia_local` after every rotation change.
  - `engine/core/src/ragdoll/mod.rs`: `Ragdoll::step` and `DetachedLimb::step` run fixed-step XPBD accumulators at `RAGDOLL_STEP = 1/240 s` (max 8 substeps/call); `Bodies::step_ragdolls` runs a 240 Hz ceil-accumulator (max 24 substeps/call, clearing debt when all ragdolls sleep, colliding/sleeping/retiring on every substep) and `emit_poses` interpolates published `POSE` records between `prev` and `curr` substeps by `alpha = 1 + ragdoll_owed / H` (`pack_pose_interp`, shortest-arc nlerp), removing 144 Hz 2:1 judder and slow-mo startup freeze while deriving velocity from `(pos - prev_pos) / h`.
  - `engine/core/src/water.rs`, `engine/core/src/fire.rs`, `engine/core/src/beams.rs`: water and fire keep fixed accumulators (water takes the shared `world_dt` and steps at most `MOST_TICKS = 6` ticks a call, a tenth of a second, carrying what is left; `fire.owed` emitting `FIRE [0]` on burnout/extinguish) and guard non-finite/non-positive `dt`; `compute_buoyancy` builds a sampled 3×3 local inertia tensor and `Bodies::step` applies angular water drag with an implicit Rayleigh factor `p / (p + q)` against real inertia; `ThermalMap::cool(dt)` uses rational decay `1 / (1 + r·dt)`.
  - **Callers:** Single-player `games/voxels-world/places/sf/main/frame-loop.ts` clamps `gap` and `dt` via `stepFrameClock` (`engine/page/steer.ts`), `games/voxels-world/places/sf/main/physics-bridge.ts` accumulates wall carry-over `owed = Math.min(owed + dt, 0.1)` in `fallOn`, posts `{ tick: owed * tempo.rate * spellRate, hang }` to Web Worker `engine/page/mover.ts` (which calls `bodies_hang_tick` then `bodies_advance(dt)` for `dt > 0` or `bodies_flush()` for `dt == 0`), and extrapolates poses on the main thread with `drawAhead` / `extrapolatePose` (`engine/page/told.ts`: `AHEAD_MOST = 0.1`, `AHEAD_SPEED = 2000`, `AHEAD_K_MOST = 2`, `AHEAD_MIN_TOOK = 4e-3`). Multiplayer host `engine/world.mjs` runs the core Wasm in Node on a 16 ms `setInterval` with wall-clamped `wallDt = Math.min(0.1, Math.max(0, (now - last) / 1000))` scaled by `body.rate` into `core.bodies_advance`, advances one shared `worldClockMs` (`simNow`, actors, and rule ticks) by `core.bodies_last_dt()` so every host subsystem follows the exact same capped clock, and calls `core.bodies_flush()` for zero-time flushes; sector workers (`engine/page/worker.ts`) and `main/boot.ts` / `main/tools-api.ts` run the same core Wasm for procedural world + edits.
- **Build and determinism baseline.** `engine/core/.cargo/config.toml` builds `wasm32-unknown-unknown` with
  `+simd128,+bulk-memory` (no `+relaxed-simd`). `engine/core/Cargo.toml` sets, for the shipped `release` profile, `opt-level = 3`, `lto = true`,
  `codegen-units = 1`, `panic = "abort"` (the local `fast-wasm` profile inherits it, so floats and panics behave the same). `engine/core/src/hash.rs` provides integer hashes and add/multiply smooth
  noise with no `libm` calls. See `rust-wasm-core` for the Wasm ABI and memory-growth rules.
- **San Francisco map extent (`f32` reality).** Frame `10n4250` (`engine/core/src/bay/mod.rs`, `engine/runtime/utm.ts`, `games/voxels-world/places/sf/bay.ts`)
  counts cells east and south from UTM 10N `(500 km E, 4250 km N)`. In `engine/bay/sf-squares.json`, lidar squares
  span `x ∈ [427_000, 567_000]`, `z ∈ [615_000, 765_000]` cells (`planet` reaches `x ∈ [-103_000, 597_000]`,
  `z ∈ [515_000, 785_000]`); default arrival (`engine/sf/realm.json`) is `[516466.6, 859.8, 664022.6]`. Arbitrary
  `?bay=earth` frames (`bay.ts` `place`) reach `z = 2_500_000` cells (250 km). In `f32`, **all of San Francisco `z`
  lies in `[2¹⁹, 2²⁰)` where 1 ULP = `0.0625` cells (`6.25 mm`)**.

## Rules

Each rule: the mechanism, the chain of bugs when broken, how to spot it, and when it does not apply.

1. **One fixed clock for coupled systems, clamped against the spiral of death.** Feed every coupled subsystem from a
   fixed-step accumulator clamped to a step cap (Fiedler: 0.25 s max; ours: `STEP = 1/120` s, capped at 12 steps in the streamed city on desktop and tablet
   and 3, 5 or 8 elsewhere). *Broken:* subsystems sharing `advance(dt)` that step raw `dt` (timers, fuses, fire,
   ragdolls) run ahead of bodies whenever `STEPS` caps a frame; variable-`h` loops (`rem.min(1/30)`) change jump
   height, stiffness and bounce with framerate, breeding per-device hacks. *Spot:* raw `dt` subtracted from timers or
   passed to physics solvers alongside `self.owed`; `while rem > eps { h = rem.min(...); }` without a fixed step.
   *Does not apply:* pure cosmetic effects (particles, camera sway, UI fades) that never feed back into physics.

2. **Interpolate render poses from the accumulator, or strictly bound extrapolation.** Fiedler's accumulator leaves a
   fraction `α = accumulator / dt` each frame; blending `prev * (1 - α) + curr * α` (with slerp/nlerp for
   quaternions) removes tick-beat stutter at the cost of one step of latency. Extrapolation (`main/physics-bridge.ts` `drawAhead`)
   hides async worker latency but predicts past impacts. *Broken:* rendering raw physics poses stutters whenever
   display Hz is not a multiple of 120 Hz; unbounded extrapolation shoots cars through walls on a frame spike or
   slow-motion transition. *Spot:* direct pose display with no blend, or extrapolation using wall-clock `dt` without
   a hard time/speed cap (`AHEAD_MOST`, `AHEAD_SPEED`) and awareness of stepped sim time. *Does not apply:* headless
   Node (`world.mjs`) or tests reading physics state directly.

3. **Never use explicit Euler on springs or oscillatory forces; stay inside semi-implicit stability or go implicit.**
   Explicit Euler (`x += v·h; v += a·h`) adds energy every cycle and blows up on any undamped oscillator at any step
   size (Fiedler; Catto GDC 2011). Semi-implicit (symplectic) Euler (`v += a·h; x += v·h`) preserves a shadow energy
   *(recall: Hairer, Lubich & Wanner)* up to `ω·h < 2` (`f < 38.2 Hz` at `STEP = 1/120` s); Catto asks for at least
   4 steps per period (`f ≤ 30 Hz` at 120 Hz), PhysX asks `period / dt > 5`
   (`f < 24 Hz`). Above that, use implicit Euler or TGS-Soft (`Softness::coeffs` in `joints/types.rs`), which is
   unconditionally stable.
   *Broken:* stiff springs buzz and explode, then damping gets cranked until everything feels like syrup. *Spot:*
   `pos` updated from old `vel` before forces; explicit spring `k` with no check of `2π·√(m/k)` against `STEP`.
   *Does not apply:* constant acceleration with no position-dependent force, where explicit and semi-implicit differ
   only by `½a·h²` per step.

4. **Spend CPU on substeps before stacking solver iterations.** Macklin et al. (2019) showed that `n` substeps of 1
   iteration beat 1 step of `n` iterations at nearly equal cost because external-force positional error shrinks as
   `O(h²)` (100× lower error in a 1:100,000 mass-ratio chain; 100 substeps × 1 iter took 6 ms and stayed stiff while
   1 substep × 500 iters took 17 ms and stretched). Catto's Box2D v3 Soft Step runs 4 substeps at 60 Hz (240 Hz
   effective) with local contact anchor updates, reusing the broadphase across substeps. *Broken:* raising PGS
   iterations past 20 to fix sagging chains or heavy stacks burns CPU while barely reducing stretch. *Spot:* high
   iteration counts (`> 8`) paired with a single coarse step when substeps are feasible. *Does not apply:* when
   collision detection cannot be amortized across substeps and broadphase/voxel queries dominate (`bodies/solver_step/gather.rs`
   re-queries ground voxels every `1/120` s step).

5. **Damping, smoothing and decay must be rate-independent.** Use `x * exp(-k·dt)` and
   `lerp(a, b, 1 - exp(-k·dt))` (Driscoll), or implicit rational decay `x / (1 + k·dt)` only at fixed `h` or where
   `k·dt ≪ 1` (`beams.rs` uses it to avoid software `exp` in Wasm, accepting small step-size error). Never use
   `x *= (1 - k·dt)` on variable `dt` (hits 0 at `k·dt = 1`, flips sign past 1) or `a += (b - a) * c` without `dt`.
   Gate stochastic per-step probabilities by a fixed tick, never per call. *Broken:* camera feel, cooling, drag and
   rain-extinguishing change speed across 30/60/120 Hz monitors, or fire on `advance(0)` calls. *Spot:* `1.0 - k * dt`
   without fixed `h` and `k·h ≪ 1`; `+= (target - cur) * const` in a render loop; probability checks running once per
   `advance(dt)` without consuming `dt`. *Does not apply:* fixed-`STEP` inner loops where `k·STEP < 0.05` (at
   `1/120` s, `1 - 0.4·STEP` matches `exp(-0.4·STEP)` to `6×10⁻⁶`).

6. **Keep long-running clocks in `f64` or integer ticks, never `f32`.** Dawson showed an `f32` seconds counter loses
   resolution to `3.8 µs` at 1 min, `0.24 ms` at 1 h, `7.8 ms` at 1 day and `62.5 ms` at 1 week; subtracting two
   nearby `f32` timestamps causes catastrophic cancellation (0 or 7.8 ms jumps). Countdown timers must advance in
   clamped simulation time and expire cleanly (`t <= 0.0`). *Broken:* timers freeze once `dt < 0.5 ULP(clock)`,
   cooldowns fire irregularly in long sessions, and negative or NaN `dt` reverses or jams expiry. *Spot:* `clock: f32`
   incremented by `dt` over a session; `now - start` in `f32`. *Does not apply:* short-lived per-body timers bounded
   to seconds (`b.age`, `b.still`, `OLD = 8.0` s).

7. **Budget `f32` precision at city scale — compute in local deltas, not world-origin differences.** In San Francisco
   (`10n4250`), `z ∈ [615k, 765k]` cells has `1 ULP = 0.0625` cells (`6.25 mm`, half-ULP `0.03125`). Adding
   `vel * STEP` directly to `b.pos[2]` stalls every `z` velocity below **`3.75` cells/s** (`0.375 m/s`) at 120 Hz and
   **`7.5` cells/s** (`0.75 m/s`) at 240 Hz; in `?bay=earth` (`z = 2.5M`), `1 ULP = 0.25` cells stalls motion below
   **`15` cells/s** (`1.5 m/s`). Worse, XPBD's `vel = (pos - prev_pos) / h` zeroes slow velocities or makes bodies
   float (Catto, *Solver2D*). Small world-space offsets (`+ 0.01`, `0.05` slop) round away in `z`. Fix: integrate
   `delta_pos` from `0` across substeps and add to `pos` once per outer step (or keep world anchors in `f64` / integer
   cell + local `f32`). *Broken:* bodies and ragdolls stick, stutter, or float along Z in San Francisco while passing
   every unit test at `(0, 0, 0)`. *Spot:* `(pos - prev_pos) / h` on world coordinates; small `f32` increments added
   to world `pos` at 120–240 Hz; tests spawning only at the origin. *Does not apply:* values already shifted to
   body-local or sector-local coordinates.
   Since #321 `Bodies` keeps what it steps as offsets from `Origin` (`engine/core/src/bodies/mod.rs`), near what is
   awake: new solver state belongs in that frame, converted only through `Origin`'s calls. What is still in world
   cells is listed in [references/floating-point-at-scale.md](references/floating-point-at-scale.md).

8. **Compare floats by scale and avoid catastrophic cancellation.** Never use `a == b` on computed floats or bare
   `f32::EPSILON` (`1.19e-7`) on world-scale values (Dawson; Goldberg): in SF `z`, `1e-5` is 6,250× smaller than 1
   ULP. Near zero use an absolute tolerance tied to input magnitude; away from zero use relative or ULP tolerance.
   Rewrite subtracting nearly equal large values (`a² - b²` → `(a - b)(a + b)`, local differences before squaring).
   *Broken:* degenerate-normal guards, contact deduplication and resting checks pass at `(0, 0, 0)` and fail in SF.
   *Spot:* `(a - b).abs() < 1e-6` on world positions; subtracting two large squared magnitudes. *Does not apply:*
   exact sentinel checks (`inv_mass == 0.0`, `kind == 0`).

9. **Guard every FFI boundary, division, `sqrt`/`acos`, and feedback loop against NaN, Inf and denormals.** `NaN`
   compares `false` to everything, so `if dt <= 0.0 { return }` lets `NaN` through. In Rust, `f32::min` and `f32::max`
   silently drop `NaN` (`NaN.min(x) == x`), whereas `f32::clamp` propagates `NaN` (Rust `f32` docs). Clamp
   `acos`/`asin` inputs to `[-1.0, 1.0]`, check `.is_finite()` at every `extern "C"` entrypoint (`dt`, poses, impulses,
   directions) and before dividing by norms. Flush tiny decaying values to zero: Dawson measured 140-cycle (`mulps` on
   Sandy Bridge) to 175× (Core 2) SSE slowdowns on subnormals. *Broken:* one bad input turns a body's `pos`/`rot` to
   `NaN`, poisoning broadphase AABBs, islands and rendering permanently. *Spot:* `if x <= 0.0 { return }` without
   `!x.is_finite()`; unguarded `/ l` or `.acos()`; `.min(cap)` used to sanitize untrusted `dt`. *Does not apply:*
   provably positive finite constants (`STEP`, `G`).

10. **Keep quaternions on the unit sphere and wrap angles without `while` loops.** First-order update
    `q + 0.5·h·ω·q` drifts off `|q| = 1` every step and grows non-linearly for fast spins: normalize with a
    zero-length guard (`len > 1e-9`, fallback `[0, 0, 0, 1]`), or use exact SO(3) `exp` (`joints::quat_integrate`)
    when `|ω|·h` can be large. Check `dot(qa, qb) < 0` and negate one quaternion before blending so interpolation
    takes the short arc. Wrap angles with `rem_euclid(TAU)` after `.is_finite()`, never `while a > PI { a -= TAU }`.
    *Broken:* unguarded `/ l` turns a zero or overflowed quaternion into `NaN`; `while` angle wrapping hangs forever
    on `±inf` or `|a| > 2²⁴·TAU` where `a - TAU == a` in `f32`. *Spot:* `q / l` without `l > eps`; `while a > PI`;
    quaternion lerp/slerp without hemisphere flip. *Does not apply:* unit quaternions built directly from `sin`/`cos`
    of a finite half-angle on one step.

11. **Know the determinism contract and protect what relies on it.** Four levels exist (Catto; Jolt; Rapier):
    algorithmic, multithreaded, cross-platform, and rollback. Voxelwright is **server-authoritative** for multiplayer
    physics (`world.mjs` steps bodies and sends poses; bodies need no rollback; `sports.rs` keeps its own
    rollback ring for the tennis ball, wired only in tests today, #317) and **cross-platform deterministic**
    for world generation and edit replay (same `core.wasm` in browser workers and Node). Inside `core.wasm`, what
    breaks bit-identical determinism: default `HashMap`/`HashSet` (`RandomState` seeds differently per process — use
    `Mix`/`FastMix`/`IdMap` or `BTreeMap` and never rely on bucket order); native vs Wasm `libm` transcendentals
    (`sin`, `cos`, `atan2`, `exp` differ across platforms — Catto, Jolt, Rapier; `hash.rs` avoids them for terrain);
    FMA contraction (`f32::mul_add` rounds once vs twice in `a * b + c` — Rust docs, Dawson); enabling `+relaxed-simd`
    (Wasm Relaxed SIMD makes `relaxed_madd` and `relaxed_min/max` host-dependent); NaN sign and non-canonical payload
    bits (Wasm spec); sorting floats without `f32::total_cmp` plus a stable ID tie-breaker. *Broken:* clients build
    different voxel trees from the same edits, or replay hashes flap across machines. *Spot:* `HashMap::new()` or
    `HashSet::new()` iterated in sim/world logic; `sin`/`cos`/`atan2` in terrain rules; `+relaxed-simd` in
    `.cargo/config.toml`; `partial_cmp().unwrap_or(Equal)` without ID tie-break. *Does not apply:* native `cargo test`
    vs `wasm32` last-bit parity on body dynamics (`bodies.rs`, `rust-wasm-core`), or visual-only client effects.

12. **Carry explicit units and check dimensions on every formula.** Every constant and parameter in `engine/core` and
    `engine/page` must state its unit (`cells`, `cells/s`, `cells/s²`, `m`, `rad`, `s`, `1/s`, `kg` = cell-water
    mass). Check dimensions on every formula (`impulse = mass · Δv` → `kg·cells/s`; `torque = r × F` →
    `kg·cells²/s²`; `bias_rate` → `1/s`). *Broken:* mixing `engine/page` metres with `engine/core` cells is off by 10×
    in length, 100× in area/inertia, and 1000× in volume; mixing degrees and radians or per-frame and per-second rates
    creates silent magic constants patched by fudge factors elsewhere. *Spot:* magic numbers with no unit comment;
    mixing `M = 10` converted values with raw cells; `0.95` damping factors with no rate unit. *Does not apply:* never.

## Review rubric

Run these steps in order over the code in scope. Read the whole stepping path before judging a single line.

1. **Clocks and framing (Rules 1, 2, 6):** Trace `dt` from caller to innermost step. List every accumulator, step cap,
   variable-`h` loop, timer, and render interpolation/extrapolation. Flag any subsystem stepping raw `dt` beside a
   capped fixed-step loop, or any long-lived `f32` clock.
2. **Integrators and stability (Rules 3, 4):** Identify each integrator (explicit, semi-implicit, implicit, XPBD,
   TGS-Soft). For every explicit spring, damper, or stiffness parameter, compute its natural frequency
   `f = (1/2π)√(k/m)` or `ω·h` at `STEP = 1/120` s and compare with `f ≤ 30 Hz` (Catto) / `f < 24 Hz` (PhysX). Flag
   high iteration counts where substeps would win.
3. **Damping and rates (Rule 5):** Find every multiplicative decay (`* (1 - k*h)`, `exp(-k*h)`, `1/(1+k*h)`), lerp
   smoothing, and per-step probability check. Verify each is rate-independent (or bounded at fixed `STEP`) and safe
   under `dt = 0` and large `dt`.
4. **City-scale `f32` precision (Rules 7, 8):** Evaluate every position update, velocity derivation
   `(pos - prev_pos) / h`, subtraction, small offset, and epsilon check at San Francisco coordinates (`x = 516_467`,
   `z = 664_023`, `ULP = 0.0625` cells) and Earth-frame coordinates (`z = 2_500_000`, `ULP = 0.25` cells).
5. **NaN, Inf and denormal guards (Rule 9):** Check every FFI entrypoint, division, `sqrt`, `acos`/`asin`,
   `.min`/`.max`/`.clamp`, and decaying state variable for `NaN`/`Inf` propagation and subnormal stalls.
6. **Rotations and angles (Rule 10):** Inspect every quaternion integration, normalization, blend (hemisphere check),
   and angle wrap (`while` loops vs `rem_euclid`).
7. **Determinism (Rule 11):** Check for `HashMap::new`/`HashSet::new` iteration, unstable or tie-less float sorts,
   `libm` calls in terrain/shared deterministic paths, `mul_add`, and Wasm SIMD flags. Note whether the code sits in
   the deterministic world path or server-authoritative body path.
8. **Units and cross-skill handoffs (Rule 12):** Verify units on every constant and formula. Defer Wasm allocation and
   `libm` perf rules to `rust-wasm-core` and vehicle handling to `vehicle-dynamics`; cite them, do not duplicate them.

Report each finding as: `file:line`, class, rule number, evidence (quote the line), player-visible effect, smallest
fix, and confidence. Classes:

- **bug**: wrong now, visible or measurable in play (including at San Francisco coordinates or under real frame drops).
- **chain risk**: holds today at 60 Hz near the origin, and will break or breed workarounds at SF coordinates,
  30/144 Hz refresh rates, slow-mo, or the next feature.
- **design choice**: a deliberate numerical trade-off worth revisiting; state its exact cost and what would change it.

A suspicion you could not tie to a specific line is a question, not a finding.

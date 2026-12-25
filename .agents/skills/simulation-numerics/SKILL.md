---
name: simulation-numerics
description: "Fixed timestep, accumulators, rate-independent damping, f32 city precision, NaN guards, and determinism. Load before editing stepping loops."
---

# Simulation numerics

Discipline skill for numerical integration, stepping clocks, `f32` city-scale precision, NaN guards, and determinism across `engine/core` and `engine/page`. Related skills own Wasm build/views (`rust-wasm-core`), voxel world/bodies (`cell-engine`, `rigid-bodies`), and vehicle handling (`vehicle-dynamics`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/integration-and-stepping.md](references/integration-and-stepping.md): integrators, spring stability limits, substeps vs iterations, accumulators, render interpolation/extrapolation, damping laws.
- [references/floating-point-at-scale.md](references/floating-point-at-scale.md): `f32` precision at SF/Earth scale, velocity stall thresholds, local-delta XPBD, float clocks, cancellation, NaN/denormals, quaternions.
- [references/determinism-and-wasm.md](references/determinism-and-wasm.md): determinism tiers, server-authoritative vs lockstep, Wasm NaN/SIMD/FMA/`libm`/hash maps/sorting.

Non-negotiables: explicit unit consistency, zero `NaN`/`Inf` entering persistent state, and fixed-step clocks for coupled dynamics.

## Ground truth

- **Units:** `1 cell = 10 cm` (`0.1 m`), time in seconds, mass in cell-water units (`kinds.rs` `weighs`: water = `1 kg`), angles in radians, quaternions `[x, y, z, w]`. `games/voxels-world/places/sf/main/camera.ts` stores camera pose in metres (`M = 10` cells/m); `engine/core` and `engine/page/mover.ts` use cells.
  - `G = 98.0 cells/s²` (`bodies/mod.rs`), `STEP = 1/120 s` (`bodies/mod.rs`), `RAGDOLL_STEP = 1/240 s` (`ragdoll/math.rs`), water `TICK = 1/60 s` (`water.rs`), fire `TICK = 0.1 s` (`fire.rs`), contact slop `0.05 cells` (`bodies/solver_step/mod.rs`).
- **Steppers & clocks:**
  - `engine/core/src/bodies/solver_step/mod.rs`: `Bodies::advance(dt)` is the single simulation step-cap owner (guards non-finite/negative `dt`; `dt == 0` runs `Bodies::flush()`; accepts up to `100 ms` in streamed city on desktop — 12 steps + carried fraction — or `25 ms` when > 48 bodies awake, capping steps at `3`/`5`/`8`). Records `bodies_last_dt` and feeds one shared `world_dt` to bodies, 60 Hz `QUEUE_TICK` slices (<= 2/call, `QUEUE_BACKLOG = 0.5 s`), ragdolls, ballistics, beams, fire, and water. Cleave gathering runs on wall clock via `Bodies::hang_tick(real_dt)`.
  - `engine/core/src/joints/` (`types.rs`, `math.rs`, `solver.rs`): TGS-Soft (`Softness::RIGID` 50 Hz, `CABLE` 40 Hz, `MOTOR` 8 Hz, `ζ = 1`) + XPBD position projection solved per island alongside contacts (1–6 substeps, local `accum_dp` added once per step). `quat_integrate` (`joints/math.rs`) uses exact SO(3) `exp` for `|ω|·dt >= 1e-6`; `wrap_pi` is O(1) and NaN-safe.
  - `engine/core/src/ragdoll/` (`math.rs`, `sim.rs`): fixed `240 Hz` accumulator with `pack_pose_interp` shortest-arc nlerp between substeps.
  - `water.rs`, `fire.rs`, `beams.rs`: fixed accumulators (`MOST_TICKS = 6` for water; `fire.owed` emits burnout records), implicit Rayleigh angular water drag, rational cooling `1 / (1 + r·dt)` in `beams.rs`.
  - **Callers:** Single-player `games/voxels-world/places/sf/main/frame-loop.ts` (`stepFrameClock`) + `physics-bridge.ts` (`fallOn` clamped `owed <= 0.1`, posts `{ tick, hang }` to `engine/page/mover.ts`, extrapolates via `drawAhead`/`extrapolatePose` capped by `AHEAD_MOST = 0.1`, `AHEAD_SPEED = 2000`). Multiplayer `engine/world.mjs` runs the core Wasm binary on a 16 ms loop (`wallDt <= 0.1`), advances one `worldClockMs` by `core.bodies_last_dt()`, and stamps outgoing poses at the solver's last whole step (`leftOver` in `engine/rules/sampled.mjs`) for client interpolation (`engine/page/body-track.ts`).
- **Build & determinism:** `engine/core/.cargo/config.toml` enables `+simd128,+bulk-memory` (never `+relaxed-simd`). `engine/core/Cargo.toml` sets `opt-level = 3`, `lto = true`, `codegen-units = 1`, `panic = "abort"` (inherited by `fast-wasm`). `engine/core/src/hash.rs` uses integer hashing and polynomial noise with zero `libm`.
- **San Francisco `f32` reality:** Frame `10n4250` (`engine/core/src/bay/mod.rs`, `engine/runtime/utm.ts`, `engine/page/bay.ts`) places arrival (`engine/sf/realm.json`) near `[516466.6, 859.8, 664022.6]` cells (`z ∈ [615k, 765k]`), where **`1 ULP = 0.0625 cells` (`6.25 mm`)**. `?bay=earth` reaches `z = 2_500_000` (`1 ULP = 0.25 cells`). `Bodies` simulates in local offsets from `Origin` (`bodies/mod.rs`); keep all new solver state in `Origin` frame.

## Rules

1. **One fixed clock for coupled systems, clamped against the spiral of death.** Feed every coupled subsystem (bodies, timers, fuses, fire, water, ragdolls) from `Bodies::advance`'s capped `world_dt` and fixed accumulators. Never step coupled subsystems with raw variable `dt` or `while rem > eps` variable-`h` loops.
2. **Interpolate from the accumulator, or strictly bound extrapolation.** Blend `prev`/`curr` poses by `α` (`body-track.ts`, `pack_pose_interp`) or cap async extrapolation strictly (`AHEAD_MOST`, `AHEAD_SPEED`, stepped sim time). Always stamp replicated poses at the last whole physics step, not call time.
3. **Never use explicit Euler on springs or oscillators.** Use semi-implicit Euler (`v += a·h; x += v·h`) only inside stability (`f <= 24–30 Hz` at `STEP = 1/120 s`, i.e. `period / dt > 5`), and use implicit Euler or unconditionally stable TGS-Soft (`Softness::coeffs`) for stiffer constraints.
4. **Spend CPU on substeps before stacking solver iterations.** `n` substeps × 1 iteration beats 1 step × `n` iterations because positional error scales as `O(h²)` (reusing broadphase across substeps), except where voxel contact re-query dominates.
5. **Keep damping, smoothing, and decay rate-independent.** Use `exp(-k·dt)` / `lerp(a, b, 1 - exp(-k·dt))`, or `1 / (1 + k·dt)` when `k·dt << 1`. Never write `x *= (1 - k·dt)` on variable `dt`, frame-count `+= (t - x) * c`, or per-call random probabilities without a fixed tick (fixed-`STEP` inner loops with `k·STEP < 0.05` are acceptable).
6. **Keep long-running clocks in `f64` or integer ticks, never `f32`.** An `f32` seconds clock loses resolution to `0.24 ms` at 1 h and `7.8 ms` at 1 day, stalling timers and causing cancellation on `now - start`. Advance countdowns in clamped sim time and test `t <= 0.0`.
7. **Compute in local deltas (`Origin` frame), never world-origin `f32` differences.** At SF `z ≈ 664k` (`ULP = 0.0625 cells`), adding `v * STEP` directly to world `pos.z` stalls velocities below `3.75 cells/s` at 120 Hz (`7.5 cells/s` at 240 Hz), and `(pos - prev_pos) / h` quantizes to zero. Integrate `accum_dp` from `0` in `Origin` space and test at SF coordinates (`PROBE_SHIFT`), never only `(0, 0, 0)`.
8. **Compare floats by scale and avoid catastrophic cancellation.** Never use bare `f32::EPSILON` (`1.19e-7`) on world-scale coordinates (6,250× smaller than 1 ULP in SF). Rewrite `a² - b²` as `(a - b)(a + b)` and subtract locally before squaring.
9. **Guard every FFI entrypoint, division, `sqrt`/`acos`, and feedback loop against NaN, Inf, and denormals.** Remember `NaN <= 0.0` is `false` and Rust `f32::min`/`max` silently drop `NaN` while `clamp` propagates it. Check `.is_finite()` at every `extern "C"` boundary, clamp `acos`/`asin` to `[-1, 1]`, guard `/ len`, and flush tiny decaying state to zero to avoid subnormal stalls.
10. **Keep quaternions unit-length and wrap angles in O(1).** Normalize after `q + 0.5·h·ω·q` with a zero-length guard (or use `quat_integrate`), flip sign when `dot(qa, qb) < 0` for shortest-arc blends, and wrap angles via `rem_euclid(TAU)` after `.is_finite()` — never `while a > PI` loops (which hang on `Inf` or `|a| > 2²⁴·TAU`).
11. **Protect the determinism contract.** Multiplayer physics is server-authoritative (`engine/world.mjs`); worldgen and edit replay are cross-platform deterministic across browser and Node Wasm builds. Never iterate default `HashMap`/`HashSet` (use `FastMix`/`IdMap`/`BTreeMap`), call `libm` transcendentals in terrain/worldgen, enable `+relaxed-simd`, rely on `mul_add` contraction parity, or sort floats without `f32::total_cmp` + stable ID tie-breaker.
12. **Carry explicit units on every constant and formula.** Document `cells`, `cells/s`, `cells/s²`, `m`, `rad`, `s`, `1/s`, or `kg` and verify dimensions across the `M = 10` page-metres / core-cells boundary.

## Review rubric

Read the entire stepping path before judging a line:
1. **Clocks & framing (Rules 1, 2, 6):** trace `dt` end to end; flag subsystems reading raw `dt` beside capped fixed steps or using `f32` session clocks.
2. **Integrators & rates (Rules 3–5):** verify spring natural frequency vs `STEP`, substep vs iteration balance, and rate-independent damping safe at `dt = 0` and large `dt`.
3. **SF-scale precision & NaN/rotations (Rules 7–10):** evaluate updates, epsilons, and `(pos - prev_pos)/h` at `[516_467, 860, 664_023]`; check every FFI boundary, division, `acos`, quaternion normalize/hemisphere flip, and angle wrap.
4. **Determinism & units (Rules 11–12):** audit map iteration order, float sorting, `libm` in deterministic paths, and unit conversions across `M = 10`.

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence.

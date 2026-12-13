# Time integration, fixed timesteps and damping

Numbers are from opened sources listed in [../sources.md](../sources.md) unless marked *(recall)*.

## Integrators compared

For a second-order mechanical system `x' = v`, `v' = a(x, v)` over step `h`:

| Integrator | Update | Order | Energy on harmonic oscillator | Stability limit on undamped `ω = √(k/m)` | Where used in Voxelwright |
|---|---|---|---|---|---|
| Explicit (forward) Euler | `x += v·h`; `v += a(x_n, v_n)·h` | 1st | Strictly grows every cycle; blows up even at tiny `h` (Fiedler; Catto GDC 2011) | Unstable for all `h > 0` when `ζ = 0` | Avoid for forces/springs |
| Semi-implicit (symplectic) Euler | `v += a(x_n, v_n)·h`; `x += v_{n+1}·h` | 1st | Bounded oscillation around true energy (conserves modified/shadow Hamiltonian *(recall: Hairer, Lubich & Wanner)*) | `ω·h < 2` *(recall)* → `f < 1/(π·h) = 38.2 Hz` at 120 Hz; Catto rule of thumb: ≥ 4 steps/period (`f ≤ 30 Hz`); PhysX: `period/h > 5` (`f < 24 Hz`) | `bodies.rs` `Bodies::step` (`STEP = 1/120` s) |
| Velocity Verlet | `v_{1/2} = v + ½a·h`; `x += v_{1/2}·h`; recompute `a`; `v = v_{1/2} + ½a·h` | 2nd | Symplectic, time-reversible, bounded energy *(recall: Hairer et al.)* | `ω·h < 2` *(recall)*; costs an extra force eval if `a` depends on `v` | Not used |
| RK4 (classical Runge-Kutta) | 4 slope evaluations per step | 4th | Not symplectic: slowly damps or drifts energy on long conservative orbits *(recall: Hairer et al.)* | `|ω·h| < 2√2 ≈ 2.83` *(recall)*; 4× force/collision cost, poor fit for non-smooth contact impulses | Not used |
| Implicit (backward) Euler | `v_{n+1} = v_n + h·a(x_{n+1}, v_{n+1})`; `x_{n+1} = x_n + h·v_{n+1}` | 1st | Artificially damps energy; stronger damping at larger `h` (Catto GDC 2011) | Unconditionally stable for all `h > 0` (Catto GDC 2011) | `ragdoll.rs` implicit PD angular motors; TGS-Soft below |
| TGS-Soft / Soft Step | Substepped PGS with implicit harmonic-oscillator compliance + zero-bias relaxation (Catto *Solver2D*) | 1st | Stable; relaxation strips bias energy from velocities without shifting positions | Unconditionally stable; Catto caps `hz ≤ 0.25 / h` (Nyquist / 4 steps per period) | `joints.rs` (`Softness::coeffs`) |
| Substepped XPBD | Predict `x* = x + h·v`, project constraints directly on positions, `v = (x - x_0)/h` (Macklin et al. 2019) | 1st | Low damping at small `h`; sensitive to world-origin cancellation if `x - x_0` is not stored as `Δx` (Catto *Solver2D*) | Unconditionally stable for compliant constraints (zero compliance behaves infinitely stiff) | `ragdoll.rs` (`≥ 240 Hz`), `joints.rs` position phase |

### Soft constraint compliance (Catto, *Solver2D* & GDC 2011)

Given natural frequency `hz` (cycles/s), damping ratio `ζ` (`ζ = 1` critical), and substep `h`:

```text
ω = 2π · hz
a1 = 2ζ + h·ω
a2 = h·ω·a1
a3 = 1 / (1 + a2)
bias_rate    = ω / a1       (units: 1/s)
mass_coeff   = a2 · a3      (dimensionless)
impulse_coeff = a3          (dimensionless)
```

Applied to a PGS constraint row: `Δλ = -mass_coeff · m_eff · (v_n + bias_rate · C) - impulse_coeff · λ_acc`. `engine/core/src/joints.rs` (`Softness::coeffs`) implements these exact formulas for joints, with `Softness::RIGID` at 50 Hz, `CABLE` at 40 Hz and `MOTOR` at 8 Hz, all ζ = 1, and no cap on `hz`. (A soft contact solver in `solver.rs` that capped `hz` to `0.25 / dt` was never called, and was deleted in #335.) Catto's GDC 2011 proof shows this soft constraint equals the implicit Euler solution of the mass-spring-damper, so it is unconditionally stable while letting designers tune `hz` and `ζ` instead of mass-coupled `(k, c)`.

## Substeps vs solver iterations (Macklin et al. 2019; Catto *Solver2D*)

Macklin et al. (*Small Steps in Physics Simulation*, SCA 2019) proved why splitting a frame into `n` substeps of `h = Δt / n` with 1 constraint iteration beats 1 step of `Δt` with `n` iterations:

- **Mechanism:** External forces (gravity) inject positional error proportional to `O(h²)` per substep; velocity error shrinks as `O(h)`. Smaller steps also linearize rotational constraints before they drift far from the manifold (Catto *Solver2D*).
- **Measured results (Macklin et al. 2019):**
  - High-resolution cloth (150k particles, 896k constraints): 1 substep × 30 XPBD iterations took `12.4 ms/frame` with visible stretching; 30 substeps × 1 iteration took `13.5 ms/frame` with far less stretch (collision detection run once per frame).
  - Heavy chain, 1:100,000 mass ratio: 100 iterations gave `322.1 m` max error; 100 substeps gave `3.2 m` — two orders of magnitude reduction, matching the quadratic `O(h²)` prediction.
  - 1:1,000 mass-ratio chain: 1 substep × 500 iterations took `17 ms/frame` and still stretched; 100 substeps × 1 iteration took `6 ms/frame` and stayed stiff.
- **Collision amortization (Catto *Solver2D* & Box2D v3 docs):** Substepping only beats iterations on wall-clock time if broadphase and contact generation are NOT repeated every substep. Box2D v3 updates contact separation across 4 substeps at 60 Hz (240 Hz effective; 8 substeps = 480 Hz for stiff mechanisms like scissor lifts) from local anchor points: `separation = dot(pB + rB - pA - rA, n) + originalSeparation`.
- **Our reality:** `bodies.rs` steps at `120 Hz` (`STEP = 1/120` s) and re-tests voxel contacts on every step (cheap bit-table lookups in `Ground`), then runs 8 PGS rounds (`bodies.rs:6397`). Moving to finer substeps in `bodies.rs` would only win if voxel contact gathering were amortized or kept local.

## Fixed timestep, accumulator and spiral of death (Fiedler)

```text
frameTime = min(rawFrameTime, MAX_FRAME_TIME)   // Fiedler: 0.25 s; ours: 0.1 s in main.ts / world.mjs
accumulator += frameTime
while accumulator >= STEP:
    prevState = currState
    step(currState, STEP)
    accumulator -= STEP
alpha = accumulator / STEP                      // in [0, 1)
renderState = lerp(prevState, currState, alpha) // slerp/nlerp for quaternions
```

- **Spiral of death:** If simulating `X` seconds of physics takes `Y > X` seconds of CPU time, the next frame sees an even larger `frameTime`, demands more steps, and locks the machine. Clamping `frameTime` or the accumulator (`self.owed = (self.owed + dt).min(STEP * most)` in `bodies.rs:5712`) trades slow-motion during a spike for guaranteed responsiveness.
- **Our adaptive step cap:** `bodies.rs` caps to `FEW_STEPS = 12` (`100 ms` of sim time per call) when `≤ MANY` (`48`) bodies are awake so a 30 fps frame still advances at 100% real-time pace, and drops to `STEPS = 3` (`25 ms`) above 48 awake bodies so heavy collapses slow down instead of stalling the worker.
- **Coupled-clock pitfall:** When `bodies.rs` clamps `self.owed` to `3 * STEP = 25 ms`, anything else in `Bodies::advance(dt)` that consumes raw `dt` (for example `dt = 60 ms`) advances 2.4× faster than the rigid bodies during load spikes. Always pass the actual stepped duration `self.steps as f32 * STEP` (or run inside `step(STEP)`) for coupled mechanics.
- **Render interpolation vs `drawAhead` extrapolation:** Fiedler's interpolation delays display by at most one `STEP` (`8.33 ms` at 120 Hz) and never overshoots walls. `games/voxels-world/places/sf/main.ts` runs physics asynchronously in a Web Worker (`mover.ts`), so `drawAhead` instead extrapolates forward from the last two received poses (`b + (b - a) * k`), clamped by `AHEAD_MOST = 0.1` s and disabled above `AHEAD_SPEED = 2000` cells/s (`200 m/s`). When `b - a` comes from a quantized integer number of `1/120` s steps while `w.took` is continuous wall time (or capped by `STEPS = 3`), the extrapolated velocity fluctuates slightly across frames.

## Damping and smoothing laws (Driscoll)

| Formula | Rate-independent? | Stability for large `k·dt` | Cost in `wasm32` | Notes |
|---|---|---|---|---|
| `x *= exp(-k * dt)` / `lerp(a, b, 1 - exp(-k * dt))` | Exact | Always in `(0, 1]` for `k ≥ 0, dt ≥ 0` | Software `libm` `expf` (~slow in tight per-voxel loops; fine per-body) | Canonical choice (Driscoll); `r = exp(-k)` is fraction kept after 1 s |
| `x /= (1 + k * dt)` (implicit Euler / Padé `(1,0)`) | Only as `k·dt → 0` | Always in `(0, 1]` (never negative) | 1 add + 1 div, deterministic across platforms | Used in `beams.rs:279` (`ThermalMap::cool`); at `k·dt = 1`, gives `0.50` vs `exp(-1) = 0.368` |
| `x *= 1 - k * dt` (explicit Euler) | Only as `k·dt → 0` | Unstable: hits `0` at `k·dt = 1`, flips sign past `1`, explodes past `2` | 1 mul + 1 sub | Acceptable only inside a fixed-`STEP` loop where `k·STEP ≪ 1` (e.g. `bodies.rs:6146`: `0.4 / 120 = 0.00333`) |
| `a += (b - a) * c` (no `dt`) | **Broken** | Bounded if `c ∈ (0, 1)` | Cheap | Runs 2× faster at 120 Hz than 60 Hz (e.g. `main.ts:1172, 2504`) |

For `k = 10 s⁻¹`:
- At `dt = 1/30 s`: `exp(-k·dt) = 0.7165`, `1 - k·dt = 0.6667`, `1/(1 + k·dt) = 0.7500`.
- At `dt = 0.1 s` (our max `dt` clamp): `exp(-k·dt) = 0.3679`, `1 - k·dt = 0.0000` (instant zeroing!), `1/(1 + k·dt) = 0.5000`.

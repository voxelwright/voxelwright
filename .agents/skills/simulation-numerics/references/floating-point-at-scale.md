# Floating point at city scale

Numbers are from opened sources listed in [../sources.md](../sources.md) or exact IEEE-754 binary32 math verified by bit representation, unless marked *(recall)*.

## `f32` precision across Voxelwright's map

IEEE-754 `f32` has 24 bits of significand (23 stored fraction bits plus 1 implicit leading bit; `f32::EPSILON = 2⁻²³ ≈ 1.192e-7`). Between `2^e` and `2^(e+1)`, the spacing between adjacent floats is `1 ULP = 2^(e - 23)`. An increment smaller than `0.5 ULP` rounds completely to zero under round-to-nearest-even (Goldberg; Dawson).

In frame `10n4250` (`engine/core/src/bay.rs`, `engine/page/bay.ts`), `1 cell = 10 cm = 100 mm`:

| Coordinate / location | Value (cells) | Exponent band | 1 ULP (cells) | 1 ULP (mm) | Velocity stall at 120 Hz (`0.5 ULP × 120`) | Velocity stall at 240 Hz (`0.5 ULP × 240`) |
|---|---|---|---|---|---|---|
| Origin (`city.rs` tests) | `10` | `[2³, 2⁴)` | `9.54e-7` | `0.0001` | `5.7e-5` cells/s | `1.1e-4` cells/s |
| 1 km from origin | `10,000` | `[2¹³, 2¹⁴)` | `0.000977` | `0.098` | `0.059` cells/s (`0.006 m/s`) | `0.117` cells/s (`0.012 m/s`) |
| 13.1 km (1 mm threshold) | `131,072` | `[2¹⁷, 2¹⁸)` | `0.015625` | `1.56` | `0.938` cells/s (`0.094 m/s`) | `1.875` cells/s (`0.188 m/s`) |
| Downtown SF `x` (`realm.json`) | `516,466.6` | `[2¹⁸, 2¹⁹)` | `0.03125` | `3.125` | `1.875` cells/s (`0.188 m/s`) | `3.75` cells/s (`0.375 m/s`) |
| SF lidar `x` max (`sf-squares.json`) | `567,000` | `[2¹⁹, 2²⁰)` | `0.0625` | `6.25` | `3.75` cells/s (`0.375 m/s`) | `7.50` cells/s (`0.750 m/s`) |
| **All of SF `z`** (`615k..765k`, arrive `664,022.6`) | `664,022.6` | `[2¹⁹, 2²⁰)` | **`0.0625`** | **`6.25`** | **`3.75` cells/s (`0.375 m/s`)** | **`7.50` cells/s (`0.750 m/s`)** |
| `?bay=earth` frame `z` max (250 km) | `2,500,000` | `[2²¹, 2²²)` | `0.25` | `25.0` | `15.0` cells/s (`1.50 m/s`) | `30.0` cells/s (`3.00 m/s`) |

### What #321 changed (December 1, 2026)

`Bodies` no longer keeps the places it steps in world cells. `Origin` (`engine/core/src/bodies.rs`) is one whole cell of the world along x and z; body positions, joints' holds on the world, ragdoll bones, Cleave hangs and capture orbits are `f32` offsets from it, and `advance` moves it to the middle of what is awake when that is more than `NEAR` (512 cells) away. Within about 1,000 cells of the origin 1 ULP is at most `6.1e-5` cells. Check a claim below against the code before repeating it:

- Failure mode 1 (stall in the body integrator) and the contact-slop part of 3 no longer apply to bodies inside `Bodies`. The test is `slow_things_move_as_far_in_san_francisco_as_at_the_first_cell`.
- Failure mode 2: `Ragdoll` and `DetachedLimb` are stepped by `Bodies` in the origin's frame, so their position differences are small numbers. `ragdoll.rs` itself is unchanged, and a ragdoll stepped on its own in world cells still has the fault.
- Still in world cells as `f32`, and as coarse as the table says: shots and shockwaves (`ballistics.rs`), beams (`beams.rs`), fire on bodies (`fire.rs`), the Cleave's sheets, melee weapons (`melee_ffi.rs`), sports (`sports.rs`, #317), every place in the words the core writes (`told.ts`), and the page's own drawing of pieces (`pieces.ts` subtracts the eye from the place in `f32`).
- One origin serves a whole solver. With things awake far apart (a world process with players across the city), each is as coarse as its distance from the middle makes it.
- Heights are not rebased.

### Concrete failure modes at San Francisco coordinates

1. **Slow-motion stall in semi-implicit Euler:** At `z = 664,022.625_f32`, adding `3.7 / 120.0 = 0.03083` rounds straight back to `664,022.625_f32`. Any `z` motion slower than `3.75` cells/s (`1.35 km/h`) cannot move a body at 120 Hz; `STILL_SPEED = 4.0` cells/s (`bodies.rs:54`) sits just barely above this cliff. At `?bay=earth` (`z = 2.5M`), walking speed (`~15` cells/s) stalls completely.
2. **XPBD velocity destruction (Catto, *Solver2D*):** XPBD derives velocity after projection as `v = (pos - prev_pos) / h`. In `ragdoll.rs:1425, 2953` (`≥ 240 Hz`), any `z` velocity under `7.5` cells/s (`2.7 km/h`) produces zero displacement in `f32` and is **overwritten with `0.0`** every substep; above `7.5` cells/s it quantizes in `15` cells/s (`1.5 m/s`) jumps. Catto's fix from *Solver2D*: integrate a local `delta_pos` starting at `[0, 0, 0]` across all substeps, derive `vel = delta_pos / h`, and commit `pos = pos0 + delta_pos` only once at the end of the outer step (and compute contact points in local coordinates).
3. **Vanishing slop and epsilon offsets:** At `1 ULP = 0.0625` cells, `bodies.rs:6480` contact slop (`0.05` cells) is smaller than 1 ULP, positional ease increments of `0.01–0.03` cells vanish in `z`, and `(v + 0.01).floor()` (`bodies.rs:6753`) discards the `0.01` offset completely.
4. **Long-term architecture options:** (a) keep body anchors as integer cell origin + local `f32` offset (or `f64` position with `f32` local deltas for narrowphase/solver); (b) rebase `10n4250` or shift active simulation islands around a local sector origin before stepping.

## Float clocks: never store elapsed time in `f32` (Dawson)

Bruce Dawson (*Don't Store That in a Float*) measured the precision of an `f32` seconds timer as a game runs:

| Elapsed time | Seconds | `f32` precision (1 ULP) | Effect |
|---|---|---|---|
| 1 minute | `60` | `3.8 µs` (`2⁻¹⁸ s`) | Sub-4 µs deltas round to 0 |
| 1 hour | `3,600` | `0.24 ms` | Frame-time jitter |
| 1 day (`> 65,536 s`) | `86,400` | `7.8 ms` | Only 0, 7.8, 15.6, 23.4, 31.2 ms frames representable; FPS reads ∞, 128, 64, 42.6, 32 |
| 1 week | `604,800` | `62.5 ms` | 60 Hz `dt = 16.7 ms` rounds to `0` — timers freeze |

Store monotonic session clocks in `f64` (53-bit significand: sub-microsecond for > 285 years) or integer tick counters (`u64`), and convert only short bounded deltas (`dt`) to `f32`.

## Comparisons, epsilons and catastrophic cancellation (Dawson; Goldberg)

- **Comparing against zero:** Relative and ULP tolerances fail near zero (`0.0` vs `1e-30` is millions of ULPs apart). Use an absolute epsilon scaled to the inputs that produced the value (Dawson: e.g. `sin(f32::PI) = -8.74e-8`, which is simply `π - f32(π)` — catastrophic cancellation of order `π · FLT_EPSILON / 2`).
- **Comparing non-zero numbers:** Fixed absolute epsilons fail at large magnitudes (`1e-5` is below 1 ULP past `x = 128`!). Use relative tolerance `|a - b| <= rel * max(|a|, |b|)` or ULP distance, or a combined `max(abs_eps, rel_eps * max(|a|, |b|))`.
- **Catastrophic cancellation (Goldberg):** Subtracting two nearly equal rounded numbers cancels leading significant digits and leaves rounding noise. Common physics traps:
  - Computing lever arms via `p_world - center_world` when both are large, instead of keeping local `r` or shifting by an origin first.
  - Evaluating `b² - 4ac` or `v₁² - v₀²` instead of `(v₁ - v₀)(v₁ + v₀)`.
  - Evaluating `1 - cos(θ)` for small `θ` instead of `2 · sin²(θ/2)`.
  - Variance via `E[x²] - E[x]²` (`living.rs:787`: `spread = aa - a * a / k` is safe only because `along` is centred on the vehicle COM, not world coordinates; never apply that formula to world positions!).

## NaN, infinity, Rust semantics and denormals

- **Comparison trap:** Every ordered comparison (`<`, `<=`, `>`, `>=`, `==`) with `NaN` evaluates to `false`. Therefore:
  - `if dt <= 0.0 { return; }` **does not stop `NaN`!** Always write `if !(dt > 0.0) || !dt.is_finite() { return; }` (or `if !dt.is_finite() || dt <= 0.0`).
- **Rust `min`/`max` vs `clamp` (Rust `std` `f32` docs):**
  - `f32::min` and `f32::max` follow IEEE 754-2019 `minimumNumber`/`maximumNumber`: if one argument is `NaN`, **the other argument is returned** (`f32::NAN.min(0.1) == 0.1`!). Using `.min(cap)` on an unchecked `dt` silently converts `NaN` into a maximum-sized step.
  - `f32::clamp(lo, hi)` **propagates `NaN`** (`f32::NAN.clamp(0.0, 1.0).is_nan()`), and panics if `lo > hi` or either bound is `NaN`.
- **Float-to-int casts (Rust Reference):** Since Rust 1.45, `x as i32` is saturating: `NaN as i32 == 0`, `+∞ as i32 == i32::MAX`, `-∞ as i32 == i32::MIN`. It is not UB, but a `NaN` position silently queries voxel `(0, 0, 0)` instead of failing visibly.
- **Denormals / subnormals (Dawson):** Numbers smaller than `f32::MIN_POSITIVE` (`1.175e-38`) lose mantissa bits down to `1.4e-45`. Exponentially damped velocities or filters that never clamp to zero decay into subnormals after ~90 half-lives. Dawson measured a **140-cycle penalty** on SSE `mulps` (Sandy Bridge) and up to **175× slowdown** (Core 2) on subnormals (and 370×–900× on legacy x87 NaN/Inf). Flush decaying physics states to `0.0` below a physical threshold (e.g. `v² < 1e-12`).

## Quaternions and angle wrapping

- **First-order update (`bodies.rs:6649`, `solver.rs:700`):** `q' = normalize(q + 0.5·h·[ω, 0]·q)`. Its error is `O((|ω|·h)²)`; at `h = 1/120` s and `|ω| = 10 rad/s`, `|ω|·h = 0.083 rad` (small, safe), but a fast spin (`|ω| = 40 rad/s` → `0.33 rad`) under-rotates unless exact SO(3) `exp` (`joints.rs:239` `quat_integrate`: `[ω̂·sin(θ/2), cos(θ/2)] * q`) is used.
- **Guarded normalization:** Always guard `len > 1e-9` and fall back to `[0, 0, 0, 1]`. Dividing by `l` without a guard (`bodies.rs:6657`) produces `NaN` if `q` is ever zeroed or overflows to `inf` (`inf / inf = NaN`).
- **Hemisphere consistency:** `q` and `-q` represent the same 3D rotation. Before blending (`nlerp` / `slerp`) or extracting angular error (`q_curr * conj(q_target)`), flip the sign if `dot(qa, qb) < 0` (or `qe[3] < 0`) to take the short path (`main.ts:1884`, `living.rs:1199`).
- **Angle wrapping:** Never wrap with `while a > PI { a -= TAU; }` (`joints.rs:260`, `drive-cam.ts:100`): it loops forever on `±INFINITY` and hangs when `|a| ≥ 2²⁴ · TAU ≈ 1.05e8` (where `a - TAU == a` in `f32`). Use:

```rust
fn wrap_pi(a: f32) -> f32 {
    if !a.is_finite() { return 0.0; }
    let r = (a + PI).rem_euclid(TAU) - PI;
    if r == -PI { PI } else { r }
}
```

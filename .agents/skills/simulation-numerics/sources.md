# Simulation numerics sources: what was opened, and what wasn't

Read 2026-12-01 for #304. **Opened** means the page or PDF text was fetched and read directly. **Snippet** means only a search summary was seen. **Recall** means textbook knowledge not re-read for this version. Quote only what is Opened; use no number from a Snippet or Recall line as a constant.

## Time integration, fixed timestep and damping

| Source | Used for | Verdict |
|---|---|---|
| Glenn Fiedler, ["Fix Your Timestep!"](https://gafferongames.com/post/fix_your_timestep/) (2004) | Fixed accumulator loop, spiral of death, `frameTime > 0.25` clamp, render interpolation `alpha = accumulator / dt` | Opened |
| Glenn Fiedler, ["Integration Basics"](https://gafferongames.com/post/integration_basics/) (2004) | Explicit Euler constant-accel error (`450 m` vs `500 m` at `dt = 1`), damped spring blow-up (`k = 15, b = 0.1, dt = 1/100`), semi-implicit Euler | Opened |
| Erin Catto, ["Solver2D"](https://box2d.org/posts/2024/02/solver2d/) (2024) | PGS, TGS, NGS, Soft Step (`biasRate`, `massCoeff`, `impulseCoeff`), relaxation pass, local contact updates across substeps, XPBD large-coordinate `deltaPosition` fix (30 km ragdoll test) | Opened |
| Erin Catto, [*Soft Constraints*](https://box2d.org/files/ErinCatto_SoftConstraints_GDC2011.pdf) (GDC 2011 slides) | Explicit Euler always blows up at `ζ = 0`, semi-implicit Euler rule of thumb "at least 4 time steps per period", implicit Euler unconditional stability and equivalence to soft constraints | Opened |
| Box2D v3 Docs, [Simulation](https://box2d.org/documentation/md_simulation.html) | Recommended `1/60 s` step (`≤ 1/30 s`), 4 substeps default (240 Hz), 8 substeps (480 Hz) for stiff mechanisms | Opened |
| Macklin, Storey, Lu, Terdiman, Chentanez, Jeschke & Müller, [*Small Steps in Physics Simulation*](https://mmacklin.com/smallsteps.pdf) (SCA 2019) | Substeps vs iterations (`O(h²)` positional error), cloth 1×30 (`12.4 ms`) vs 30×1 (`13.5 ms`), 1:100,000 chain (`322.1 m` vs `3.2 m`), 1:1,000 chain (`17 ms` 500 iters vs `6 ms` 100 substeps) | Opened |
| Rory Driscoll, ["Frame Rate Independent Damping using Lerp"](https://www.rorydriscoll.com/2016/03/07/frame-rate-independent-damping-using-lerp/) (2016) | `Lerp(a, b, 1 - exp(-lambda * dt))` and `Pow(smoothing, dt)` vs broken `Lerp(a, b, r)` and `Lerp(a, b, r * dt)` | Opened |
| NVIDIA, [PhysX 5.4.1 Vehicle Guide](https://nvidia-omniverse.github.io/PhysX/physx/5.4.1/docs/Vehicles.html) | Explicit suspension stability `period / timestep > 5` | Opened |
| Hairer, Lubich & Wanner, *Geometric Numerical Integration* | Symplectic integrators conserving a modified (shadow) Hamiltonian; RK4 non-symplectic energy drift; exact `ω·h < 2` and RK4 `2√2` stability regions | Recall |

## Floating point, precision and stability

| Source | Used for | Verdict |
|---|---|---|
| Bruce Dawson, ["Don't Store That in a Float"](https://randomascii.wordpress.com/2012/02/13/dont-store-that-in-a-float/) (2012) | Float clock precision (`3.8 µs` at 1 min, `0.24 ms` at 1 h, `7.8 ms` at 1 day / `65,536 s`, `62.5 ms` at 1 week), catastrophic cancellation on timestamps | Opened |
| Bruce Dawson, ["Comparing Floating Point Numbers, 2012 Edition"](https://randomascii.wordpress.com/2012/02/25/comparing-floating-point-numbers-2012-edition/) (2012) | `sin(f32(π)) = -8.74e-8` cancellation, absolute vs relative vs ULP comparison rules | Opened |
| Bruce Dawson, ["That's Not Normal–the Performance of Odd Floats"](https://randomascii.wordpress.com/2012/05/20/thats-not-normalthe-performance-of-odd-floats/) (2012) | Denormal penalties: 140-cycle `mulps` on Sandy Bridge, 175× worst-case on Core 2 SSE, 370×–900× x87 NaN/Inf slowdowns | Opened |
| David Goldberg, ["What Every Computer Scientist Should Know About Floating-Point Arithmetic"](https://docs.oracle.com/cd/E19957-01/806-3568/ncg_goldberg.html) (1991, Oracle edition) | ULPs vs relative error, `0.5` ULP round-to-nearest bound, guard digits, catastrophic cancellation | Opened |
| Rust `std` [`f32` documentation](https://doc.rust-lang.org/std/primitive.f32.html) | `f32::mul_add` single rounding (`(1+eps).mul_add(1-eps, -1) == -eps²`), NaN bit-pattern non-determinism, `min`/`max` ignoring NaN vs `clamp` propagating NaN | Opened |
| Rust Reference, [Operator Expressions (`as` casts)](https://doc.rust-lang.org/reference/expressions/operator-expr.html) | Saturating `float as int` semantics (`NaN -> 0`, `±∞ -> MAX/MIN`), exact `f32 -> f64`, roundTiesToEven `f64 -> f32` | Opened |

## Determinism and WebAssembly

| Source | Used for | Verdict |
|---|---|---|
| Glenn Fiedler, ["Floating Point Determinism"](https://gafferongames.com/post/floating_point_determinism/) (2010) | Compiler/ISA/FMA/transcendental divergence, IEEE-754 destination precision rules, lockstep constraints | Opened |
| Bruce Dawson, ["Floating-Point Determinism"](https://randomascii.wordpress.com/2013/07/16/floating-point-determinism/) (2013) | `a*b + c*d` FMA non-zero cancellation example, `rcpps`/`rsqrtps` hardware variance, `fsin` vs `libm` divergence | Opened |
| Erin Catto, ["Determinism"](https://box2d.org/posts/2024/08/determinism/) (2024) | 4 determinism levels (algorithmic, multithreaded, cross-platform, rollback), Falling Hinges CI test (`310` / `0x5e70e5fe`), bit-array merge over `atomic_fetch_add`, `-ffp-contract=off`, custom `atan2f`, deterministic `sqrtf` | Opened |
| Jolt Physics, [Architecture — Deterministic Simulation](https://raw.githubusercontent.com/jrouwe/JoltPhysics/master/Docs/Architecture.md) | `CROSS_PLATFORM_DETERMINISTIC` (~8% slower), 14 CI targets including `wasm32`/`wasm64` in Node, custom trig/sort/heap/hash, FTZ/DAZ consistency | Opened |
| Rapier Docs, [Determinism](https://rapier.rs/docs/user_guides/rust/determinism/) | Local vs cross-platform (`enhanced-determinism`), `ComplexField` over `std` trig, `simd8` as separate determinism domain | Opened |
| WebAssembly Core Spec, [Numerics — NaN Propagation](https://webassembly.github.io/spec/core/exec/numerics.html) | Non-deterministic NaN sign and non-canonical arithmetic NaN payloads outside the deterministic profile | Opened |
| WebAssembly [Relaxed SIMD Proposal Overview](https://raw.githubusercontent.com/WebAssembly/relaxed-simd/main/proposals/relaxed-simd/Overview.md) | Host-dependent non-determinism of `relaxed_madd`, `relaxed_min/max`, `relaxed_trunc` | Opened |

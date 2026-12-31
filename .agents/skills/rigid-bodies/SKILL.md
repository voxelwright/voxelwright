---
name: rigid-bodies
description: "Rigid bodies, voxel contacts, sequential impulses, joints, fracture, structural support, and debris. Load before editing core/src/bodies/ or solver."
---

# Rigid bodies, contacts, and destruction

Discipline skill for rigid-body mechanics, contacts, joints, structural support, and debris in `engine/core/src/bodies/`, `joints/`, `support/`, `solver.rs`, and `broadphase.rs`. Related skills own tyres/suspension (`vehicle-dynamics`), Wasm hot loops (`rust-wasm-core`), stepping/floats (`simulation-numerics`), and perf budgets (`performance`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/state.md](references/state.md): mass properties, inertia frames, quaternion steps, gyroscopic terms, damping, sleeping/waking.
- [references/contacts.md](references/contacts.md): broadphase, voxel point contacts, manifolds and persistence, tunnelling, speculative CCD.
- [references/solvers.md](references/solvers.md): sequential impulses, warm starting, Baumgarte/split/soft step, TGS, XPBD, AVBD, restitution, friction, mass ratios, joints.
- [references/destruction.md](references/destruction.md): structural support, fracture, cells into bodies, debris budgets/lifetimes, multiplayer authority.

Non-negotiables: conserve linear and angular momentum through contacts and splits unless energy input is explicit; use **cells (10 cm), seconds, and kilograms**.

## Ground truth

- **Units (`engine/core/src/bodies/mod.rs`, `kinds.rs`):** `1 cell = 10 cm` (`1 litre`), `G = 98.0 cells/s²`, `STEP = 1/120 s`. `weighs` is mass relative to water (steel = 7.8 kg/cell), inertia is `kg·cell²`, impulse is `kg·cells/s`.
  - `1 m` = `10 cells`; `120 cells/s` = `12 m/s` (`43 km/h`, 1 cell/step at 120 Hz); `1 m/s` restitution threshold = `10 cells/s`; Box2D/Jolt `0.03–0.05 m/s` sleep = `0.3–0.5 cells/s`; `0.02 m` slop = `0.2 cells`; `3 m/s` push-out cap = `30 cells/s`.
- **Main solver (`Bodies::advance` / `Bodies::step`, `bodies/solver_step/mod.rs`):** Fixed `STEP = 1/120 s` accumulator (`owed`), capped per call (`STEPS = 3` when > `MANY = 48` awake, `FEW_STEPS = 5` for vehicles or > 2 awake, `8` otherwise; `world_dt <= 0.1 s`). Runs motors (`engine/core/src/bodies/living/`), buoyancy, incremental `DynamicBvh` (`broadphase.rs`), discrete world/pair touches + 3D Amanatides-Woo DDA swept TOI speculative CCD (`bodies/vehicle.rs` `sweep_world_point` with nose-only `>= 1.45 cells/step` thick-wall sweep and velocity-oriented probe strips, `hull::meet_speculative`, `hull::meet_body_speculative`, `hull::meet_post_speculative`, `Body::ray_cell`), touch pruning (`keep` <= `KEPT = 16`), then unified per-island adaptive substepped TGS-Soft/XPBD (`1–6` substeps, 4-wide `simd128` contact batches in `simd.rs` + interleaved `JointSet` in `joints/solver.rs`, `ManifoldCache` warm start in `solver.rs`, `4,096` per-island push cap, zero-`libm` `math.rs`), breaking, rest, and per-island sleep (`bodies/sleep.rs`).
- **Solvers across the engine:**
  | System | Location | Step | Method |
  |---|---|---|---|
  | Debris, props, cars, people, joints | `bodies/solver_step/mod.rs`, `simd.rs`, `joints/solver.rs` | Fixed `1/120 s` (`1–6` adaptive substeps/island) | Per-island TGS-Soft/XPBD, 4-wide SIMD contacts + interleaved joints, swept TOI CCD, `ManifoldCache` |
  | Ragdolls | `ragdoll/sim.rs`, `ragdoll/math.rs` | Fixed `240 Hz` (`RAGDOLL_STEP = 1/240 s`; inter-ragdoll & sleep at 60 Hz) | Dedicated XPBD solver |
  | Projectiles | `ballistics.rs` | Capped `world_dt` with substeps | Swept rays/spheres (`dda_ray_ex`, `swept_sphere_dda`) |
  | Eye-candy rubble | `engine/page/avbd-rubble.ts` (GPU) | Fixed-increment accumulator (`>= 1/240 s`, capped `1/30 s`, frozen when paused) | Cosmetic penalty Jacobi (AVBD-inspired); never read back to simulation |
  | Structural support | `support/mod.rs`, `support/far.rs`, `support/sync.rs` | Time-sliced `60 Hz` queue (`SupportJob`) | Exact integer reach/load/topple rule (machine-deterministic); deferred gather/solve, overlapping box merge, `Ground::edit_gen` + `recent_mutations` revalidation (`revalidate_loose`), and 1 heavy release per `advance` call (`#1924`) |
- **World & vehicle interaction invariants:**
  - **Roads (`#1418`):** Only intact asphalt columns support the surveyed road profile (visual road slabs stay outside the solver). In `engine/core/src/bodies/living/`, pooled water lowers wheel grip and adds `v²` drag; verify with `bodies/road_tests.rs`.
  - **Soft foliage (`#1447`):** `Ground::stops` (not `Ground::solid`) governs contacts, rays, wheels, ragdolls, sleep support, and cell settling. Materials with `gives_way` (leaves) apply proportional drag instead of stopping bodies; cars above `TEARS` (`40 cells/s`) tear foliage and emit leaf dust (`bodies/tests/foliage.rs`). Rubble still heaps on leaves (`settle.rs` `full`).
  - **Crash faces, street fronts, trees, and wall-steer (`#2590`):** `Bodies::meetings` scales loose-body hits by actual velocity change, arms post-impact lateral grip yield (`impact_slip_loss`) only from contact-imparted `delta_yaw` / heavy slams, and gates belly crushes under `BELLY_CRUSH_FROM = 120 cells/s`; `Hull::keep_crush` preserves crushed faces across carves and `living_repair` backs restored hulls clear of walls. `Front` (`bodies/vehicle.rs`) fits a line across pilaster/jamb relief (`<= 0.7 m`, `FRONT_RELIEF`) and off-grid street angles (e.g. Clay St `9.4°`) so cars scrape cleanly (`SCRAPE_SIN` / `GLANCE_SIN`, `meet_whole` with speed-faded frontal pitch and single per-step `push_y`, `BESIDE`) instead of snagging or flipping (`bodies/tests/knocks.rs`, `node engine/test/crash-lab.mjs`). Static wall scrape friction (`solver_step/islands.rs`) tapers smoothly from `0.24` (`<= 120 cells/s`) to `0.12` at high speed while keeping overturned roofs/fallen bikes and car-vs-car contacts at `0.24`. `meet_trunks` (`bodies/trunk.rs`) breaks saplings by diameter³ energy and stops cars on mature trunks. `steer_off` (`bodies/living/vehicle/steering.rs`) assists nose-on wall escape below `16 km/h`.
- **Ownership & authority:** `Body::new` and `carve::rebuild_physics` compute mass/inertia; `support/mod.rs` decides detachment; `bodies/breakup.rs`/`release.rs` spawn bodies; `Bodies::rest` lays settled cells back (keeping stiff non-masonry whole via `stiff_stays_whole` when supported; spilling excess as `lay_spilt` rubble); `bodies/sleep.rs` is the sole owner of sleep/wake (`holds`, `settle`, `rouse`, `wake_in_aabb`, `wake_in_water`, `take_out`, `asleep_unsupported`). In multiplayer, `engine/world.ts` is the sole authority (`MOVES`, `BORN`, `GONE`, `EDIT`).
- **Fast demolition, support & sleep diagnostics (`guide/perf-lab.md`):** Iterate on demolition performance, support drain/reopenings, forced flushes, `paged_stall`, and `asleep_unsupported` natively on CPU with `npm --prefix engine run -s perf -- sim-lab --scenario all --causes` and gate changes before GPU runs with `npm --prefix engine run -s perf -- sim-gate` (no browser/GPU), attribute exact trigger causes via `bodies::anomalies` (`engine/core/src/bodies/anomalies.rs`, `bodies_anomalies_*` decoded by `engine/page/anomalies.ts`), and verify browser hit-to-screen latency, support transitions, and causes with `npm --prefix engine run -s perf -- damage run --scene drive --dist <dist> --impacts --transitions --causes`.

## Rules

1. **One owner for mass properties in body space.** Compute inertia in body axes (cube self term `m/6` + parallel axis) and transform via `R I⁻¹ Rᵀ` (`Body::turn_resist`). Keep `Body::new` and `carve::rebuild_physics` aligned (test identical cells produce identical `inv_inertia`).
2. **Integrate in a fixed order at a fixed step.** Semi-implicit Euler (velocity from forces, then position from new velocity) on a fixed accumulator (`STEP = 1/120 s` for bodies, `RAGDOLL_STEP = 1/240 s` for ragdolls, `>= 1/240 s` accumulator for cosmetic `avbd-rubble.ts`). Never feed raw variable frame `dt` directly into body contacts or impulses (projectiles in `ballistics.rs` substep capped `world_dt`).
3. **Renormalize quaternions every step.** Integrate world-frame `spin` (`q += ½·h·ω·q`) and normalize on every write (`step`, `set_pose`, `squared`). Note storing `ω` omits gyroscopic precession (intentional for stability; never add naive explicit gyroscopic torque).
4. **Damping is a rate with units, applied once.** Bodies apply spin damping `× (1 - 0.4·h)` once per step and zero linear damping (drag comes from contacts, water, and `bodies/living/vehicle/brakes.rs`). Cosmetic GPU rubble uses frame-rate-safe `exp(-k·dt)`. Never hide solver jitter with extra damping.
5. **Clamp accumulated impulse, never the iteration increment.** `push_touch` clamps total normal `pushed >= 0` and total tangent impulse so later iterations can unwind early overshoots.
6. **Warm start from persistent feature keys, scaled.** `contact_feature_key` keys on quantized body-local point + face (lower body ID first for pairs), scaled by `DEFAULT_WARM_START_SCALE` (`0.85`), loaded once per step via `ManifoldCache::warm`, skipping living bodies and fresh impacts (`t.closing > -40.0`).
7. **Compute restitution once from pre-solve approach speed.** Populate `rebounds` before warm starting (`0.1` for vehicles > `50 cells/s`, `0.12` for non-living > `40 cells/s`, `0` for walkers) so later solver iterations do not cancel the bounce.
8. **Resolve overlap without adding velocity, using slop and a cap.** Positional easing moves `pos` by `(depth - 0.05) * 0.2` capped at `0.3 cells/step` (`36 cells/s`), once per face (deepest contact), never injecting penetration depth into `vel` or `spin`.
9. **Bound Coulomb friction by the current normal impulse as a circle.** Clamp both tangent axes jointly against `rub * now` (circular friction cone, never independent per-axis pyramid clamps).
10. **Match substeps and conditioning to touching mass ratios.** Rely on the unified per-island adaptive substepped TGS-Soft/XPBD solver (`2–6` substeps + grounded shock conditioning + `4,096` push cap) and keep debris lumps (`SMALL`) out of lump-lump pairs.
11. **Guard high-speed contacts with swept CCD.** At `120 Hz`, `> 120 cells/s` (`43 km/h`) tunnels a 10 cm wall in one step. Keep discrete contacts paired with `sweep_world_point` / `hull::meet_speculative` / `Body::ray_cell` and discard untriggered speculative contacts post-solve.
12. **One sleep/wake owner; nothing sleeps unsupported.** All `.asleep` writes, wakes (`rouse`, `wake_in_aabb`, `wake_in_water`, `lets_go`), removals (`take_out`), and cell-rest checks (`lies` transitive check so nothing solidifies onto a car/crate/ghost) go through `bodies/sleep.rs`. Every contact/sleep test and soak enforces `Bodies::asleep_unsupported() == 0` (`engine/test/soak-faults.mjs`).
13. **Never let coupled solvers fight.** Solve contacts and `JointSet` constraints interleaved inside the same island substep; avoid adding separate post-contact constraint loops that push bodies back into walls.
14. **One authority decides destruction.** `support/mod.rs` is integer-deterministic, while float impact thresholds (`knock > takes`, `push > HARD`) can diverge across clients. In multiplayer only `engine/world.ts` decides breaks and replicates state; cosmetic page sims (`avbd-rubble.ts`, `crash-opening.ts`) never feed gameplay.
15. **Preserve momentum on fracture and carve.** Split pieces inherit `v + ω × r` and `ω` (`bodies/carve.rs`, `shatter`); document any deliberate outward impulse explicitly (e.g. `shatter`'s `6 cells/s`).
16. **Every debris path enforces tier budgets and retirement.** Route spawns through `take`/`shatter`/carve/spawn obeying `set_budget` (`max_bodies`, `DEBRIS`, `CRASH_LUMPS`, `WHOLE`, `OLD`, `rest_budget`, `retire_oldest_debris_for` without waking parked vehicles below or retiring freshly spawned pieces).
17. **Name the solver honestly.** Doc comments must match the algorithm actually executing (e.g. `avbd-rubble.ts` is AVBD-inspired penalty Jacobi without graph-coloured stiffness ramping).

## Review rubric

Read `Bodies::step` end to end before judging changes inside it:
1. **Units & step:** convert every constant to cells/s/kg; identify fixed vs substepped vs cosmetic timing.
2. **Mass & momentum (Rules 1, 15):** verify single mass/inertia ownership and linear+angular momentum conservation on splits.
3. **Integration & damping (Rules 2–4):** check fixed `STEP`, quaternion normalization, single damping rate, and justify any direct `vel`/`pos`/`rot` write.
4. **Contact loop (Rules 5–10):** verify accumulated clamp, persistent warm-start key, pre-solve restitution, velocity-free ease cap, circular Coulomb friction, and island mass ratios.
5. **CCD, sleep, budgets & authority (Rules 11–14, 16):** verify speed × `STEP` vs 10 cm walls, `sleep.rs` wake/support invariants (`asleep_unsupported == 0`), tier debris caps, interleaved joints, and zero client-only gameplay decisions.

Report each finding with `file:line`, class (`bug`, `chain risk`, `design choice`), rule number, evidence, player effect, smallest fix, and confidence.

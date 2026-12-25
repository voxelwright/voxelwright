---
name: visual-effects
description: "GPU/CPU particles, sparks, smoke grid, explosion billows, rain, tracks, and bloom under TAA. Load before editing VFX passes."
---

# Visual effects

Discipline skill for cheap, temporally stable, readable, and honest VFX. Frame lighting, depth conventions, TSR/TAA, and tone mapping live in `rendering`; WebGPU traps and timing in `raw-webgpu`; hot-path allocations/uploads in `performance`; rubble physics in `rigid-bodies`; fixed stepping and float hygiene in `simulation-numerics`; accompanying audio in `game-sound`. Fire simulation (`engine/core/src/fire.rs`) belongs to core; only rendering is in scope here.

Depth lives in `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): active systems, draw order, clocks, HDR vs bloom, persistent state, and unused code.
- [references/particles.md](references/particles.md): fill rate, blending, soft particles, sorting, TAA, budgets, GPU simulation.
- [references/smoke-and-fire.md](references/smoke-and-fire.md): fluid grids, billows, explosion curves, fire look, effect lights.
- [references/marks-and-screen.md](references/marks-and-screen.md): decals/marks, rain, screen effects, camera shake, flash safety.

## Ground truth (detail in references/facts.md)

- **Units:** 1 cell = 10 cm; `G = 98` cells/s²; effects step on clamped frame `dt <= 0.1` s.
- **Active systems:** GPU compute crumbs (`engine/page/crumbs.ts`, 16,384); CPU-sorted puffs (`engine/page/puffs.ts`, 3,072 total including up to 384 from the 32³ `engine/page/smoke-grid.ts`); analytic age-driven explosion billows & 3D flame tongues (`engine/page/billows.ts`, 8 blasts); combat primitives (8,192); tracks, under-car shadows, analytic road marks in the march, grass bend/scorch masks, and post-tonemap rain. (`createGpuParticles`'s 65,536-particle system is test-only, never called by the page.)
- **Compositing & TAA:** All pre-TAA in linear HDR except rain. Mixed premultiplied and straight alpha (new work uses premultiplied). Puffs and combat fade softly against reversed-Z `depth32float`; billows do not. `engine/page/taa.ts` owns a continuous `[0, 1]` `r8unorm` reactive mask (`REACTIVE_FORMAT`, `TaaPass.reactiveTarget`) max-blended by `engine/page/puffs.ts`, `engine/page/billows.ts`, and `engine/page/froxel-fog.ts`; `engine/page/billows.ts` also writes analytic prev-frame motion vectors (`prevClip` / `evalTonguePose`) for 3D flame tongues.
- **Time:** World-clock effects (`dt * worldRate`, rewind `clock - born`, `#452`) — fire, spray, gather, car smoke, rain, billows, and puffs — scale with `worldRate`, pause cleanly when frozen, and rewind together on `setClock`. Weather, cleave, and rewind's own UI look step on raw `dt`; water, clouds, marine fog, and froxels use wall-clock seconds.
- **Budgets & multiplayer:** Fixed pools (overflow evicts oldest), zero GPU readbacks, purely cosmetic/page-local (gameplay never reads VFX state back).

## Rules

1. **Effects are cosmetic and told, never decided.** Spawn VFX from authoritative world facts (burst, break, fire); gameplay and AI never read particle lists back or clients diverge across frame rates and peers. *Spot:* gameplay reading shocks, puff positions, or crumb bounces.
2. **One clock per effect — the world's — and spawn on the clock that ages.** Pause, slow motion (`0.15×` weapon wheel), and rewind must scale spawning, motion, and ageing together so frozen time never piles up unaged puffs. *Spot:* any world-effect spawner or `step(dt)` fed raw `dt`, `performance.now()`, or decrementing lifetimes when `worldRate == 0`. *Exception:* explicit UI/rewind visuals that document why they run on raw `dt`.
3. **Rates per second, frame-rate independent, with a ceiling.** Use `exp(-k * dt)` or clamped linear steps so 30, 60, and 120 fps match and a 100 ms hitch never teleports sparks or drains emitters. *Spot:* per-frame decay (`*= 0.98`), unclamped `1 - k * dt`, or per-frame spawn counts. (See `simulation-numerics`.)
4. **Share world units (`G = 98` cells/s²); name any drag or buoyancy.** Debris must fall with rubble beside it; slower sparks/embers or rising smoke are explicit drag/buoyancy, never a second gravity constant. *Spot:* stray `9.8`, `9.81`, or ad-hoc gravity literals.
5. **Overdraw is the cost; budget screen coverage, not particle count.** One camera-filling soft smoke column hurts a phone worse than 10,000 distant crumbs. Cap near-camera quad coverage or render heavy soft smoke at half/quarter res. *Exception:* opaque depth-writing crumbs (vertex-bound).
6. **Premultiplied alpha everywhere.** `src + dst * (1 - src.a)` handles alpha coverage and additive glow in one pass and filters/downsamples without dark or bright fringes. *Spot:* new `src-alpha / one-minus-src-alpha` translucent pipelines.
7. **Soft intersections and matching depth decode.** Fade translucent sprites continuously against scene reversed-Z `depth32float` (`NEAR / d`, `rendering` Rule 4), scaling UVs by active sub-rect `uvScale` rather than full allocated `textureDimensions`. *Spot:* hard quad intersections or standard-Z depth decodes.
8. **Order is a choice: sort within a pass and know cross-pass order.** Fixed pass order is billows -> puffs -> combat -> fog; keep sorting consistent so translucent layers never pop dark-to-light as particles cross.
9. **Every pre-TAA effect tells TSR/TAA what it is.** Write analytic motion vectors where a mesh/tongue has coherent velocity (`engine/page/billows.ts`), and max-blend continuous reactive weights into `TaaPass.reactiveTarget` (`r8unorm` in `engine/page/taa.ts`, as `engine/page/puffs.ts`, `engine/page/billows.ts`, and `engine/page/froxel-fog.ts` do) so alpha-blended smoke/sparks weaken history instead of ghosting on the background surface's motion vector. *Spot:* a new pre-TAA blended pass writing neither velocity nor reactive weight.
10. **HDR values mean something; save peak luminance for the flash.** Compute histogram auto-exposure (`engine/page/glow/exposure.ts`) is ON by default (anchored in daylight by its deadband), so HDR values above the bloom threshold glow and extreme values drive eye adaptation. Reserve peak emissive for the instantaneous primary flash within the first quarter of lifespan so combat stays readable. *Spot:* `clamp(..., 1.0)` killing spark bloom, or uncalibrated emissive literals not compared against fire (`9.2`) and bloom threshold.
11. **Light goes both ways.** Major emissive bursts cast real local lights (budgeted per tier; fireballs light only above heat `0.16`, max 6); lit smoke and debris sample `sunlit` and local lights so shadowed smoke stays dark.
12. **Shape over time is the effect.** Anticipation, sharp early peak, clean dissipation so the ground reads again. Pure age-function effects (`engine/page/billows.ts`) are deterministic, rewindable, and testable; avoid linear mush fades.
13. **Every pool has a tier-aware budget and clean eviction.** Phone memory is bounded by iOS WebKit's 2048 MiB jetsam ceiling (guarded by `engine/test/webkit-footprint.mjs` and `performance`). Read caps from `BUDGET` and prefer evicting distant/faded entries over hero foreground effects.
14. **Know whether you are building a fluid or a flow.** `engine/page/smoke-grid.ts` advects density and temperature (not velocity) with 3 warm-started SOR iterations; label cheap flow fields honestly and add vorticity/pressure work only if visuals and budget justify it.
15. **Marks belong to the surface and decay.** Prefer surface-shaded analytic marks (footprint-filtered in the march) over floating quads; every mark buffer (`engine/page/grass.ts` scorch/bend, tire tracks) must have a finite lifetime and clean realm-reset clear.
16. **Screen effects respect eyes and stomachs.** Never exceed 3 large-area flashes per second (WCAG 2.3.1: `>= 10%` luminance delta over `>= 25%` of a 10° visual field). Drive camera shake from decaying quadratic `trauma^2` sampled from smooth noise — never `Math.random()` per frame, and never shift aim off target.
17. **Name what runs.** Verify call sites before extending code or comments (`createGpuParticles`, `hole`, cleave `shake`/`exportBitmask` are unused on the live page; stale comments claiming puffs ignore TAA are outdated).

## Review rubric

Read the effect, its spawner, and its draw calls in `games/voxels-world/places/sf/main/` (`frame-scene.ts`, `frame-overlays.ts`, `frame-post-fx.ts`) freely first, then verify:
- Units (`G = 98`), world-clock (`worldRate`) behaviour under pause/slow-mo/rewind, and frame-rate/hitch invariance (Rules 1–4).
- Worst-case overdraw, premultiplied alpha, reversed-Z soft fade + `uvScale`, pass order, and TAA reactive mask / motion vectors (Rules 5–9).
- HDR peak calibration against auto-exposure/bloom, bidirectional lighting, lifetime curve, `BUDGET` caps, mark decay, flash safety, and live call sites (Rules 10–17).
- Inspect full-size frames **in motion** as well as still (stills hide ghosting). Report findings with `file` + symbol, class (`bug` | `chain risk` | `design choice`), rule, quoted evidence, visible player impact, smallest fix, and confidence.

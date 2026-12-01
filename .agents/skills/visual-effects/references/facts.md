# How the engine's effects work today (facts)

Read from the code on 2026-12-01 (#357), citing symbols rather than line numbers. Files are in `engine/page/` unless
named. If a fact here and the code disagree, the code wins: fix this file in the same pull request. How the frame
around the effects is drawn (targets, depth, TAA, tone map) is in `rendering/references/facts.md`.

## Units

1 cell = 10 cm. The world's gravity is `G = 98.0` cells/s² and its step `1/120` s (`engine/core/src/bodies.rs`).
Effects step on the page's frame time, not the physics step.

## Inventory

| System | File | What | Cap | Runs on |
|---|---|---|---|---|
| Crumbs | `crumbs.ts` | debris cubes, shards, splinters, sparks; carried cubes for `gather.ts` | `MOST = 16384`, `CARRIED_MOST = 4096` | GPU compute `cs_step_crumbs`, `drawIndirect`; CPU fallback |
| Puffs | `puffs.ts` | eye-facing quads: blast flash, fire, smoke, dust, fireballs, glints, spray, tyre smoke, exhaust | `MOST = 3072` in all; up to `GRID_PUFFS_MAX = 384` of them from the smoke grid (`Math.min(GRID_PUFFS_MAX, MOST - n)`) | CPU step and sort, GPU draw |
| Smoke grid | `smoke-grid.ts` | 32³ MAC grid of 8-cell cells (25.6 m) around fires | densest 384 cells become puffs | CPU |
| Billows | `billows.ts` | icosphere explosion cap 46, stem 14, skirt 24; fire-column smoke; flame tongues within 240 cells | `MAX_BLASTS = 8`, `MAX_TONGUES = 2048` | CPU packing and sort, GPU shading |
| Rubble | `avbd-rubble.ts` | glowing-edged boxes (physics is `rigid-bodies`) | `MAX_RUBBLE_BODIES = 4096` | GPU |
| Combat | `combat-tools.ts` | saber, tracers, rockets, lasers, sparks, flashes, cables | `MOST_PRIMS = 8192`, sparks 512 | CPU |
| Spells | `cleave.ts`, `rewind.ts` | cut ribbon and glint; rewind motes; screen effects through `glow.ts` `PostFx` | | CPU and GPU |
| Tracks | `tracks.ts` | skid ribbons, `LIFE = 18` s | `MAX_SEGS = 1024` | CPU |
| Under | `under.ts` | soft contact shadows under cars | 16 | CPU |
| Marks | `marks.ts` | road paint and rails, shaded inside the march with footprint filtering | squares of 256 cells | GPU in the march |
| Grass marks | `grass.ts` | burnt, ember and flattened masks; blast bend `setShock` | 128² patch | GPU |
| Rain | `glow.ts` `RAIN`; `cockpit.ts` | two additive streak layers after the tone map; windscreen drops on a 2D canvas (`MAX_DROPS = 220`) | | GPU; Canvas2D |
| Unused | `gpu-particles.ts` `createGpuParticles` | 65,536-particle GPU system | | never called by the page, only by `engine/test/gpu-particles.mjs` (its culler and frustum helper are used) |

Steam from quenched fires arrives as `DUST` records (kind water and white) and is drawn as falling crumbs; fire
quenched by water volumes inside `fire.rs` `burn` loses its steam before it is recorded (#353's side).

Fire: the core sends up to 260 burning cells a frame (`engine/core/src/fire.rs` `SHOWN`); the page turns each into
`smoke.flame` puffs, smoke-grid heat and billow flame sites, and feeds them to GI (`giFlames`). Fire's simulation is
#353's.

## Draw order and blending (`main.ts` `frame`)

All effects draw into the render-size linear HDR target before TAA, except rain (after the tone map) and the cockpit
canvas (DOM, over everything).

1. March (road marks inside it), far model, cloud composite, marine fog (premultiplied).
2. Water: premultiplied, its own depth pre-pass. Grass and rubble: opaque, write depth.
3. One overlay render pass (`OVERLAY_STAGES`): `under` (multiplies), `tracks` (straight alpha; light spills
   additive), wheels, pieces, signs, people, `crumbs` (opaque, depth write, unsorted), then glass.
4. `smoke.draw`: billows first (straight alpha, no depth write, CPU-sorted, no soft fade), flame tongues (opaque,
   depth write); then puffs in a pass with no depth attachment, reading `to.depth` for a manual clip and soft fade
   (`fadeDist = clamp(radius * 1.4, 1.2, 18) + frontSpan`), premultiplied, CPU-sorted back to front.
5. `combat.draw`: no depth attachment, manual depth fade, premultiplied (alpha 0 adds light), unsorted.
6. Froxel fog over everything above (`dst * transmittance + inScatter`).
7. Spells: cleave ribbon (straight alpha) and glint (additive), rewind motes (additive), no depth test.
8. Velocity patch, TAA, then `glow.ts`: bloom, tone map (or `lastFx` with `PostFx`), then rain.

Blend conventions are mixed: premultiplied for puffs, combat, water and fog; straight alpha for billows, tracks and
the cleave ribbon.

## Effects and TAA

No effect writes a motion vector or a reactive mask. `fs_patch_vel` writes the sentinel `(2, 2)`, and TAA then skips
history, only where the final depth is nearer than the march's. Effects that write depth (crumbs, rubble, grass,
flame tongues) are therefore never smeared but never anti-aliased. Effects that do not write depth (puffs, billows,
combat, water, tracks, spells) keep the motion vector of the surface behind them and are blended with history taken
from where that surface was. Comments in `taa.ts` and `march-trace.ts` say water and puffs get the sentinel; the
code does not do that.

## Time

- Frame clock (`steer.ts` `stepFrameClock`): `dt = Math.min(0.1, gap / 1000)`.
- `worldRate = tempo.rate * spellRate` (cleave slows to 0.05, 0.3 and so on; rewind gives 0 unless live).
- On `dt * worldRate`: crumbs (`pendingDt` clamped to 0.1), puffs (the frame's `dt`, already ≤ 0.1), the smoke grid
  (`h = Math.min(dt, 0.1)`),
  tracks, grass, rubble (accumulated, at most 1/30 s a call), combat.
- On raw `dt`: cleave, rewind, gather, `lastBlast.t`, weather, and the fire and spray spawners (`smoke.flame`,
  `smoke.spray`), which keep spawning while the world is frozen.
- On wall-clock seconds: water, marine fog, clouds, froxels, rain, spell drawing.
- Billows are a pure function of `age = clock - born`; `puffs.setClock` forwards rewind's clock to billows only.
  That clock (`rewind.ts` `wt`) advances only in `rewind.record`, which `main.ts` calls only while something loose
  is moving (`r.state === 'live' && moving.size`), so with nothing moving a fireball stands still (#414).
  Puffs, the smoke grid and crumbs freeze instead.
- Pause returns before stepping and drawing.

## Lighting of effects

- Sun maps (`sunlit`): puffs, flowing water, grass, rubble. Not crumbs, billows, tongues or combat.
- Local lights: puffs (plus a forward-scatter rim), water, froxels. Not crumbs, billows, rubble, grass or combat.
- HDR values: smoke capped at 1.75; fire up to `(9.2, 4.9, 0.85)`; billow fire `(1.8, 1.45, 0.78) × 3.4`; combat
  saber core 5, laser `(8, 1.6, 0.8)`, rocket nozzle `(9, 4.5, 1.2)`; rubble embers `(4.2, 1.7, 0.25)`. Crumb sparks
  are clamped to 1.0 (`clamp(tone, vec3f(0.0), vec3f(1.0))`), below the day bloom threshold, despite a comment saying
  they bloom.
- Lights from effects: `smoke.lights` merges hot puffs (heat ≥ 0.16) into at most 6 flickering lights, base power ≤ 5.5 (times a flicker up to 1.04),
  range 95 to 280 cells; a blast flash lives 0.12 s, its heart 1.1 to 1.5 s. Puffs below heat 0.16 (blast glow,
  fire ambient) make no light. Combat and rubble make none. Light budgets by preset: extra lights 3, 8, 14.

## Spawning, budgets and overflow

- Sources: the core's records (`BURST`, `GONE`, `DUST`, `FIRE`, `FLOW`, moves) through `main.ts` and `shots.ts`;
  page tools (blast, cleft, spells, combat); cars (`living.ts` `fx`: tyre smoke, exhaust, tracks, sparks, crash).
- Caps are fixed constants, the same on phones as on desktops. Overflow overwrites the oldest: crumbs
  (`(next++) & (MOST - 1)`, a burst at most 1024), puffs (two rings, the first 384 slots for puffs living over
  8 s), billows (`blasts.shift()` past 8), rubble (oldest slab of 256), tracks, combat (oldest sparks past 512).
- No GPU-to-CPU readback in any effect the page runs; `water.ts` `brickForest.poll` has an asynchronous `mapAsync`
  readback, exercised by `engine/test/water-layers.mjs`.
- Uploads: crumbs only the new ring slice; puffs `n × 48` bytes a frame; billows `bCount × 64 + tCount × 32`.

## Motion of effects

- Gravity: crumbs 98 (plasma 72); rubble 98 (its header says 98.1); gather 98; combat sparks 98; molten sparks from
  puffs `rise: -48`; puffs otherwise rise at a per-puff constant.
- Crumbs: drag on sparks only (`1 - 0.65 * dt`); bounce off the depth buffer (restitution 0.42 debris, 0.62 sparks)
  and a 16 × 16 floor patch. Puffs: linear drag, a constant wind along +x, no collision. Combat sparks: no drag, no
  collision.
- Smoke grid: buoyancy 8 and `MAX_VEL = 14` in grid cells (0.8 m), wind (6, 0) in world cells/s (from
  `puffs.ts`), velocity damping 0.35; pressure by
  Gauss-Seidel SOR, `PRESSURE_ITERS = 3`, `SOR_OMEGA = 1.5`, warm-started at 0.72; semi-Lagrangian advection of
  density and temperature only (velocity is not advected); decay 0.06 and 0.32 per second; solids from the core's
  `world_solid_box`.
- Billows: radius `min(46, r (0.45 + 1.05 (1 − e^(−2.2 age)) + 0.10 age))`; skirt dissolves 1.3 to 3.6 s, stem 3.2 to
  7.4 s, cap 4.2 to 9.4 s, all gone at 11.5 s; fire-column smoke after 2.2 s.

## Marks and screen effects

- Road marks: analytic bands in the march, each pixel taking the share of its footprint the band covers; cut off past
  4000 cells. Tyre tracks: ribbons, 18 s. Scorch and flattening in grass never recover (ember cools in about 6 s);
  the blast bend (`setShock`) never decays. No general decal projector.
- Screen effects (`glow.ts` `PostFx`, `lastFx`): cleave (rings, dome, seam, fringe), blast (ink, white, blaze,
  shock ring), rewind (desaturation, wave, radial blur), and a singularity `hole` that is always 0. Driving: radial
  speed blur, drift blur, chromatic fringe, vignette (`lastRgb` and `lastFx` duplicate this with different constants).
- Camera shake: `drive-cam.ts` `shake` on impacts and landings; cleave's 30 Hz `jolt`; cleave's own `shake` is
  computed and ignored.
- Built and never used: `debris.spark` and the spark kinds, `tracks` light spills (`fx.light` is never called), the
  `hole` effect, `smoke-grid` `exportBitmask` (called only by `engine/test/volumetric-bitmasks.mjs`; the bitmask is
  rebuilt every step anyway).

## Shared worlds

Effects are simulated per page. In a shared world they are spawned from the world's records (blasts, bursts, dust,
fire, flows); car effects, gather, cleave and combat are local or switched off (`if (far)`). Gameplay reads no effect
output; the one coupling is `shocks` (pushed with every blast, read by people and traffic). `people.ts` drops shocks
older than 60 s in its own realms; on San Francisco's street they stay until reset or the realm is left.

## Switches

`?billows=0`, `?smokegrid=0`, `?avbd=0`, `?grass=0`, `?rain=`, `?fire=0`, `?taa=0`; the runtime `off` set
(`water`, `grass`, `avbd`, `under` (also hides tracks), `crumbs`, `crumbdepth`, `puffs`, `billows`, `flames`,
`combat`, `postfx`, `lights`, `taa`).

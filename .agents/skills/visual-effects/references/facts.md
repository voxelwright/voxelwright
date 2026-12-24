# How the engine's effects work today (facts)

Read from the code on 2026-12-01 (#357), by symbol. Files are in `engine/page/` unless named. The code is the
authority: if this file and the code disagree, fix this file in the same pull request. The frame around the effects
(targets, depth, TAA, tone map, anchors) is in `rendering/references/facts.md`.

This file holds only what no single effect file tells you: which systems exist and how they are fed, where they draw
relative to each other, which clock each one runs on, and what one assumes about another. Constants that one file
owns (a cap, a curve, a solver's iterations) are not repeated here; read the file.

## The systems

Crumbs (`crumbs.ts`, GPU compute, also draws `gather.ts`'s cubes); puffs (`puffs.ts`, CPU, sorted; it owns the smoke
grid `smoke-grid.ts` and the billows `billows.ts`); rubble (`avbd-rubble.ts`, GPU, physics in `rigid-bodies`);
combat primitives (`combat-tools.ts`); spells (`cleave.ts`, `rewind.ts`, and `glow.ts` `PostFx`); tracks
(`tracks.ts`); under-car shadows (`under.ts`); road marks (`marks.ts`, shaded inside the march); grass marks
(`grass.ts`); rain (`glow.ts`) and windscreen drops (`cockpit.ts`, a 2D canvas over the page).
`gpu-particles.ts` `createGpuParticles` runs in San Francisco (`games/voxels-world/places/sf/main/lazy-passes.ts`): a
blast's 3D shards (`debris-shards.ts`), its sparks and the jetpack's spray. A shard lands on the paged voxels, or lies on
what is drawn (a car's roof) for as long as that is there; the level ground plane is only for a page with no voxel world,
because it is as high as the ground under the player and a street is not level (#2590). Read `to.depth` within `to.size`
there too. `march.localLights` (a share of 0.4: nothing shades a shard, and the bloom takes a bright one for a lamp) and
`march.overlayAmbient` light the shards at night.

## How they are fed

- From the core's records, through `main.ts` and `shots.ts`: bursts, settled pieces, dust, fire (up to 260 burning
  cells a frame from `fire.rs`), flows and moves. Steam from quenched fire arrives as `DUST` of kind WATER, which
  `crumbs.ts` `dust` hands to `puffs.ts` `steam` (rising pale puffs, not crumbs; #414); fire quenched by water volumes inside `fire.rs` `burn` loses its steam before it is recorded (#353's
  side).
- From the page: tools (blast, cleft, spells, combat) and cars (`living.ts` `fx`: tyre smoke, exhaust, tracks,
  sparks, crash). Car scrapes (`living.ts` `fx.sparks`) and street crashes (`street.ts` `onCrash`) call `debris.spark`, emitting linear HDR glowing streaks that bloom.
- Caps are fixed constants, the same on a phone as on a desktop; overflow overwrites the oldest. No effect the page
  runs reads back from the GPU.

## Where they draw (`main.ts` `frame`)

All before TAA, in render-size linear HDR, except rain (after the tone map) and the cockpit canvas:
march (road marks inside), far model, clouds, marine fog; water; grass and rubble (opaque); one overlay pass
(under, tracks, wheels, pieces, signs, people, crumbs, glass); flame tongues then billows, then puffs (a pass with no
depth attachment, fading against `to.depth` by hand); combat (likewise); froxel fog over all of it; spells; TAA;
`glow.ts`.

- Blending is mixed: premultiplied for puffs, combat, water and fog; straight alpha for billows, tracks and the
  cleave ribbon. Billows write no depth, so a puff behind a billow draws over it.
- TAA: no effect writes a motion vector or reactive mask. Depth-writing effects (crumbs, rubble, grass, tongues)
  get the sentinel and skip history; the rest keep the vector of the surface behind them. Comments in `taa.ts` and
  `march-trace.ts` claim water and puffs are excluded; they are not.
- Crumbs bounce off `to.depth` within the active picture (`depthSize` from `to.size`, #467).

## Clocks

- `steer.ts` caps the frame's `dt` at 0.1 s. `worldRate = tempo.rate × spellRate` (cleave's slow motion, rewind's 0).
- On `dt × worldRate` (#452): crumbs, puffs, the smoke grid, tracks, grass, rubble, combat, `gather`, screen rain
  (`rainTime` passed to `blit`), and the fire/spray/car-smoke spawners (`smoke.flame`, `smoke.spray`, `smoke.setRate`),
  which skip spawning when `worldRate <= 0`.
- On raw `dt`: cleave, rewind, `lastBlast`, weather.
- On wall-clock seconds: water, marine fog, clouds, froxels, spell drawing.
- Billows and puffs both evaluate `age = clock − born` on rewind's clock (`puffs.setClock`, #452). `main.ts` advances
  `rewind.record` whenever `r.state === 'live'` (even with nothing loose moving), so billows no longer freeze when
  `moving.size === 0`; rewind eases across quiet stretches (~0.2 s) and scrubs billows and puffs together; letting go
  calls `pruneAfter(t)` so blasts, flame sites, and puffs born after the rewind point never replay.

## Light and brightness

- Lit by the sun maps: puffs, flowing water, grass, rubble. By local lights: puffs, water, froxels. Crumbs, billows,
  tongues and combat get neither.
- Brightness is set against fixed exposure and the bloom threshold (for emissives 1.9 by day with a 0.48 knee, 1.10 at
  night after exposure, `probe/gpu.ts` `BLOOM_*`, #810): fire puffs peak near 5.8 with emission-absorption optical thickness (and skip redundant blast fireball
  billboards when 3D billows are enabled), billow fire peaks near 3.5 in hot crevices while outer lobes cool to dark
  soot, and combat cores reach 3 to 9. Crumb sparks peak at about 5 in linear HDR and bloom (#467).
- Effects add light only through `smoke.lights`: hot puffs (heat ≥ 0.16; flame puffs spawn at 0.44, blast ember puffs at
  0.42) merged into at most 6 lights, within the preset's extra-light budget (`lights.ts` `TIER`: 3, 8, 14). Combat and
  rubble add none.

## State that outlives the effect

Grass scorch and flattening persist until cleared on reset or realm leave (`grass.clear()`) or scrolled out of the 64 m patch; the blast bend (`setShock`) expands (~300 cells/s) and decays over ~1 s on the world's clock (`dt * worldRate`) and clears on reset or realm leave. Reset and realm leave (`main.ts`) clear `smoke` (puffs, billows, smoke grid), `debris` (including zeroing the GPU particle buffer), `grass` marks/shock, and `lastBlast`. Tyre
tracks live 18 s; `shocks` (pushed with every blast, read by people and traffic) are dropped after 60 s by
`people.ts`, but on San Francisco's street only at reset or leaving.

## Shared worlds

Effects are simulated per page and spawned from the world's records; car effects, gather, cleave and combat are
local or off in a shared world (`if (far)`). Gameplay reads no effect output except `shocks`.

## Unused or mislabelled

`PostFx.hole` (always 0);
cleave's returned `shake`; `smoke-grid` `exportBitmask` (tests only; the bitmask is rebuilt every step anyway). The
driving blur exists twice with different constants (`lastRgb`, `lastFx`). `avbd-rubble.ts`'s header says gravity
98.1; the code uses 98.

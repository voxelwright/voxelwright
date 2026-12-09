# HANDOFF: Style C 2A.2 sky fixes (#1051 follow-up)

Brief: `~/.cache/vw-style-c/briefs/p2a2-sky-fixes.md`. Branch `feature/1051-style-c-sky-fixes` from origin/main fdd8c08d.

## Status: 0 of 5 defects fixed
The 30-minute box went on defect 2 (cloud edges), which also drives most of defect 1. Defects 3, 4 and 5 are not started.
No engine code changed on this branch. The only code is a measurement mode (`style-c-sky.mjs --png <frame> --grid`).

## What was found (defect 2, cloud edges: grid, stairs, grain)
- The gridded/stair edge is in **main too**: `baseline-main/golden-hour.png` shows the same stepped edge on its big cloud.
  Style C makes it easier to see (more, bigger cloud under `clearCloudCover`, cobalt behind white). So it is an
  existing fault in `engine/page/volumetric-clouds.ts`; the fix is wanted everywhere, not only under `c`.
- **It is not the temporal reconstruction.** Three pier captures under `?style=c` (Ultra, desktop-ultrawide):
  - `shots/p2a2-iter1/`: reprojection changed (fresh weight 0.9 -> 0.5, non-traced clamp margin 0.02 -> 0.5 of the
    box): stairs still there. Diff kept at `~/.cache/vw-style-c/p2a2-reproject-attempt.diff`, not committed (it moved nothing, and it changes the switch-off frame).
  - `shots/p2a2-settle240/`: 240 settle frames instead of 20: stairs still there.
  - `shots/p2a2-resetall/`: `engine.volClouds.reset()` on every settle frame, so every frame is a full-quarter-res
    trace with no history: **stairs still there**. So the cause is the trace itself or the half-res upsample.
- The steps look screen-aligned, about 12-16 full-res px (6-8 cloud texels). The macro occupancy skip
  (`cloudOccupiedInterval`, MACRO_DIM = 16 cells over the weather map) is world-space, so it should give
  perspective-shaped steps, not screen rectangles; still the first suspect to rule out (turn the skip off and capture).
  Other suspects: the coarse-stride march with "refine back half a stride on entry" (line ~977) plus the per-pixel IGN
  jitter `ignNoise(coord)` (line ~939), which at a low step count turns density edges into step bands; and the
  composite's half-res bilinear upsample (`sampleVolumetricClouds`, linear sampler, no depth/edge awareness).
- **Grain** (pier, above the bridge): a period-2 pattern. `--grid` reports x odd/even 0.59 on p2a pier (main 0.73,
  golden ~0.93). Period 2 in full-res pixels is one cloud texel, so it is the IGN jitter left per texel and/or the
  half-res upsample. Fresh weight 0.9 in `cs_reproject_clouds` means traced texels keep almost no history, which
  cannot help, but changing it alone did not remove the stairs.

`--grid` numbers (measurement only, no bound; it does not separate faulty frames well yet):

| frame | x ratio | x odd/even | y ratio |
|---|---|---|---|
| baseline-main/pier-day-r1 | 1.075 | 0.733 | 1.165 |
| p2a-final3/pier-day-r1 | 1.144 | 0.590 | 1.295 |
| p2a2-iter1/pier-day | 1.123 | 0.652 | 1.273 |
| p2a2-settle240/pier-day | 1.107 | 0.693 | 1.257 |
| p2a2-resetall/pier-day | 1.103 | 0.758 | 1.116 |
| baseline-main/golden-hour-r1 | 1.058 | 0.928 | 1.150 |
| p2a-final2/golden-hour-r1 | 1.068 | 0.949 | 1.084 |

A real detector should look only at cloud-edge pixels (alpha gradient), e.g. measure staircase corners along the
cloud/sky boundary, or render the cloud pass alone at a debug flag and read its alpha.

## Defect 1 (golden hour) notes
- Under `c` at golden hour the style is almost off: `skyDayFade(0.106)` ~0.002 and `min(1, fog 0.04 * 2)` = 0.08, so
  the fade is ~8%. The cloud layout differs between runs (main's own zenith spread is +-57), so "dark overhead cloud more
  prominent" is mostly run-to-run cloud placement, not a style change. The blurry gridded edge is defect 2.
- The ask "low sky warms toward the sun (C-04 rose -> amber)" is not done. It needs a golden-hour-only horizon warm
  (e.g. a `horizonWarm` in the Sky-View LUT, faded in by `1 - skyDayFade`) and a check on the low band near the sun.

## Next steps, in order
1. **Defect 3 metric (no GPU).** Change the horizon near-white share in `style-c-sky.mjs`/`measureFrame` so cumulus
   does not count as haze: skip pixels whose local luma variance (5x5) is above a small bound, or measure only the
   clear-sky band between clouds. Prove it with `--png` on saved frames: main's `baseline-main/hill-day-car-r1.png`
   must still fail; p2a frames must pass. Then raise `clearCloudCover` (0.48 -> ~0.56) via
   `style-c-anchors.mjs --only hill-day-car,skyline-day --query style=c --sweep '[{"clearCloudCover":0.56}]'`.
2. **Defect 4 hood band.** Sweep `reflectedSkyWhiten` and `reflectedSkyGain` with `--sweep` on hill-day-car;
   `judgeCarHood` must pass and the band must go. Add a detector: hue spread across the hood patch rows (a lavender
   band is a row band with B > R).
3. **Defect 2 cause.** Capture pier with the macro skip off, then with more march steps, then with a nearest-vs-linear
   upsample, one at a time (local hacks, `--only pier-day`, ~40 s each). Fix where it moves; keep it everywhere and say so.
4. **Defect 5 fog dawn.** Mint stripe above the far shore: likely the horizon band of the LUT under `rayleighScale`
   at dawn with fog (fade is forced to 1 by `fogLvl * 2`); try letting fog keep only `fogLowLying`, not the hue.

## Setup that cost time
- `CARGO_TARGET_DIR=~/.cache/vw-style-c/target node engine/core/build.mjs` (fast: reused the build), then
  `npm ci --prefix engine` (Playwright was missing in the worktree).
- `--dist /tmp/sf-qa2` works. A capture is ~40-47 s per camera plus ~30 s start; 240 settle frames took 2 m 39 s.
- Do not commit `engine/page/core.wasm` (gitignored, check `git status`).

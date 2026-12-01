# How the engine draws its world today (facts)

Read from the code on 2026-12-01 (#357) by citing symbols, not line numbers. Files are in `engine/page/` unless named.
If a fact here and the code disagree, the code wins: fix this file in the same pull request.

## Units, coordinates and depth

- A cell is 10 cm (`M = 10`). The eye is `pose * M * FINE` with `FINE = 1 << FINE_ASKED` (`?fine=0..2`), so with
  finer boxes on, world units are 5 cm or 2.5 cm; the precision in metres below is the same either way.
- San Francisco sits near x 516,000 and z 664,000 cells. An f32 there has a spacing of up to 2⁻⁴ = 0.0625 cells
  (0.03125 at x 516,000, which is under 2¹⁹)
  (6.25 mm); past 1,048,576 cells (105 km) it is 0.125 cells (PBRT 4, eq. 6.18: spacing 2^(e−23) in [2^e, 2^(e+1))).
- The march works in anchor-relative f32: `ancX = Math.floor(v.eye[0] / SIDE) * SIDE` (`SIDE = 64`), subtracted in
  f64 JavaScript before `g.eye`, box minima, the sea, beacons, `prevViewProj`, local lights and pieces are written.
  `ShadeExtra.anchorInfo` carries the anchor to the shader. Grass anchors to its own 512-cell tiles
  (`TILE_CELLS`), and the far model subtracts its own dataset corner, so not every pass shares the march's anchor;
  grass still passes its own position to the march's `sunlit` (#407).
- Render targets are allocated once at the tier's largest render scale and drawn into a top-left sub-rectangle
  (`engine/probe/gpu.ts` `Target`: `size` inside `allocSize`, `uvScale = size / allocSize`). Every pass that samples
  `to.color` or `to.depth` by screen position must scale by `uvScale` or use the active size; `textureDimensions`
  gives the allocation, not the picture (`crumbs.ts` `cs_step_crumbs` reads the wrong pixels this way).
- Absolute f32 world positions still reach the GPU in at least five places: `gi.ts` (`traceF32[8..10] =
  input.camera.eye`, from `eye: view.eye` in `march.ts`), `fog.ts` (`new Float32Array([...view.eye, ...])`),
  `froxel-fog.ts` (`injectF32[0..2]` from `view.eye`), `storefront-signs.ts` (`uData[0..2] = view.eye`; the shader
  takes `atGlow.xyz - u.eye`) and `dynamic-shadows.ts` (`originInvR`, boxes, mesh transforms; `march-shade.ts`
  samples it at `p + shadeExtra.anchorInfo.xyz`).
- Main depth is standard, not reversed: `engine/probe/gpu.ts` `DEPTH = 'depth24plus'`, `NEAR = 1, FAR = 100000`
  (0.1 m to 10 km), `depthCompare: 'less'`; `march-shade.ts` `depthOf` writes it. Only `far.ts` uses reversed-Z
  (`1/d` into its own `depth32float`, cleared to 0, `depthCompare: 'greater'`). Readers decode `to.depth` with
  `NEAR / max(1 - z * (FAR - NEAR) / FAR, 1e-9)` and the far depth with `1 / w`.
- Vertical field of view 70° by default (`let fov = ... ?? 70`; `tanHalf = Math.tan(fov * π / 360)`).

## The frame, in order (`main.ts` `frame`, `march.ts` `draw`)

| Pass | Where | Size, format |
|---|---|---|
| Sun-map tiles | `sun-compute.ts` `cs_sun_tiles` (or `fs_sun`) | `r32float` array, `SUN_SIDE` 512 phone / 1024 else, 64² tiles, `SUN_TILES_A_FRAME = 8` by default, up to `MAX_SUN_TILES = 16` with `?suntiles=` |
| Light clusters | `lights-cluster.ts` | 16 × 9 × 24, log Z 5 to 4000 cells |
| Sky LUTs | `sky-lut.ts` `update`, dirty-tracked | transmittance 256 × 64, multi-scatter 32², sky-view 192 × 108, aerial 32³ to 32 km, SH 9 × vec4 |
| Clouds | `volumetric-clouds.ts` | half × half of render size, 1 pixel in 16 traced a frame (4 × 4 Bayer) |
| Dynamic shadows | `dynamic-shadows.ts` | 2 cascades, `depth32float`, 512 phone / 1024 else |
| Beam | `march-trace.ts` `cs_beam` | quarter size, `r32float` |
| Visibility | `cs_vis` | render size, `vis0 rgba32uint`, `vis1 rgba32float` |
| GTAO | `gtao.ts` | half size; 5-mip depth pyramid |
| Half G-buffer, GI, ReSTIR | `fs_half_gbuf`, `gi.ts`, `restir.ts` | half size |
| Shade | `march-shade.ts` `fs` | render size: colour, `rg16float` velocity, normals, panes |
| Far model, cloud composite, marine fog, water, grass, rubble | `far.ts`, `fog.ts`, `water.ts`, `grass.ts` | render size into `to.color` |
| Overlay pass | `OVERLAY_STAGES` `under, tracks, wheels, pieces, signs, people, crumbs`, then glass | one render pass |
| Smoke, combat, froxel fog | `puffs.ts`, `billows.ts`, `froxel-fog.ts` | render size |
| Velocity patch, TAA | `fs_patch_vel`, `taa.ts` `cs_resolve`, `cs_sharpen` | output at canvas size, `rgba16float` |
| Bloom, tone map, grade, rain | `glow.ts` | quarter and sixteenth bloom; swapchain |

The scene target is `rg11b10ufloat` where the device can render to it, else `rgba16float`
(`engine/probe/gpu.ts` `sceneFormat`). Render scale is steered per frame up to `BUDGET.maxRenderScale` (0.75 phone, 0.85 tablet,
1.0 desktop); the canvas is capped at 2 device pixels per CSS pixel.

## What runs where

- Presets (`main.ts` `PRESETS`): `low` = no flags, `medium` = `SHADOWS`, `high` = `SHADOWS | MIRRORS` (default).
  GTAO, dynamic shadows, volumetric clouds and froxel fog need `medium` or above; GI and ReSTIR need `high` and
  `BUDGET.gi` / `BUDGET.restir`, which `bay.ts` `BUDGETS` sets false on phones. Local-light caps by preset: 12, 28, 48.
- Tiers (`bay.ts` `tierOf`): no touch means desktop; touch with the short side under 600 means phone; under 900 or
  at most 4 GB means tablet.
- Switches: `?taa=0`, `?gtao=0`, `?gi=0|1`, `?restir=0|1`, `?sky_lut=0`, `?vol_clouds=0`, `?froxel_fog=0`,
  `?dyn_shadows=0`, `?cluster_lights=0`, `?beam=0`, `?sun_compute=0`, `?tonemap=aces`, `?autotile=0`, `?fog=`.
- Built but not used by the live page (only `engine/test/` calls them): `sky-lut.ts` computes the sky's spherical-harmonic irradiance and `march.ts` binds it as
  `skySh`, but nothing calls `evalSkyIrradianceSH`; ambient comes from the CPU's `g.lightFill`. `gi.ts` builds four
  demand pipelines and `GI_SPECULAR_WGSL`, but `setDepthSource` is never called. `lights-cluster.ts`
  `evalClusterLightGGX` is only reached through the cluster module's own `evalClusteredLightsGGX`, which the march does
  not use. `gpu-particles.ts` `createGpuParticles` is never called by the page (its culler is).

## Colour

- Lighting is linear. Palette and material hex colours are decoded with `** 2.2` (`march.ts` `palette`,
  `materials`); `far.ts` with `pow(.., 2.2)`.
- Exposure is fixed, with no adaptation: `glow.ts` `DAY_EXPOSURE = 1.08`, `NIGHT_EXPOSURE = 0.70`, blended by
  the day curve (`0.43` under `?tonemap=aces`). Values are clamped to 20 after exposure.
- The direct sun is scaled by 3.6 in `shadePbrAo`, the sky LUTs use `sunIlluminance: [20, 20, 20]` and a separate
  `skyExposure` (`main.ts`: `(1.12 + 0.14 * low) * (1 - 0.18 * overcast)`; `march.ts` falls back to 0.68), GI injects
  sun irradiance at `* 7.2`, lamps glow at `albedo * glow * 3.2` plus `10.5 * dark` at night. Local-light powers are
  plain numbers tuned by eye (headlights about 4.8, street lamps 2.6).
- Tone map: AgX (`tonemapAgX`) by default, Narkowicz ACES under `?tonemap=aces`. Both return display-encoded
  colour; the swapchain is `getPreferredCanvasFormat()` (not an `-srgb` format). Grade (saturation and an S-curve
  from `main.ts` `grade`) and tint are applied after the tone map. No dither before the 8-bit output.
- Bloom: Karis-weighted extraction above `mix(GLOWS_OVER * 2.35, 1.10, nightMask)` in exposed linear values
  (`GLOWS_OVER = 1.0` in `engine/probe/gpu.ts`), so 2.35 by day and 1.10 at night; quarter-size blurs, and a
  sixteenth-size layer at night.
- Rain streaks are drawn additively onto the swapchain after the tone map (`glow.ts`).

## Time and history

- Jitter: `taa.ts` `HALTON_COUNT = 16`, Halton(2, 3) in [−0.5, 0.5] render pixels, applied to the march only;
  raster passes (far model, pieces, people, water, grass) are not jittered. `far.ts` `ours` keeps a depth margin
  (`along < met - min(stepAlong, along * 0.005)`) against the jittered march.
- Motion vectors are camera-only: `march-shade.ts` `motionVector` reprojects the hit with `prevViewProj`.
  `fs_patch_vel` then writes `vec2f(2.0, 2.0)` wherever a raster pass drew nearer than the march, and `cs_resolve`
  skips history where both velocity components exceed 1.5 (`centerVel.x > 1.5 && centerVel.y > 1.5`). Moving cars and people therefore get no temporal anti-aliasing at all.
- TAA (`taa.ts` `cs_resolve`): 3 × 3 closest-depth velocity, Catmull-Rom history in Karis-weighted space, YCoCg
  variance clip with γ from 1.25 down to 0.75 with speed, intersected with min/max; RCAS sharpening
  (`DEFAULT_SHARPNESS = 0.25`) off on phones.
- Resets: `main.ts` `resetTaa` on hour changes, large sky jumps and own light; camera cuts pass `reset: true` to the
  resolve; `taa.ts` resets itself when the canvas output size changes, not when the render scale is steered.
  `resetVolumetrics` (clouds, froxels), `resetGi`, `resetRestir` on cuts and hour jumps; a change of half-size
  buffers (`halfResized`) resets GI and ReSTIR. A world edit only resets
  GI's SVGF and forces a full voxelise (`giSvgfReset`, `giForceFull`).
- Histories: GI clipmap (feedback 0.85 passed by `march.ts`; the `gi.ts` header still says 0.65), SVGF temporal
  (`maxHistory = 32`); ReSTIR reservoirs (`maxTemporalM: 20`); clouds (`mix(clampedHist, fresh, 0.90)` for traced
  pixels); froxels (`temporalAlpha = 0.10`, no neighbourhood clamp). GTAO has none: it rotates its noise by
  `gtaoFrame` and leaves the averaging to TAA.

## Shadows

- Sun maps (`sun.ts` `SunMaps`): per level of the world, an orthographic `r32float` map along the sun whose texel is
  that level's cell, holding how far toward the sun the last solid is. Tiles are 64², redrawn when an edit touches
  them or they age; `main.ts` `sunRoom` sets how many fit this frame (comment: "0.4 ms in San Francisco at midday,
  3.5 ms there with the sun low").
- Dynamic shadows (`dynamic-shadows.ts`): 2 cascades of 480 and 1600 cells radius, texel-snapped, pipeline
  `depthBias: 1, depthBiasSlopeScale: 1.5`, normal-offset receivers, 4-tap PCF. Casters: only
  `falling.castShadows` and `folk.castShadows`. Receivers: only the march (`sampleDynamicSunShadow` in
  `march-shade.ts`). Wheels, crumbs, rubble, smoke, grass, water and the far model cast nothing; pieces, people,
  grass and water receive no dynamic shadow.
- Two sun directions: `main.ts` `sunlight` keeps `sun` (y held at ≥ 0.06, swapped for the moon at night) for the
  march, shadows and froxels, and `rawSun` for the sky LUTs and clouds.

## Ambient, AO, GI, lights

- GTAO (`gtao.ts`, from `march.ts`): radius 12 cells, 2 slices, 3 steps, half size, Jimenez multi-bounce
  (`gtaoMultiBounce`). With `?gtao=0` on `medium` or `high`, `openness()` walks the tree four times instead; on `low`
  (no `SHADOWS`) neither runs, and there is no ambient occlusion.
- GI (`gi.ts`, `gi-world.ts`): 3 cascades of 64 × 32 × 64 voxels at 8, 32 and 128 cells, 3 mips; 6 rays (8 after an
  edit), Z-slices refreshed every 8 frames; SVGF with 3 à-trous passes (σz 1.5, σl 4, normal power 64).
- ReSTIR (`restir.ts`): half size, 12 candidates, temporal M ≤ 20, 3 spatial neighbours within 10 pixels, a voxel
  shadow ray, then its own temporal and à-trous denoise.
- Local lights: the uniform path (`lights.ts` `localLightsEval`) uses `win = 1 − (d²/range²)²` and
  `win² / (1 + d² / dHalf²)`. The clustered path in the march (`march-shade.ts` `evalClusteredLocalLights`) uses the
  same window and `win² / (srcR² + d²)` with `srcR = max(dHalf, 1)`, and `lights.ts` multiplies the light's colour by
  `dHalf²` before upload, so the two agree for `dHalf ≥ 1`: one falloff kept equal across two files and two
  languages. Local-light specular in the march is Blinn-Phong (`pow(ndh, shininess)`); the sun's is GGX.
  `lights-cluster.ts` `evalClusterLightGGX` (GGX, `win² / (d² + 1)`) is not used by the page.

## Materials (`march.ts` `materials`, BRDF in `shadePbrAo`)

| Kind | Colour | Linear (≈) | Rough | Other |
|---|---|---|---|---|
| asphalt | `#4c4e54` | 0.07 | 0.92 | |
| concrete | `#a9a69f` | 0.40, 0.39, 0.35 | 0.85 | |
| brick | `#a4553d` | 0.38, 0.09, 0.04 | 0.9 | |
| plaster | `#cfc6b4` | 0.63, 0.57, 0.46 | 0.9 | |
| grass | `#5f8a3c` | 0.11, 0.26, 0.04 | 0.95 | |
| glass | `#9fc3d6` | | 0.05 | mirror 0.75 |
| steel | `#8f959c` | 0.28, 0.31, 0.34 | 0.38 | metallic 0.24, ≥ 0.65 when polished |
| water | `#2f6f86` | | 0.06 | mirror 0.9 |

Linear values are `(hex/255)^2.2` as the code decodes them. BRDF: GGX D, height-correlated Smith visibility, Schlick
F with `f0 = mix(0.04, albedo, metallic)`, roughness clamped to [0.045, 1], `α = r²`, `D·Vis` capped at 16, and an
energy term `specEnergy = mix(1 − 0.78 r², 1, metallic)`. The sea's Fresnel in `march-shade.ts` starts at 0.04;
`water.ts` starts at 0.02. `PAINT` and `AUTOTILE` add brick courses, stucco, sills and chamfers below a cell.

## Level of detail

- Nested boxes of 64-cell sectors: desktop and tablet `grid = [16, 8, 16]` with 9 levels, phones `[8, 8, 8]` with 8.
  Level L has cells of 0.1 × 2^L m. Boxes snap to whole sectors (`world.ts`: `floor(ex / size) - (g[0] >> 1)`), so
  the nearest horizontal edge is at least 44.8 × 2^L m from the eye on desktop and 19.2 × 2^L m on phones.
- Rays step out to the next level when they leave a box (`L += select(1u, 2u, rough && L > level0)`), with no blend
  between levels. The far model owns what lies past `?farreach` (500 m), cells own any edited box (`EDITS = 8`).
- Hard handovers are softened only by footprint filtering (`detail`, `STEP_WALLS`, `AUTOTILE` fading from 2.5 to
  6.5 pixels).

## Measured, as the code's comments say

`main.ts`: sun tiles 0.4 ms at midday in SF, 3.5 ms with the sun low; an idle landing frame 9.8 ms at 69 fps; an
iPhone's GPU timer read "0.01 to 10 ms for the same work". `portal.ts`: 12.9 ms at full size, 5.1 at half. Headers
that claim a cost without saying where it was measured: `volumetric-clouds.ts` ("< 0.5 ms"), `sky-lut.ts`
("near 0 ms"), `gpu-particles.ts` ("< 0.5 ms on Apple Silicon"). Timing rules are in `raw-webgpu`.

---
name: rendering
description: How Voxelwright's engine makes the picture of its world of cells, as a discipline (light scale and exposure, tone mapping and colour, camera-relative precision and depth, jitter, motion vectors and every pass that keeps history, sun maps and dynamic shadows, sky, fog, clouds and water as one medium, AO, voxel GI, ReSTIR and many lights, materials that read as brick, plaster, glass, metal, asphalt and grass, and level of detail as it shows on screen), with the root mistakes that grow into chains of visual bugs and a review rubric. Load before writing, tuning or reviewing engine/page's march, march-shade, march-trace, sun, sun-compute, sky-lut, gi, gi-world, restir, gtao, taa, fog, froxel-fog, volumetric-clouds, lights, lights-cluster, dynamic-shadows, water, weather, grass, glow or far, or before judging how a frame looks.
---

# Rendering the world of cells

Version 1, 2026-12-01 (#357, #304). A discipline skill: the light transport, sampling and colour judgment behind
our passes, not an API guide. WebGPU traps and honest GPU timing are in `raw-webgpu`; how the world of cells is
held, traced and what its look cost to reach is in `cell-engine`; frame budgets and uploads in `performance`; the
screenshot-and-score loop in `ui-craft`. Particles, smoke, explosions, decals and screen effects are in
`visual-effects`. Fire's simulation belongs to the core lanes (#353). The retired Village home used `tsl-stylised-post`.
For the 2026 WebGPU SOTA target rendering & voxel architecture (VisBuffer + Hi-Z/8x8 tile binning, directional
SGGX cascade mips, SHaRC / Split Radiance Cascades + ReSTIR, sorted secondary rays, `min`–`ultra` scaling, and
out-of-scope native frontier path), read [guide/engine-architecture.md](../../../guide/engine-architecture.md) (`#1759`).

Every number below comes from a source that was opened and is listed in [sources.md](sources.md), or from our code
as of the date above. Depth lives in `references/`; read only the file the task needs:

- [references/facts.md](references/facts.md): what no single file tells you: what runs on which preset and tier,
  the frame in order, which anchor and depth each pass uses, the light scale across files, histories and their
  resets, shadow casters and receivers, LOD geometry, and what is unused. **Read this first**, then the code.
- [references/temporal.md](references/temporal.md): jitter, motion vectors, TAA, and every other history (GI, SVGF,
  ReSTIR, clouds, froxels), with what each source used and what goes wrong.
- [references/light.md](references/light.md): light scale, exposure, tone mapping, BRDF and materials, shadows,
  AO and GI, many lights.
- [references/media-and-lod.md](references/media-and-lod.md): sky, fog, froxels, clouds, water, weather, and how
  levels of cells and the far model meet on screen.

## Not a rulebook

What shipped engines and papers do (Unreal, Frostbite, Filament, Horizon) is evidence, not law. We trace rays
through a tree of 10 cm cells, in a browser, on phones, at San Francisco's coordinates, with most code written by
agents. Each rule says what breaking it costs and when it does not apply to us. To challenge one, show the case in
our code where it is wrong and change this file. What does not bend: float spacing, depth-buffer precision, energy
(no surface returns more light than reaches it unless it is a light), and the maths of sampling.

## Our ground truth (detail in references/facts.md)

- **Units.** 1 cell = 10 cm. San Francisco is near x 516,000, z 664,000 cells, where an f32 is up to 0.0625 cells apart.
  The march is anchor-relative (`floor(eye / 64) * 64` subtracted in f64); `gi.ts` subtracts a whole-period trace base in f64 and marches its clipmap DDA relative to each cascade origin (#397/#407); `fog.ts`, `froxel-fog.ts`,
  `storefront-signs.ts` and `dynamic-shadows.ts` still send absolute f32 positions.
- **Depth.** Unified infinite reversed-Z `depth32float` across all scene, overlay, and post passes (`engine/probe/gpu.ts` `DEPTH = 'depth32float'`, `DEPTH_CLEAR = 0`, `NEAR = 1` cell, `ndc.z = NEAR / d` with 1 at near and 0 at sky/infinity, `depthCompare: 'greater'` / `'greater-equal'`). `far.ts` merges directly into `to.depth` losslessly (`return z;`), retiring dual-depth (`farDepth`) branches in downstream passes. Full 24-bit float32 mantissa precision holds from 0.1 m out to the 160 km Bay horizon (~0.06 mm step at 500 m, ~0.6 cm at 5 km). Orthographic shadow maps (`dynamic-shadows.ts`, car/character shadow passes) and standalone 2D UI maps (`map-gpu.ts`) keep standard-Z (`depthClearValue = 1`, `'less'`/`'less-equal'`).
- **Light scale.** No physical units. 64-bin compute HDR log-luminance histogram auto-exposure (`glow.ts`, `#1557`) is on by default (`?adapt=0` disables) with a neutral daylight deadband that locks sunlit SF strictly to the `#1407` baseline (`adaptGain = 1.0`) while smoothly boosting dark tunnels/interiors up to `1.85×`. Base exposure: `DAY_EXPOSURE = 1.08`,
  `NIGHT_EXPOSURE = 0.65`. The march scales the direct sun by 3.6, the sky LUT has `sunIlluminance` 20 and its own
  `skyExposure`, GI injects sun at `7.2 + 4.8 * day` and replaces the 34 % `ROOM_LIGHT` + outdoor floor with `nightFill + GI_FLOOR` (`0.042`) while scaling `envSpec` by `giOpenness` (#407), and lamps and headlights are numbers tuned by eye.
- **Colour.** Linear HDR (`rg11b10ufloat` or `rgba16float`), bloom, then calibrated GT7 (AgX on `?tonemap=agx`, ACES on `?tonemap=aces`), then grade, tint and triangular IGN 8-bit dither (`dither8Bit`, ±0.5/255) in display space, written to a non-sRGB swapchain. Rain streaks go on after the tone map.
- **Time.** 16-sample Halton(2, 3) jitter on the march only. The march's motion vectors are camera-only; raster
  bodies that move write their own (pieces, wheels with their previous roll, people with each limb box's previous
  pose, #1682), and anything else drawn in front of the march gets the sentinel `(2, 2)` and skips TAA history. GI, SVGF, ReSTIR, clouds and froxels
  each keep their own history; GTAO keeps none and relies on TAA.
- **What runs.** Graphics preset is selected before boot via `detectQualityTier` (`igpu` -> `min`, `phone` -> `med`, `ultra` -> `ultra`, `tablet`/`desktop`/`xr` -> `high`) and can be switched live across `min | med | high | ultra | custom` + `Auto-detect` (`perf-mode.ts` `QUALITY_SPECS` + 12 explicit typed `TrackCSpec` knobs, `#1600`, checked by `games/voxels-world/test/quality-tier-matrix.mjs`). `min` (`igpu` default) caps the backing canvas at 480,000 px (`QUALITY_SPECS.min.maxCanvasPixels`; `igpu` tier cap remains 921,600 px for higher presets), uses 512 sun maps and 64 px env probes, disables GI, ReSTIR, GTAO, clouds, froxels, dynamic shadows, sparse visibility, decorative grass, motion blur, TSR, and all Track C V1–V4 passes, caps local lights to 20 (`fastShadeClusterLights`), keeps see-through glass with sky/Fresnel reflections, and enables `FAST_SHADE` (128 primary raymarch steps, compiling out micro-bevel normals, soft sun PCF, legacy openness AO, SSS, cluster gobos, procedural asphalt noise, local-light specular, and inline secondary reflection traces) with `2.25` march detail and `2.0` far-model detail cutoff (#941). `med` (60 fps target) caps desktop backing canvas at 1080p (`2,073,600` px), enables TSR + RCAS, GTAO, `sparseVis`, `splitRefl`, `512` dynamic shadows, `128 px` env probes, `1.25` march detail / `1.5` far detail, and high-ROI surface shaders (`contactShadows`, `roadSurface: 'layered'`, `heroSurface: 'standard'`, `charPbrLod: 'med'`, `groundTrails: 'low'`, `upperWindow: true`), while keeping `volClouds`, `froxelFog`, `gi`, `restir`, `motionBlur`, `brickSurface`, `windField`, `ambientAir`, and V4 optics/fluids off. `high` lifts the canvas cap, restores `1.0` march detail / `0.75` far detail, adds GI, ReSTIR, `1024` dynamic shadows, `128x72x48` froxels, `taaMeta`, full Track C V1–V3, and `'paced'` V4 optics/fluids (keeping `volClouds` and `motionBlur` off). `ultra` raises dynamic shadows to `2048`, env probes to `256 px`, froxels to `200x112x80`, enables `volClouds`, `motionBlur`, `'full'` V4 optics/fluids, and raises `minRenderScale` to `0.85` (desktop `min`/`med`/`high` enforce the Crisp Resolution First floor `>= 0.80`, #1598). On phones (`qualitySpecFor(tier, true)`), `sparseVis: true` stays ON across all tiers, backing canvas stays clamped to a crisp ~2x Retina band (`480k` min, `1.44M` med, `1.60M` high/ultra) with `minRenderScale` `0.90–0.95` + RCAS, and `gi`, `restir`, `volClouds`, `froxelFog`, `splitRefl`, `motionBlur`, `taaMeta`, and V4 compute optics/fluids stay OFF (high/ultra allow `512` dynamic shadows). Built but unused by the page: GI's demand passes and its per-pixel specular (`sampleSpecularGI`; its cone `giSpecCone` does light the skinned characters' ambient probes, `characters.ts` `recordGiProbe`, #1066), `evalClusterLightGGX` (`skySh` L2 irradiance is now sampled in `march-shade.ts` via `skyShIrr`).

## Rules

1. **One light scale, with one owner.** Every source of light (sun, sky, GI's sun, lamps, emissives, fog's
   in-scatter, clouds) must be stated against the same reference, so that a change to one does not quietly
   relight the rest. Filament puts everything in photometric units: sun 100,000 to 110,000 lx, exposure
   `1 / (2^EV100 × 1.2)`. *Broken:* each pass gets its own multiplier; the sky drifts from the ground it lights,
   fog glows brighter than the sky behind it, GI outshines direct light after a tweak, and bloom thresholds stop
   meaning anything. *Spot:* a new bare constant multiplying radiance (`* 7.2`, `* 3.6`, `* 10.5`) or a second
   exposure (`DEFAULT_SKY_EXPOSURE = 1.12` and the decoupled sky/IBL/haze knobs `visibleSkyGain`, `reflectedSkyGain`, `skyShGain`, `aerialGain`, `atmoHazeFloor` have one owner in `engine/page/style.ts`, wired into `Globals.skyGain`, `ShadeExtra.skyExposures`, `main/frame-scene.ts`, and `main/frame-overlays.ts`, #1042). *Does not apply:* we need not adopt lux; a fixed exposure makes
   relative scales enough. Adding auto-exposure would change that, because absolute values then decide what is
   seen.

2. **Shade in linear, tone map once, encode once, dither before 8 bits.** Lighting, blending, bloom and TAA work in
   linear HDR. Display encoding happens once, at the end. *Broken:* a pass drawn after `glow.ts` (rain today) skips
   exposure, bloom and TAA, so at night it is as bright as at noon; a colour authored in sRGB but used undecoded is
   too light and desaturated; dark sky and fog gradients band in 8 bits. Wronski: dithering is "deliberate adding of
   some noise to signal to prevent large-scale / low resolution errors that come from quantization". *Spot:* a
   pass that writes `gpu.format` after the tone map; hex colours not decoded through `** 2.2`; no noise added before
   `glow.ts` writes. *Does not apply:* grade and tint after the tone map are deliberate looks, not encoding.

3. **Nothing far from the eye goes to the GPU as an absolute f32.** At 664,000 cells the spacing is 0.0625 cells,
   and every subtraction, depth reconstruction and shadow lookup on top of that loses more. *Broken:* shadows and
   GI that swim or step as the eye moves in San Francisco but not at the origin; edges that crawl; reprojection that
   never quite agrees, so history is rejected or ghosts. *Spot:* `view.eye`, `pos` or a body transform written into a
   `Float32Array` without the anchor subtracted in f64 first (`fog.ts`, `dynamic-shadows.ts`);
   and any epsilon or nudge added to such a position (`gi.ts` `traceClipmapDDA` stepped past a boundary by
   `s * 0.002` = 0.016 cells in absolute f32, under the 0.0625-cell spacing, stalling −x/−z rays in San Francisco
   until #397/#407 moved the DDA relative to each cascade origin and subtracted a whole-period `traceBase` in f64). *Does not apply:*
   directions, and quantities whose error and whose every epsilon are far above the spacing; check the epsilons, not
   only the cell size. Same root as #321 on the physics side.
   The converse is the same rule: anything that must stay fixed to the world (noise, ripples, glints, hashes, a
   lookup into another pass's map) must add the anchor back, wrapped by a whole number of the pattern's periods
   (computed in f64 on the CPU), or it jumps every 64 cells the eye moves; a wrap that is not a multiple of the
   period leaves a seam (`froxel-fog.ts` `fbm3` had one at every 65,536 cells until #437, which took the noise origin
   from the CPU in f64 instead of wrapping). For march-shaded patterns (`march-shade.ts`, #453), precompute each
   pattern's wrapped phase (`mod 2048` into `[-1024, 1024)`) in f64 on the CPU in `ShadeExtra` and wrap `noise2`/`soft`
   lattice coordinates `& 2047`, so the shader pays only a uniform add with no per-pixel anchor split or register
   pressure. A lookup into another pass's map must use that pass's anchor (`grass.ts` passes
   `worldPos - u.eye + g.eye` to the march's `sunlit`, #407). `march.ts` `FOG` adds the anchor without a modulo;
   `grass.ts` uses `% 1024`.

4. **One depth convention per buffer, decoded by its own function.** Standard Z loses precision with the square
   of the distance; our scene buffer uses unified infinite reversed-Z `depth32float` (`NEAR / d`, clear `0`, `'greater'`)
   across both near voxel/raster passes and `far.ts`. *Broken:* a pass that clears a scene depth attachment to `1`,
   uses `depthCompare: 'less'`, or decodes `to.depth` with a standard-Z `FAR - NEAR` formula puts geometry, fog, or
   water at the wrong distance. *Spot:* a new scene pass using `depth24plus`, `depthClearValue: 1`, `'less'`, or
   hard-coded `FAR - NEAR`. *Does not apply:* orthographic shadow maps (`dynamic-shadows.ts`) and 2D UI passes
   (`map-gpu.ts`, 2D `blocks/pass.ts`), which keep standard-Z; and the march itself, which knows its own t.

5. **Every pixel in a temporal pass has a true motion vector, or says it has none.** Karis: "Need velocity (motion
   vectors) for everything – Motion without correct velocity will smear". The march uses camera and reflection vectors,
   per-object vectors for moving raster bodies (a wheel's spin from its previous roll, a figure's limbs from each box's
   previous pose, held by `engine/test/temporal-velocity.mjs`, #1682), a sentinel for untracked samples and a continuous `r8unorm` VFX/translucent reactive mask
   (`TaaPass.reactiveTarget`, max-blended by `puffs.ts`, `billows.ts`, and `froxel-fog.ts`, #1492) that weakens TAA
   history continuously over smoke, fire, explosions, and moving volumetric beams while `billows.ts` writes analytic
   prev-frame motion vectors for 3D flame tongues. *Broken:* anything new that moves but writes neither velocity nor
   a reactive weight (smoke, rubble drawn without depth) inherits the surface behind's vector and ghosts (water blends
   the sentinel in itself, `water.ts`); anything given the sentinel is never anti-aliased and shimmers. *Spot:* a new
   draw into `to.color` before TAA; ask what velocity and reactive weight its pixels end with. *Does not apply:*
   passes drawn after TAA, which then must not need anti-aliasing.

6. **Everything in the jittered image is jittered the same way.** Live TSR advances 8–64 Halton points per view.
   Share the cursor's sample across passes and send the render/display ratio to tracked mipmapped albedo.
   Check `engine/test/tsr-motion.mjs` for camera motion, disocclusion, light changes and scale transitions.
   A pass that draws unjittered over a jittered one disagrees with it by up to half a pixel, every frame
   differently. *Broken:* depth fighting at seams (the far model's margin in `ours` exists for this), edges that
   crawl at the overlap. *Spot:* a tracked raster pass whose projection ignores `ndcJitter`. *Does not apply:* passes
   that skip history by the sentinel, as long as that stays deliberate.

7. **Every history is reprojected, validated, bounded and reset.** For each accumulator say how it finds last
   frame's sample, how it rejects a wrong one, how much it can weigh, and what resets it. SVGF discards history at
   disocclusion by depth, normal and mesh ID; ReSTIR clamps M to "at most 20× of the current frame's" because it
   "can in theory grow unbounded"; Salvi's variance clip uses γ = 1, where "Larger gammas produced more temporally
   stable results at the cost of increased ghosting". *Broken:* light from a blasted wall lingers, a lamp switched
   off keeps lighting the street, fog trails behind a car, a cut leaves a frame of the old place. *Spot:* a new
   history without all four; an exponential blend with no clamp (froxels, `temporalAlpha = 0.10`); a world edit
   that resets only one of the five. *Does not apply:* never.

8. **A pass that relies on TAA to converge says so, and degrades when TAA is off.** GTAO's paper integrates
   "almost 100 samples per pixel while computing only one each frame" by its own temporal reprojection; ours has
   none and leans on TAA. *Broken:* with `?taa=0`, or on pixels that bypass history, the noise freezes or
   flickers; a sharpening pass then amplifies it. *Spot:* a per-frame rotation (`gtaoFrame`, R2, blue noise) in a
   pass with no history of its own. *Does not apply:* passes whose noise is below a pixel's contrast.

9. **One sun, one moon, one direction.** The direction that lights, shadows, scatters in fog and paints the sky's
   bright spot must be the same vector, or the scene contradicts itself. *Broken:* holding the march's sun at y ≥ 0.06
   while the sky's sets sends shadows away from the glow (`main/atmosphere.ts` `lightBy` now fades the sun's own light, `direct`,
   to zero over `rawSun.y` in `[0, 0.06]`, while `day`, the sky's share of the day, keeps its pace through twilight).
   *Spot:* two copies (`sun`, `rawSun`) feeding different passes without fading direct light before the hold takes over. *Does not
   apply:* a deliberate artistic hold, if the sky is held the same way.
   The moon's direct share is one number, `MOON_DIRECT` in `march.ts` (0.08, #948; the fog's moon in-scatter takes the same
   proportion): above a street lamp's light it paints every building's moon shadow as a hard, stair-stepped blue-and-brown
   edge across a lit street and hides a car's beam (`engine/test/beam-pool.mjs` reads asphalt only, by the frame's own
   material readback). Moonlight at night is the sky's fill and the lamps, with a faint cool moon beneath them.

10. **Shadows: caster, receiver and bias are decisions; stability beats resolution.** Shadow acne comes from a map
    that "quantizes the depth over an entire texel"; Peter Panning "results when the depth offset used is too
    large"; shimmer happens because "the light projection matrix is being recalculated every time the camera
    moves", fixed by snapping to texel increments (Microsoft). *Broken:* a new moving thing casts on the world but
    not on cars beside it; a car never darkens under a bridge's dynamic shadow; a new bias fixes acne at noon and
    lifts every shadow at dusk. *Spot:* the caster list (`falling`, `folk`) against the receiver list (the march
    only); bias constants changed without a low-sun check. *Does not apply:* the sun maps, whose texel is the cell.

11. **Materials read as what they are only within plausible ranges.** Dielectric reflectance 2 to 5 % (water 2 %,
    glass 4 %); non-metal albedo inside 50 to 240 sRGB (Filament, Lagarde); fresh asphalt 0.04 linear, worn 0.12,
    new concrete 0.55, green grass 0.25 (Lagarde). Metals take their colour as F0 (in sRGB, iron about 0.77, aluminium
    0.91). *Broken:* a too-bright asphalt flattens the street's contrast and blooms at noon; a half-metal steel
    (`metallic 0.24`) reads as grey plastic; water with two different F0 (0.04 in the march, 0.02 in `water.ts`)
    changes as the camera crosses from sea to flowing water. *Spot:* new `materials` rows; a metallic value between 0
    and 1, which `f0 = mix(0.04, albedo, metallic)` turns into half a metal and half a dielectric, without a reason. *Does not apply:* a stylised material, if the reason is written beside it.

12. **Thin bright highlights need a footprint, not just a clamp.** With one sample per pixel, "high-intensity
    speckles can appear once in many frames", and TAA "usually completely remove such outlier highlights, changing
    the material appearance" (Tokuyoshi and Kaplanyan). We clamp roughness at 0.045 (Frostbite's value, per
    Filament) and cap `D·Vis` at 16; glass is 0.05 and the sea 0.06. *Broken:* windows and wet roads sparkle at a
    distance or lose their gleam entirely. *Spot:* low roughness on materials seen at grazing angles far away,
    with no widening of the lobe by pixel footprint. *Does not apply:* surfaces near the eye.
    *Normal maps on gloss* (#976): a clear coat mirrors the map's own steps. An 8-bit code is 0.45 deg and a car door
    turns 0.01 to 0.05 deg/mm, so one code moves a reflection line 10 to 45 mm: the generated cars' zigzag reflections.
    Their map is baked in the frame the page decodes in (`vertexTangentFrames`, interpolated T, B, N, not
    re-orthonormalised), at 16 bits and <= 2.0 mm/texel (4096 px on a full car), with 2 x 2 layout-cast footprint
    supersampling where normals turn fast and a 1-ring UV chart border gutter extrapolated into the source surface
    (`engine/sf/assemble/normalbake.py`); `husk-pack.mjs` packs it as 12-bit octahedral (4 B/texel `rg16float` on GPU,
    area-weighted mips, fold-safe 3D trilinear `nrmOctSample` in `engine/page/normal-oct.ts` so filtering never crosses
    the lower-hemisphere fold).

13. **Many lights: one falloff, one BRDF, everywhere.** Karis's windowed inverse square
    `saturate(1 − (d/R)⁴)² / (d² + 1)` keeps a light's brightness when its radius changes and was "likely the largest
    bang for buck takeaway". All local-light paths (`lights.ts` `localLightsEval`, `march-shade.ts`
    `evalClusteredLocalLights`, `march-shade-wgsl.ts` `evalClusterLightGGX`, and `restir.ts` `evalRestirLightScene` /
    `evalRestirLightGGX`, #1492) now share `localPbrGgxWgsl` in `engine/page/march-shade-wgsl.ts`: unified
    windowed inverse-square attenuation `localLightAttenuation`, dual-lobe spotlight `localLightSpot`, energy-conserving
    multiscattering GGX (`evalLocalGgxBrdf` + `ggxMultiScatterComp`), unified wet-beam boost `localLightSpecBoost`,
    and separated diffuse/specular HDR soft-shoulder `compressLocalLightHdr` (diffuse knee 0.26 -> ceiling 1.14;
    specular knee 1.80 -> ceiling 7.14 so headlights, taillights, and neon clear night bloom while pale walls stay
    below lit windows). ReSTIR-DI outputs full RGB specular (`specOutputView`) alongside demodulated diffuse and
    re-validates temporal reuse visibility (`cs_temporal_reuse`, propagating transitions into the scene denoiser) so
    newly occluded lights never bleed through walls. The wet-road streak (`wetLightSheen`) and headlight return off
    paint and signs (`retroReturn`) live once, in `restir.ts`'s `NIGHT_SURFACE_WGSL`, shared by the march, ReSTIR,
    and `localLightsEval`. *Broken:* a change to one copy makes a lamp light a wall one way and a car beside it
    another, or changes the street's brightness with the preset; a lamp's highlight on wet asphalt has a different
    shape from the sun's. *Spot:* a new light evaluation not shared from `localPbrGgxWgsl`, or a scale applied on the
    CPU to match a shader. *Does not apply:* never; share the function.

14. **Sky, aerial perspective, fog and clouds are one medium.** Hillaire builds aerial perspective "32 × 32 over the
    screen and 32 depth slices over a depth range of 32 kilometers" so that distant things and the sky behind them
    are lit by the same air. Every far surface must get the same in-scatter as the sky behind it, and the handovers
    (froxels to aerial perspective, marine fog to froxels, legacy fog off) must not show seams. *Broken:* towers
    darker or bluer than the sky at their tops; a visible ring where froxels end; fog that ignores the city's
    shadows. *Spot:* a new medium or a changed `maxDist`, `heightTop` or scale height; check both sides of each
    handover. *Does not apply:* inside the marine layer, where art direction wins, if it is written down.

15. **Level-of-detail switches are judged in pixels.** A coarser cell first appears where a box ends, at least
    44.8 × 2^L m away on desktop (boxes snap to whole sectors), so its size there is up to 0.2 / 44.8 ≈ 0.0045 rad at
    every level. At 70° vertical field of view a pixel spans 2 tan 35° / H ≈ 1.40 / H rad, so the switch shows up to
    about 2.6 pixels at 810 render rows; phones' boxes reach only 19.2 × 2^L m, about 6 pixels at the same height. Hard switches more than about a pixel wide pop when the
    eye moves. *Spot:* a change to `grid`, `levels`, `farreach` or a new handover; compute the pixels. *Does not
    apply:* where the far model, not cells, draws the distance.

16. **Name what runs; measure what you claim.** Headers here promise SH ambient, demand-driven GI, specular GI, a
    65,536-particle system and costs "< 0.5 ms" that nothing calls or measured. *Broken:* a builder tunes a pass that
    is not used or trusts a cost that was never timed, and the frame budget is spent twice. *Spot:* a comment naming
    an algorithm, a feedback value or a cost: find the call site and the measurement (`raw-webgpu` says how to time).
    *Does not apply:* "planned" or "not wired", if it says so.

## Review rubric

This rubric is a floor, not the list of what to look for. Reviewers handed a list in batch 1 found fewer defects
than those who read the code freely (#304, status of 2026-12-01: 8 to 10 against 13 and 14). Read the whole pass and its caller in `main/` (`frame-scene.ts`, `frame-overlays.ts` with `frame-post-fx.ts` and `frame-froxel.ts`, `pipelines.ts`) first, then check at least:

1. **Scale and units.** Convert every constant you cite into cells, metres, linear radiance or pixels. Which preset,
   tier and switch does the code run under?
2. **Rules 1, 2.** Every multiplier on light: whose scale is it, and where else must it change with it? Is
   anything drawn after `glow.ts` or encoded twice?
3. **Rules 3, 4.** Every position sent to the GPU: relative to what, in what precision? Every depth read: which
   buffer, which decode?
4. **Rules 5 to 8.** For each pixel the change touches: its jitter, its motion vector, every history it enters,
   and that history's reproject, reject, bound and reset. Does it still work with `?taa=0`?
5. **Rules 9 to 13.** Sun direction, casters and receivers, bias, material ranges, highlights at a distance, and
   which light falloff runs.
6. **Rules 14, 15.** Each handover in distance or medium: compute where it sits and what a pixel sees there.
7. **Rule 16.** Every claim in a comment or PR: the call site, and a measurement made as `raw-webgpu` says.
8. Look, if the change is visible: full-size frames, before and after, at the same camera, beside a photograph when
   one exists (AGENTS.md "Quality"; `ui-craft`). Per-frame allocations and uploads belong to `performance`.

Report each finding as `file` and symbol, the class, the rule, the evidence (quote the line), what a player would
see and where, the smallest fix, and how sure you are. Classes:

- **bug**: wrong now, visible or measurable in play on a preset and tier that people use.
- **chain risk**: works now, and is the kind of shortcut that breaks with the next feature (a new light, a new
  pass, San Francisco's coordinates, a phone, an edit to the world).
- **design choice**: a deliberate simplification worth revisiting; name what would replace it and what it costs.

A finding you could not tie to a line is a question, not a finding.

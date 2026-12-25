# How the engine draws its world today (facts)

Read from the code on 2026-12-01 (#357), by symbol. Files are in `engine/page/` unless named. The code is the
authority: if this file and the code disagree, fix this file in the same pull request.

This file holds only what no single source file tells you: what runs where, in what order, in which coordinates,
and what one pass assumes about another. A constant that one file owns (a LUT size, a kernel radius, a material
row) is not repeated here; read the file.

## What runs where

- Presets (`main.ts` `PRESETS`): `low` = no flags, `medium` = `SHADOWS`, `high` = `SHADOWS | MIRRORS` (default).
  GTAO, dynamic shadows, volumetric clouds and froxel fog need `medium` or above; on `low` there is no ambient
  occlusion at all (neither GTAO nor `openness()`). GI and ReSTIR need `high` and `BUDGET.gi` / `BUDGET.restir`,
  which `bay.ts` `BUDGETS` sets false on phones. Local-light caps by preset: 12, 28, 48 (`lights.ts` `TIER`).
- Tiers (`bay.ts` `tierOf`): no touch means desktop; touch with the short side under 600 means phone; under 900 or
  at most 4 GB means tablet. Render scale is steered per frame up to `BUDGET.maxRenderScale` (0.75 phone, 0.85
  tablet, 1.0 desktop).
- Froxel fog: created at start on desktops and tablets (active during fog, rain, overcast, and clear golden-hour low sun, #810), lazily on phones (`ensureFroxelFog`) when fog, rain or
  cloud cover first calls for it. Volumetric clouds draw only while the day fade is at least 0.12, so never at night.
- Built but unused by the page (only `engine/test/` reaches them): GI's demand passes (`cs_inject_worklist`
  now uses `dispatchWorkgroupsIndirect` via `demandIndirectBuf`, while the live page still does not call
  `setDepthSource`) and `GI_SPECULAR_WGSL`, `lights-cluster.ts` `evalClusterLightGGX`, `gpu-particles.ts`
  `createGpuParticles` (its culler is used). (`sky-lut.ts` `skySh` is now consumed in `march-shade.ts` via
  `evalSkyIrradianceSH(n)` → `skyShIrr`, #810.)

## The frame, in order (`main.ts` `frame`, `march.ts` `draw`)

Sun-map tiles, light clusters, sky LUTs, clouds (half size, 1 pixel in 16 a frame), dynamic shadows; the march's
beam (quarter size), visibility, then `marchGraph` (`render-graph.ts`, aliasing up to 9 virtual half-res `rgba16float`
scratch textures onto 3 physical pooled `GPUTexture`s across GTAO, half-size G-buffer, GI, ReSTIR, and compacted split
reflections `cs_refl_classify` -> indirect `cs_refl_trace` -> `cs_refl_denoise`, off on phones), shade (render size:
colour, velocity, normals, panes) + auto-merged `march-neon`/`march-sdf-clay`; far model, cloud composite, marine fog,
water, grass, rubble; pre-overlay `overlayGraph` GPU culling (`hiz-build` conservative Reversed-Z `r32float` min-depth pyramid from `to.depth` -> `pieces-gpu-cull` mega-slab `drawIndirect` + `husk-gpu-cull` mega-slab `drawIndexedIndirect` with storage-buffer material tables and baseline-safe `firstInstance = 0` + dynamic storage offsets); one overlay pass (`OVERLAY_STAGES`: under, tracks, wheels, pieces, signs, people, catenary-wires,
crumbs, then glass — with podium reflections recorded into the same main encoder via ring/dynamic uniform offsets and
zero mid-frame `queue.submit()`); auto-merged `runOverlayAux` and `post-overlay` (`post-contact-shadows`, `post-car-reflections` from `car-reflections.ts` at `off|low|med|high|ultra` via `QualitySpec.carReflections`, `post-puffs`, `post-combat`, `post-froxel`) via `overlayGraph`; spells; velocity patch and TAA (output at canvas size); `glow.ts` bloom, tone map,
grade; rain on the swapchain. All render passes + `RenderGraph` + `World` expose unified `destroy()` so `main.ts`
recovers in-place from `device.lost` without reloading the page (`?gpuRecover=0` opts out to the modal reload card).

## Coordinates and targets

- 1 cell = 10 cm. `View.eye` is always in 10 cm world cells (`pose * M`), while `View.eyeFine` exposes fine cells
  (`pose * M * FINE`, `FINE = 1 << FINE_ASKED`); `march.ts` scales `view.eye` by `1 << (world.options.fine ?? 0)`
  inside `draw`/`tend` and divides `pick` `t` back to world cells, and `main.ts` scales `world.update` (#397). San Francisco is near x 516,000, z 664,000 cells, where an f32 is up to 0.0625 cells apart
  (PBRT: spacing 2^(e−23) in [2^e, 2^(e+1))).
- Anchors differ between passes. The march subtracts `floor(eye / 64) * 64` in f64 before upload
  (`ShadeExtra.anchorInfo` carries it to the shader); local lights and pieces share that anchor. `gi.ts` subtracts a
  whole-period `traceBase` in f64 before writing `traceF32[8..10]` and `cascadeOrigins` (moving origins by whole
  toroidal wraps) and marches `traceClipmapDDA` relative to each cascade origin (`orig.xyz * s`, #397/#407). Grass
  anchors to its own 512-cell tiles (`TILE_CELLS`) and converts to the march's anchor via `worldPos - u.eye + g.eye`
  before calling `sunlit` (#407, #414). The far model subtracts its own dataset corner. `march.ts` `FOG` adds the
  anchor back for its noise; wet road, rainwater puddle/ripple (`patPuddle`/`patRipple`), water ripple/glint, underwater and night-pane patterns in `march-shade.ts` / `march-trace.ts`
  add CPU f64 phases from `ShadeExtra` with `noise2`/`soft` wrapped `& 2047`, `leafNight` splits the anchor from `g`,
  and `water.ts`'s swells take per-wave phases worked out in f64 (#453).
- Absolute f32 positions still reach the GPU in `fog.ts`, `froxel-fog.ts`
  (`injectF32[0..2]`; its noise no longer depends on them, #437), `storefront-signs.ts` and `dynamic-shadows.ts`.
- Render targets are allocated once at the tier's largest render scale and drawn into a top-left sub-rectangle
  (`engine/probe/gpu.ts` `Target`: `size` inside `allocSize`, `uvScale = size / allocSize`). Anything that samples
  `to.color` or `to.depth` by screen position must use `uvScale` or the active size; `textureDimensions` gives the
  allocation (`crumbs.ts` gets this wrong, #414).
- Depth: `to.depth` (and half-res G-buffer depth) is unified infinite reversed-Z `depth32float`, `NEAR = 1` cell,
  clear `0.0` (`engine/probe/gpu.ts` `DEPTH`, `DEPTH_CLEAR`), encoded as `NEAR / d` (1 at near, 0 at sky/infinity) and
  decoded as `z <= 1e-7 ? FAR : min(NEAR / z, FAR)`. `far.ts` shares the exact same encoding and merges directly into
  `to.depth` with `depthCompare: 'greater'`. Field of view 70° vertical by default (`main.ts` `fov`).

## Light scale and colour

- No physical units and no auto-exposure: `glow.ts` `DAY_EXPOSURE = 1.0`, `NIGHT_EXPOSURE = 0.65`. The scale of
  light is spread over files: the march's direct sun `× 3.6` (`shadePbrAo`), the sky LUTs' `sunIlluminance` 20 and
  their own `skyExposure` (`DEFAULT_SKY_EXPOSURE = 1.12` and decoupled `visibleSkyGain`, `reflectedSkyGain`, `skyShGain`, `aerialGain`, `atmoHazeFloor` owned by `style.ts` and re-exported by `march.ts`, #1042), GI's sun `× (7.2 + 4.8 * day)` (under GI, `march.ts` `shadePbrAo` floors ambient at `nightFill + GI_FLOOR` instead of 34 % of outdoor ambient + `ROOM_LIGHT` and scales `envSpec` by `giOpenness`, #407), lamps `3.2` plus `10.5` at
  night, local lights tuned by eye in `lights.ts`.
- Bloom extracts after exposure above thresholds owned by `probe/gpu.ts` (#810): by day lamps, emissives, glossy paint
  and sky from `BLOOM_DAY_OVER` 1.9 with a 0.48 soft knee, matte surfaces (judged by their light in `looks.ts`
  `brightAlbedo`) and every pixel of the plain `bright` pass from `BLOOM_DAY_MATTE_OVER` 2.35 with a 0.35 knee; 1.10
  at night for all.
- Tone map calibrated GT7 (AgX on `?tonemap=agx`, ACES on `?tonemap=aces`), then grade and tint in display space, to a non-sRGB swapchain, with no
  dither. Rain is added after the tone map.
- Two sun directions (`main.ts` `sunlight`): `sun` (y held at ≥ 0.06 for shadow-map stability, while the sun's own
  light, `direct`, fades to zero over `rawSun.y` in `[0, 0.06]`; it turns to the moon once `day == 0` at `rawSun.y`
  -0.1, the moon's light faded in over `[-0.10, -0.18]`) for the march, shadows and froxels; `rawSun` for the sky LUTs
  and clouds. `day` (sky colours, stars, exposure, lamps) eases over `rawSun.y` in `[-0.1, 0.1]` as before.
- Fog: the march's `inFog`, `fog.ts`'s marine bank and the froxels; `froxelFogActive` chooses one. Under it the
  march compiles `inFog` out (`FOGGY`) and its `tell` writes the bank's thickness `g.fog.x` as 0, which is what
  `far.ts` reads, so the far model is fogged once, by the froxels (#407).
- Water's F0 differs by file: 0.04 for the sea in `march-shade.ts`, 0.02 in `water.ts`.

## Time and history

- Jitter (8–64 Halton points via a `createUpscaleJitter` cursor per view in `taa-config.ts`) is applied to
  the march and to `far.ts` (including `far-cull.ts` and Bay horizon), `grass.ts`, `pieces.ts`, `wheels.ts`, `people.ts`, `storefront-signs.ts`, `catenary-wires.ts`, `under.ts`, `tracks.ts`,
  `crumbs.ts`, `screens.ts`, and `billows.ts` when `upscaleMode === 'tsr'`.
- Motion vectors: `march-shade.ts` computes analytic camera + virtual-reflection motion vectors (`hit.t + reflT` when
  `!hasPane` on mirror-dominant glass or smooth wet puddles) into `march.velocityView`, plus `surfaceAux` (`visNormalView` repurposed
  post-GTAO as `[0.25, 1.0]`-clamped matte demodulation albedo in `.rgb` and voxel-property reactive weight in `.a`).
  `grass.ts` and `overlay-tbdr` track per-object motion (`pieces.ts` rigid body, `wheels.ts` hub frame with the previous roll,
  `people.ts` per-limb-box previous pose, `storefront-signs.ts` `eyeDelta`, `catenary-wires.ts` f64-anchored `prevViewProj`) via 2-target `*Vel` pipelines (`writeMask: 0` on transparent
  glints/shadows/billows). The far model and 3D flame tongues write tracked motion too. Rubble, drones, crumbs,
  screens and flowing or brick water can write the no-history sentinel `(2, 2)`.
- TSR (#1844) tracks the nearest jittered sample, or the foreground where both motion and depth separate.
  The depth, plane ID and vector travel together. Motion alone can mark a blended edge over a background
  that kept its depth. A neighbouring sentinel never invalidates the centre. The continuous effects mask and
  `surfaceAux.a` weight reactive surfaces. Unjittered 1:1 views can use irradiance demodulation. Live TSR Native stays jittered.
- The optional output-size `rg32uint` metadata pair holds 11-bit log depth, an 8-bit plane tag, 3 bits of stability
  state, two 5-bit luminance bounds and four 8-bit subpixel luminances. An inverted interval records a reactive
  layer so it can be rejected when it leaves. Phones skip this pair and use cubic colour history.
  Both paths work in one exposure and store scene radiance. Test with `node engine/test/tsr-motion.mjs` and
  `node engine/test/taa.mjs`. See [temporal.md](temporal.md) for the invariants.
- Histories and what resets them: TAA (`resetTaa` on hour, sky and own-light jumps; `reset: true` on camera cuts;
  `taa.ts` itself on canvas size, not render scale); GI clipmap and SVGF, ReSTIR (on cuts and hour jumps; both
  reproject across dynamic render-scale steps via `prevRenderInfo` without resetting and reject cross-plane samples
  via `visSurfTag` in `halfMatView.a`); GTAO keeps ping-pong `histTextures[2]` (`rgba16float`) on desktop/tablet
  (`BUDGET.taaMeta`, reset on camera cuts/`resetHistory`, spatial-only on phones) and filters by `visSurfTag`
  (`visNormal.a`); compacted split reflections (`march.ts`, `march-trace.ts`, `BUDGET.splitRefl`, off on phones) keep
  grow-only ping-pong `reflHistTex[2]`/`reflMetaTex[2]` (`rgba16float`), reproject by virtual path `hit.t + reflT`
  with surface-point fallback and exact integer `visSurfTag` plane-ID checks (`curTag`), and reset on `rain`/sun
  jumps, `resetHistory`, `reshade`, render-size change, or stateless `extra === undefined` probe draws; clouds and
  froxels (`resetVolumetrics`). A world edit resets only GI's SVGF and forces a full voxelise. `march-shade.ts`
  `sampleGtao`, `sampleHalfBilateral`, and `sampleReflBilateral` (using `ShadeExtra.info.w` Bayer phase) share
  `VIS_SURF_TAG_WGSL` (`sameVoxelPlane`) for plane-ID bilateral upsampling.

## Shadows and lights

- Sun maps (`sun.ts`) hold the cells' shadows, a texel per cell of each level; `main.ts` `sunRoom` decides how many
  tiles a frame can redraw. `march-shade.ts` `sunlitSoft` uses a coarse-to-edge 4-tap diamond early-exit, estimates
  blocker distance (`r - d`) from `sunMap` depths with receiver-plane slope bias, and scales an 8-tap golden-angle
  Vogel PCF kernel clamped along `visSurfTag` plane boundaries so penumbras soften cleanly without leaking across
  distinct voxel planes or thin walls. That is 8 texels of the map for a lit pixel away from any edge and 20 inside a
  penumbra: 5.7 to 8.0 a pixel of the whole picture at the Embarcadero and on Broadway at night (#704, counted).
- Dynamic shadows (`dynamic-shadows.ts`): casters are `falling.castShadows`, `folk.castShadows` (two boxes per voxel
  figure) and `characters.castShadows`/`recordShadow` (each skinned body, depth only, on the colour pass's joint palette,
  drawn into cascade 0 inside its square and into cascade 1 only outside cascade 0's inner region; #1066). Receivers are
  the march (`sampleDynamicSunShadow` in `march-shade.ts`) and skinned characters (`characters.ts`, gated by
  `setDynamicShadowLive` so a map not drawn this frame is never read). Wheels, crumbs, rubble, smoke, grass, water and
  the far model cast nothing; pieces, voxel figures, grass and water receive nothing. 38 skinned casters (304k
  triangles) add 0.1 to 0.25 ms to the shadow pass on the M-series Mac at Ultra; `node test/character-shadow.mjs`
  checks the shape and an occluder on the picture.
- Analytic catenary wire shadows (`catenary-wires.ts` `renderShadows`, `#849`): 2-cascade texel-snapped light-space
  `rg16float` transmittance + coverage-weighted sun-offset map (`1024²` desktop, `512²` phone; 28 m and 102.4 m radii;
  f64 anchor-relative origins), sampled in `march-shade.ts` (`sampleCatenaryWireShadow` at `@group(3)` bindings 9–11)
  into `sunVis` so only sunlit march surfaces darken with height/ray-distance penumbra softening (zero double-darkening
  in building shadows, overcast, or night).
- One light falloff in two copies: `lights.ts` `localLightsEval` divides by `1 + d²/dHalf²`, the march's
  `evalClusteredLocalLights` by `srcR² + d²` with `srcR = dHalf`, and they agree only because `lights.ts` multiplies
  each clustered light's colour by `dHalf²` before upload. Local-light specular is Blinn-Phong; the sun's is GGX.

## Level of detail

- Boxes of 64-cell sectors: desktop and tablet `grid = [16, 8, 16]` with 9 levels, phones `[8, 8, 8]` with 8; level
  L has cells of 0.1 × 2^L m. Boxes snap to whole sectors (`world.ts`), so the nearest horizontal edge is 44.8 to
  51.2 × 2^L m from the eye on desktop, 19.2 to 25.6 × 2^L m on phones. Rays switch level with no blend.
- The far model owns what lies past `?farreach` (500 m); cells own any edited box.

## Measured, and claimed

Measured, per `main.ts` comments: sun tiles 0.4 ms at midday in SF, 3.5 ms with the sun low; an iPhone's GPU
timer read "0.01 to 10 ms for the same work". Measured in headless Chrome WebGPU (`engine/test/split-shade.mjs`,
1280×720, 19.9% reflective coverage): compacted split reflections `45.99 ms` vs inline `58.76 ms` (`1.28×` faster),
matte-only scene `0` tiles / `0` indirect workgroups, parity `mirrorRmse = 0.0033`, `matteRmse = 0.0000`, 2×2 Bayer
temporal rough GGX `f0→1 RMSE 0.0390 → f10→11 0.0084` (`0.22×`), `0` reallocs across dynamic resolution changes.
Measured 2026-12-05 by `scripts/frame-ledger.mjs --only march` (#704, Embarcadero chase view, 10 PM, M1 Pro): the
march costs about 23 ms a rendered megapixel of the frame's 31: shading 15.2 (sun shadow taps 5.1, normals fitted from
neighbour cells 3.4, autotile and bevels 2.7, road marks 2.1, mirrors 1.5, haze 1.2, the lighting itself 3.8), the
visibility trace 6.8 (the rays the sparse fill could not answer for are 5.5 of it), the beam 1.4, split reflections
1.5, GTAO 0.3. `cell-engine` has the table and the cuts made from it.
Claimed with no measurement: `volumetric-clouds.ts` "< 0.5 ms",
`sky-lut.ts` "near 0 ms", `gpu-particles.ts` "< 0.5 ms on Apple Silicon".

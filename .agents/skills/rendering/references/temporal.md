# Time: jitter, motion vectors, TAA and every other history

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md).

## Why temporal methods are everywhere, and what they cost

A frame can afford about one sample per pixel for most effects. Temporal methods spread many samples over frames.
GTAO integrates "almost 100 samples per pixel while computing only one each frame" (Jimenez 2016). Horizon's
clouds update "1 out of 16 pixels for each 4x4 pixel block" a frame, after the full version cost "around 20
milliseconds" (Schneider 2015). The price is that every such pass now holds a picture of the past, and the past is
wrong whenever the camera, the world or the light changed. Each history in the engine is a separate place for
that wrongness to live: TAA, GI's clipmap and SVGF, ReSTIR's reservoirs, the clouds and the froxels.

## Jitter

- Karis (2014): "Want a low discrepancy progressive sequence – No clustering in either space or time"; "Halton
  (2,3) worked well enough", shown with 8 samples. Ours: scale-adaptive 8–64 Halton(2, 3) (`jitterPhaseCount`).
- The march AND opaque/tracked overlays (`pieces.ts`, `wheels.ts`, `people.ts`, `storefront-signs.ts`, `grass.ts`,
  `under.ts`, `tracks.ts`, `crumbs.ts`, `screens.ts`, `billows.ts`) apply the same `ndcJitter` when `upscaleMode === 'tsr'`.
  `far.ts` hides jitter depth disagreement with a depth margin (`march.patchVelocity` checks `farDepth < marchDepth` and
  reprojects static far towers with `(2, 2)` EASU reconstruction when needed).

## Motion vectors

- Karis: "Need velocity (motion vectors) for everything – Motion without correct velocity will smear"; he stores
  "16:16 RG velocity" and dilates it: "Take front most velocity". Pedersen (INSIDE, 2016) uses the "velocity of
  closest (depth) fragment within 3x3 region". Ours does 3 × 3 closest-depth dilation in `cs_resolve`, paired with
  `vis0` `visSurfTag` plane/face-ID mismatch rejection and `0.15` bilateral weighting across 90° voxel corners.
- Playdead TAA notes tagging moving meshes avoids smearing. `pieces.ts` (rigid transform + `prevViewProj`),
  `wheels.ts` (the hub's previous frame turned by the wheel's previous roll; calipers do not spin), `people.ts`
  (each limb box's previous centre and axes, root motion where a box has no history), `storefront-signs.ts`, and
  `grass.ts` (previous wind clock + `prevViewProj`) emit true `rg16float` per-object motion vectors; procedural overlays
  (`crumbs`, `screens`, flame tongues, foreground `farModel`, `water.ts`) emit sentinel `(2, 2)` and reconstruct via
  12-tap Karis-space FSR 1 EASU, while transparent overlays (glass glints/tints, ground shadows, `under`, `tracks`,
  soft `billows`) use `writeMask: 0` so underlying surface vectors survive. Mirror-dominant glass emits virtual
  reflection vectors (`hit.t + reflT`).
- Reactive mask (`surfaceAux.a`, `march-shade.ts`). FSR 2's documentation names a reactive mask for particles,
  water, emissive/transmissive elements ("clamping the maximum reactive value to around 0.9"). Ours writes property-driven
  `reactive` (water `0.70`, lamps `0.45`, rain-wet asphalt `<= 0.50`, glass `0.12–0.55`, foliage `0.18`) alongside
  matte demodulation albedo into `surfaceAux` (and `reactFloor = min(0.88, surfReactive * surfReactive * 1.45)` in `cs_resolve`).

## History rectification

- Clamp vs clip. Karis: "Simple clamp to min/max of 8 neighbors results in 3x3 box artifacts"; "Clip instead of
  clamp"; clipped colours "don't collect in box corners like clamping does". Pedersen clips "towards aabb center",
  stricter at speed ("higher velocity ⇒ closer to center texel").
- Variance clip (Salvi 2016): a box of mean ± γσ. "We typically use gamma = 1"; "Larger gammas produced more
  temporally stable results at the cost of increased ghosting". Ours uses a rounded (3×3 + 5-tap cross) mean, stddev,
  and AABB in both `cs_prepare` and `cs_resolve`, scales γ dynamically from `1.28` (`1.48` when luma-locked) down to
  `0.78` in motion, tightens under high `surfaceAux` albedo variance or `surfReactive`, drops to `0.30` on depth/plane
  disocclusion, and pads bounds by `clipEps = vec3f(5e-4, 1.5e-3, 1.5e-3)` so `rgba16float` quantization on collinear
  neutral hues cannot collapse `clipTowardMu` `t -> 0`. Only unjittered 1:1 frames (`usesNativeDemod` in `taa-config.ts`, #1129)
  run irradiance demodulation (`color / max(albedo, 0.25)`) and defer `froxelFog.apply` onto TSR's post-remodulate output;
  live jittered TSR Native resolves through the `prepared` path so Halton jitter anti-aliases checkered floors and brick edges instead of strobing single-sample jittered `surfaceAux`.
- Tone-mapped weights. Karis weights samples by `1 / (1 + luma)`; it "Maintains chroma" and, applied before post,
  gives "No more flickering bloom". Ours resolves in that space.
- Work per render texel once, not per output pixel (#704). The resolve's inputs are render-size, so every output
  pixel that lands on a texel re-reads it: 4 times at scale 0.5, 8 at 0.35. `taa.ts` `cs_prepare` runs a `10×10`
  workgroup-shared tile once per render texel and writes two `rgba32uint` render-size textures (`taa-prepared`:
  Karis colour f16, 16-bit log depth, face, plane tag, reactive weight and albedo; `taa-prep-stat`: rounded 3×3 + cross
  YCoCg moments, 5-bit Chebyshev AABB ratios, closest-depth dilated velocity, depth/albedo span and bypass flag).
  `cs_accumulate` then does an unrolled 2×2 scale-adaptive sub-pixel gather (`exp(-5.5 d²)` at 1:1 native, `exp(-4.2 d²)`
  upscaled), separates valid smooth camera motion from disocclusion/clip invalidation so Quality/Balanced/Performance
  preserve sub-pixel detail in motion, and falls back to 12-tap Silhouette-Guided EASU on bypass overlays, resets, and
  strong disocclusions while upscaling. `cs_sharpen` applies scale-aware perceptual FSR RCAS. Anything new the resolve
  reads per tap belongs in `cs_prepare`, not in `cs_accumulate`. `?tsr=legacy` keeps the single pass to compare.
- "Temporal AA is a firewall" (Karis): G-buffer, lighting and translucency come before it; bloom, depth of field
  and post come after, on an already stable image. Bloom scratch (`glow.ts` `bloomSize`/`bloomAllocSize`) still
  sizes to the render resolution rather than the upscaled output canvas so bloom cost and VRAM shrink with dynamic
  resolution (#704). Anything drawn after TAA is unfiltered (our rain).

## The other histories

| History | Source's guidance | Ours |
|---|---|---|
| GTAO | Jimenez 2016 neighborhood clamp + spatial-temporal depth rejection (with dynamic resolution scale awareness) | desktop/tablet (`BUDGET.taaMeta`): 2-step horizon search + ping-pong `histTextures[2]`, `prevViewProj` reprojection, `0.05` relative-Z + `visSurfTag` (`visNormal.a`) rejection, `[minAo - 0.04, maxAo + 0.04]` clamp, `maxHist = 8`, `alpha >= 0.14`; phones spatial-only (3 steps) |
| SVGF | α = 0.2; disocclusion found by "reprojected depths, normals and mesh IDs"; if no tap is consistent, "discard the temporal history"; for < 4 frames of history, estimate variance spatially; σz = 1, σn = 128, σl = 4; five à-trous levels (Schied 2017) | 3 à-trous passes, σz 1.5, σl 4, normal power 64, `maxHistory = 32`, `visSurfTag` (`halfMatView.a`) temporal & à-trous plane-ID rejection; a world edit resets it |
| ReSTIR | temporal M "can in theory grow unbounded", so clamp it to "at most 20× of the current frame's"; reject neighbours whose depth differs by more than 10 % or normal by more than 25°; the biased form gives "over-darkening near geometric discontinuities" (Bitterli 2020) | `maxTemporalM: 20`; reprojects by half-size velocity with depth, normal, and `visSurfTag` (`material.a`) plane-ID rejection across temporal/spatial/denoise; temporal reuse and the scene denoiser compare history depth with the depth the last camera saw at that point (`restirExpectedPrevZ`, 5 %), not this frame's, so a dolly keeps its history (it dropped all of it before #1681; `engine/test/restir-reprojection.mjs`); a moving body, whose velocity disagrees with the camera-only reprojection by more than a pixel, compares with this frame's depth; `evalMode: 'scene'` weights target PDF by `halfAlbedoView` while outputting demodulated irradiance |
| Clouds | update 1 pixel in 16 a frame, reproject, and fall back to a low-res buffer "where we could not reproject, like the edge of the screen" (Schneider) | the same Bayer pattern; traced pixels `mix(clampedHist, fresh, 0.90)` with a 3 × 3 clamp |
| Froxels | 3D textures low-pass the volume and remove flicker; temporal reprojection and jitter as future work (Wronski 2014) | EMA with `temporalAlpha = 0.10` at 60 Hz, as `1 - exp(-dt / tau)` per frame when the caller passes `dt` (#662), no neighbourhood clamp |
| GI clipmap | feedback from the previous frame's radiance | feedback 0.85 (header says ≤ 0.65); scrolled with the eye; full revoxelise after an edit |

Questions to ask of any history:

1. **Reproject.** With what vector, at what resolution, and is the vector true for this pixel (rule 5)?
2. **Reject.** By depth, normal, object or colour? What threshold, in what units?
3. **Bound.** How much can the past weigh (α, M, γ)? What stops a bright outlier living forever?
4. **Reset.** Cuts, teleports, hour jumps, world edits, light switched on or off, resolution change, a portal.
   A world edit is the case most often forgotten: in our engine it changes geometry under a still camera, so no
   motion vector sees it.

## Chains we have seen the shape of

- Feedback without a clamp plus a bright transient (a blast's flash, a headlight sweeping past) leaves a trail that
  decays over 1 / α frames: 10 frames for the froxels.
- Noise rotated per frame and resolved only by TAA turns into a fixed pattern when TAA is off or bypassed (GTAO with
  `?taa=0`, or behind a car that got the sentinel).
- A pass that changes resolution (`steer`) without resetting or rescaling its history samples the wrong pixel for
  one frame: one frame of ghosted edges each time the GPU is busy.

Every history tuned in 60 Hz frames (TAA's motion cap, lock and reactive decay, ReSTIR's denoise EMA and `M_max`, froxels) takes `dt` and blends by `1 - exp(-dt / tau)` through `taa.ts` `dtBlendAlpha` / `DT_BLEND_WGSL` (#662). Static sample caps keep their 60 Hz count below 60 Hz, and rejections stay per frame. A pass given no `dt` behaves as at 60 Hz. Do not let a pass time itself, because a test or an offline capture would then change its behaviour.

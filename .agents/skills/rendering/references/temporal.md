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
- The march AND opaque/tracked overlays (`far.ts`, `grass.ts`, `pieces.ts`, `wheels.ts`, `people.ts`, `storefront-signs.ts`,
  `under.ts`, `tracks.ts`, `crumbs.ts`, `screens.ts`, `billows.ts`) apply the same `ndcJitter` when `upscaleMode === 'tsr'`. (`water.ts` stays unjittered while it emits the `(2, 2)` sentinel, since TAA reconstructs sentinel pixels unjittered without history.)
  The live `createUpscaleJitter` cursor in `taa-config.ts` wraps at the active phase count and resets on a cut.
  It swaps the middle phases of each quartet to break repeated coverage on a pan. Keep the ordered photo sequence
  separate. Tracked mipmapped albedo uses `textureScale = min(1, renderWidth / outputWidth)` on texture gradients
  or the equivalent log2 mip bias. Keep reflection probes, material masks and normal maps at their own LOD.

## Motion vectors

- Karis: "Need velocity (motion vectors) for everything – Motion without correct velocity will smear"; he stores
  "16:16 RG velocity" and dilates it: "Take front most velocity". Pedersen (INSIDE, 2016) uses the "velocity of
  closest (depth) fragment within 3x3 region". Check all eight neighbours. Smooth camera motion cancels
  in the sum of velocity differences. When both depth and motion separate, track the foreground with its
  own sample location, depth, units, plane tag and velocity. A blended wire can retain the sky's depth.
  When only motion separates, reject old detail. Dilation across a depthless wire leaves a trail.
- Playdead TAA notes tagging moving meshes avoids smearing. `pieces.ts` (rigid transform + `prevViewProj`),
  `wheels.ts` (the hub's previous frame turned by the wheel's previous roll; calipers do not spin), `people.ts`
  (each limb box's previous centre and axes, root motion where a box has no history), `storefront-signs.ts`, and
  `grass.ts` (previous wind clock), `far.ts` and 3D flame tongues supply `rg16float` motion. Screens, crumbs,
  moving rubble, drones and flowing water can mark the centre untracked with `(2, 2)`. Resolve these at their
  fixed display coordinates with zero confidence. Never spread this sentinel into a tracked neighbour.
- Glass glints, shadows and transparent effects preserve the underlying velocity. Mirror-dominant glass and smooth
  puddles use virtual reflection distance. Combine `surfaceAux.a` with the max-blended `r8unorm` VFX mask and
  its attenuated 3×3 maximum. Tighten clipping and raise the incoming weight as the surface becomes more reactive.
  Hot particles need a luminance response too. Opacity alone misses the light added by a thin ember.
  Store the previous reaction too. A particle's last position has no mask once it leaves.
- Apply a sign's wall bias to clip Z only. Pulling the point toward the current camera also changes the previous
  projection, which slides the letters across the wall. For a view-dependent pane, translation requires
  separate motion for the virtual scene behind it. A turn around a fixed eye preserves the entire ray.
  Measure both cases and the sign's depth in `temporal-velocity.mjs`.

## History rectification

- Clamp vs clip. Karis: "Simple clamp to min/max of 8 neighbors results in 3x3 box artifacts"; "Clip instead of
  clamp"; clipped colours "don't collect in box corners like clamping does". Pedersen clips "towards aabb center",
  stricter at speed ("higher velocity ⇒ closer to center texel").
- Variance clip (Salvi 2016): a box of mean ± γσ. "We typically use gamma = 1"; "Larger gammas produced more
  temporally stable results at the cost of increased ghosting". Both paths use the 3×3 YCoCg range and moments.
  Start at 1.28, reduce toward 0.92 in motion, loosen for stable detail and tighten to 0.30 on rejection. Pad the
  bounds for f16 quantization. Only unjittered 1:1 frames can use `usesNativeDemod` to accumulate irradiance.
- Reproject the current point into the old camera for the depth comparison. Subtract the eyes before converting to
  f32. Scale the translation for fine march units only on a marched hit. If the camera prediction disagrees with
  the real vector by more than a render pixel, keep the object's correspondence and fall back to its current depth.
  On approach, the log-depth change estimates how fast the old footprint grows. Shorten the history on
  magnified detail. A flat surface can keep its confidence.
- To tell flicker from relighting, compare both ends of the luminance range using the same exposure. Alternating
  residuals can extend the hold on a strand for one frame. A stationary mixed boundary needs evidence before
  a face switch can be attributed to jitter. Check the old depth, plane ID and local velocity agreement. If
  jitter skips a whole face at a grazing angle, allow a change within the local depth span on successive
  stationary edges. During streaming, check that each depth lies in the other frame’s range. Disable this
  exception on edits, grid shifts and stale sectors, including the frame the last replacement arrives.
  Never grant the same hold to the sky behind a moving wire. When testing for a common lighting gain, account
  for quantisation of both the old scene luminance bounds and the new outward-rounded range.
- Store linear HDR in `rgba16float` ping-pong textures. Decode alpha using the **previous** sample cap across
  resolution and frame-rate changes. Each optional `rg32uint` record packs log depth, plane tag, flicker state,
  luminance bounds and a 2×2 grid of subpixel luminances. Interpolate that grid with a bounded cubic and use
  tracked current samples to update each quadrant. Guard the inverse highlight curve against overshoot.
  A still jittered view moves each quadrant 2% of the way per frame, less than half an 8-bit code for any gap under
  25 codes. Colour history keeps the quartet's mean before rounding, so `accumulateSub` returns the lost part
  before it updates, at most half a code to each quadrant and never below zero (#3121). The colour does not hold that
  mean in motion, or where a channel that ignores luminance is set to its local mean (cyan on white, gold on green).
  Those pixels get nothing back and can keep old brightness, as before #3121. At low contrast (sigma 0.008 to 0.025)
  the colour only partly takes the quartet's detail, so the return also pulls the quartet a little towards it. Round that colour to the nearest half float in the shader: a storage write may
  truncate, which pulls slow averages towards black. `tsr-motion` relights a still plate over 32 frames.
  A still view damps both the colour step and the quartet step, and that holds old light after a sudden change.
  `lightChange` (#3143) finds such a change from the mean over 3×3 samples, scales the history to the new light and
  lowers its stored confidence, which is what both dampings wait for. Do not remove a damping instead: steady detail shimmers.
  Strong local contrast switches it off: a false detection returns in the same jitter phase every cycle and flashes one
  pixel. Measure the swing of each pixel over consecutive frames, since a mean hides it.
  Where luminance predicts chroma in a 3×3 footprint, reconstruct hue from the same recovered detail.
  A luminance-only gain can leave a yellow cast in the grey gap between two painted lines. At rest preserve
  the aligned colour. Check individual channels too. On a thin gold line, blue can be nearly constant while
  red and green follow brightness. Scaling the three together can drive blue to zero as the camera stops.
- `cs_prepare` fills two `rgba32uint` textures using a 10×10 shared tile. `cs_accumulate` reads four prepared
  texels and one statistics texel. The single pass (`?tsr=legacy`) and prepared path share `finishTsr`.
  Both use a signed Lanczos approximation and a positive fallback. Spatial EASU is a separate mode.
  `node engine/test/tsr-motion.mjs` reads HDR and confidence and compares fine geometry with a 64-sample
  reference. It also checks departing particles, cables during and after a turn, stationary edge edits,
  equal-luminance stripes, newly visible screen edges, sign colour after a stop, scale changes during a pan
  and neutral colour between moving road stripes. Test both the full path and the phone path without metadata.
  `node engine/test/taa.mjs` covers voxel planes, reactive effects, HDR, parity and cost. Inspect
  the street during a turn as well. Global means hide seams, saturated colours and newly uncovered pixels.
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

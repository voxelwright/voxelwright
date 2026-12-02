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
  (2,3) worked well enough", shown with 8 samples. Ours: 16 (`HALTON_COUNT`).
- Only the march is jittered. A raster pass drawn unjittered over the jittered march disagrees with it by up to
  half a render pixel, differently each frame. The far model hides this with a depth margin; pieces and people
  skip history instead (below).

## Motion vectors

- Karis: "Need velocity (motion vectors) for everything – Motion without correct velocity will smear"; he stores
  "16:16 RG velocity" and dilates it: "Take front most velocity". Pedersen (INSIDE, 2016) uses the "velocity of
  closest (depth) fragment within 3x3 region". Ours does the 3 × 3 closest-depth dilation in `cs_resolve`.
- The playdead TAA README asks to tag moving meshes "if you want correct motion vectors" and notes that "tagging
  skinned meshes is expensive". Ours tags nothing: `motionVector` is the camera's motion only.
- Our substitute: `fs_patch_vel` writes `(2, 2)` where a raster pass is nearer than the march, and TAA drops
  history where both velocity components exceed 1.5. Cars and people are then neither smeared nor anti-aliased. That is a choice; its cost is
  aliased silhouettes on the things players watch most.
- Translucency. Karis: "Translucency is a poor fit for temporal"; Unreal's "Responsive AA" flag lowers feedback
  where set but "need >0 feedback to prevent visible jittering" and is "Only useful for small particles like
  sparks". FSR 2's documentation names a reactive mask for "particles, or alpha-blended objects which do not write
  depth or motion vectors", with alpha as "a good proxy" and "clamping the maximum reactive value to around 0.9"
  (its README). We have no reactive mask: smoke and puffs take the vector of what lies behind them.

## History rectification

- Clamp vs clip. Karis: "Simple clamp to min/max of 8 neighbors results in 3x3 box artifacts"; "Clip instead of
  clamp"; clipped colours "don't collect in box corners like clamping does". Pedersen clips "towards aabb center",
  stricter at speed ("higher velocity ⇒ closer to center texel").
- Variance clip (Salvi 2016): a box of mean ± γσ. "We typically use gamma = 1"; "Larger gammas produced more
  temporally stable results at the cost of increased ghosting". When the colour distribution changes, the variance
  can shrink and clip all history, so it flickers under jitter. Ours: γ from 1.25 at rest to 0.75 in motion,
  intersected with the min/max box.
- Tone-mapped weights. Karis weights samples by `1 / (1 + luma)`; it "Maintains chroma" and, applied before post,
  gives "No more flickering bloom". Ours resolves in that space.
- "Temporal AA is a firewall" (Karis): G-buffer, lighting and translucency come before it; bloom, depth of field
  and post come after, on an already stable image. Anything drawn after TAA is unfiltered (our rain).

## The other histories

| History | Source's guidance | Ours |
|---|---|---|
| SVGF | α = 0.2; disocclusion found by "reprojected depths, normals and mesh IDs"; if no tap is consistent, "discard the temporal history"; for < 4 frames of history, estimate variance spatially; σz = 1, σn = 128, σl = 4; five à-trous levels (Schied 2017) | 3 à-trous passes, σz 1.5, σl 4, normal power 64, `maxHistory = 32`; a world edit resets it |
| ReSTIR | temporal M "can in theory grow unbounded", so clamp it to "at most 20× of the current frame's"; reject neighbours whose depth differs by more than 10 % or normal by more than 25°; the biased form gives "over-darkening near geometric discontinuities" (Bitterli 2020) | `maxTemporalM: 20`; reprojects by half-size velocity with a depth and normal test |
| Clouds | update 1 pixel in 16 a frame, reproject, and fall back to a low-res buffer "where we could not reproject, like the edge of the screen" (Schneider) | the same Bayer pattern; traced pixels `mix(clampedHist, fresh, 0.90)` with a 3 × 3 clamp |
| Froxels | 3D textures low-pass the volume and remove flicker; temporal reprojection and jitter as future work (Wronski 2014) | EMA with `temporalAlpha = 0.10`, no neighbourhood clamp |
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

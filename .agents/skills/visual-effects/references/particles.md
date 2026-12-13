# Particles: cost, blending, depth, order, TAA, budgets and simulation

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md).

## Fill rate and resolution

- Cantlay (GPU Gems 3, ch. 23): "Particle systems often consume large amounts of overdraw and fill rate". His demo
  rendered particles at scales of one, two, four and eight times smaller. On a GeForce 8800 GTX at 1600 × 1200 with
  a 73-instruction shader: full size 25 fps, a quarter in each axis 61 fps, mixed resolution (full size only at edges)
  51 fps.
- Downsampled depth is the catch. Point-sampling it gives "a halo around foreground objects"; he takes the maximum
  of four depths, noting "There is absolutely no physical or theoretical basis for this", and fixes the remaining
  pixelated edges by drawing full size "only where edges occur", found with a Sobel filter.
- Thomas (AMD, 2014) bins particles into 32 × 32 pixel tiles and sorts per tile, because a GPU "Cannot sort global
  list of particles". On an R9 290X at 1080p with about 35,000 particles: 5.2 ms rasterised against 3.4 ms tiled, and
  27.3 against 6.2 ms in a close smoke view, where overdraw dominates.
- What this means for us: puffs are large soft quads at render size, up to 3,072 a frame, and phones draw at up to
  0.75 scale. A close blast is the worst case, not a far one. Measure a smoke column filling the screen before and
  after any change to puffs (`raw-webgpu` for honest timing).

## Blending

- Hargreaves: in premultiplied form, "RGB specifies how much color the object contributes to the scene" and "Alpha
  specifies how much it obscures whatever is behind it"; `blend = src.rgb + dst.rgb × (1 − src.a)` with factors One
  and InverseSourceAlpha. It "works properly when filtering alpha cutouts", because filtering and blending are both
  linear. Drawing a colour that is not premultiplied with premultiplied blending "will not give sensible results".
- Ours: puffs, combat, water and fog are premultiplied; billows, tracks and the cleave ribbon use straight alpha.
  When unifying, multiply colour by alpha in the shader, not in the vertex data, or the fade breaks.
- Light-emitting effects in premultiplied form write their light with alpha 0. They add to the HDR target and bloom
  like any other bright pixel; check them against fire (about 9) and the day bloom threshold for emissives (1.9 after exposure, `BLOOM_DAY_OVER`).

## Depth

- Lorach (2007): fade by `saturate((Zscene − Zparticle) × scale)`, then a contrast curve, because the plain ramp
  shows "artifacts related to discontinuities caused by the saturate() function". Cantlay uses the same fade.
- Ours: puffs and combat read the unified reversed-Z `depth32float` `to.depth` (which includes merged far-model depth,
  decoded as `NEAR / z`) and fade by hand (puffs over `clamp(radius × 1.4, 1.2, 18) + frontSpan` cells); billows neither fade nor write depth.
- Depth-buffer collision (crumbs) only knows what is on screen: Thomas, "Only collides against geometry in the depth
  buffer". Off-screen or hidden floors let debris fall through; the 16 × 16 floor patch in `crumbs.ts` is the
  fallback. A camera cut changes what debris can land on.

## Order

- Sort within a pass, back to front, for anything that is not purely additive. Between passes the order is fixed by
  `main.ts`: billows, then puffs, then combat, then froxel fog over all of them.
- McGuire and Bavoil (2013) show particles at α = 0.35, and argue that with "too few particles" to model real smoke,
  "an accurate rendering of the poor model is undesirable"; their weighted blended OIT gives "No popping when
  surfaces pass through one another". It is one option if puffs, billows and combat must interleave.

## Effects and TAA

- No effect writes a motion vector or a reactive mask. Depth-writing effects get the sentinel and skip history;
  blended ones reproject with the background's motion. See `rendering/references/temporal.md`.
- Options, cheapest first: write the sentinel from blended effects too (they then shimmer under the jitter, since
  TAA's resolve will not average them; Karis: "need >0 feedback to prevent visible jittering"); write a reactive
  value from alpha and lower feedback there (FSR 2's approach); draw after TAA at full resolution (cost, and no
  anti-aliasing).

## Budgets and pools

- Thomas keeps "Alive" and "Dead" lists, rebuilt by the simulation each frame, so spawning takes a free slot rather
  than overwriting a live one.
- Ours overwrites the oldest in a ring (crumbs, puffs, tracks) or drops the oldest blast or slab. That is cheap and
  keeps memory fixed; its cost is that the oldest is often the largest and nearest thing on screen. Prefer evicting
  by screen size and distance when a pool fills in play.
- No effect reads back from the GPU. Keep it that way: a readback in the frame stalls it on every device and most on
  phones.
- Caps are constants today. A phone draws at most 0.75 render scale with the same 3,072 puffs and 16,384 crumbs as a
  desktop; tie them to `BUDGET` when a phone check shows the cost.

## Simulation

- Integrate per second with the frame's `dt`, clamped as `steer.ts` does (≤ 0.1 s). Drag as `max(0, 1 − k·dt)` or
  `exp(−k·dt)`. Gravity is the world's 98 cells/s² unless the effect says why not.
- A GPU simulation that culls and compacts survivors into an indirect draw (crumbs) costs nothing on the CPU per
  particle; a CPU simulation with a sort (puffs) costs a sort of up to 3,072 items a frame on the main thread.
- Determinism is optional for effects, but a pure function of age (billows) buys rewind, reproducible checks and
  identical pictures on every client for free. Prefer it for anything large and short-lived.

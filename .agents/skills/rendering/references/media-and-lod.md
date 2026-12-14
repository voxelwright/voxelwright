# Media and distance: sky, fog, clouds, water, weather, and level of detail on screen

Numbers come from opened sources in [../sources.md](../sources.md); our code is in [facts.md](facts.md).

## Sky and aerial perspective (Hillaire 2020)

- Earth's ground radius 6360 km, atmosphere top 6460 km. Ours uses the same.
- LUTs and costs on a GTX 1080: transmittance 256 × 64 (40 steps, 0.01 ms), sky-view 200 × 100 (0.05 ms),
  aerial perspective 32³ (0.04 ms), multi-scattering 32² (0.07 ms); sky and aerial perspective 0.31 ms in all at
  1280 × 720. On an iPhone 6s: sky-view 96 × 50 with 8 steps, aerial perspective 32² × 16, "roughly 1ms" in all.
  Ours: transmittance 256 × 64, multi-scatter 32², sky-view 192 × 108, aerial 32³, dirty-tracked rather than every
  frame.
- The sky-view LUT's latitude is non-linear so texels gather at the horizon, where the sky changes fastest.
- Aerial perspective defaults to "32 depth slices over a depth range of 32 kilometers". Our city is about 13 km to
  the edge of the coarsest box on desktop, and the far model goes further: the slices are about 1 km deep each.
- Limits: the method assumes light "is isotropic right after the second bounce" (Mie g = 0.8 gives RMSE 0.039
  against 0.0058 at g = 0), and "When using very high scattering coefficients, the hue can be lost or even start to
  drift". Our marine layer is that dense case.

## Fog and froxels

- Wronski (2014): volumes of 160 × 90 × 64 or 160 × 90 × 128, "exponential depth distribution", about 1.1 ms in
  all on that console generation. Ours on desktop: 160 × 90 × 64; tablet 120 × 68 × 48; phone 80 × 48 × 32. Desktops and tablets create
  the volume at start; phones create it lazily (`ensureFroxelFog`) the first time fog, rain or cloud cover calls for it.
- Quilez's height fog has a closed form: `(a/b) · exp(−ro.y·b) · (1 − exp(−t·rd.y·b)) / rd.y`, so no marching is
  needed; and colour fog toward the sun with `pow(max(dot(rd, sun), 0), 8)` so it tells where the sun is.
- Ours has three fog paths: the march's legacy `inFog` (`FOGGY`), `fog.ts`'s marine bank (10 steps) and the
  froxels. Only one should draw at a time, and the switch is `froxelFogActive`: under it the march's `tell` writes
  `g.fog.x` as 0, so `far.ts`'s `inFog` adds nothing and the far model is fogged once (#407). Any change must check all three paths and
  the moments the switch flips (preset change, `?froxel_fog=0`, the eye over 2500 m, `pose.y <= 2500`).
- The froxels sample the city's toroidal `r32float` `SunMaps` directly (`sunShadowMode: 'sunmap'`, binding 8, f64-wrapped
  by `march.updateFroxelFog` once level 3 or 4 tiles are drawn, #810), so street-canyon volumetric shafts respect city shadows.

## Clouds (Schneider 2015)

- Noise volumes 128³ and 32³ plus a 128² curl texture; low clouds between 1500 and 4000 m; 64 samples rising to 128
  at the horizon, 6 light samples in a cone; Beer's law, a "powder" term for "the dark edges facing the light", and
  Henyey-Greenstein. The full version cost about 20 ms and shipped amortised over 16 frames.
- Ours: base 64³, detail 32³, weather 128², a shell at 1.2 to 3.8 km (header defaults), 48 primary steps by default (`maxSteps`, clamped to 16..96), powder, two-lobe HG, and the
  same 4 × 4 amortisation. The "< 0.5 ms" in the header is unmeasured.

## Water and weather

- Water's F0 is 0.02 (n = 1.33). `water.ts` uses it; the sea in `march-shade.ts` uses 0.04. Rain darkens and mirrors
  asphalt and concrete tops; streaks are drawn after the tone map.
- Weather changes over seconds (`weather.ts` `TAKES`: rain 5 s, cloud 6 s, fog 12 s). Every history that holds
  lighting (GI, froxels, clouds) must tolerate a light change that slow without ghosting, and a jump without
  lagging. Hour jumps reset them; weather does not.

## Level of detail on screen

- Each box of cells is 2^L times coarser than the first. Boxes snap to whole 64-cell sectors
  (`world.ts`: `floor(ex / size) - (g[0] >> 1)`), so the nearest horizontal edge is between 44.8 × 2^L and 51.2 × 2^L m from
  the eye on desktop (19.2 to 25.6 × 2^L on phones; vertically, with 8 sectors, 19.2 to 25.6 × 2^L on both). The angle a coarser cell subtends where it first appears is
  therefore the same at every level: up to 0.2 / 44.8 ≈ 0.0045 rad on desktop, 0.0104 on phones.
- A pixel subtends about 2 tan(fov/2) / H. At the default 70° and 810 render rows (1080 at 0.75 scale) that is
  0.00173 rad, so a desktop switch shows cells 2.3 to 2.6 pixels wide; a phone at the same render height, 4.5 to 6.
  The rays switch between voxel boxes with a hard edge. A still screen-space dither on that exit (#898) sliced
  axis-aligned facades at ~50 m and speckled thin recessed windows against coarser bricks; one whose threshold moves
  with TAA's jitter (#1616, `?cascadeband=96`, off by default) still showed a checker on a facade 55 m off on Columbus
  Ave and took its windows to the coarser box's flat wall. An unmade sector is drawn by the next coarser box for
  itself alone (`UNREADY`, `world.ts`), not by cutting the finer box down to `whole`.
  At the voxel-to-far handover, `march-trace/core.ts` and `far.ts` share `ditherReach` (`march/wgsl-lib.ts`
  `HANDOVER`): a ±50 m band at the 500 m reach (exact on `PICK`/`PLAIN`/sun rays). Its threshold is
  interleaved gradient noise on the pixel, offset each frame by TAA's Halton index (`reverseBits` of the jitter's x),
  so the temporal resolve averages cells and far faces into a cross-fade; with no jitter it closes to a hard line.
  #1616's still band of that width, and the same band moved by the jitter's offset alone, both read as a checker
  from 110 m up: a threshold must decorrelate from frame to frame, not slide, or TAA's resampling keeps the pattern
  (#1657, `engine/test/far-handover.mjs`). Both sides are in the same air there: `far.ts` calls the march's `surfaceAir`
  (`march-shade-wgsl.ts`) with the march's `ShadeExtra` and aerial table bound, where it had the height haze alone
  while the cells blended the aerial table by day (#1616). Newly streamed far bands dissolve in over 0.35 s.
- What also softens it: footprint filtering of paint and `AUTOTILE` detail between 2.5 and 6.5 pixels, and
  `STEP_WALLS`.
- The far model takes over at 500 m (`farreach`) and merges losslessly into the unified infinite reversed-Z
  `depth32float` `to.depth` buffer (~0.06 mm step at 500 m, ~0.6 cm at 5 km), eliminating mid/far z-fighting and
  retiring separate `farDepth` decode branches in downstream passes.
- Voxel averaging and light. Crassin's warning about averaged voxels applies to our coarse levels too: when a
  coarse cell stands for a mix of wall and air, its colour, opacity and shadow are the average of things that never
  appear together. Expect thin things (railings, wires, poles) to vanish or thicken at the first switch.

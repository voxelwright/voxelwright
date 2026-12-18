---
title: Looks, post-processing and Cinema Photo Mode
description: "Surface-locked stylised themes, albedo-preserving bloom, McGuire velocity-tile motion blur, halo-free DoF, silhouette-guided EASU, frame interpolation, and 32x-64x Cinema Photo Mode."
---

Voxelwright's post-processing stack (`engine/page/looks.ts`, `engine/page/glow.ts`, `engine/page/taa.ts`, and `engine/page/photo.ts`) builds directly on the deferred visibility and auxiliary buffers emitted by [the page](/engine-page) (`vis0`, `vis1`, `surfaceAux`, `velocity`, and `depth`). Every new look, motion-blur, DoF, interpolation, and photo pass is strictly opt-in and lazily allocated, so existing callers pay zero GPU or VRAM overhead when they are off.

## Pipeline overview

```mermaid
flowchart LR
  SRC["Linear HDR Scene / Photo Source"] --> MB["McGuire Velocity-Tile Motion Blur"]
  MB --> DOF["Halo-Free DoF + Anamorphic Bokeh"]
  DOF --> HIST["64-Bin Compute HDR Auto-Exposure"]
  DOF --> BLOOM["Shared-Memory Bloom SPD Pyramid"]
  HIST --> BLOOM
  HIST --> LOOK["Surface-Locked Look Theme + GT7 / AgX"]
  BLOOM --> LOOK
  LOOK --> OUT["Swapchain (bgra8unorm / rgba8unorm)"]
```

## Surface-locked look themes

`engine/page/looks.ts` defines seven hot-swappable themes (`LOOK_THEME_IDS`, `LOOK_THEMES`):

| Theme ID | Look | Lighting & Albedo | Plane Ink (`visSurfTag`) | 3D Surface Pattern |
| --- | --- | --- | --- | --- |
| `natural` | Natural | Continuous linear HDR + calibrated GT7 by default | Off | None |
| `spiderverse` | Spider-Verse | 3-step crisp cel on demodulated lighting (`color / surfaceAux.rgb`) | 1 px deep indigo-black ink | World/velocity-locked 45° Ben-Day halftone + velocity speed-lines |
| `ghibli` | Ghibli Painterly | 4-step soft painterly cel washes on demodulated lighting | 1 px warm sepia-charcoal ink | 3D building-locked cold-press watercolor paper grain + subtle wind lines |
| `noir` | Film Noir | 3-step chiaroscuro monochrome with selective crimson/amber accent | 1 px stark black ink | World-locked mezzotint halftone grain |
| `blueprint` | Blueprint | 2-step Prussian-to-cyan cyanotype drafting ramp | 1 px luminous cyan-white linework | World-locked 1 m major / 20 cm minor drafting grid |
| `retro16` | Retro 16-Bit | 5-step demodulated lighting + 4×4 Bayer ordered dither | 1 px pixel-aligned dark ink | 2×2 virtual pixel grid snap |
| `retrowave` | Retrowave | Indigo shadows, rose foliage and coloured lamp cores | Cyan and rose contours follow different building faces | Short cyan and pink inlays mark dark asphalt. They lie on a smooth road fitted through its 10 cm steps, so they run straight up a hill. In the city, every street lamp throws a rose pool and a long wet streak across that road at any hour, because the look draws its lamps lit. Turn from the striped sunset to see a ringed planet above two layers of hills. |

Key invariants:

- **Demodulated lighting cel quantization**: `lastLook` divides linear HDR scene colour by `surfaceAux.rgb` (clamped safely on read), quantizes only scalar illumination, applies shadow/highlight artistic tinting, and multiplies `surfaceAux.rgb` back in. Brick, mortar, stucco, and storefront signage keep crisp material contrast right across cel shading steps.
- **1 px architectural ink on `visSurfTag`**: `planeInkEdge` reuses `VIS_SURF_TAG_WGSL` from `engine/page/march-trace.ts` and draws strictly on the foreground/solid side (with a right/down forward tie-breaker across equal-depth 90° corners), so flat textured walls produce zero false ink and every silhouette or corner is exactly 1 px wide.
- **3D world-locked textures**: `surfaceTangentCoord` derives 2D face tangent coordinates from `vis0` voxel cell coordinates (and optional ray-hit world position wrapped modulo 2048 on the CPU in `f64`), so halftone dots, watercolor grain, and blueprint grids stick rigidly to 3D buildings as the camera moves.
- **Albedo-preserving bloom**: when `surfaceAux` is bound, `brightAlbedo` extracts excess bloom from demodulated irradiance on matte surfaces and preserves normalized chroma on bright emissive lamps (`surfaceAux.a >= 0.35`).
- **Reduced-motion safety**: setting `reducedMotion: true` (via `prefersReducedMotion()`) suppresses both motion blur and velocity-aligned anime speed-lines.

## McGuire velocity-tile motion blur

`glow.ts` implements the 2-stage tile-max McGuire (2012) per-object motion blur in linear HDR compute passes before bloom (`MOTION_BLUR_WGSL`, tile size `MOTION_TILE_K = 16`):

1. **`cs_tile_max`** (`@workgroup_size(16, 16)`): exact workgroup tree reduction finding the dominant pixel velocity per `16×16` tile (rejecting `(2, 2)` sentinels and non-finite inputs).
2. **`cs_neighbor_max`** (`@workgroup_size(8, 8)`): `3×3` tile dilation so moving silhouettes streak smoothly past tile borders.
3. **`cs_motion_blur`** (`@workgroup_size(8, 8)`): soft depth-aware bidirectional gather along `neighborMax` and center velocity. Static tiles fast-path untouched, static foregrounds never bleed into moving backgrounds, and `motionBlur <= 0`, `reducedMotion: true`, or `cameraCut: true` bypass all three passes cleanly. `glow.ts` no longer runs any screen-space radial or drift smear in the final composite pass, and applies triangular interleaved gradient noise dithering (`±0.5/255`) before writing the 8-bit swapchain.

## Halo-free Depth of Field and anamorphic bokeh

For Cinema Photo Mode (and optional live DoF via `GlowLookInput.dof`), `DOF_BOKEH_WGSL` runs two compute passes before bloom:

1. **`cs_dof_coc`**: computes signed Circle of Confusion from linear depth (`focusDepth`, `aperture`, `focusRange`) and tags bright lamps from `surfaceAux.a >= 0.35` and HDR luminance.
2. **`cs_dof_gather`**: depth-separated 28-tap golden-angle spiral gather. Background accumulation clamps each tap's effective CoC by `min(cocY, cocC)` and rejects nearer sharp foreground taps (`zY < zC - zEps`), eliminating foreground colour halos around focused silhouettes. When `anamorphicRatio > 1.05`, bokeh discs stretch into cinema ovals and bright lamps emit horizontal anamorphic streaks.

## Silhouette-guided EASU AA and frame interpolation

The default `tsr` mode reconstructs fine detail across frames, before the display curve and bloom. It compares both frames at the same exposure and returns scene-linear HDR. The [renderer guide](/engine-page) covers motion, history confidence and the lower-memory path. Two other operations live in `engine/page/taa.ts`.

- **Silhouette-guided EASU (`cs_easu`)**: when `vis0` and `vis1` are bound, `sampleEasuKaris` augments the 12-tap FSR 1 gradient tensor with a `3×3` `visSurfTag` silhouette Sobel normal and damps cross-plane outer taps, smoothing jagged or isoluminant building silhouettes cleanly.
- **Optical-flow-free frame interpolation (`interpolateFrame`)**: a standalone 2-pass compute pipeline (`cs_interp_dilate` + `cs_interp_frame`) performing `3×3` foreground-depth velocity dilation, iterative midpoint velocity search, bidirectional Karis-HDR warping, and depth/velocity occlusion rejection. Working textures are allocated lazily only on first use.

## 32x–64x Cinema Photo Mode

`engine/page/photo.ts` (`createPhotoMode`) coordinates frozen-world supersampled stills on top of `taa.ts` (`halton64Jitter` / `halton64JitterNdc`) and `glow.ts`:

- Accumulates 32 to 64 Halton(2, 3) sub-pixel jittered renders (`PHOTO_MIN_SAMPLES = 32`, `PHOTO_MAX_SAMPLES = 64`) into ping-pong `rgba32float` running sums (zero half-float drift across 64 samples) and writes a normalized `rgba16float` `GlowSource` (`photo.source`) every sample.
- `photo.buildLookOptions(buffers)` produces a `GlowLookInput` with Photo Mode's active theme, halo-free DoF, anamorphic bokeh, EV offset, optional `2.39` widescreen letterbox, and `motionBlur: 0`. Once converged, themes, exposure, and DoF can be adjusted interactively without discarding the 64x linear HDR buffer.

## Compute HDR auto-exposure and shared-memory Bloom SPD (`#1557`)

`engine/page/glow.ts` runs two compute passes before the final composite with zero steady-state bind-group allocations:

- **64-bin HDR log-luminance histogram (`HIST_EXPOSURE_WGSL`, `?adapt=0` disables):** `cs_hist_build` (`@workgroup_size(16, 16)`) accumulates center-weighted linear HDR luminance into a workgroup-shared 64-bin atomic histogram (`[-8, +4]` log2 EV), rejecting non-finite pixels. `cs_hist_reduce` (`@workgroup_size(64)`) computes the `[10%, 90%]` trimmed mean, clears the bins in place, and applies asymmetric eye adaptation (`tauDark = 1.15 s` entering tunnels/interiors up to `1.85×`, `tauBright = 0.45 s` exiting to daylight, glare clamp `>= 0.78`). A neutral daylight deadband locks sunlit San Francisco strictly to `adaptGain = 1.000` so the `#1407` tone curve and daylight calibration stay untouched; camera cuts and teleports call `resetAutoExposure()` (leaving smooth adaptation intact when walking out of interiors), and static `time <= 0` tool/screenshot blits skip the histogram without disturbing live eye state. The eye follows the world's clock, so it slows with slow motion; while the world is held (settings open, time stopped: `gameRate` 0) it goes on by the wall's clock, so a view ends at the same brightness whenever the hold began (#1867).
- **Shared-memory Bloom SPD (`BLOOM_SPD_WGSL`):** folds 5–9 sequential bloom downsample/blur fragment passes into **1 compute pass (2 dispatches)**: `cs_bloom_spd` (or `cs_bloom_spd_mip0` after `brightAlbedo` extraction) builds a 4-mip `rgba16float` pyramid (`pyrTex`) in `@workgroup_size(8, 8)` shared memory, followed by `cs_bloom_upsample` combining all 4 mips with a bilinear tent filter into `spreadTex`.

## Verification

Run the standalone headless Chrome WebGPU verification suites and existing TAA checks:

```sh
node engine/test/postfx-themes.mjs
node engine/test/visual-v1-core.mjs
node engine/test/taa.mjs
node engine/test/tsr-motion.mjs
```

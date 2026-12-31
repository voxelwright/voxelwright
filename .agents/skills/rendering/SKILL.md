---
name: rendering
description: "Plaster & Chrome art direction, light scale, tone mapping, shadows, sky/fog/water, TAA motion vectors, and PBR materials. Load before editing marcher or render passes."
---

# Rendering the world of cells

Discipline skill for light transport, sampling, and colour judgment across Voxelwright's passes. WebGPU traps and timing live in `raw-webgpu`; the `4³` paged SBV world and marcher layout in `cell-engine`; frame budgets and uploads in `performance`; particles, smoke, explosions, decals, and screen effects in `visual-effects`. Fire simulation belongs to `engine/core/src/fire.rs`. Full target architecture and `min`–`ultra` matrix live in [guide/engine-architecture.md](../../../guide/engine-architecture.md) (`#1759`). **Phase 6 GI (`SHaRC` / Split Radiance Cascades) is quarantined post-v1 (`#1875`)** with zero default-path VRAM or compile coupling.

Depth lives in `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): frame pass order, presets/tiers, anchors, depths, light scale, histories, and shadow casters/receivers.
- [references/temporal.md](references/temporal.md): jitter, motion vectors, TSR/TAA, and secondary histories.
- [references/light.md](references/light.md): light scale, exposure, tone mapping, BRDF/materials, shadows, AO, GI, many lights.
- [references/media-and-lod.md](references/media-and-lod.md): sky, fog, froxels, clouds, water, weather, and LOD handovers.

## Plaster & Chrome art direction (`#2648`)

One realistic-stylized 5-tier material, geometry, and colour contract across the whole world (no `"Style C"` or `?style=` aliases):
1. **Voxel city:** honest 10 cm chamfered matte/chalky textureless blocks (no photo-scanned PBR textures on voxels) with quiet real SF tones (`C <= 0.055` typical, `0.07` normal ceiling; photographed accents/murals up to `0.15`).
2. **Vehicles:** smooth sculpted shells with deep OEM clearcoat — sole owners of sharp daytime mirror highlights outside glass and water.
3. **Characters:** clean planar matte-satin 3D (never voxelized).
4. **Vegetation:** opaque, wind-animated faceted instanced meshes over core cells (never cube crowns).
5. **Fittings & murals:** true-thickness instanced awnings, signs, ironwork, and wall-integrated murals.

- **Time/weather/neighbourhood invariance (hard rule):** Plaster & Chrome is a material/geometry/colour contract, never a weather or time-of-day preset. It must hold across every hour, weather state, and SF neighbourhood with no "weak mode."
- **Shared cohesion:** one sun, sky, rain, and wind across all 5 tiers — shared Lagarde porosity wetness across road, paving, kerbs, walls, awnings, and foliage; walls earn craft from form, chamfers, specular AA, and honest lighting contrast (no artificial AO floors); detail fades by screen size, not by tier.
- **Colour truth:** never artificially boost pale wall chroma (`engine/core/src/bay/paint.rs`) or apply asymmetric daytime greying; keep unknown walls neutral-heavy; preserve vibrant hues strictly where photographed.

## Our ground truth (detail in references/facts.md)

- **Units & precision:** 1 cell = 10 cm. SF sits near `x=516,000, z=664,000` cells (f32 spacing `0.0625` cells). The march (`floor(eye/64)*64`), `engine/page/gi.ts`, `engine/page/froxel-fog.ts`, and `engine/page/storefront-signs.ts` work camera/origin-relative in f64; `engine/page/fog.ts` still sends absolute f32 `view.eye`, and `engine/page/dynamic-shadows.ts` snaps orthographic cascade centers in f64 before packing matrices.
- **Depth:** Unified infinite reversed-Z `depth32float` (`engine/probe/gpu.ts`: `DEPTH_CLEAR = 0`, `NEAR = 1` cell, `ndc.z = NEAR / d`, `depthCompare: 'greater'`/`'greater-equal'`) across scene, `far.ts`, overlays, and post passes. Orthographic shadow maps (`engine/page/dynamic-shadows.ts`) and 2D UI maps keep standard-Z (`clear: 1`, `'less'`/`'less-equal'`).
- **Exposure & light scale:** 64-bin compute HDR log-luminance histogram auto-exposure (`engine/page/glow/exposure.ts`, `#1557`) is **ON by default** (`?adapt=0` disables), with a neutral daylight deadband locking sunlit SF to `adaptGain = 1.0` while smoothly lifting dark tunnels/interiors up to `1.85×`. Base exposure: `DAY_EXPOSURE = 1.0`, `NIGHT_EXPOSURE = 0.65`. Decoupled sky/IBL/haze controls (`DEFAULT_SKY_EXPOSURE`, `visibleSkyGain`, `reflectedSkyGain`, `skyShGain`, `aerialGain`, `atmoHazeFloor`) have one owner in `engine/page/style.ts`.
- **Colour & tone mapping:** Linear HDR (`rg11b10ufloat` / `rgba16float`) -> bloom -> calibrated filmic curve (`engine/page/glow/tonemap.ts`; `?tonemap=agx` or `?tonemap=aces` alternates) -> grade, tint, and triangular IGN 8-bit dither (`dither8Bit`, ±0.5/255) -> non-sRGB swapchain. Rain streaks draw after tone mapping.
- **Temporal & TSR:** Live TSR (`engine/page/taa.ts`) shares an 8–64 sample Halton(2, 3) cycle across marched and tracked raster passes, with per-object motion vectors (`engine/test/temporal-velocity.mjs`), a `(2, 2)` missing-motion sentinel, and an `r8unorm` reactive mask (`TaaPass.reactiveTarget`, written by `engine/page/puffs.ts`, `engine/page/billows.ts`, and `engine/page/froxel-fog.ts`). GTAO relies on temporal resolve.
- **Presets (`engine/page/perf-mode.ts` `QUALITY_SPECS`):** Boot auto-detects `min | med | high | ultra` (checked by `games/voxels-world/test/quality-tier-matrix.mjs`). `min` enables `FAST_SHADE` and caps canvas at 480k px; `med` targets 60 fps at up to 1080p with TSR+RCAS, GTAO, and `splitRefl`; `high` adds GI, ReSTIR, `1024` dynamic shadows, and froxels; `ultra` raises dynamic shadows to `2048`, env probes to `256 px`, and enables `volClouds` + `motionBlur`. Desktop enforces `minRenderScale >= 0.80`; phones clamp to ~2× Retina (`0.90–0.95` + RCAS) and disable GI, ReSTIR, froxels, `volClouds`, and `splitRefl`. `evalClusterLightGGX` (`engine/page/march-shade-wgsl.ts`) is actively used for clustered local lights; unused legacy hooks are GI's demand passes and per-pixel `sampleSpecularGI` (characters do read `giSpecCone` via `recordGiProbe`).
- **GPU pass, ISA & compile diagnostics (`guide/perf-lab.md`):** Measure frozen-frame pass/subpass timings and pixel diffs with `node engine/perf/frame-lab.mjs bench --view clay-wide --pass march-shade --passes` (plus `ablate` / `inspect --passes`), inspect offline Vulkan register/local-memory deltas with `node engine/perf/shader-isa.mjs --pass marchShade` (`--const`, `--replace`, `--matrix`), and catch in-play shader compiles or `cold_draw` stalls with `node engine/perf/readiness.mjs run --dist <dist>`.

## Rules

1. **One light scale, with one owner.** Every radiance source (sun, sky, GI, lamps, emissives, fog in-scatter, clouds) must share one reference so tuning one never silently relights the rest. Because histogram auto-exposure (`engine/page/glow/exposure.ts`) is ON by default, absolute linear intensities also control bloom thresholds and night/tunnel adaptation. *Spot:* bare magic radiance multipliers or duplicate exposure controls outside `engine/page/style.ts` and `engine/page/glow/exposure.ts`.
2. **Shade in linear, tone map once, encode once, dither before 8 bits.** Lighting, blending, bloom, and TSR stay linear HDR; display encoding and IGN dithering run once at the end of `engine/page/glow.ts`. *Spot:* passes writing `gpu.format` after tone map (rain skips exposure/bloom/TAA), undecoded sRGB hex constants, or missing pre-8-bit dither.
3. **Nothing far from the eye goes to the GPU as an absolute f32.** Subtract the camera/chunk anchor in f64 on CPU before packing `Float32Array`s. World-locked patterns (noise, ripples, hashes) must add CPU-wrapped f64 phases (`mod 2048` into `[-1024, 1024)` in `engine/page/march-shade.ts` `ShadeExtra`) or they jump every 64 cells. *Spot:* `view.eye` or world `pos` packed raw into f32 (`engine/page/fog.ts`) or sub-0.0625-cell epsilons in absolute coordinates.
4. **One depth convention per buffer, decoded by its own function.** Scene passes use infinite reversed-Z `depth32float` (`NEAR / d`, clear `0`, `'greater'`); only orthographic shadow maps and 2D UI maps use standard-Z. *Spot:* `depth24plus`, `depthClearValue: 1`, `'less'`, or standard-Z `FAR - NEAR` decodes on scene depth.
5. **Every pixel in a temporal pass has a true motion vector or a reactive weight.** Tracked geometry writes analytic per-object motion vectors; translucent/VFX passes before TSR max-blend into `TaaPass.reactiveTarget` (`r8unorm`) so smoke, fire, and volumetric beams weaken history cleanly instead of ghosting on the background's vector. *Spot:* any pre-TAA draw into `to.color` writing neither velocity nor reactive weight.
6. **Everything in the jittered image is jittered the same way.** Share the Halton sample (`ndcJitter`) across marched and tracked raster passes and verify motion, disocclusion, and lighting shifts with `engine/test/tsr-motion.mjs`. *Spot:* tracked raster projections ignoring `ndcJitter` (causing sub-pixel seam crawl).
7. **Every history is reprojected, validated, bounded, and reset.** Document how each accumulator reprojects, rejects disocclusion/lighting jumps, bounds weight (e.g. ReSTIR `M <= 20×`, Salvi variance clip `γ = 1`), and resets on cuts or world edits. *Spot:* unclamped exponential blends or world edits resetting only one history.
8. **Passes relying on TAA to converge must say so and degrade cleanly with `?taa=0`.** GTAO leans on TSR; verify `?taa=0` and reactive pixels do not freeze or amplify noise under RCAS.
9. **One sun, one moon, one direction.** Sun direction for lighting, shadows, fog, and sky LUT must agree (fading direct sun light to zero before any low-sun elevation hold). Direct moonlight stays pinned to `MOON_DIRECT` (`0.08` in `engine/page/march.ts`, checked by `engine/test/beam-pool.mjs`) so street lamps and headlights remain legible at night.
10. **Shadows: caster, receiver, and bias are decisions; stability beats resolution.** Snap orthographic shadow matrices to texel increments to prevent shimmer; verify bias at low sun (dusk) as well as noon; keep caster and receiver lists aligned.
11. **Materials read truthfully only within plausible ranges.** Dielectrics `F0` 2–5% (water 2%, glass 4% — keep consistent between march and `engine/page/water.ts`); non-metal albedo 50–240 sRGB (fresh asphalt 0.04 linear, worn 0.12, concrete 0.55, grass 0.25); metals take albedo as `F0`. Flag unexplained mid-range `metallic` values.
12. **Thin bright highlights need a pixel footprint, not just a clamp.** Clamp minimum roughness (`0.045`) and cap `D·Vis` (`16`), and broaden distant specular lobes by pixel footprint/normal variance so windows and wet roads neither sparkle nor vanish under TSR.
13. **Many lights: one falloff, one BRDF, everywhere.** All local-light paths (`engine/page/lights.ts`, `engine/page/march-shade.ts`, `engine/page/march-shade-wgsl.ts` `evalClusterLightGGX`, and `engine/page/restir.ts`) must share `localPbrGgxWgsl` (windowed inverse-square `saturate(1-(d/R)^4)^2 / (d^2+1)`, multiscattering GGX, and separated diffuse/specular HDR soft-shoulder `compressLocalLightHdr`) and `NIGHT_SURFACE_WGSL` (`wetLightSheen`, `retroReturn`). Never fork a second light formula or match brightness on CPU.
14. **Sky, aerial perspective, fog, and clouds are one medium.** Distant surfaces must receive the same in-scatter as the sky behind them; inspect both sides of every handover (froxels <-> aerial perspective <-> marine fog).
15. **LOD switches are judged in pixels.** Compute the projected cell width in pixels at every cascade/far handover (`grid`, `levels`, `farreach`) before changing switch distances; hard switches wider than ~1 px pop in motion.
16. **Name what runs; measure what you claim.** Every comment naming a pass, feature, or `< X ms` cost needs a live call site and a `raw-webgpu` paced measurement (`>= 0.4 ms` verified RTX 4090 Ultra savings to keep a GPU perf change, `#2646`).

## Review rubric

Read the pass and its callers in `games/voxels-world/places/sf/main/` (`frame-scene.ts`, `frame-overlays.ts`, `frame-post-fx.ts`) freely first, then audit against Rules 1–16:
- Verify units (cells, metres, linear radiance, pixels) and active presets/tiers.
- Check light scale ownership, linear-to-display encoding, f64 anchoring, reversed-Z depth, jitter/velocity/reactive mask, history resets, sun/moon alignment, shadow stability, material ranges, shared `localPbrGgxWgsl`, medium handovers, and live call sites.
- Inspect full-size before/after frames at the same camera beside a calibrated photo reference when visible. Per-frame allocations/uploads belong to `performance`.
- Report findings with `file` + symbol, class (`bug` | `chain risk` | `design choice`), rule, quoted line evidence, visible player impact, smallest fix, and confidence.

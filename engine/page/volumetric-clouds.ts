// Standalone Temporally Amortized Volumetric 3D Cloud Raymarching Engine (#165).
//
// Physically lit Schneider / Wrenninge (Horizon Zero Dawn / Nubis) 3D cumulus & stratus cloud
// layer over a curved Earth shell (default 1.2 km - 3.8 km altitude over R = 6360 km), supporting
// cameras below (SF streets), inside (flight), and above (orbit / SPACE) at < 0.5 ms per frame:
//
//   Init (generated ONCE on GPU compute):
//     - Base Shape 3D LUT (64x64x64 rgba8unorm, tileable): Perlin-Worley FBM (.r) + 3 Worley octaves (.gba)
//     - Detail Erosion 3D LUT (32x32x32 rgba8unorm, tileable): 3 high-freq Worley octaves (.rgb) + FBM (.a)
//     - Weather Map 2D LUT (128x128 rgba8unorm, tileable): macro coverage (.r), density (.g), type (.b), height (.a)
//
//   Per-frame compute pipeline (zero GC, zero reallocs across dynamic renderSize changes):
//     - Pass 1 (`cs_trace_clouds`, @workgroup_size(8, 8)):
//         Quarter-res (half-W x half-H) volumetric raymarch with 4x4 (16-frame) Bayer sub-pixel
//         scheduling (1 thread per 4x4 block for 100% SIMD occupancy; full-quarter-res on `reset`).
//         Dual-lobe Henyey-Greenstein phase (g1 = 0.80 silver lining, g2 = -0.30 back-scatter),
//         3-octave Wrenninge multi-scattering + Beer-Powder sugar-powder lighting, 6-step cone
//         light march toward `sunDir`, and ambient sky-top / ground-bounce gradient.
//     - Pass 2 (`cs_reproject_clouds`, @workgroup_size(8, 8)):
//         Reprojects previous frame's cloud history using cloud-layer world-space hit distance and
//         `prevViewProj` with 3x3 block-neighborhood clamping to prevent ghosting, plus instant
//         spatial fill when out-of-frustum and instant full-frame copy on `reset`.
//
//   Composite (`VOLUMETRIC_CLOUDS_WGSL` / `volumetricCloudsBindings`):
//     Provides `sampleVolumetricClouds(uv)` and `compositeVolumetricClouds(sky, uv)` for linear
//     HDR compositing behind terrain / over sky (`sky = sky * cloud.a + cloud.rgb`).
import { shader, type V3 } from '../probe/gpu.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

/** Dimensions of the precomputed tileable cloud noise LUTs. */
export const CLOUD_LUT_DIMS = {
  shapeSize: 64,
  detailSize: 32,
  weatherSize: 128,
} as const

/** Default curved-Earth cloud shell and lighting parameters. */
export const DEFAULT_CLOUD_SHELL = {
  planetRadiusKm: 6360.0,
  cloudMinAltKm: 1.2,
  cloudMaxAltKm: 3.8,
  maxRayDistKm: 110.0,
  coverage: 0.55,
  densityScale: 4.8,
  cloudType: 0.68,
  detailErosion: 0.34,
  weatherTileKm: 30.0,
  shapeTileKm: 7.5,
  detailTileKm: 1.0,
  silverLiningG: 0.80,
  backScatterG: -0.30,
} as const

export interface VolumetricCloudsTimestampWrites {
  trace?: GPUComputePassTimestampWrites
  reproject?: GPUComputePassTimestampWrites
}

export interface VolumetricCloudsParams {
  /** Active full-res viewport size `[width, height]`. Clamped to `maxSize`; quarter-res is `ceil(renderSize / 2)`. */
  renderSize: readonly [number, number]
  /** Camera position in world kilometers `[xKm, altitudeKm, zKm]`. Default `[0, 0.05, 0]`. */
  cameraPosKm?: V3
  /** Unit camera forward direction (Y-up). */
  cameraForward: V3
  /** Unit camera right direction (Y-up). */
  cameraRight: V3
  /** Unit camera up direction (Y-up). */
  cameraUp: V3
  /** Tangent of half vertical field of view (`Math.tan(fovY / 2)`). */
  tanHalfFovY: number
  /** Viewport aspect ratio (`width / height`). Defaults to `renderSize[0] / renderSize[1]`. */
  aspect?: number
  /** Unit direction toward the sun (Y-up). Default `[0.5088, 0.7632, 0.3976]`. */
  sunDir?: V3
  /** Linear HDR top-of-atmosphere or direct sun radiance RGB. Default `[3.4, 3.25, 3.05]`. */
  sunColor?: V3
  /** Apply physical airmass Rayleigh/Mie/Ozone transmittance tinting to `sunColor` from `sunDir.y`. Default `true`. */
  applySunTransmittance?: boolean
  /** Optional override for zenith sky ambient light RGB (auto-derived from `sunDir.y` when omitted). */
  ambientSky?: V3
  /** Optional override for ground/horizon bounce ambient light RGB (auto-derived from `sunDir.y` when omitted). */
  ambientGround?: V3
  /** Cloud coverage in `[0, 1]` (`0` = clear sky, `0.65` = broken cumulus, `1` = overcast). Default `0.55`. */
  coverage?: number
  /** Optical extinction multiplier (`1/km`). Default `4.5`. */
  densityScale?: number
  /** Cloud type blend in `[0, 1]` (`0` = low flat stratus, `0.5` = stratocumulus, `1` = tall cumulus). Default `0.65`. */
  cloudType?: number
  /** High-frequency detail erosion strength in `[0, 0.6]`. Default `0.22`. */
  detailErosion?: number
  /** Wind velocity vector in km/s `[vx, vy, vz]`. Default `[0.018, 0, 0.006]`. */
  windKmPerSec?: V3
  /** Elapsed simulation time in seconds for wind drift and cloud evolution. Default `0`. */
  time?: number
  /** Planet radius in km. Default `6360`. */
  planetRadiusKm?: number
  /** Lower cloud shell altitude above sea level in km. Default `1.2`. */
  cloudMinAltKm?: number
  /** Upper cloud shell altitude above sea level in km. Default `3.8`. */
  cloudMaxAltKm?: number
  /** Maximum raymarch integration distance in km. Default `110`. */
  maxRayDistKm?: number
  /** Maximum primary march steps per ray (clamped `[16, 96]`). Default `48`. */
  maxSteps?: number
  /** Forward-scatter Henyey-Greenstein anisotropy `g1` (silver lining). Default `0.80`. */
  silverLiningG?: number
  /** Back-scatter Henyey-Greenstein anisotropy `g2`. Default `-0.30`. */
  backScatterG?: number
  /** Composite strength multiplier written to `compositeUniforms`. Default `1.0`. */
  strength?: number
  /** Forces an immediate full-quarter-res trace and history reset on this frame (teleport, camera cut, sky preset jump). */
  reset?: boolean
  /** Optional GPU timestamp query writes for Pass 1 (`trace`) and Pass 2 (`reproject`). */
  timestampWrites?: VolumetricCloudsTimestampWrites
}

export interface VolumetricCloudsStats {
  /** Maximum supported full-res viewport size `[width, height]`. */
  readonly maxSize: readonly [number, number]
  /** Persistent allocated quarter-res cloud texture size `[width, height]`. */
  readonly maxCloudSize: readonly [number, number]
  /** Active full-res viewport size from the last `update()`. */
  readonly renderSize: readonly [number, number]
  /** Active quarter-res cloud viewport size from the last `update()`. */
  readonly cloudSize: readonly [number, number]
  /** Number of GPU texture reallocations after init (always `0` across `renderSize` changes). */
  readonly reallocs: number
  /** Total frames updated via `update()`. */
  readonly frames: number
  /** Total full-quarter-res reset frames traced. */
  readonly fullFrames: number
  /** Total 4x4 temporally amortized frames traced. */
  readonly amortizedFrames: number
  /** Current 4x4 Bayer sub-pixel schedule index `[0, 15]` used on the most recent frame. */
  readonly bayerIndex: number
  /** Whether temporal history is valid for the next frame. */
  readonly historyValid: boolean
  /** Estimated persistent GPU VRAM footprint in bytes. */
  readonly vramBytes: number
}

export interface VolumetricCloudsCompositeParams {
  target: GPUTextureView
  format: GPUTextureFormat
  /** Unified scene depth texture (reversed-Z `depth32float`, 0.0 = open sky). */
  depth: GPUTextureView
  /** Optional far-model reciprocal-depth texture (`depth32float`, 0.0 = open sky). */
  farDepth?: GPUTextureView | null
  /** Optional marcher glass panes texture (`rgba16float`, `.a == 0.0` = no glass pane in front). */
  panes?: GPUTextureView | null
  /** Active full-res viewport size `[width, height]` inside a grow-only target. */
  viewportSize: readonly [number, number]
  /** Camera altitude in km (used for horizon fade when below the cloud shell). */
  camAltKm?: number
  /** Unit camera forward direction (Y-up). */
  cameraForward: V3
  /** Unit camera right direction (Y-up). */
  cameraRight: V3
  /** Unit camera up direction (Y-up). */
  cameraUp: V3
  /** Tangent of half vertical FOV (`Math.tan(fovY / 2)`). */
  tanHalfFovY: number
  /** Viewport aspect ratio (defaults to `viewportSize[0] / viewportSize[1]`). */
  aspect?: number
  /** Optional GPU timestamp writes for the sky composite render pass. */
  timestampWrites?: GPURenderPassTimestampWrites
}

export interface VolumetricClouds {
  /** Underlying persistent `rgba16float` output texture of the most recent `update()`. */
  readonly texture: GPUTexture
  /** View of the most recently resolved quarter-res linear HDR cloud texture (`rgb = inScatter`, `a = transmittance`). */
  readonly view: GPUTextureView
  /** Linear clamp-to-edge sampler for `VOLUMETRIC_CLOUDS_WGSL`. */
  readonly sampler: GPUSampler
  /** Uniform buffer kept in sync with active `uvScale`, `invAlloc`, and `strength` for `VOLUMETRIC_CLOUDS_WGSL`. */
  readonly compositeUniforms: GPUBuffer
  /** CPU-side 12-float view of `compositeUniforms` (uvScaleInvAlloc, flags, extra) for inline embedding in `ShadeExtra`. */
  readonly compositeParams: Float32Array
  /** Precomputed tileable 64x64x64 `rgba8unorm` base shape 3D texture. */
  readonly shapeNoiseTexture: GPUTexture
  /** Precomputed tileable 32x32x32 `rgba8unorm` detail erosion 3D texture. */
  readonly detailNoiseTexture: GPUTexture
  /** Precomputed tileable 128x128 `rgba8unorm` procedural weather 2D texture. */
  readonly weatherTexture: GPUTexture
  /** 128x128 `rgba16float` rolling top-down volumetric cloud ground-shadow transmittance map (R = transmittance 0..1, #1568). */
  readonly cloudShadowTexture: GPUTexture
  /** View of `cloudShadowTexture` (sampled by `froxel-fog.ts` for rolling cloud light shafts). */
  readonly cloudShadowView: GPUTextureView
  /** True when rolling cloud ground shadows are active (`coverage > 0.08 && dayT > 0.08`). */
  readonly cloudShadowActive: boolean
  /** 8-float synchronized cloud-shadow state `[phaseX, phaseZ, strength, coverage, invScale, sunProjX, sunProjZ, cloudAltCells]` for `ShadeExtra`. */
  readonly cloudShadowParams: Float32Array
  /** Encodes Pass 1 (raymarch) + Pass 2 (temporal reprojection) and returns the resolved cloud `GPUTextureView`. */
  update(encoder: GPUCommandEncoder, params: VolumetricCloudsParams): GPUTextureView
  /** Composites the resolved volumetric clouds strictly onto open sky pixels behind marched geometry, far skyscrapers, and glass panes. */
  compositeSky(encoder: GPUCommandEncoder, params: VolumetricCloudsCompositeParams): void
  /** Invalidates temporal history so the next `update()` performs a full-quarter-res trace. */
  reset(): void
  /** Reports active dimensions, temporal scheduling counters, realloc count, and VRAM footprint. */
  stats(): VolumetricCloudsStats
  /** Releases all GPU textures, buffers, and internal resources. */
  destroy(): void
}

/**
 * Generates standard WGSL resource bindings for `VOLUMETRIC_CLOUDS_WGSL` in the chosen bind group.
 * Consumers (`march-shade.ts`) may call this or declare `volCloudsTex`, `volCloudsSampler`, and
 * `volCloudsParams` at custom binding slots.
 */
export function volumetricCloudsBindings(group = 1, baseBinding = 0, includeUniform = true): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var volCloudsTex: texture_2d<f32>;
@group(${group}) @binding(${baseBinding + 1}) var volCloudsSampler: sampler;${includeUniform ? `\n@group(${group}) @binding(${baseBinding + 2}) var<uniform> volCloudsParams: VolumetricCloudsParams;` : ''}
`
}

/**
 * Reusable WGSL compositing snippet for `march-shade.ts` or any fullscreen linear-HDR sky pass.
 * When `paramsExpr` is `'volCloudsParams'` (default), expects `volumetricCloudsBindings(..., true)`.
 * Pass `'shadeExtra.volClouds'` with `includeUniform = false` to read params inline from `ShadeExtra`
 * without consuming a dedicated fragment uniform slot.
 */
export function volumetricCloudsWgsl(paramsExpr = 'volCloudsParams', declareStruct = true): string {
  return /* wgsl */ `${declareStruct ? `
struct VolumetricCloudsParams {
  // xy: activeCloudSize / maxCloudSize, zw: 1.0 / maxCloudSize
  uvScaleInvAlloc: vec4f,
  // x: enabled (> 0), y: strength (default 1.0), zw: activeCloudSize
  flags: vec4f,
  // x: cloudMinAltKm, y..w: reserved
  extra: vec4f,
}
` : ''}
// Samples linear HDR (inScatteredRadiance.rgb, transmittance.a) at full-screen UV in [0, 1]^2
// using 4-tap uniform cubic B-spline filtering (Ruijters et al., C2 continuous) so the half-res
// cloud buffer upsamples to soft, continuous cloud edges with zero 2-pixel bilinear faceting.
fn sampleVolumetricClouds(uv: vec2f) -> vec4f {
  if (${paramsExpr}.flags.x <= 0.0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let uvScale = ${paramsExpr}.uvScaleInvAlloc.xy;
  let invAlloc = ${paramsExpr}.uvScaleInvAlloc.zw;
  let halfTexel = invAlloc * 0.5;
  let maxUv = max(uvScale - halfTexel, halfTexel);
  let activeSize = max(${paramsExpr}.flags.zw, vec2f(1.0));
  let texPos = uv * activeSize - 0.5;
  let f = fract(texPos);
  let base = texPos - f;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 / 6.0) * (1.0 - 3.0 * f + 3.0 * f2 - f3);
  let w1 = (1.0 / 6.0) * (4.0 - 6.0 * f2 + 3.0 * f3);
  let w2 = (1.0 / 6.0) * (1.0 + 3.0 * f + 3.0 * f2 - f3);
  let w3 = (1.0 / 6.0) * f3;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let h0 = (w1 / max(g0, vec2f(1e-5))) - 0.5 + base;
  let h1 = (w3 / max(g1, vec2f(1e-5))) + 1.5 + base;
  let uv0 = clamp(h0 * invAlloc, halfTexel, maxUv);
  let uv1 = clamp(h1 * invAlloc, halfTexel, maxUv);
  let t00 = textureSampleLevel(volCloudsTex, volCloudsSampler, vec2f(uv0.x, uv0.y), 0.0);
  let t10 = textureSampleLevel(volCloudsTex, volCloudsSampler, vec2f(uv1.x, uv0.y), 0.0);
  let t01 = textureSampleLevel(volCloudsTex, volCloudsSampler, vec2f(uv0.x, uv1.y), 0.0);
  let t11 = textureSampleLevel(volCloudsTex, volCloudsSampler, vec2f(uv1.x, uv1.y), 0.0);
  var cloud = mix(mix(t11, t01, g0.x), mix(t10, t00, g0.x), g0.y);
  let strength = clamp(${paramsExpr}.flags.y, 0.0, 1.0);
  if (strength < 0.9999) {
    cloud = vec4f(cloud.rgb * strength, mix(1.0, cloud.a, strength));
  }
  return cloud;
}

// Composites volumetric 3D clouds over sky radiance in linear HDR: sky = sky * cloud.a + cloud.rgb.
fn compositeVolumetricClouds(sky: vec3f, uv: vec2f) -> vec3f {
  let cloud = sampleVolumetricClouds(uv);
  return sky * cloud.a + cloud.rgb;
}

// Horizon-faded sky-miss cloud composite used inline inside march-shade.ts (#1182).
fn compositeVolumetricCloudsSky(sky: vec3f, uv: vec2f, camAltKm: f32, rdY: f32) -> vec3f {
  var cloud = sampleVolumetricClouds(uv);
  if (camAltKm < ${paramsExpr}.extra.x) {
    let elevFade = smoothstep(0.004, 0.065, rdY);
    cloud = vec4f(cloud.rgb * elevFade, mix(1.0, cloud.a, elevFade));
  }
  return sky * clamp(cloud.a, 0.0, 1.0) + max(cloud.rgb, vec3f(0.0));
}
`
}

export const VOLUMETRIC_CLOUDS_WGSL = volumetricCloudsWgsl('volCloudsParams', true)

// Parity-balanced Latin-square 4x4 sub-pixel order (0..15): visits all 16 sub-pixels once per 16
// frames while alternating checkerboard parity ((x + y) & 1) every 2 frames and hitting every X
// column {0..3} and Y row {0..3} once every 4 frames, eliminating 4- and 8-pixel temporal comb/lattice
// energy (#1096). Combined per 4x4 block with an aperiodic phase shift & 2-bit XOR in WGSL.
const BAYER_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0], [2, 3], [1, 2], [3, 1],
  [2, 1], [0, 2], [3, 3], [1, 0],
  [1, 1], [3, 2], [0, 3], [2, 0],
  [3, 0], [1, 3], [2, 2], [0, 1],
]

// Uniform layout sizes (16-byte aligned).
const CLOUD_UNIFORM_BYTES = 352
const COMPOSITE_UNIFORM_BYTES = 48

function ceilDiv(a: number, b: number): number {
  return Math.max(1, Math.ceil(a / b))
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function unit3(v: V3, fallback: V3): readonly [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-6 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]]
}

// Physical solar transmittance at cloud altitude (~2.5 km) using Kasten-Young airmass +
// Rayleigh + Mie + Chappuis Ozone extinction so sunset/sunrise automatically shift warm.
function computeSunTransmittance(sunY: number, out: [number, number, number]): void {
  if (sunY <= -0.06) {
    out[0] = 0
    out[1] = 0
    out[2] = 0
    return
  }
  const elevDeg = Math.asin(clamp(sunY, -1, 1)) * (180 / Math.PI)
  const sinE = Math.max(sunY, 0.002)
  const airmass = 1.0 / (sinE + 0.15 * Math.pow(Math.max(elevDeg + 3.885, 0.2), -1.253))
  const m = Math.min(airmass, 26.0)
  // Extinction per airmass at ~2.5 km altitude (Rayleigh R/G/B + Mie + Ozone)
  const tr = Math.exp(-(0.044 + 0.022 + 0.008) * m)
  const tg = Math.exp(-(0.106 + 0.026 + 0.024) * m)
  const tb = Math.exp(-(0.258 + 0.032 + 0.003) * m)
  // Smooth twilight fade below the geometric horizon (-0.06 .. +0.015)
  const horizonFade = clamp((sunY + 0.06) / 0.075, 0, 1)
  const smoothFade = horizonFade * horizonFade * (3 - 2 * horizonFade)
  out[0] = tr * smoothFade
  out[1] = tg * smoothFade
  out[2] = tb * smoothFade
}

// Writes camera-relative previous view-projection matrix (column-major, 16 floats) into `out`
// starting at `offset`. Transforms a point relative to the PREVIOUS camera eye in km into
// previous clip space (ndcX in [-1, 1], ndcY in [-1, 1], clip.w = view forward depth).
function writePrevViewProj(
  out: Float32Array,
  offset: number,
  prevRight: readonly [number, number, number],
  prevUp: readonly [number, number, number],
  prevForward: readonly [number, number, number],
  prevTanHalf: number,
  prevAspect: number,
): void {
  const fy = 1 / Math.max(prevTanHalf, 1e-4)
  const fx = fy / Math.max(prevAspect, 1e-4)
  // Column 0 (x axis)
  out[offset + 0] = prevRight[0] * fx
  out[offset + 1] = prevUp[0] * fy
  out[offset + 2] = prevForward[0]
  out[offset + 3] = prevForward[0]
  // Column 1 (y axis)
  out[offset + 4] = prevRight[1] * fx
  out[offset + 5] = prevUp[1] * fy
  out[offset + 6] = prevForward[1]
  out[offset + 7] = prevForward[1]
  // Column 2 (z axis)
  out[offset + 8] = prevRight[2] * fx
  out[offset + 9] = prevUp[2] * fy
  out[offset + 10] = prevForward[2]
  out[offset + 11] = prevForward[2]
  // Column 3 (translation = 0 because input vector already includes curCam - prevCam)
  out[offset + 12] = 0
  out[offset + 13] = 0
  out[offset + 14] = 0
  out[offset + 15] = 0
}

// ── Init Compute Shaders (Tileable 3D Shape, 3D Detail, 2D Weather LUTs) ────

/** Tileable noises of a point in a unit cube, for whatever bakes some of its own (span-fog.ts). */
export const NOISE_COMMON_WGSL = /* wgsl */ `
fn remapVal(v: f32, lo: f32, hi: f32, outLo: f32, outHi: f32) -> f32 {
  return outLo + ((v - lo) / max(hi - lo, 1e-5)) * (outHi - outLo);
}

fn wrap3(p: vec3i, period: i32) -> vec3u {
  return vec3u(((p % period) + period) % period);
}

fn hash3to3(p: vec3i, period: i32, seed: u32) -> vec3f {
  let q = wrap3(p, period);
  var h = q.x * 374761393u + q.y * 668265263u + q.z * 2147483647u + seed * 1274126177u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  let h1 = h ^ (h >> 16u);
  let h2 = ((h1 * 2246822519u) ^ (h1 >> 13u)) * 3266489917u;
  let h3 = ((h2 * 668265263u) ^ (h2 >> 15u)) * 374761393u;
  return vec3f(
    f32(h1 & 0x00ffffffu) * (1.0 / 16777216.0),
    f32(h2 & 0x00ffffffu) * (1.0 / 16777216.0),
    f32(h3 & 0x00ffffffu) * (1.0 / 16777216.0),
  );
}

fn worley3(uvw: vec3f, freq: f32, seed: u32) -> f32 {
  let period = i32(freq);
  let p = uvw * freq;
  let cell = vec3i(floor(p));
  let frac = fract(p);
  var minDistSq = 4.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let offset = vec3i(dx, dy, dz);
        let rnd = hash3to3(cell + offset, period, seed);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + rnd - frac;
        minDistSq = min(minDistSq, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - sqrt(minDistSq), 0.0, 1.0);
}

fn gradDot3(cell: vec3i, frac: vec3f, corner: vec3i, period: i32, seed: u32) -> f32 {
  let g = normalize(hash3to3(cell + corner, period, seed) * 2.0 - 1.0 + vec3f(1e-5, -1e-5, 1e-5));
  return dot(g, frac - vec3f(corner));
}

fn perlin3(uvw: vec3f, freq: f32, seed: u32) -> f32 {
  let period = i32(freq);
  let p = uvw * freq;
  let cell = vec3i(floor(p));
  let f = fract(p);
  let t = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  let n000 = gradDot3(cell, f, vec3i(0, 0, 0), period, seed);
  let n100 = gradDot3(cell, f, vec3i(1, 0, 0), period, seed);
  let n010 = gradDot3(cell, f, vec3i(0, 1, 0), period, seed);
  let n110 = gradDot3(cell, f, vec3i(1, 1, 0), period, seed);
  let n001 = gradDot3(cell, f, vec3i(0, 0, 1), period, seed);
  let n101 = gradDot3(cell, f, vec3i(1, 0, 1), period, seed);
  let n011 = gradDot3(cell, f, vec3i(0, 1, 1), period, seed);
  let n111 = gradDot3(cell, f, vec3i(1, 1, 1), period, seed);

  let nx00 = mix(n000, n100, t.x);
  let nx10 = mix(n010, n110, t.x);
  let nx01 = mix(n001, n101, t.x);
  let nx11 = mix(n011, n111, t.x);
  let nxy0 = mix(nx00, nx10, t.y);
  let nxy1 = mix(nx01, nx11, t.y);
  return clamp(mix(nxy0, nxy1, t.z) * 0.68 + 0.5, 0.0, 1.0);
}

fn perlinFbm3(uvw: vec3f, baseFreq: f32, seed: u32) -> f32 {
  let p0 = perlin3(uvw, baseFreq, seed);
  let p1 = perlin3(uvw, baseFreq * 2.0, seed + 13u);
  let p2 = perlin3(uvw, baseFreq * 4.0, seed + 29u);
  let p3 = perlin3(uvw, baseFreq * 8.0, seed + 53u);
  return p0 * 0.5333 + p1 * 0.2667 + p2 * 0.1333 + p3 * 0.0667;
}
`

const GEN_SHAPE_WGSL = /* wgsl */ `
${NOISE_COMMON_WGSL}

@group(0) @binding(0) var shapeOut: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn cs_gen_shape(@builtin(global_invocation_id) gid: vec3u) {
  let size = ${CLOUD_LUT_DIMS.shapeSize}u;
  if (gid.x >= size || gid.y >= size || gid.z >= size) {
    return;
  }
  let uvw = (vec3f(gid) + 0.5) / f32(size);
  let perlin = perlinFbm3(uvw, 4.0, 11u);
  // Crisp Nyquist-safe single-octave Worley channels (4, 8, 16 in 64^3) give distinct multi-scale
  // cauliflower billows instead of triple-averaged mush (#1096).
  let w0 = worley3(uvw, 4.0, 23u);
  let w1 = worley3(uvw, 8.0, 41u);
  let w2 = worley3(uvw, 16.0, 67u);
  let wFbm = w0 * 0.50 + w1 * 0.34 + w2 * 0.16;
  let perlinBoost = clamp((perlin - 0.08) * 1.24, 0.0, 1.0);
  // Nubis-style Perlin-Worley base shape in .r with billowy Worley domes and lobe crevices in .gba
  let perlinWorley = clamp(remapVal(perlinBoost, 0.0, 1.0, wFbm * 0.42, 1.0) * (0.74 + 0.36 * wFbm), 0.0, 1.0);
  textureStore(shapeOut, vec3i(gid), vec4f(perlinWorley, w0, w1, w2));
}
`

const GEN_DETAIL_WGSL = /* wgsl */ `
${NOISE_COMMON_WGSL}

@group(0) @binding(0) var detailOut: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 4)
fn cs_gen_detail(@builtin(global_invocation_id) gid: vec3u) {
  let size = ${CLOUD_LUT_DIMS.detailSize}u;
  if (gid.x >= size || gid.y >= size || gid.z >= size) {
    return;
  }
  let uvw = (vec3f(gid) + 0.5) / f32(size);
  let w0 = worley3(uvw, 4.0, 101u);
  let w1 = worley3(uvw, 8.0, 131u);
  let w2 = worley3(uvw, 16.0, 163u);
  let fbm = w0 * 0.55 + w1 * 0.30 + w2 * 0.15;
  textureStore(detailOut, vec3i(gid), vec4f(w0, w1, w2, fbm));
}
`

const GEN_WEATHER_WGSL = /* wgsl */ `
${NOISE_COMMON_WGSL}

@group(0) @binding(0) var weatherOut: texture_storage_2d<rgba8unorm, write>;

fn wrap2(p: vec2i, period: i32) -> vec2u {
  return vec2u(((p % period) + period) % period);
}

fn hash2to2(p: vec2i, period: i32, seed: u32) -> vec2f {
  let q = wrap2(p, period);
  var h = q.x * 374761393u + q.y * 668265263u + seed * 1274126177u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  let h1 = h ^ (h >> 16u);
  let h2 = ((h1 * 2246822519u) ^ (h1 >> 13u)) * 3266489917u;
  return vec2f(
    f32(h1 & 0x00ffffffu) * (1.0 / 16777216.0),
    f32(h2 & 0x00ffffffu) * (1.0 / 16777216.0),
  );
}

fn perlin2(uv: vec2f, freq: f32, seed: u32) -> f32 {
  let period = i32(freq);
  let p = uv * freq;
  let cell = vec2i(floor(p));
  let f = fract(p);
  let t = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  let g00 = normalize(hash2to2(cell + vec2i(0, 0), period, seed) * 2.0 - 1.0 + vec2f(1e-5));
  let g10 = normalize(hash2to2(cell + vec2i(1, 0), period, seed) * 2.0 - 1.0 + vec2f(1e-5));
  let g01 = normalize(hash2to2(cell + vec2i(0, 1), period, seed) * 2.0 - 1.0 + vec2f(1e-5));
  let g11 = normalize(hash2to2(cell + vec2i(1, 1), period, seed) * 2.0 - 1.0 + vec2f(1e-5));

  let n00 = dot(g00, f - vec2f(0.0, 0.0));
  let n10 = dot(g10, f - vec2f(1.0, 0.0));
  let n01 = dot(g01, f - vec2f(0.0, 1.0));
  let n11 = dot(g11, f - vec2f(1.0, 1.0));

  let nx0 = mix(n00, n10, t.x);
  let nx1 = mix(n01, n11, t.x);
  return clamp(mix(nx0, nx1, t.y) * 0.72 + 0.5, 0.0, 1.0);
}

fn worley2(uv: vec2f, freq: f32, seed: u32) -> f32 {
  let period = i32(freq);
  let p = uv * freq;
  let cell = vec2i(floor(p));
  let frac = fract(p);
  var minDistSq = 4.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let off = vec2i(dx, dy);
      let rnd = hash2to2(cell + off, period, seed);
      let diff = vec2f(f32(dx), f32(dy)) + rnd - frac;
      minDistSq = min(minDistSq, dot(diff, diff));
    }
  }
  return clamp(1.0 - sqrt(minDistSq), 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_gen_weather(@builtin(global_invocation_id) gid: vec3u) {
  let size = ${CLOUD_LUT_DIMS.weatherSize}u;
  if (gid.x >= size || gid.y >= size) {
    return;
  }
  let uv = (vec2f(gid.xy) + 0.5) / f32(size);
  // Macro coverage: multi-octave Perlin + Worley banks with crisp open blue sky gaps & dense cumulus clusters
  let pCov = perlin2(uv, 3.0, 211u) * 0.55 + perlin2(uv, 6.0, 227u) * 0.30 + perlin2(uv, 12.0, 241u) * 0.15;
  let wCov = worley2(uv, 4.0, 257u) * 0.65 + worley2(uv, 8.0, 271u) * 0.35;
  let cov = clamp((mix(pCov, wCov, 0.42) - 0.12) * 1.36, 0.08, 0.98);

  // Precipitation / optical density variation
  let prec = clamp(0.55 + 0.45 * (perlin2(uv, 4.0, 307u) * 0.65 + perlin2(uv, 8.0, 317u) * 0.35), 0.45, 1.0);

  // Cloud type (stratus -> stratocumulus -> tall cumulus)
  let cType = clamp(perlin2(uv, 2.0, 353u) * 0.70 + perlin2(uv, 4.0, 367u) * 0.30, 0.15, 0.95);

  // Macro height modulation
  let hVar = clamp(perlin2(uv, 3.0, 401u), 0.0, 1.0);

  textureStore(weatherOut, vec2i(gid.xy), vec4f(cov, prec, cType, hVar));
}
`

// ── Shared Runtime Uniforms & Raymarch / Reprojection Shaders ───────────────

const RUNTIME_UNIFORMS_WGSL = /* wgsl */ `
const CLOUD_PI: f32 = 3.14159265359;
const CLOUD_INV_4PI: f32 = 0.07957747155;
const F16_MAX_VAL: f32 = 65000.0;

struct CloudUniforms {
  // 0: activeCloudSize.xy, maxCloudSize.xy
  cloudDims: vec4f,
  // 1: prevCloudSize.xy, invActiveCloudSize.xy
  prevAndInvDims: vec4f,
  // 2: camPosKm.xyz (wrapped XZ for float32 precision, exact Y altitude), tanHalfFovY
  camPosTan: vec4f,
  // 3: camRight.xyz, aspect
  camRightAspect: vec4f,
  // 4: camUp.xyz, time
  camUpTime: vec4f,
  // 5: camForward.xyz, maxRayDistKm
  camFwdMaxDist: vec4f,
  // 6: planetRadiusKm, cloudMinAltKm, cloudMaxAltKm, invCloudThicknessKm
  shell: vec4f,
  // 7: sunDir.xyz (unit), sunElevFactor
  sunDirInfo: vec4f,
  // 8: effectiveSunColor.rgb, silverLiningG (g1 = 0.80)
  sunColG1: vec4f,
  // 9: ambientSky.rgb, backScatterG (g2 = -0.30)
  ambSkyG2: vec4f,
  // 10: ambientGround.rgb, maxSteps (f32)
  ambGroundSteps: vec4f,
  // 11: coverage, densityScale, cloudType, detailErosion
  weather: vec4f,
  // 12: windKmPerSec.xyz, timeSec
  windTime: vec4f,
  // 13: invWeatherTileKm, invShapeTileKm, invDetailTileKm, detailErosion
  scales: vec4f,
  // 14: camDeltaKm.xyz (curCamPosKm - prevCamPosKm + wind * dt), baseFreshW (rate-independent)
  camDeltaScaleX: vec4f,
  // 15: bayerOffX (u32), bayerOffY (u32), fullFrame (0/1), historyValid (0/1)
  sched: vec4u,
  // 16: frameIndex (u32), blockW (u32), blockH (u32), pad
  counts: vec4u,
  // 17: prevUvScale.xy, invMaxCloudSize.xy
  prevScaleInvMax: vec4f,
  // 18..21: camera-relative prevViewProj (maps curCamDeltaKm + rd * hitDistKm -> prev clip)
  prevViewProj: mat4x4f,
}

fn remapClamp(v: f32, lo: f32, hi: f32) -> f32 {
  return clamp((v - lo) / max(hi - lo, 1e-5), 0.0, 1.0);
}

// Numerically stable ray-sphere intersection with planet center at (0, 0, 0) and
// camera at (0, r0, 0). Uses (r0 - R)*(r0 + R) + Vieta's formula to avoid float32
// catastrophic cancellation at R = 6360 km.
fn intersectPlanetSphere(r0: f32, rdY: f32, radius: f32) -> vec2f {
  let b = r0 * rdY;
  let c = (r0 - radius) * (r0 + radius);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let s = sqrt(disc);
  if (b >= 0.0) {
    let t0 = -b - s;
    let t1 = select(-b + s, c / t0, abs(t0) > 1e-5);
    return vec2f(t0, t1);
  }
  let t1 = -b + s;
  let t0 = select(-b - s, c / t1, abs(t1) > 1e-5);
  return vec2f(t0, t1);
}

// Computes the volumetric raymarch interval (tStart, tEnd) in km through the curved
// [cloudMinAltKm, cloudMaxAltKm] shell for cameras below, inside, or above the layer.
fn cloudShellInterval(camAltKm: f32, rdY: f32) -> vec2f {
  let rEarth = u.shell.x;
  let minAlt = u.shell.y;
  let maxAlt = u.shell.z;
  let maxDist = u.camFwdMaxDist.w;
  let r0 = rEarth + camAltKm;
  let rInner = rEarth + minAlt;
  let rOuter = rEarth + maxAlt;

  let hitGround = intersectPlanetSphere(r0, rdY, rEarth);
  let hitInner = intersectPlanetSphere(r0, rdY, rInner);
  let hitOuter = intersectPlanetSphere(r0, rdY, rOuter);

  if (camAltKm < minAlt) {
    // Camera below cloud layer (e.g. SF street at 0.05 km)
    if (hitGround.x > 0.0) {
      return vec2f(0.0, 0.0);
    }
    let tStart = max(hitInner.y, 0.0);
    let tEnd = min(hitOuter.y, tStart + maxDist);
    return vec2f(tStart, max(tEnd, tStart));
  }
  if (camAltKm <= maxAlt) {
    // Camera inside cloud layer (e.g. flight at 2.2 km)
    let tStart = 0.0;
    let rawEnd = select(hitOuter.y, hitInner.x, hitInner.x > 0.0);
    let tEnd = min(max(rawEnd, 0.0), maxDist);
    return vec2f(tStart, tEnd);
  }
  // Camera above cloud layer (e.g. 12 km jet / 250 km SPACE)
  if (hitOuter.y <= 0.0 || hitOuter.x < 0.0) {
    return vec2f(0.0, 0.0);
  }
  let tStart = max(hitOuter.x, 0.0);
  let rawEnd = select(hitOuter.y, hitInner.x, hitInner.x > 0.0);
  let tEnd = min(rawEnd, tStart + maxDist);
  return vec2f(tStart, max(tEnd, tStart));
}

fn rayDirForUv(uv: vec2f) -> vec3f {
  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  let raw = u.camFwdMaxDist.xyz
    + u.camRightAspect.xyz * (ndcX * u.camPosTan.w * u.camRightAspect.w)
    + u.camUpTime.xyz * (ndcY * u.camPosTan.w);
  return normalize(raw);
}

// Parity-balanced Latin-square 4x4 sub-pixel schedule matching TypeScript BAYER_OFFSETS (#1096).
const CLOUD_BAYER_OFFSETS = array<vec2u, 16>(
  vec2u(0u, 0u), vec2u(2u, 3u), vec2u(1u, 2u), vec2u(3u, 1u),
  vec2u(2u, 1u), vec2u(0u, 2u), vec2u(3u, 3u), vec2u(1u, 0u),
  vec2u(1u, 1u), vec2u(3u, 2u), vec2u(0u, 3u), vec2u(2u, 0u),
  vec2u(3u, 0u), vec2u(1u, 3u), vec2u(2u, 2u), vec2u(0u, 1u),
);

fn cloudBlockHash(block: vec2u) -> u32 {
  var h = block.x * 1664525u + block.y * 1013904223u + 279470273u;
  h = (h ^ (h >> 15u)) * 2246822519u;
  return h ^ (h >> 13u);
}

// Per-block aperiodic 4x4 sub-pixel offset: strict 16-frame bijection per block via phase shift
// and 2-bit coordinate XOR, breaking global 4- and 8-px temporal-age lattice coherence (#1096).
fn blockBayerOffset(block: vec2u, frameIdx: u32) -> vec2u {
  let h = cloudBlockHash(block);
  var tbl = CLOUD_BAYER_OFFSETS;
  let off = tbl[(frameIdx + (h & 15u)) & 15u];
  return vec2u(off.x ^ ((h >> 4u) & 3u), off.y ^ ((h >> 6u) & 3u));
}
`

// One word per 8x8 weather texels, one bit per radial altitude band.
const MACRO_DIM = CLOUD_LUT_DIMS.weatherSize / 8
const CLOUD_SHADOW_DIM = 128
/** World span in km covered by the rolling 128x128 cloud ground-shadow map (`4.0 km x 4.0 km`). */
export const CLOUD_SHADOW_SPAN_KM = 4.0

const CLOUD_SHADOW_WGSL = /* wgsl */ `
${RUNTIME_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u: CloudUniforms;
@group(0) @binding(1) var weatherTex: texture_2d<f32>;
@group(0) @binding(2) var repeatSamp: sampler;
@group(0) @binding(3) var shadowOut: texture_storage_2d<rgba16float, write>;

// Exact 256-periodic cloud shadow pattern shared with evalRollingCloudGroundShadow() in march-shade-wgsl.ts
// so ground shadows and froxel volumetric light shafts stay 100% synchronized.
fn csHash21(cell: vec2i) -> f32 {
  let w = vec2u(cell & vec2i(255));
  var h = (w.x * 73856093u) ^ (w.y * 83492791u) ^ 0x9e3779b9u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  return f32((h ^ (h >> 13u)) >> 8u) * (1.0 / 16777216.0);
}

fn csNoise2(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = csHash21(i);
  let b = csHash21(i + vec2i(1, 0));
  let c = csHash21(i + vec2i(0, 1));
  let d = csHash21(i + vec2i(1, 1));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

@compute @workgroup_size(8, 8, 1)
fn cs_cloud_shadow(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${CLOUD_SHADOW_DIM}u || gid.y >= ${CLOUD_SHADOW_DIM}u) {
    return;
  }
  let coverage = u.weather.x;
  let dayT = u.sunDirInfo.w;
  // Strictly 1.0 in clear & Style C daylight (coverage <= 0.56) or at night so #1407 daylight never darkens.
  if (coverage <= 0.56 || dayT <= 0.08) {
    textureStore(shadowOut, vec2i(gid.xy), vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(${CLOUD_SHADOW_DIM});
  let offsetKm = (uv - vec2f(0.5)) * f32(${CLOUD_SHADOW_SPAN_KM});
  let cloudAltKm = u.shell.y;
  let sunDir = u.sunDirInfo.xyz;
  let sunY = max(sunDir.y, 0.22);
  let projKm = offsetKm + sunDir.xz * (cloudAltKm / sunY);
  let windDrift = u.windTime.xz * u.windTime.w;
  let patchScaleKm = 2.8;
  let sampleUv = (u.camPosTan.xz + projKm + windDrift) / patchScaleKm;

  let n0 = csNoise2(sampleUv * 2.4);
  let n1 = csNoise2(sampleUv * 5.2 + vec2f(11.3, 7.7));
  let n = n0 * 0.68 + n1 * 0.32;
  let thresh = mix(0.84, 0.24, coverage);
  let mask = smoothstep(thresh - 0.14, thresh + 0.22, n);
  let maxDark = clamp(((coverage - 0.56) / 0.34) * 0.56 * smoothstep(0.08, 0.35, dayT), 0.0, 0.56);
  let trans = clamp(1.0 - mask * maxDark, 0.35, 1.0);
  // Keep weatherTex referenced in layout without breaking bindings.
  let _wKeep = textureSampleLevel(weatherTex, repeatSamp, sampleUv * 0.05, 0.0).r;
  textureStore(shadowOut, vec2i(gid.xy), vec4f(trans, mask, n + _wKeep * 0.0, 1.0));
}
`
const MACRO_WGSL = /* wgsl */ `
${RUNTIME_UNIFORMS_WGSL}
@group(0) @binding(0) var<uniform> u: CloudUniforms;
@group(0) @binding(1) var weatherTex: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> occupancy: array<atomic<u32>>;

@compute @workgroup_size(8, 8)
fn cs_cloud_occupancy(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid.xy >= vec2u(${MACRO_DIM}))) { return; }
  var bounds = vec2f(0.0);
  // Bilinear support crosses the repeat seam on both sides of this tile.
  for (var y = -1; y <= 8; y++) {
    for (var x = -1; x <= 8; x++) {
      let texel = (vec2i(gid.xy) * 8 + vec2i(x,y)) & vec2i(${CLOUD_LUT_DIMS.weatherSize - 1});
      bounds = max(bounds, textureLoad(weatherTex, texel, 0).rb);
    }
  }
  let cov = clamp(mix(bounds.x * u.weather.x * 1.56, 1.0, u.weather.x * u.weather.x * 0.38), 0.0, 1.0);
  let kind = mix(bounds.y, u.weather.z, 0.55);
  var bits = 0u;
  for (var i = 0u; i < 32u; i++) {
    let lo = f32(i) / 32.0;
    let hi = f32(i + 1u) / 32.0;
    let grad = smoothstep(0.02, 0.13, hi) *
      (1.0 - smoothstep(mix(0.20, 0.48, kind), mix(0.44, 0.96, kind), lo));
    // Base shape <= 1 and detail erosion only reduces density. Before the final smoothstep
    // (which removes densities <= 0.015), dens <= max(0, grad + cov - 1) * 1.18. Round outward.
    if (cov * grad > 0.0099 && (grad + cov - 1.0) * 1.18 >= 0.0149) { bits |= 1u << i; }
  }
  atomicOr(&occupancy[gid.x + gid.y * ${MACRO_DIM}u], bits);
}
`

const MAX_DISOCC_PIXELS = 32768

const TRACE_CLOUDS_WGSL = /* wgsl */ `
${RUNTIME_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u: CloudUniforms;
@group(0) @binding(1) var shapeNoiseTex: texture_3d<f32>;
@group(0) @binding(2) var detailNoiseTex: texture_3d<f32>;
@group(0) @binding(3) var weatherTex: texture_2d<f32>;
@group(0) @binding(4) var repeatSamp: sampler;
@group(0) @binding(5) var traceOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var distOut: texture_storage_2d<r32float, write>;

// 6-step cone light-march kernel (Fibonacci-distributed offsets in tangent plane + distance progression)
const LIGHT_STEP_FRACS = array<f32, 6>(0.06, 0.15, 0.31, 0.54, 0.90, 1.55);
const LIGHT_CONE_XY = array<vec2f, 6>(
  vec2f(0.00, 0.00),
  vec2f(0.32, 0.14),
  vec2f(-0.22, 0.38),
  vec2f(0.10, -0.48),
  vec2f(-0.52, -0.18),
  vec2f(0.28, 0.44),
);

@group(0) @binding(7) var<storage, read> cloudBits: array<u32>;
@group(0) @binding(8) var<storage, read> disoccCountBuf: array<u32>;
@group(0) @binding(9) var<storage, read> disoccCoordsBuf: array<u32>;

// Walk horizontal columns and clip their occupied radial bands against the curved
// shell. Return the envelope of all hits. Very long user-specified rays retain
// their unvisited tail when the DDA budget runs out.
fn cloudOccupiedInterval(rd: vec3f, shellSpan: vec2f) -> vec2f {
  let scale = u.scales.x * ${MACRO_DIM}.0;
  let origin = (u.camPosTan.xz + u.windTime.xz * u.windTime.w) * scale;
  let v = rd.xz * scale;
  var cell = vec2i(floor(origin + v * shellSpan.x));
  var t = shellSpan.x;
  var hits = shellSpan.yx;
  let radius = u.shell.x + u.camPosTan.y;
  let thickness = u.shell.z - u.shell.y;
  // Margin covers the f32 rounding in length(pPlanet)-rEarth in the marcher.
  let pad = 4e-7 * (radius + shellSpan.y + u.shell.z);
  for (var n = 0; n < 64 && t < shellSpan.y; n++) {
    let faces = vec2f(cell) + select(vec2f(0), vec2f(1), v > vec2f(0));
    let crossing = select(vec2f(1e30), (faces - origin) / v, v != vec2f(0));
    let end = max(t, min(shellSpan.y, min(crossing.x, crossing.y)));
    let wrapped = vec2u(cell) & vec2u(${MACRO_DIM - 1}u);
    let bits = cloudBits[wrapped.x + wrapped.y * ${MACRO_DIM}u];
    if (bits != 0u) {
      let bottom = u.shell.x + u.shell.y + thickness * f32(firstTrailingBit(bits)) / 32.0 - pad;
      let top = u.shell.x + u.shell.y + thickness * f32(firstLeadingBit(bits) + 1u) / 32.0 + pad;
      let outer = intersectPlanetSphere(radius, rd.y, top);
      let inner = intersectPlanetSphere(radius, rd.y, bottom);
      var a = max(t, outer.x);
      var b = min(end, outer.y);
      if (a >= inner.x && a < inner.y) { a = inner.y; }
      if (b > inner.x && b <= inner.y) { b = inner.x; }
      if (b > a) { hits = vec2f(min(hits.x, a), max(hits.y, b)); }
    }
    cell += select(vec2i(0), vec2i(sign(v)), crossing <= vec2f(end));
    t = end;
  }
  if (t < shellSpan.y) { hits = vec2f(min(hits.x,t), shellSpan.y); }
  return hits;
}

fn cloudJitterHash(c: vec2u) -> f32 {
  var h = c.x * 1664525u + c.y * 1013904223u + 374761393u;
  h = (h ^ (h >> 15u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return f32((h ^ (h >> 16u)) & 0x00ffffffu) * (1.0 / 16777216.0);
}

fn hgPhase(cosTheta: f32, g: f32) -> f32 {
  let gc = clamp(g, -0.92, 0.92);
  let g2 = gc * gc;
  let denom = max(1e-4, 1.0 + g2 - 2.0 * gc * cosTheta);
  return (1.0 - g2) * CLOUD_INV_4PI / (denom * sqrt(denom));
}

fn heightGradient(h: f32, cloudType: f32) -> f32 {
  // Grounded cumulus dome profile (#1096): crisp flat condensation base (0.02..0.13) that stays
  // wider than upper turrets, tapering smoothly from topStart (0.20..0.48) to topEnd (0.44..0.96)
  // so clouds form rounded multi-lobe cumulus banks with zero detached sub-puff ovals.
  let topStart = mix(0.20, 0.48, cloudType);
  let topEnd = mix(0.44, 0.96, cloudType);
  let bot = smoothstep(0.02, 0.13, h);
  let top = 1.0 - smoothstep(topStart, topEnd, h);
  return bot * top;
}

// Evaluates cloud extinction (1/km) at world position (km) and normalized layer height h in [0, 1].
fn sampleCloudDensity(posKm: vec3f, h: f32, useDetail: bool) -> f32 {
  if (h <= 0.001 || h >= 0.999 || u.weather.x <= 0.0001) {
    return 0.0;
  }
  let windShift = u.windTime.xyz * u.windTime.w;
  let weatherUv = (posKm.xz + windShift.xz) * u.scales.x;
  let weather = textureSampleLevel(weatherTex, repeatSamp, weatherUv, 0.0);

  let cov = clamp(u.weather.x, 0.0, 1.0);
  let localCov = clamp(mix(weather.r * cov * 1.56, 1.0, cov * cov * 0.38), 0.0, 1.0);
  let cType = clamp(mix(weather.b, u.weather.z, 0.55), 0.0, 1.0);
  let hGrad = heightGradient(h, cType);
  if (localCov * hGrad <= 0.01) {
    return 0.0;
  }

  // Compress vertical shape travel to ~0.68 low-freq periods across the cloud shell (with subtle
  // altitude wind-shear tilt) so each cumulus column rises continuously from its flat base into
  // billowing upper turrets instead of stacking disconnected 3D ovals vertically (#1096).
  let shearXZ = u.windTime.xz * (h * 18.0);
  let shapeUvw = vec3f(
    (posKm.x + windShift.x + shearXZ.x) * u.scales.y,
    0.06 + h * 0.17 + windShift.y * u.scales.y,
    (posKm.z + windShift.z + shearXZ.y) * u.scales.y,
  );
  let shape = textureSampleLevel(shapeNoiseTex, repeatSamp, shapeUvw, 0.0);
  let lowFreqFbm = shape.g * 0.52 + shape.b * 0.33 + shape.a * 0.15;
  var baseCloud = remapClamp(shape.r, (1.0 - lowFreqFbm) * 0.52, 1.0);
  baseCloud *= hGrad;

  // Normalize cloud core profile to [0, 1] before coverage scaling so detail erosion is
  // coverage-invariant and never overshoots into zero-density blue pinholes inside bright streaks.
  let baseNorm = remapClamp(baseCloud, 1.0 - localCov, 1.0);
  if (baseNorm <= 0.003) {
    return 0.0;
  }

  var dens = baseNorm;
  if (useDetail && u.scales.w > 0.001) {
    let detailUvw = (posKm + windShift) * u.scales.z;
    let detail = textureSampleLevel(detailNoiseTex, repeatSamp, detailUvw, 0.0);
    // Inverted Worley FBM: 0 on puffy billow domes, 1 in crevices between lobes (never positive-Worley
    // circular pits). Quadratic edge weight carves crisp cauliflower silhouettes on outer fringes
    // while strictly preserving continuity in bright interior streaks; billowMod adds 3D lobe relief.
    let detailFbm = detail.r * 0.55 + detail.g * 0.30 + detail.b * 0.15;
    let invDetail = clamp((0.88 - detailFbm) * 1.45, 0.0, 1.0);
    let edgeMargin = 1.0 - baseNorm;
    let edgeCut = invDetail * u.scales.w * 0.44 * (edgeMargin * edgeMargin);
    let billowMod = mix(1.0, 1.0 - invDetail * u.scales.w * 0.68, smoothstep(0.14, 0.48, baseNorm));
    dens = max(0.0, baseNorm - edgeCut) * billowMod;
  }
  dens *= localCov * mix(0.84, 1.18, smoothstep(0.08, 0.55, h));
  dens = smoothstep(0.015, 0.26, dens) * (0.48 + 0.52 * dens);

  return dens * u.weather.y * weather.g;
}

// 6-step cone light march toward sunDir returning accumulated optical depth tau along the sun ray.
fn marchLightCone(posKm: vec3f, pPlanet: vec3f, sunDir: vec3f) -> f32 {
  let rEarth = u.shell.x;
  let minAlt = u.shell.y;
  let thickness = max(u.shell.z - minAlt, 0.1);
  let invThick = u.shell.w;
  let stepScale = thickness * 0.48;

  // Orthonormal tangent frame around sunDir for cone offsets
  let refAxis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(sunDir.y) > 0.92);
  let t1 = normalize(cross(refAxis, sunDir));
  let t2 = cross(sunDir, t1);

  var tau = 0.0;
  var prevFrac = 0.0;
  for (var i = 0; i < 6; i++) {
    let frac = LIGHT_STEP_FRACS[i];
    let dist = frac * stepScale;
    let ds = (frac - prevFrac) * stepScale;
    prevFrac = frac;
    let coneOff = (t1 * LIGHT_CONE_XY[i].x + t2 * LIGHT_CONE_XY[i].y) * (dist * 0.28);
    let lpPlanet = pPlanet + sunDir * dist + coneOff;
    let lAlt = length(lpPlanet) - rEarth;
    let lh = (lAlt - minAlt) * invThick;
    if (lh > 0.001 && lh < 0.999) {
      let lPosKm = vec3f(posKm.x + sunDir.x * dist + coneOff.x, lAlt, posKm.z + sunDir.z * dist + coneOff.z);
      // Use detail erosion on the 2 nearest light steps and fast base shape on distant cone steps
      let d = sampleCloudDensity(lPosKm, lh, i < 2);
      tau += d * ds;
    }
  }
  return tau;
}

// Multi-octave Wrenninge Beer-Powder + dual-lobe Henyey-Greenstein sun scattering energy (#1096).
fn evalSunEnergy(tau: f32, cosTheta: f32) -> f32 {
  let g1 = u.sunColG1.w;
  let g2 = u.ambSkyG2.w;
  // Enhanced self-shadowing optical depth so thick cumulus bodies carve sculpted cool undersides
  // (midday) and rose-lavender shadow faces (golden hour) while sunlit rims & crowns stay bright.
  let tauEff = tau * 2.30;

  var scatter = 0.0;
  var atten = 1.0;
  var contrib = 1.0;
  var phaseAtten = 1.0;
  for (var oct = 0; oct < 3; oct++) {
    let beer = exp(-tauEff * atten);
    let rawFwd = hgPhase(cosTheta, g1 * phaseAtten);
    // Soft-knee compress the extreme on-axis HG needle spike so backlit sunset clouds show a crisp
    // golden silver lining without harsh concentric ring banding or highlight clipping.
    let fwd = rawFwd / (1.0 + rawFwd * 0.24);
    let ph = mix(hgPhase(cosTheta, g2 * phaseAtten), fwd, 0.74);
    scatter += contrib * beer * ph;
    atten *= 0.44;
    contrib *= 0.30;
    phaseAtten *= 0.54;
  }

  // Crisp sunlit outer-lobe rim highlight at low optical depth (golden-hour & midday crests),
  // kept smooth across single-step optical-depth jitter to prevent bright rim speckle (#1096).
  let rim = exp(-tauEff * 0.85) * 0.24;
  // Gentle Beer-Powder contrast strictly on anti-solar angles so sunlit rims never darken
  let powder = 1.0 - exp(-tau * 2.4);
  let powderBlend = mix(0.70 + 0.30 * powder, 1.0, smoothstep(-0.40, 0.20, cosTheta));
  return (scatter + rim * CLOUD_INV_4PI) * powderBlend * (4.0 * CLOUD_PI);
}

struct CloudRayResult {
  color: vec4f,
  hitDistKm: f32,
}

fn marchCloudRay(coord: vec2u, rd: vec3f, interval: vec2f, occupied: vec2f) -> CloudRayResult {
  let tStart = interval.x;
  let tEnd = interval.y;
  let span = tEnd - tStart;
  let camAltKm = u.camPosTan.y;
  let rEarth = u.shell.x;
  let minAlt = u.shell.y;
  let invThick = u.shell.w;
  let roPlanet = vec3f(0.0, rEarth + camAltKm, 0.0);
  let sunDir = u.sunDirInfo.xyz;
  let sunColor = u.sunColG1.rgb;
  let ambSky = u.ambSkyG2.rgb;
  let ambGround = u.ambGroundSteps.rgb;
  let cosTheta = dot(rd, sunDir);

  let maxSteps = i32(u.ambGroundSteps.w);
  let baseDt = span / f32(maxSteps);
  // Aperiodic per-pixel hash + golden-ratio temporal sequence per 16-frame block visit (avoids IGN's
  // 0.556/texel period-2 wave that manifests as 4-px stripes at half-res).
  let bPhase = cloudBlockHash(coord >> vec2u(2u)) & 15u;
  let jitter = fract(cloudJitterHash(coord) + f32(((u.counts.x + bPhase) >> 4u) & 255u) * 0.61803399);

  var t = tStart + jitter * baseDt;
  var transmittance = 1.0;
  var radiance = vec3f(0.0);
  var weightedDist = 0.0;
  var distWeight = 0.0;
  var zeroStreak = 0;
  var firstHitDone = false;

  // Preserve the baseline three fine empty steps and subsequent two-step stride.
  // Entry refinement and distance fading still use the original shell origin.
  var firstStep = 0;
  if (occupied.x > t + 3.0 * baseDt) {
    let pairs = floor((occupied.x - t - 3.0 * baseDt) / (2.0 * baseDt));
    t += (3.0 + 2.0 * pairs) * baseDt;
    zeroStreak = 3;
    firstStep = 3 + i32(pairs);
  }
  let maxRayDist = u.camFwdMaxDist.w;
  let sunActive = dot(sunColor, vec3f(1.0)) > 1e-5;

  for (var step = firstStep; step < 96; step++) {
    if (step >= maxSteps || t > occupied.y || t >= tEnd || transmittance < 0.01) {
      break;
    }

    // Adaptive stride: march 2x faster through empty air, refine back 1 step upon entering a cloud
    let stride = select(1.0, 2.0, zeroStreak >= 3);
    let dt = min(baseDt * stride, tEnd - t);
    let pPlanet = roPlanet + rd * t;
    let altKm = length(pPlanet) - rEarth;
    let h = (altKm - minAlt) * invThick;
    let worldPosKm = vec3f(u.camPosTan.x + rd.x * t, altKm, u.camPosTan.z + rd.z * t);

    let sigmaT = sampleCloudDensity(worldPosKm, h, zeroStreak < 3);
    if (sigmaT > 0.0005) {
      if (zeroStreak >= 3) {
        // Refine back half a coarse stride on cloud entry so thin wisps are never skipped
        t = max(tStart, t - baseDt);
        zeroStreak = 0;
        continue;
      }
      if (!firstHitDone && transmittance > 0.99 && sigmaT * baseDt > 0.6) {
        // Refine dense cloud-wall entry by half a fine step once per ray to cut low-sun rim jitter (#1096)
        t = max(tStart, t - baseDt * 0.5);
        firstHitDone = true;
        continue;
      }
      zeroStreak = 0;
      firstHitDone = true;

      // Smooth horizon distance attenuation so distant cloud edges dissolve cleanly into sky
      let distFade = 1.0 - smoothstep(maxRayDist * 0.60, maxRayDist, t - tStart);
      let effSigma = sigmaT * distFade;
      if (effSigma > 0.0002) {
        var direct = vec3f(0.0);
        var lightTau = 0.0;
        if (sunActive) {
          lightTau = marchLightCone(worldPosKm, pPlanet, sunDir);
          direct = sunColor * evalSunEnergy(lightTau, cosTheta);
        }
        // Ambient sky-top & ground-bounce gradient with sculpted cumulus underside & lobe-crevice AO
        // (zero extra texture taps): keeps shadowed bellies luminous cool blue-slate / rose-lavender.
        let normDens = clamp(sigmaT / max(u.weather.y, 0.1), 0.0, 1.0);
        let ambGrad = mix(ambGround * 0.90, ambSky * 1.15, smoothstep(0.04, 0.68, h));
        let heightOcc = mix(0.68, 1.24, smoothstep(0.03, 0.62, h));
        let coneOcc = mix(0.66, 1.0, exp(-lightTau * 0.32));
        let coreOcc = mix(1.0, 0.72, normDens * (1.0 - smoothstep(0.45, 0.85, h)));
        let ambOcc = heightOcc * coneOcc * coreOcc;
        let luminance = (direct + ambGrad * ambOcc) * effSigma;

        // Analytical Beer-Lambert step integration (Hillaire 2016)
        let stepTrans = exp(-effSigma * dt);
        let integScatter = (luminance - luminance * stepTrans) / max(effSigma, 1e-6);
        let weight = transmittance * (1.0 - stepTrans);
        radiance += transmittance * integScatter;
        weightedDist += t * weight;
        distWeight += weight;
        transmittance *= stepTrans;
      }
    } else {
      zeroStreak += 1;
    }

    t += dt;
  }

  if (transmittance < 0.01) {
    transmittance = 0.0;
  }

  // Clamp finite linear HDR output so NaN/Inf can never enter temporal history
  let okRgb = (radiance >= vec3f(0.0)) & (radiance <= vec3f(F16_MAX_VAL));
  let safeRgb = clamp(select(vec3f(0.0), radiance, okRgb), vec3f(0.0), vec3f(F16_MAX_VAL));
  let safeTrans = clamp(select(1.0, transmittance, transmittance >= 0.0 && transmittance <= 1.0), 0.0, 1.0);
  // Use a cloud-base fallback distance on clear rays so reprojection velocity stays continuous across cloud edges.
  let fallbackDistKm = mix(tStart, tEnd, 0.25);
  let hitDistKm = select(fallbackDistKm, weightedDist / max(distWeight, 1e-5), distWeight > 1e-4);
  return CloudRayResult(vec4f(safeRgb, safeTrans), hitDistKm);
}

@compute @workgroup_size(8, 8, 1)
fn cs_trace_clouds(@builtin(global_invocation_id) gid: vec3u) {
  let cloudW = u32(u.cloudDims.x);
  let cloudH = u32(u.cloudDims.y);
  let fullFrame = u.sched.z != 0u;

  var coord: vec2u;
  if (fullFrame) {
    if (gid.x >= cloudW || gid.y >= cloudH) {
      return;
    }
    coord = gid.xy;
  } else {
    if (gid.x >= u.counts.y || gid.y >= u.counts.z) {
      return;
    }
    coord = min(gid.xy * 4u + blockBayerOffset(gid.xy, u.counts.x), vec2u(cloudW - 1u, cloudH - 1u));
  }

  let uv = (vec2f(coord) + 0.5) * u.prevAndInvDims.zw;
  let rd = rayDirForUv(uv);
  let camAltKm = u.camPosTan.y;
  let interval = cloudShellInterval(camAltKm, rd.y);
  let tStart = interval.x;
  let tEnd = interval.y;
  let span = tEnd - tStart;

  if (span <= 0.001 || u.weather.x <= 0.0001) {
    textureStore(traceOut, vec2i(coord), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(distOut, vec2i(coord), vec4f(max(tStart, 10.0), 0.0, 0.0, 0.0));
    return;
  }

  let occupied = cloudOccupiedInterval(rd, interval);
  let res = marchCloudRay(coord, rd, interval, occupied);
  textureStore(traceOut, vec2i(coord), res.color);
  textureStore(distOut, vec2i(coord), vec4f(res.hitDistKm, 0.0, 0.0, 0.0));
}

// Compacted indirect trace for out-of-frustum / border-entry pixels so clouds drifting into
// the viewport enter crisp at full half-res instead of carrying blurry 4x4 spatial-fill stripes.
@compute @workgroup_size(64, 1, 1)
fn cs_trace_disocc(@builtin(global_invocation_id) gid: vec3u) {
  let count = min(disoccCountBuf[0], ${MAX_DISOCC_PIXELS}u);
  if (gid.x >= count) {
    return;
  }
  let packed = disoccCoordsBuf[gid.x];
  let coord = vec2u(packed & 0xffffu, packed >> 16u);
  let uv = (vec2f(coord) + 0.5) * u.prevAndInvDims.zw;
  let rd = rayDirForUv(uv);
  let interval = cloudShellInterval(u.camPosTan.y, rd.y);
  let span = interval.y - interval.x;
  if (span <= 0.001 || u.weather.x <= 0.0001) {
    textureStore(traceOut, vec2i(coord), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(distOut, vec2i(coord), vec4f(max(interval.x, 10.0), 0.0, 0.0, 0.0));
    return;
  }
  let occ = cloudOccupiedInterval(rd, interval);
  let res = marchCloudRay(coord, rd, interval, occ);
  textureStore(traceOut, vec2i(coord), res.color);
  textureStore(distOut, vec2i(coord), vec4f(res.hitDistKm, 0.0, 0.0, 0.0));
}
`

const DISOCC_ARGS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> disoccCount: array<u32>;
@group(0) @binding(1) var<storage, read_write> indirectArgs: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_disocc_args() {
  let count = min(disoccCount[0], ${MAX_DISOCC_PIXELS}u);
  indirectArgs[0] = (count + 63u) / 64u;
  indirectArgs[1] = 1u;
  indirectArgs[2] = 1u;
}
`

const REPROJECT_CLOUDS_WGSL = /* wgsl */ `
${RUNTIME_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u: CloudUniforms;
@group(0) @binding(1) var traceTex: texture_2d<f32>;
@group(0) @binding(2) var distTex: texture_2d<f32>;
@group(0) @binding(3) var historyIn: texture_2d<f32>;
@group(0) @binding(4) var linearSamp: sampler;
@group(0) @binding(5) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var distHistoryIn: texture_2d<f32>;
@group(0) @binding(7) var distHistoryOut: texture_storage_2d<r32float, write>;
@group(0) @binding(8) var<storage, read_write> disoccCount: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> disoccCoords: array<u32>;

fn sanitizeCloud(c: vec4f) -> vec4f {
  // Guard NaN/Inf without teleporting small negative cubic overshoots (e.g. -0.01 transmittance) to 1.0.
  let okRgb = (c.rgb >= vec3f(-F16_MAX_VAL)) & (c.rgb <= vec3f(F16_MAX_VAL));
  let rgb = clamp(select(vec3f(0.0), c.rgb, okRgb), vec3f(0.0), vec3f(F16_MAX_VAL));
  let okA = c.a >= -F16_MAX_VAL && c.a <= F16_MAX_VAL;
  let a = clamp(select(1.0, c.a, okA), 0.0, 1.0);
  return vec4f(rgb, a);
}

// Unit-sum 5-tap Catmull-Rom history lookup: folds the omitted 4 corner weights into the center
// tap so total weight is identically 1.0 with |H(w)| <= 1.0 (zero recursive wave amplification
// and zero bilinear cross-clamp peak clipping).
fn sampleHistoryCatmullRom(uv: vec2f, prevDims: vec2f, halfTexel: vec2f, maxTexUv: vec2f) -> vec4f {
  let samplePos = uv * prevDims;
  let texPos1 = floor(samplePos - 0.5) + 0.5;
  let f = samplePos - texPos1;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2f(1e-5));
  let invMax = u.prevScaleInvMax.zw;
  let uv0 = clamp((texPos1 - 1.0) * invMax, halfTexel, maxTexUv);
  let uv3 = clamp((texPos1 + 2.0) * invMax, halfTexel, maxTexUv);
  let uv12 = clamp((texPos1 + offset12) * invMax, halfTexel, maxTexUv);
  let s0 = textureSampleLevel(historyIn, linearSamp, vec2f(uv12.x, uv0.y), 0.0);
  let s1 = textureSampleLevel(historyIn, linearSamp, vec2f(uv0.x, uv12.y), 0.0);
  let s2 = textureSampleLevel(historyIn, linearSamp, vec2f(uv12.x, uv12.y), 0.0);
  let s3 = textureSampleLevel(historyIn, linearSamp, vec2f(uv3.x, uv12.y), 0.0);
  let s4 = textureSampleLevel(historyIn, linearSamp, vec2f(uv12.x, uv3.y), 0.0);
  let wCorner = (w0.x + w3.x) * (w0.y + w3.y);
  let res = s0 * (w12.x * w0.y) + s1 * (w0.x * w12.y) + s2 * (w12.x * w12.y + wCorner) + s3 * (w3.x * w12.y) + s4 * (w12.x * w3.y);
  return sanitizeCloud(res);
}

fn bayerCoord(b: vec2i, frameIdx: u32, maxBlock: vec2i, maxCoord: vec2u) -> vec2i {
  let cb = vec2u(clamp(b, vec2i(0), maxBlock));
  return vec2i(min(cb * 4u + blockBayerOffset(cb, frameIdx), maxCoord));
}

@compute @workgroup_size(8, 8, 1)
fn cs_reproject_clouds(@builtin(global_invocation_id) gid: vec3u) {
  let cloudW = u32(u.cloudDims.x);
  let cloudH = u32(u.cloudDims.y);
  if (gid.x >= cloudW || gid.y >= cloudH) {
    return;
  }

  let coord = gid.xy;
  let fullFrame = u.sched.z != 0u;
  if (fullFrame) {
    let direct = sanitizeCloud(textureLoad(traceTex, vec2i(coord), 0));
    let directDist = max(textureLoad(distTex, vec2i(coord), 0).r, 0.5);
    textureStore(historyOut, vec2i(coord), direct);
    textureStore(distHistoryOut, vec2i(coord), vec4f(directDist, 0.0, 0.0, 0.0));
    return;
  }

  if (u.weather.x <= 0.0001) {
    textureStore(historyOut, vec2i(coord), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(distHistoryOut, vec2i(coord), vec4f(10.0, 0.0, 0.0, 0.0));
    return;
  }

  let frameIdx = u.counts.x;
  let maxCoord = vec2u(cloudW - 1u, cloudH - 1u);
  let block = coord >> vec2u(2u);
  let maxBlock = vec2i(i32(u.counts.y) - 1, i32(u.counts.z) - 1);
  let ownTraced = min(block * 4u + blockBayerOffset(block, frameIdx), maxCoord);
  let isTraced = all(coord == ownTraced);

  // Smooth C0-continuous 2x2 bilinear lattice over neighboring blocks' traced samples
  // for out-of-frustum spatial fill and first-frame distance fallback.
  let gPos = (vec2f(coord) - vec2f(1.5)) * 0.25;
  let b0 = vec2i(floor(gPos));
  let bf = clamp(gPos - vec2f(b0), vec2f(0.0), vec2f(1.0));
  let c00 = bayerCoord(b0, frameIdx, maxBlock, maxCoord);
  let c10 = bayerCoord(b0 + vec2i(1, 0), frameIdx, maxBlock, maxCoord);
  let c01 = bayerCoord(b0 + vec2i(0, 1), frameIdx, maxBlock, maxCoord);
  let c11 = bayerCoord(b0 + vec2i(1, 1), frameIdx, maxBlock, maxCoord);

  // Reproject current pixel's cloud-shell point (camera + rigid wind drift) into previous frame via prevViewProj.
  let historyValid = u.sched.w != 0u;
  var hasPrev = false;
  var histVal = vec4f(0.0, 0.0, 0.0, 1.0);
  var outDist = 10.0;

  if (historyValid) {
    let uv = (vec2f(coord) + 0.5) * u.prevAndInvDims.zw;
    let rd = rayDirForUv(uv);
    let prevDims = u.prevAndInvDims.xy;
    let maxPrevCoord = max(vec2i(prevDims) - vec2i(1), vec2i(0));
    var hitDistKm: f32;
    if (isTraced) {
      hitDistKm = max(textureLoad(distTex, vec2i(coord), 0).r, 0.5);
    } else {
      let hintCoord = clamp(vec2i(uv * prevDims), vec2i(0), maxPrevCoord);
      let dHist = textureLoad(distHistoryIn, hintCoord, 0).r;
      if (dHist > 0.5) {
        hitDistKm = dHist;
      } else {
        let d00 = max(textureLoad(distTex, c00, 0).r, 0.5);
        let d10 = max(textureLoad(distTex, c10, 0).r, 0.5);
        let d01 = max(textureLoad(distTex, c01, 0).r, 0.5);
        let d11 = max(textureLoad(distTex, c11, 0).r, 0.5);
        hitDistKm = mix(mix(d00, d10, bf.x), mix(d01, d11, bf.x), bf.y);
      }
    }
    outDist = hitDistKm;
    var relFromPrevKm = u.camDeltaScaleX.xyz + rd * hitDistKm;
    var prevClip = u.prevViewProj * vec4f(relFromPrevKm, 1.0);
    if (prevClip.w > 1e-4) {
      var prevNdc = prevClip.xy / prevClip.w;
      var prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if (prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0) {
        if (!isTraced) {
          let prevDistCoord = clamp(vec2i(prevUv * prevDims), vec2i(0), maxPrevCoord);
          let advDist = textureLoad(distHistoryIn, prevDistCoord, 0).r;
          if (advDist > 0.5) {
            outDist = advDist;
            // One fixed-point distance refinement when moving cloud edges cross depth steps.
            if (abs(advDist - hitDistKm) > 0.5) {
              relFromPrevKm = u.camDeltaScaleX.xyz + rd * advDist;
              prevClip = u.prevViewProj * vec4f(relFromPrevKm, 1.0);
              if (prevClip.w > 1e-4) {
                prevNdc = prevClip.xy / prevClip.w;
                prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
              }
            }
          }
        }
        if (prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0) {
          let prevScale = u.prevScaleInvMax.xy;
          let halfTexel = u.prevScaleInvMax.zw * 0.5;
          let maxTexUv = max(prevScale - halfTexel, halfTexel);
          histVal = sampleHistoryCatmullRom(prevUv, prevDims, halfTexel, maxTexUv);
          hasPrev = true;
        }
      }
    }
  } else if (isTraced) {
    outDist = max(textureLoad(distTex, vec2i(coord), 0).r, 0.5);
  } else {
    let d00 = max(textureLoad(distTex, c00, 0).r, 0.5);
    let d10 = max(textureLoad(distTex, c10, 0).r, 0.5);
    let d01 = max(textureLoad(distTex, c01, 0).r, 0.5);
    let d11 = max(textureLoad(distTex, c11, 0).r, 0.5);
    outDist = mix(mix(d00, d10, bf.x), mix(d01, d11, bf.x), bf.y);
  }

  var outVal: vec4f;
  if (isTraced) {
    let fresh = sanitizeCloud(textureLoad(traceTex, vec2i(coord), 0));
    if (hasPrev) {
      // Rate-independent base refresh: averages ~3-4 jitter phases at 60 fps while converging
      // fast on slow frames without letting high-contrast golden-hour rim jitter shut off blending (#1096).
      let diffA = abs(fresh.a - histVal.a);
      let peakRgb = max(max(fresh.r, max(fresh.g, fresh.b)), max(histVal.r, max(histVal.g, histVal.b)));
      let diffRgb = max(abs(fresh.r - histVal.r), max(abs(fresh.g - histVal.g), abs(fresh.b - histVal.b))) / (1.0 + peakRgb);
      let diff = max(diffA, diffRgb * 0.45);
      let steady = u.counts.w != 0u;
      let baseW = clamp(u.camDeltaScaleX.w, select(0.35, 0.06, steady), 0.96);
      let freshW = select(mix(baseW, 0.96, smoothstep(0.14, 0.42, diff)), baseW, steady);
      outVal = mix(histVal, fresh, freshW);
    } else {
      outVal = fresh;
    }
  } else if (hasPrev) {
    // Keep converged per-texel reprojected history untouched (no 4x4 block-quantized clamp).
    outVal = histVal;
  } else {
    // Queue out-of-frustum / border-entry pixels for exact indirect raymarching; keep smooth C0
    // bilinear fill as fallback if a large camera cut exceeds MAX_DISOCC_PIXELS.
    let slot = atomicAdd(&disoccCount[0], 1u);
    if (slot < ${MAX_DISOCC_PIXELS}u) {
      disoccCoords[slot] = (coord.y << 16u) | coord.x;
    }
    let s00 = sanitizeCloud(textureLoad(traceTex, c00, 0));
    let s10 = sanitizeCloud(textureLoad(traceTex, c10, 0));
    let s01 = sanitizeCloud(textureLoad(traceTex, c01, 0));
    let s11 = sanitizeCloud(textureLoad(traceTex, c11, 0));
    outVal = mix(mix(s00, s10, bf.x), mix(s01, s11, bf.x), bf.y);
  }

  textureStore(historyOut, vec2i(coord), sanitizeCloud(outVal));
  textureStore(distHistoryOut, vec2i(coord), vec4f(max(outDist, 0.5), 0.0, 0.0, 0.0));
}
`

const COMPOSITE_SKY_UNIFORM_BYTES = 80

const COMPOSITE_SKY_WGSL = /* wgsl */ `
${VOLUMETRIC_CLOUDS_WGSL}

struct CloudSkyCompositeUniforms {
  // xy: active viewport size, z: hasFarDepth (0/1), w: hasPanes (0/1)
  viewportFlags: vec4f,
  // xyz: cameraForward, w: camAltKm
  camFwdAlt: vec4f,
  // xyz: cameraRight, w: aspect
  camRightAspect: vec4f,
  // xyz: cameraUp, w: tanHalfFovY
  camUpTan: vec4f,
  // x: cloudMinAltKm, y..w: pad
  fadeInfo: vec4f,
}

@group(0) @binding(0) var volCloudsTex: texture_2d<f32>;
@group(0) @binding(1) var volCloudsSampler: sampler;
@group(0) @binding(2) var<uniform> volCloudsParams: VolumetricCloudsParams;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;
@group(0) @binding(5) var panesTex: texture_2d<f32>;
@group(0) @binding(6) var<uniform> skyComp: CloudSkyCompositeUniforms;

@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let dDims = vec2i(textureDimensions(sceneDepth));
  let px = clamp(vec2i(pos.xy), vec2i(0), max(dDims - vec2i(1), vec2i(0)));
  if (textureLoad(sceneDepth, px, 0) > 0.0) {
    discard;
  }
  if (skyComp.viewportFlags.w > 0.5) {
    let pDims = vec2i(textureDimensions(panesTex));
    let ppx = clamp(px, vec2i(0), max(pDims - vec2i(1), vec2i(0)));
    if (textureLoad(panesTex, ppx, 0).a > 0.0) {
      discard;
    }
  }

  let uv = pos.xy / max(skyComp.viewportFlags.xy, vec2f(1.0));
  var cloud = sampleVolumetricClouds(uv);
  if (skyComp.camFwdAlt.w < skyComp.fadeInfo.x) {
    let ndcX = uv.x * 2.0 - 1.0;
    let ndcY = 1.0 - uv.y * 2.0;
    let rd = normalize(
      skyComp.camFwdAlt.xyz
      + skyComp.camRightAspect.xyz * (ndcX * skyComp.camUpTan.w * skyComp.camRightAspect.w)
      + skyComp.camUpTan.xyz * (ndcY * skyComp.camUpTan.w)
    );
    let elevFade = smoothstep(0.004, 0.065, rd.y);
    cloud = vec4f(cloud.rgb * elevFade, mix(1.0, cloud.a, elevFade));
  }
  let trans = clamp(cloud.a, 0.0, 1.0);
  let scatter = max(cloud.rgb, vec3f(0.0));
  if (trans >= 0.9998 && max(scatter.r, max(scatter.g, scatter.b)) <= 1e-5) {
    discard;
  }
  // Linear HDR blend: dst = dst * trans + scatter.
  return vec4f(scatter, trans);
}
`

/**
 * Creates a standalone, zero-GC WebGPU volumetric 3D cloud engine sized up to `maxSize`.
 * Precomputes the tileable 3D shape, 3D detail, and 2D weather noise LUTs once on the GPU.
 */
export async function createVolumetricClouds(
  device: GPUDevice,
  maxSize: readonly [number, number] = [1920, 1080],
): Promise<VolumetricClouds> {
  const maxW = Math.max(2, Math.floor(maxSize[0]))
  const maxH = Math.max(2, Math.floor(maxSize[1]))
  const maxCloudW = ceilDiv(maxW, 2)
  const maxCloudH = ceilDiv(maxH, 2)
  const reportedMax: readonly [number, number] = [maxW, maxH]
  const reportedMaxCloud: readonly [number, number] = [maxCloudW, maxCloudH]

  // Compile init + runtime compute shaders and sky composite shader in parallel.
  const [genShapeMod, genDetailMod, genWeatherMod, traceMod, disoccArgsMod, reprojectMod, compSkyMod, macroMod, cloudShadowMod] = await Promise.all([
    shader(device, 'vol-clouds-gen-shape', GEN_SHAPE_WGSL),
    shader(device, 'vol-clouds-gen-detail', GEN_DETAIL_WGSL),
    shader(device, 'vol-clouds-gen-weather', GEN_WEATHER_WGSL),
    shader(device, 'vol-clouds-trace', TRACE_CLOUDS_WGSL),
    shader(device, 'vol-clouds-disocc-args', DISOCC_ARGS_WGSL),
    shader(device, 'vol-clouds-reproject', REPROJECT_CLOUDS_WGSL),
    shader(device, 'vol-clouds-composite-sky', COMPOSITE_SKY_WGSL),
    shader(device, 'vol-clouds-occupancy', MACRO_WGSL),
    shader(device, 'vol-clouds-shadow', CLOUD_SHADOW_WGSL),
  ])

  // Explicit bind group layouts (zero layout:'auto' surprises).
  const genShapeBgl = device.createBindGroupLayout({
    label: 'vol-clouds-gen-shape-bgl',
    entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } }],
  })
  const genDetailBgl = device.createBindGroupLayout({
    label: 'vol-clouds-gen-detail-bgl',
    entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } }],
  })
  const genWeatherBgl = device.createBindGroupLayout({
    label: 'vol-clouds-gen-weather-bgl',
    entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } }],
  })
  const traceBgl = device.createBindGroupLayout({
    label: 'vol-clouds-trace-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })
  const disoccArgsBgl = device.createBindGroupLayout({
    label: 'vol-clouds-disocc-args-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const reprojectBgl = device.createBindGroupLayout({
    label: 'vol-clouds-reproject-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const tracePl = device.createPipelineLayout({ bindGroupLayouts: [traceBgl] })
  const [genShapePipe, genDetailPipe, genWeatherPipe, tracePipe, disoccTracePipe, disoccArgsPipe, reprojectPipe] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'vol-clouds-gen-shape',
      layout: device.createPipelineLayout({ bindGroupLayouts: [genShapeBgl] }),
      compute: { module: genShapeMod, entryPoint: 'cs_gen_shape' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-gen-detail',
      layout: device.createPipelineLayout({ bindGroupLayouts: [genDetailBgl] }),
      compute: { module: genDetailMod, entryPoint: 'cs_gen_detail' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-gen-weather',
      layout: device.createPipelineLayout({ bindGroupLayouts: [genWeatherBgl] }),
      compute: { module: genWeatherMod, entryPoint: 'cs_gen_weather' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-trace',
      layout: tracePl,
      compute: { module: traceMod, entryPoint: 'cs_trace_clouds' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-trace-disocc',
      layout: tracePl,
      compute: { module: traceMod, entryPoint: 'cs_trace_disocc' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-disocc-args',
      layout: device.createPipelineLayout({ bindGroupLayouts: [disoccArgsBgl] }),
      compute: { module: disoccArgsMod, entryPoint: 'cs_disocc_args' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'vol-clouds-reproject',
      layout: device.createPipelineLayout({ bindGroupLayouts: [reprojectBgl] }),
      compute: { module: reprojectMod, entryPoint: 'cs_reproject_clouds' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
  ])

  // Persistent precomputed LUT textures (generated ONCE at init).
  const shapeNoiseTexture = device.createTexture({
    label: 'vol-clouds-shape-3d',
    dimension: '3d',
    size: [CLOUD_LUT_DIMS.shapeSize, CLOUD_LUT_DIMS.shapeSize, CLOUD_LUT_DIMS.shapeSize],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const detailNoiseTexture = device.createTexture({
    label: 'vol-clouds-detail-3d',
    dimension: '3d',
    size: [CLOUD_LUT_DIMS.detailSize, CLOUD_LUT_DIMS.detailSize, CLOUD_LUT_DIMS.detailSize],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const weatherTexture = device.createTexture({
    label: 'vol-clouds-weather-2d',
    dimension: '2d',
    size: [CLOUD_LUT_DIMS.weatherSize, CLOUD_LUT_DIMS.weatherSize, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })

  const shapeView = shapeNoiseTexture.createView({ dimension: '3d' })
  const detailView = detailNoiseTexture.createView({ dimension: '3d' })
  const weatherView = weatherTexture.createView()

  // Populate the 3 tileable noise volumes ONCE on the GPU right now.
  {
    const initEnc = device.createCommandEncoder({ label: 'vol-clouds-init-luts' })

    const shapeBg = device.createBindGroup({
      layout: genShapeBgl,
      entries: [{ binding: 0, resource: shapeView }],
    })
    const pShape = initEnc.beginComputePass({ label: 'vol-clouds-gen-shape' })
    pShape.setPipeline(genShapePipe)
    pShape.setBindGroup(0, shapeBg)
    pShape.dispatchWorkgroups(
      ceilDiv(CLOUD_LUT_DIMS.shapeSize, 4),
      ceilDiv(CLOUD_LUT_DIMS.shapeSize, 4),
      ceilDiv(CLOUD_LUT_DIMS.shapeSize, 4),
    )
    pShape.end()

    const detailBg = device.createBindGroup({
      layout: genDetailBgl,
      entries: [{ binding: 0, resource: detailView }],
    })
    const pDetail = initEnc.beginComputePass({ label: 'vol-clouds-gen-detail' })
    pDetail.setPipeline(genDetailPipe)
    pDetail.setBindGroup(0, detailBg)
    pDetail.dispatchWorkgroups(
      ceilDiv(CLOUD_LUT_DIMS.detailSize, 4),
      ceilDiv(CLOUD_LUT_DIMS.detailSize, 4),
      ceilDiv(CLOUD_LUT_DIMS.detailSize, 4),
    )
    pDetail.end()

    const weatherBg = device.createBindGroup({
      layout: genWeatherBgl,
      entries: [{ binding: 0, resource: weatherView }],
    })
    const pWeather = initEnc.beginComputePass({ label: 'vol-clouds-gen-weather' })
    pWeather.setPipeline(genWeatherPipe)
    pWeather.setBindGroup(0, weatherBg)
    pWeather.dispatchWorkgroups(
      ceilDiv(CLOUD_LUT_DIMS.weatherSize, 8),
      ceilDiv(CLOUD_LUT_DIMS.weatherSize, 8),
    )
    pWeather.end()

    device.queue.submit([initEnc.finish()])
  }

  // Persistent quarter-res trace, hit-distance, and ping-pong temporal history textures (0 reallocs).
  const traceTex = device.createTexture({
    label: 'vol-clouds-trace',
    size: [maxCloudW, maxCloudH, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const distTex = device.createTexture({
    label: 'vol-clouds-dist',
    size: [maxCloudW, maxCloudH, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const historyTextures: readonly [GPUTexture, GPUTexture] = [
    device.createTexture({
      label: 'vol-clouds-history-0',
      size: [maxCloudW, maxCloudH, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    }),
    device.createTexture({
      label: 'vol-clouds-history-1',
      size: [maxCloudW, maxCloudH, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    }),
  ]

  const distHistoryTextures: readonly [GPUTexture, GPUTexture] = [
    device.createTexture({
      label: 'vol-clouds-dist-history-0',
      size: [maxCloudW, maxCloudH, 1],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    }),
    device.createTexture({
      label: 'vol-clouds-dist-history-1',
      size: [maxCloudW, maxCloudH, 1],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    }),
  ]

  const traceView = traceTex.createView()
  const distView = distTex.createView()
  const historyViews: readonly [GPUTextureView, GPUTextureView] = [
    historyTextures[0].createView(),
    historyTextures[1].createView(),
  ]
  const distHistoryViews: readonly [GPUTextureView, GPUTextureView] = [
    distHistoryTextures[0].createView(),
    distHistoryTextures[1].createView(),
  ]

  const cloudShadowTex = device.createTexture({
    label: 'vol-clouds-shadow-map',
    size: [CLOUD_SHADOW_DIM, CLOUD_SHADOW_DIM, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const cloudShadowView = cloudShadowTex.createView()
  const cloudShadowParams = new Float32Array(new ArrayBuffer(8 * 4))
  let cloudShadowActive = false
  let cloudShadowResetSent = false

  const repeatSampler = device.createSampler({
    label: 'vol-clouds-repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
  })
  const clampSampler = device.createSampler({
    label: 'vol-clouds-clamp',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const uniformBuffer = device.createBuffer({
    label: 'vol-clouds-uniforms',
    size: CLOUD_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const compositeUniforms = device.createBuffer({
    label: 'vol-clouds-composite-u',
    size: COMPOSITE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  // Pre-allocated zero-GC CPU staging buffers.
  const uniformBacking = new ArrayBuffer(CLOUD_UNIFORM_BYTES)
  const uf = new Float32Array(uniformBacking)
  const uu = new Uint32Array(uniformBacking)
  const compositeBacking = new ArrayBuffer(COMPOSITE_UNIFORM_BYTES)
  const cf = new Float32Array(compositeBacking)
  const sunTransScratch: [number, number, number] = [1, 1, 1]

  const macroBuffer = device.createBuffer({
    size: MACRO_DIM * MACRO_DIM * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const disoccCountBuf = device.createBuffer({
    label: 'vol-clouds-disocc-count',
    size: 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const disoccCoordsBuf = device.createBuffer({
    label: 'vol-clouds-disocc-coords',
    size: MAX_DISOCC_PIXELS * 4,
    usage: GPUBufferUsage.STORAGE,
  })
  const disoccIndirectBuf = device.createBuffer({
    label: 'vol-clouds-disocc-indirect',
    size: 12,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
  })
  const disoccArgsBindGroup = device.createBindGroup({
    label: 'vol-clouds-disocc-args-bg',
    layout: disoccArgsBgl,
    entries: [
      { binding: 0, resource: { buffer: disoccCountBuf } },
      { binding: 1, resource: { buffer: disoccIndirectBuf } },
    ],
  })
  const macroBgl = device.createBindGroupLayout({
    label: 'vol-clouds-occupancy-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const macroPipe = await createComputePipelineAsync(device, {
    label: 'vol-clouds-occupancy',
    layout: device.createPipelineLayout({ label: 'vol-clouds-occupancy-pl', bindGroupLayouts: [macroBgl] }),
    compute: { module: macroMod, entryPoint: 'cs_cloud_occupancy' },
  }, { warmPhase: 'first5m', minTier: 'med' })
  const cloudShadowBgl = device.createBindGroupLayout({
    label: 'vol-clouds-shadow-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const cloudShadowPipe = await createComputePipelineAsync(device, {
    label: 'vol-clouds-shadow',
    layout: device.createPipelineLayout({ bindGroupLayouts: [cloudShadowBgl] }),
    compute: { module: cloudShadowMod, entryPoint: 'cs_cloud_shadow' },
  }, { warmPhase: 'first5m', minTier: 'med' })
  const cloudShadowBindGroup = device.createBindGroup({
    label: 'vol-clouds-shadow-bg',
    layout: cloudShadowBgl,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: weatherView },
      { binding: 2, resource: repeatSampler },
      { binding: 3, resource: cloudShadowView },
    ],
  })

  const macroBind = device.createBindGroup({
    layout: macroBgl,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } }, { binding: 1, resource: weatherView },
      { binding: 2, resource: { buffer: macroBuffer } },
    ],
  })
  const traceBindGroup = device.createBindGroup({
    label: 'vol-clouds-trace-bg',
    layout: traceBgl,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: shapeView },
      { binding: 2, resource: detailView },
      { binding: 3, resource: weatherView },
      { binding: 4, resource: repeatSampler },
      { binding: 5, resource: traceView },
      { binding: 6, resource: distView },
      { binding: 7, resource: { buffer: macroBuffer } },
      { binding: 8, resource: { buffer: disoccCountBuf } },
      { binding: 9, resource: { buffer: disoccCoordsBuf } },
    ],
  })
  const disoccTraceBindGroups: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'vol-clouds-disocc-trace-bg-0',
      layout: traceBgl,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: shapeView },
        { binding: 2, resource: detailView },
        { binding: 3, resource: weatherView },
        { binding: 4, resource: repeatSampler },
        { binding: 5, resource: historyViews[0] },
        { binding: 6, resource: distHistoryViews[0] },
        { binding: 7, resource: { buffer: macroBuffer } },
        { binding: 8, resource: { buffer: disoccCountBuf } },
        { binding: 9, resource: { buffer: disoccCoordsBuf } },
      ],
    }),
    device.createBindGroup({
      label: 'vol-clouds-disocc-trace-bg-1',
      layout: traceBgl,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: shapeView },
        { binding: 2, resource: detailView },
        { binding: 3, resource: weatherView },
        { binding: 4, resource: repeatSampler },
        { binding: 5, resource: historyViews[1] },
        { binding: 6, resource: distHistoryViews[1] },
        { binding: 7, resource: { buffer: macroBuffer } },
        { binding: 8, resource: { buffer: disoccCountBuf } },
        { binding: 9, resource: { buffer: disoccCoordsBuf } },
      ],
    }),
  ]

  // Ping-pong reprojection bind groups: index 0 reads history[1] -> writes history[0]; index 1 reverses.
  const reprojectBindGroups: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'vol-clouds-reproject-bg-0',
      layout: reprojectBgl,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: traceView },
        { binding: 2, resource: distView },
        { binding: 3, resource: historyViews[1] },
        { binding: 4, resource: clampSampler },
        { binding: 5, resource: historyViews[0] },
        { binding: 6, resource: distHistoryViews[1] },
        { binding: 7, resource: distHistoryViews[0] },
        { binding: 8, resource: { buffer: disoccCountBuf } },
        { binding: 9, resource: { buffer: disoccCoordsBuf } },
      ],
    }),
    device.createBindGroup({
      label: 'vol-clouds-reproject-bg-1',
      layout: reprojectBgl,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: traceView },
        { binding: 2, resource: distView },
        { binding: 3, resource: historyViews[0] },
        { binding: 4, resource: clampSampler },
        { binding: 5, resource: historyViews[1] },
        { binding: 6, resource: distHistoryViews[0] },
        { binding: 7, resource: distHistoryViews[1] },
        { binding: 8, resource: { buffer: disoccCountBuf } },
        { binding: 9, resource: { buffer: disoccCoordsBuf } },
      ],
    }),
  ]

  // Estimated persistent GPU VRAM footprint (bytes).
  const vramBytes = macroBuffer.size +
    disoccCountBuf.size + disoccCoordsBuf.size + disoccIndirectBuf.size +
    CLOUD_LUT_DIMS.shapeSize ** 3 * 4 +
    CLOUD_LUT_DIMS.detailSize ** 3 * 4 +
    CLOUD_LUT_DIMS.weatherSize ** 2 * 4 +
    maxCloudW * maxCloudH * (8 + 4 + 8 + 8 + 4 + 4) +
    CLOUD_UNIFORM_BYTES +
    COMPOSITE_UNIFORM_BYTES

  // Mutable zero-GC temporal state.
  const prevCamPosKm: [number, number, number] = [0, 0.05, 0]
  const prevRight: [number, number, number] = [1, 0, 0]
  const prevUp: [number, number, number] = [0, 1, 0]
  const prevForward: [number, number, number] = [0, 0, -1]
  let prevTanHalf = Math.tan(Math.PI / 6)
  let prevAspect = 16 / 9
  let prevTime = 0
  let prevCoverage = -1
  let prevDensityScale = -1
  let prevCloudType = -1
  let prevDetailErosion = -1
  let prevG1 = -1
  let prevG2 = 1
  const prevSunDir: [number, number, number] = [0, 1, 0]
  const prevSunCol: [number, number, number] = [-1, -1, -1]
  const prevAmbSky: [number, number, number] = [-1, -1, -1]
  const prevAmbGnd: [number, number, number] = [-1, -1, -1]
  const prevWind: [number, number, number] = [0, 0, 0]
  let steadyFrames = 0
  let prevCloudW = maxCloudW
  let prevCloudH = maxCloudH
  let lastRenderW = maxW
  let lastRenderH = maxH
  let lastCloudW = maxCloudW
  let lastCloudH = maxCloudH

  let ping = 0
  let lastOutIdx = 0
  let frames = 0
  let fullFrames = 0
  let amortizedFrames = 0
  let lastBayerIndex = 0
  let historyValid = false
  const reallocs = 0
  let destroyed = false

  // Reusable pass descriptors (avoid per-frame object churn when no timestampWrites).
  const tracePassDesc: GPUComputePassDescriptor = { label: 'vol-clouds-trace' }
  const reprojectPassDesc: GPUComputePassDescriptor = { label: 'vol-clouds-reproject' }

  // Lazy fullscreen sky composite resources (strictly sky pixels behind marched & far geometry).
  let lastCloudMinAltKm: number = DEFAULT_CLOUD_SHELL.cloudMinAltKm
  const compSkyBgl = device.createBindGroupLayout({
    label: 'vol-clouds-comp-sky-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  })
  const compSkyPl = device.createPipelineLayout({ label: 'vol-clouds-comp-sky-pl', bindGroupLayouts: [compSkyBgl] })
  const compSkyPipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  const compSkyPending = new Set<GPUTextureFormat>()
  let compSkyUniformBuf: GPUBuffer | null = null
  const compSkyStaging = new Float32Array(new ArrayBuffer(COMPOSITE_SKY_UNIFORM_BYTES))
  let dummyPanesTex: GPUTexture | null = null
  let dummyPanesView: GPUTextureView | null = null
  let compCachedDepth: GPUTextureView | null = null
  let compCachedPanes: GPUTextureView | null = null
  const compSkyBinds: [GPUBindGroup | null, GPUBindGroup | null] = [null, null]

  const ensureCompSkyResources = () => {
    if (!compSkyUniformBuf) {
      compSkyUniformBuf = device.createBuffer({
        label: 'vol-clouds-comp-sky-u',
        size: COMPOSITE_SKY_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
    }
    if (!dummyPanesTex) {
      dummyPanesTex = device.createTexture({
        label: 'vol-clouds-dummy-panes',
        size: [1, 1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture({ texture: dummyPanesTex }, new Uint16Array(4), { bytesPerRow: 8 }, [1, 1, 1])
      dummyPanesView = dummyPanesTex.createView()
    }
  }

  const getCompSkyPipeline = (format: GPUTextureFormat): GPURenderPipeline | null => {
    const pipe = compSkyPipelines.get(format)
    if (pipe) return pipe
    if (!compSkyPending.has(format)) {
      compSkyPending.add(format)
      void createRenderPipelineAsync(device, {
        label: `vol-clouds-comp-sky-${format}`,
        layout: compSkyPl,
        vertex: { module: compSkyMod, entryPoint: 'vs' },
        fragment: {
          module: compSkyMod,
          entryPoint: 'fs',
          targets: [{
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
        primitive: { topology: 'triangle-list' },
      }, { warmPhase: 'first5m', minTier: 'med' }).then(
        (built) => { if (!destroyed) compSkyPipelines.set(format, built) },
        (e) => { compSkyPending.delete(format); console.error(`vol-clouds-comp-sky-${format} failed`, e) },
      )
    }
    return null
  }

  const self: VolumetricClouds = {
    get texture() {
      return historyTextures[lastOutIdx]
    },
    get view() {
      return historyViews[lastOutIdx]
    },
    sampler: clampSampler,
    compositeUniforms,
    compositeParams: cf,
    shapeNoiseTexture,
    detailNoiseTexture,
    weatherTexture,
    cloudShadowTexture: cloudShadowTex,
    cloudShadowView,
    get cloudShadowActive() { return cloudShadowActive },
    cloudShadowParams,

    update(encoder: GPUCommandEncoder, params: VolumetricCloudsParams): GPUTextureView {
      if (destroyed) throw new Error('volumetric-clouds: update() called after destroy()')

      const renderW = clamp(Math.floor(params.renderSize[0]), 2, maxW)
      const renderH = clamp(Math.floor(params.renderSize[1]), 2, maxH)
      const cloudW = Math.min(maxCloudW, ceilDiv(renderW, 2))
      const cloudH = Math.min(maxCloudH, ceilDiv(renderH, 2))
      const aspect = Math.max(params.aspect ?? renderW / renderH, 1e-3)
      const tanHalf = Math.max(params.tanHalfFovY, 1e-4)

      const camPos = params.cameraPosKm ?? [0, 0.05, 0]
      const camX = camPos[0]
      const camAlt = Math.max(camPos[1], 0.0)
      const camZ = camPos[2]

      const fwd = unit3(params.cameraForward, [0, 0, -1])
      const right = unit3(params.cameraRight, [1, 0, 0])
      const up = unit3(params.cameraUp, [0, 1, 0])

      const sunDir = unit3(params.sunDir ?? [0.5088, 0.7632, 0.3976], [0, 1, 0])
      const sunBase = params.sunColor ?? [3.4, 3.25, 3.05]
      const applyTrans = params.applySunTransmittance ?? true
      if (applyTrans) {
        computeSunTransmittance(sunDir[1], sunTransScratch)
      } else {
        sunTransScratch[0] = 1
        sunTransScratch[1] = 1
        sunTransScratch[2] = 1
      }
      const effSunR = sunBase[0] * sunTransScratch[0]
      const effSunG = sunBase[1] * sunTransScratch[1]
      const effSunB = sunBase[2] * sunTransScratch[2]

      // Physical day / golden-hour / twilight / night sky-top and ground-bounce ambient terms.
      const dayT = clamp((sunDir[1] + 0.04) / 0.35, 0, 1)
      const duskT = clamp(1 - Math.abs(sunDir[1] - 0.05) / 0.22, 0, 1) * clamp((sunDir[1] + 0.08) / 0.10, 0, 1)
      let ambSkyR: number, ambSkyG: number, ambSkyB: number
      if (params.ambientSky) {
        ambSkyR = params.ambientSky[0]
        ambSkyG = params.ambientSky[1]
        ambSkyB = params.ambientSky[2]
      } else {
        ambSkyR = 0.015 + dayT * 0.26 + duskT * 0.14
        ambSkyG = 0.022 + dayT * 0.36 + duskT * 0.06
        ambSkyB = 0.045 + dayT * 0.56 - duskT * 0.08
      }
      const coverage = clamp(params.coverage ?? DEFAULT_CLOUD_SHELL.coverage, 0, 1)
      let ambGndR: number, ambGndG: number, ambGndB: number
      if (params.ambientGround) {
        ambGndR = params.ambientGround[0]
        ambGndG = params.ambientGround[1]
        ambGndB = params.ambientGround[2]
      } else {
        // Subtle warm urban sodium-amber light-pollution dome illuminating low cloud bellies strictly at night (#1568).
        const nightUrban = clamp((0.25 - dayT) / 0.25, 0, 1) * clamp(coverage * 1.4, 0, 1)
        ambGndR = 0.008 + dayT * 0.14 + duskT * 0.16 + nightUrban * 0.048
        ambGndG = 0.009 + dayT * 0.13 + duskT * 0.06 + nightUrban * 0.030
        ambGndB = 0.014 + dayT * 0.14 - duskT * 0.02 + nightUrban * 0.018
      }

      const planetRadiusKm = Math.max(params.planetRadiusKm ?? DEFAULT_CLOUD_SHELL.planetRadiusKm, 100)
      const cloudMinAltKm = Math.max(params.cloudMinAltKm ?? DEFAULT_CLOUD_SHELL.cloudMinAltKm, 0.05)
      lastCloudMinAltKm = cloudMinAltKm
      const cloudMaxAltKm = Math.max(params.cloudMaxAltKm ?? DEFAULT_CLOUD_SHELL.cloudMaxAltKm, cloudMinAltKm + 0.2)
      const maxRayDistKm = Math.max(params.maxRayDistKm ?? DEFAULT_CLOUD_SHELL.maxRayDistKm, 5)
      const densityScale = Math.max(params.densityScale ?? DEFAULT_CLOUD_SHELL.densityScale, 0)
      const cloudType = clamp(params.cloudType ?? DEFAULT_CLOUD_SHELL.cloudType, 0, 1)
      const detailErosion = clamp(params.detailErosion ?? DEFAULT_CLOUD_SHELL.detailErosion, 0, 0.65)
      const wind = params.windKmPerSec ?? [0.018, 0, 0.006]
      const time = params.time ?? 0
      const maxSteps = clamp(Math.floor(params.maxSteps ?? 48), 16, 96)
      const g1 = clamp(params.silverLiningG ?? DEFAULT_CLOUD_SHELL.silverLiningG, 0.0, 0.92)
      const g2 = clamp(params.backScatterG ?? DEFAULT_CLOUD_SHELL.backScatterG, -0.92, 0.0)
      const strength = clamp(params.strength ?? 1.0, 0, 1)

      const rawDt = historyValid ? time - prevTime : 0
      const camJumpKm = historyValid ? Math.hypot(camX - prevCamPosKm[0], camAlt - prevCamPosKm[1], camZ - prevCamPosKm[2]) : 0
      // Invalidate temporal history after multi-second stalls/tab-sleeps (> 0.5 s) or teleports (> 0.5 km),
      // where 16-frame 3D cloud parallax and wind travel exceed valid 2D reprojection bounds.
      const fullFrame = params.reset === true || !historyValid || Math.abs(rawDt) > 0.5 || camJumpKm > 0.5
      const useHistory = historyValid && !fullFrame
      const bayerIndex = frames & 15
      const bayer = BAYER_OFFSETS[bayerIndex]
      const blockW = ceilDiv(cloudW, 4)
      const blockH = ceilDiv(cloudH, 4)

      // Wrap XZ modulo 120 km (exact LCM of weather 30 km, shape 7.5 km, and detail 1.0 km) in float64
      // so float32 noise stays crisp with zero wrap seam anywhere on Earth.
      const wrapSpan = DEFAULT_CLOUD_SHELL.weatherTileKm * 4
      const wrappedX = ((camX % wrapSpan) + wrapSpan) % wrapSpan
      const wrappedZ = ((camZ % wrapSpan) + wrapSpan) % wrapSpan

      // Camera translation + exact rigid wind drift delta computed in float64 before writing to float32 uniform.
      // Density samples `pos + wind * time`, so a parcel at `pos` now was at `pos + wind * dt` last frame.
      const dtSec = useHistory ? rawDt : 0
      const deltaX = useHistory ? (camX - prevCamPosKm[0]) + wind[0] * dtSec : 0
      const deltaY = useHistory ? (camAlt - prevCamPosKm[1]) + wind[1] * dtSec : 0
      const deltaZ = useHistory ? (camZ - prevCamPosKm[2]) + wind[2] * dtSec : 0

      // Pack 352-byte uniform block (zero GC).
      // 0: cloudDims
      uf[0] = cloudW; uf[1] = cloudH; uf[2] = maxCloudW; uf[3] = maxCloudH
      // 1: prevAndInvDims
      uf[4] = prevCloudW; uf[5] = prevCloudH; uf[6] = 1 / cloudW; uf[7] = 1 / cloudH
      // 2: camPosTan
      uf[8] = wrappedX; uf[9] = camAlt; uf[10] = wrappedZ; uf[11] = tanHalf
      // 3: camRightAspect
      uf[12] = right[0]; uf[13] = right[1]; uf[14] = right[2]; uf[15] = aspect
      // 4: camUpTime
      uf[16] = up[0]; uf[17] = up[1]; uf[18] = up[2]; uf[19] = time
      // 5: camFwdMaxDist
      uf[20] = fwd[0]; uf[21] = fwd[1]; uf[22] = fwd[2]; uf[23] = maxRayDistKm
      // 6: shell
      uf[24] = planetRadiusKm; uf[25] = cloudMinAltKm; uf[26] = cloudMaxAltKm; uf[27] = 1 / (cloudMaxAltKm - cloudMinAltKm)
      // 7: sunDirInfo
      uf[28] = sunDir[0]; uf[29] = sunDir[1]; uf[30] = sunDir[2]; uf[31] = dayT
      // 8: sunColG1
      uf[32] = effSunR; uf[33] = effSunG; uf[34] = effSunB; uf[35] = g1
      // 9: ambSkyG2
      uf[36] = ambSkyR; uf[37] = ambSkyG; uf[38] = ambSkyB; uf[39] = g2
      // 10: ambGroundSteps
      uf[40] = ambGndR; uf[41] = ambGndG; uf[42] = ambGndB; uf[43] = maxSteps
      // 11: weather
      uf[44] = coverage; uf[45] = densityScale; uf[46] = cloudType; uf[47] = detailErosion
      // 12: windTime
      uf[48] = wind[0]; uf[49] = wind[1]; uf[50] = wind[2]; uf[51] = time
      // 13: scales
      uf[52] = 1 / DEFAULT_CLOUD_SHELL.weatherTileKm
      uf[53] = 1 / DEFAULT_CLOUD_SHELL.shapeTileKm
      uf[54] = 1 / DEFAULT_CLOUD_SHELL.detailTileKm
      uf[55] = detailErosion
      // 14: camDeltaScaleX (xyz = camDelta + wind * dt, w = rate-independent base fresh weight)
      // When camera, clock, lighting, and cloud weather are completely steady, let the 4x4 Bayer
      // golden-ratio sequence converge smoothly instead of bouncing 38-96% on each 16-frame visit (#2883).
      const camRotSteady =
        Math.abs(right[0] - prevRight[0]) + Math.abs(right[1] - prevRight[1]) + Math.abs(right[2] - prevRight[2])
        + Math.abs(up[0] - prevUp[0]) + Math.abs(up[1] - prevUp[1]) + Math.abs(up[2] - prevUp[2])
        + Math.abs(fwd[0] - prevForward[0]) + Math.abs(fwd[1] - prevForward[1]) + Math.abs(fwd[2] - prevForward[2])
        + Math.abs(tanHalf - prevTanHalf) + Math.abs(aspect - prevAspect) < 1e-6
      const sceneSteadyNow =
        useHistory && Math.abs(dtSec) < 1e-6 && camJumpKm < 1e-6 && camRotSteady
        && cloudW === prevCloudW && cloudH === prevCloudH
        && Math.abs(coverage - prevCoverage) < 1e-5
        && Math.abs(densityScale - prevDensityScale) < 1e-5
        && Math.abs(cloudType - prevCloudType) < 1e-5
        && Math.abs(detailErosion - prevDetailErosion) < 1e-5
        && Math.abs(g1 - prevG1) < 1e-5
        && Math.abs(g2 - prevG2) < 1e-5
        && Math.abs(sunDir[0] - prevSunDir[0]) + Math.abs(sunDir[1] - prevSunDir[1]) + Math.abs(sunDir[2] - prevSunDir[2]) < 1e-5
        && Math.abs(effSunR - prevSunCol[0]) + Math.abs(effSunG - prevSunCol[1]) + Math.abs(effSunB - prevSunCol[2]) < 1e-4
        && Math.abs(ambSkyR - prevAmbSky[0]) + Math.abs(ambSkyG - prevAmbSky[1]) + Math.abs(ambSkyB - prevAmbSky[2]) < 1e-4
        && Math.abs(ambGndR - prevAmbGnd[0]) + Math.abs(ambGndG - prevAmbGnd[1]) + Math.abs(ambGndB - prevAmbGnd[2]) < 1e-4
        && Math.abs(wind[0] - prevWind[0]) + Math.abs(wind[1] - prevWind[1]) + Math.abs(wind[2] - prevWind[2]) < 1e-6
      steadyFrames = sceneSteadyNow ? steadyFrames + 1 : 0
      // Require 2 full 4x4 Bayer cycles (32 frames) of identical camera/weather/sun before lowering
      // freshW so a coverage or lighting step still updates all 16 sub-pixels within one cycle.
      const sceneSteady = steadyFrames >= 32
      const baseFreshW = useHistory
        ? (sceneSteady ? 0.08 : clamp(1 - Math.exp(-(16 * Math.abs(dtSec)) / 0.5), 0.38, 0.85))
        : 1.0
      uf[56] = deltaX; uf[57] = deltaY; uf[58] = deltaZ; uf[59] = baseFreshW
      // 15: sched (vec4u)
      uu[60] = bayer[0]; uu[61] = bayer[1]; uu[62] = fullFrame ? 1 : 0; uu[63] = useHistory ? 1 : 0
      // 16: counts (vec4u: w = sceneSteady flag)
      uu[64] = frames >>> 0; uu[65] = blockW >>> 0; uu[66] = blockH >>> 0; uu[67] = sceneSteady ? 1 : 0
      // 17: prevScaleInvMax
      uf[68] = prevCloudW / maxCloudW; uf[69] = prevCloudH / maxCloudH; uf[70] = 1 / maxCloudW; uf[71] = 1 / maxCloudH
      // 18..21: prevViewProj (16 floats, offsets 72..87)
      if (useHistory) {
        writePrevViewProj(uf, 72, prevRight, prevUp, prevForward, prevTanHalf, prevAspect)
      } else {
        uf.fill(0, 72, 88)
      }
      device.queue.writeBuffer(uniformBuffer, 0, uniformBacking)

      // Sync composite uniform block for VOLUMETRIC_CLOUDS_WGSL consumers.
      cf[0] = cloudW / maxCloudW
      cf[1] = cloudH / maxCloudH
      cf[2] = 1 / maxCloudW
      cf[3] = 1 / maxCloudH
      cf[4] = coverage > 0.0001 ? 1 : 0
      cf[5] = strength
      cf[6] = cloudW
      cf[7] = cloudH
      cf[8] = cloudMinAltKm
      cf[9] = 0; cf[10] = 0; cf[11] = 0
      device.queue.writeBuffer(compositeUniforms, 0, compositeBacking)

      encoder.clearBuffer(macroBuffer)
      const macro = encoder.beginComputePass({ label: 'vol-clouds-occupancy' })
      macro.setPipeline(macroPipe)
      macro.setBindGroup(0, macroBind)
      macro.dispatchWorkgroups(Math.ceil(MACRO_DIM / 8), Math.ceil(MACRO_DIM / 8))
      macro.end()

      // Rolling volumetric cloud ground-shadow map (#1568): strictly off (1.0, 0 ms) on clear & Style C daylight (coverage <= 0.56) or at night.
      const wantCloudShadow = coverage > 0.56 && dayT > 0.08 && strength > 0.05
      cloudShadowActive = wantCloudShadow
      const patchScaleKm = 2.8
      const invPatchCells = 1 / (patchScaleKm * 10000)
      const sunYClamped = Math.max(sunDir[1], 0.22)
      const shadowStr = wantCloudShadow
        ? clamp(((coverage - 0.56) / 0.34) * 0.56 * clamp((dayT - 0.08) / 0.28, 0, 1) * strength, 0, 0.56)
        : 0
      const driftX = ((wind[0] * time) / patchScaleKm) % 256
      const driftZ = ((wind[2] * time) / patchScaleKm) % 256
      cloudShadowParams[0] = driftX < 0 ? driftX + 256 : driftX
      cloudShadowParams[1] = driftZ < 0 ? driftZ + 256 : driftZ
      cloudShadowParams[2] = shadowStr
      cloudShadowParams[3] = coverage
      cloudShadowParams[4] = invPatchCells
      cloudShadowParams[5] = sunDir[0] / sunYClamped
      cloudShadowParams[6] = sunDir[2] / sunYClamped
      cloudShadowParams[7] = cloudMinAltKm * 10000

      if (wantCloudShadow || !cloudShadowResetSent) {
        const sp = encoder.beginComputePass({ label: 'vol-clouds-shadow' })
        sp.setPipeline(cloudShadowPipe)
        sp.setBindGroup(0, cloudShadowBindGroup)
        sp.dispatchWorkgroups(CLOUD_SHADOW_DIM / 8, CLOUD_SHADOW_DIM / 8)
        sp.end()
        cloudShadowResetSent = !wantCloudShadow
      }

      const ts = params.timestampWrites

      // Pass 1: Volumetric cloud raymarch (full quarter-res on reset, 4x4 Bayer block dispatch otherwise).
      {
        const p = encoder.beginComputePass(
          ts?.trace ? { label: 'vol-clouds-trace', timestampWrites: ts.trace } : tracePassDesc,
        )
        p.setPipeline(tracePipe)
        p.setBindGroup(0, traceBindGroup)
        if (fullFrame) {
          p.dispatchWorkgroups(ceilDiv(cloudW, 8), ceilDiv(cloudH, 8))
        } else {
          p.dispatchWorkgroups(ceilDiv(blockW, 8), ceilDiv(blockH, 8))
        }
        p.end()
      }

      // Pass 2: Temporal reprojection & disocclusion compaction into ping-pong history output.
      const writeIdx = ping
      if (!fullFrame) {
        encoder.clearBuffer(disoccCountBuf, 0, 4)
      }
      {
        const p = encoder.beginComputePass(
          ts?.reproject ? { label: 'vol-clouds-reproject', timestampWrites: ts.reproject } : reprojectPassDesc,
        )
        p.setPipeline(reprojectPipe)
        p.setBindGroup(0, reprojectBindGroups[writeIdx])
        p.dispatchWorkgroups(ceilDiv(cloudW, 8), ceilDiv(cloudH, 8))
        if (!fullFrame) {
          p.setPipeline(disoccArgsPipe)
          p.setBindGroup(0, disoccArgsBindGroup)
          p.dispatchWorkgroups(1)
          p.setPipeline(disoccTracePipe)
          p.setBindGroup(0, disoccTraceBindGroups[writeIdx])
          p.dispatchWorkgroupsIndirect(disoccIndirectBuf, 0)
        }
        p.end()
      }

      // Update temporal state for next frame.
      prevCamPosKm[0] = camX; prevCamPosKm[1] = camAlt; prevCamPosKm[2] = camZ
      prevRight[0] = right[0]; prevRight[1] = right[1]; prevRight[2] = right[2]
      prevUp[0] = up[0]; prevUp[1] = up[1]; prevUp[2] = up[2]
      prevForward[0] = fwd[0]; prevForward[1] = fwd[1]; prevForward[2] = fwd[2]
      prevTanHalf = tanHalf
      prevAspect = aspect
      prevTime = time
      prevCoverage = coverage
      prevDensityScale = densityScale
      prevCloudType = cloudType
      prevDetailErosion = detailErosion
      prevG1 = g1
      prevG2 = g2
      prevSunDir[0] = sunDir[0]; prevSunDir[1] = sunDir[1]; prevSunDir[2] = sunDir[2]
      prevSunCol[0] = effSunR; prevSunCol[1] = effSunG; prevSunCol[2] = effSunB
      prevAmbSky[0] = ambSkyR; prevAmbSky[1] = ambSkyG; prevAmbSky[2] = ambSkyB
      prevAmbGnd[0] = ambGndR; prevAmbGnd[1] = ambGndG; prevAmbGnd[2] = ambGndB
      prevWind[0] = wind[0]; prevWind[1] = wind[1]; prevWind[2] = wind[2]
      prevCloudW = cloudW
      prevCloudH = cloudH
      lastRenderW = renderW
      lastRenderH = renderH
      lastCloudW = cloudW
      lastCloudH = cloudH
      lastOutIdx = writeIdx
      lastBayerIndex = bayerIndex
      ping = 1 - writeIdx
      historyValid = true
      frames++
      if (fullFrame) fullFrames++
      else amortizedFrames++

      return historyViews[writeIdx]
    },

    compositeSky(encoder: GPUCommandEncoder, params: VolumetricCloudsCompositeParams) {
      if (destroyed || frames === 0) return
      const vw = Math.max(1, Math.floor(params.viewportSize[0]))
      const vh = Math.max(1, Math.floor(params.viewportSize[1]))
      ensureCompSkyResources()

      const panesView = params.panes ?? dummyPanesView!
      if (compCachedDepth !== params.depth || compCachedPanes !== panesView) {
        compCachedDepth = params.depth
        compCachedPanes = panesView
        compSkyBinds[0] = null
        compSkyBinds[1] = null
      }
      let bg = compSkyBinds[lastOutIdx]
      if (!bg) {
        bg = device.createBindGroup({
          label: `vol-clouds-comp-sky-bg-${lastOutIdx}`,
          layout: compSkyBgl,
          entries: [
            { binding: 0, resource: historyViews[lastOutIdx] },
            { binding: 1, resource: clampSampler },
            { binding: 2, resource: { buffer: compositeUniforms } },
            { binding: 3, resource: params.depth },
            { binding: 5, resource: panesView },
            { binding: 6, resource: { buffer: compSkyUniformBuf! } },
          ],
        })
        compSkyBinds[lastOutIdx] = bg
      }

      const fwd = unit3(params.cameraForward, [0, 0, -1])
      const right = unit3(params.cameraRight, [1, 0, 0])
      const up = unit3(params.cameraUp, [0, 1, 0])
      const aspect = Math.max(params.aspect ?? vw / vh, 1e-3)
      const tanHalf = Math.max(params.tanHalfFovY, 1e-4)

      compSkyStaging[0] = vw
      compSkyStaging[1] = vh
      compSkyStaging[2] = 0
      compSkyStaging[3] = params.panes ? 1 : 0
      compSkyStaging[4] = fwd[0]; compSkyStaging[5] = fwd[1]; compSkyStaging[6] = fwd[2]
      compSkyStaging[7] = Math.max(params.camAltKm ?? 0.05, 0)
      compSkyStaging[8] = right[0]; compSkyStaging[9] = right[1]; compSkyStaging[10] = right[2]
      compSkyStaging[11] = aspect
      compSkyStaging[12] = up[0]; compSkyStaging[13] = up[1]; compSkyStaging[14] = up[2]
      compSkyStaging[15] = tanHalf
      compSkyStaging[16] = lastCloudMinAltKm
      compSkyStaging[17] = 0; compSkyStaging[18] = 0; compSkyStaging[19] = 0
      device.queue.writeBuffer(compSkyUniformBuf!, 0, compSkyStaging)

      const pipe = getCompSkyPipeline(params.format)
      if (!pipe) return
      const pass = encoder.beginRenderPass({
        label: 'vol-clouds-composite-sky',
        colorAttachments: [{ view: params.target, loadOp: 'load', storeOp: 'store' }],
        ...(params.timestampWrites ? { timestampWrites: params.timestampWrites } : {}),
      })
      pass.setViewport(0, 0, vw, vh, 0, 1)
      pass.setScissorRect(0, 0, vw, vh)
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.draw(3)
      pass.end()
    },

    reset() {
      historyValid = false
    },

    stats(): VolumetricCloudsStats {
      return {
        maxSize: reportedMax,
        maxCloudSize: reportedMaxCloud,
        renderSize: [lastRenderW, lastRenderH],
        cloudSize: [lastCloudW, lastCloudH],
        reallocs,
        frames,
        fullFrames,
        amortizedFrames,
        bayerIndex: lastBayerIndex,
        historyValid,
        vramBytes,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      shapeNoiseTexture.destroy()
      detailNoiseTexture.destroy()
      weatherTexture.destroy()
      cloudShadowTex.destroy()
      traceTex.destroy()
      distTex.destroy()
      historyTextures[0].destroy()
      historyTextures[1].destroy()
      distHistoryTextures[0].destroy()
      distHistoryTextures[1].destroy()
      macroBuffer.destroy()
      disoccCountBuf.destroy()
      disoccCoordsBuf.destroy()
      disoccIndirectBuf.destroy()
      uniformBuffer.destroy()
      compositeUniforms.destroy()
      compSkyUniformBuf?.destroy()
      dummyPanesTex?.destroy()
    },
  }

  return self
}

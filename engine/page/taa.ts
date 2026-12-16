// Standalone WebGPU Image Upscaling Engine: Custom FSR 2/3 + Unreal TSR Temporal Super-Resolution,
// AMD FSR 1 EASU (12-tap Edge-Adaptive Spatial Upsampling), and Perceptual Noise-Aware FSR RCAS (#165, #578).
//
// Designed for zero-GC dynamic-resolution rendering (0.30x-1.0x active sub-rect inside persistent
// allocated color/depth/velocity textures) reconstructing crisp native-resolution linear HDR output
// ready for glow.ts.
//
// Pipeline:
//   - Temporal Super-Resolution mode (`mode: 'tsr'`, default):
//     1. `cs_resolve` (@workgroup_size(8, 8)):
//        - Unjittered dynamic overlays (`velocity == (2, 2)`: cars, wheels, people, signs, grass, water)
//          reconstructed with 12-tap edge-adaptive directional Lanczos2 (AMD FSR 1 EASU in Karis HDR space)
//          with strict 4-tap anti-ringing clamp — razor-sharp edges, zero jitter vibration, zero halos.
//        - 3x3 closest-depth velocity dilation + depth envelope `[minLinZ3, maxLinZ3]` in render-res space.
//        - Deringed Lanczos2 sub-pixel accumulation kernel + rounded (3x3 + 5-tap cross) proximity-weighted
//          YCoCg variance clipping in reversible Karis luminance space.
//        - Anti-ringing 5-tap Catmull-Rom bicubic history resampling (clamped to local 5-tap bounds).
//        - Optional 16-bit log-depth + luma-stability metadata history (`rgba8unorm`, disabled on phones for
//          zero extra VRAM) for instant depth-disocclusion rejection and thin-feature anti-shimmer lock.
//        - Crisp FSR 1 EASU fallback on frame 0, camera cuts, off-screen edges, and hard disocclusions.
//     2. `cs_sharpen` (@workgroup_size(8, 8), skipped when sharpness <= 0):
//        - Perceptual-space (`sqrt(karisFwd)`) AMD FSR RCAS with per-channel lobe limiting, speckle noise
//          attenuation, and 5-tap anti-ringing bounds (zero dark halos around HDR emissives).
//   - Spatial-only mode (`mode: 'easu'`):
//     1. `cs_easu` (@workgroup_size(8, 8)): Pure 12-tap AMD FSR 1 EASU in Karis HDR space (zero history).
//     2. `cs_sharpen` (optional perceptual RCAS).
import { shader } from '../probe/gpu.ts'
import { VIS_SURF_TAG_WGSL } from './march-trace.ts'
import {
  DT_BLEND_WGSL,
  frameRatio,
  usesNativeDemod,
  type NativeDemodParams,
  type UpscaleMode,
  type UpscalePreset,
  type UpscalePresetSpec,
} from './taa-config.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'
import { fittedAllocationSize } from './target-fit.ts'
export {
  blendTau,
  clampFrameDt,
  DT_BLEND_WGSL,
  dtBlendAlpha,
  dtSampleCap,
  frameRatio,
  HALTON_COUNT,
  halton64Jitter,
  halton64JitterNdc,
  haltonJitter,
  haltonJitterNdc,
  jitterPhaseCount,
  MAX_HALTON_COUNT,
  TEMPORAL_DT_MAX,
  TEMPORAL_DT_MIN,
  TEMPORAL_REF_HZ,
  UPSCALE_MODES,
  UPSCALE_PRESETS,
  upscaleJitter,
  upscaleJitterNdc,
  usesNativeDemod,
  type NativeDemodParams,
  type UpscaleMode,
  type UpscalePreset,
  type UpscalePresetSpec,
} from './taa-config.ts'

/** Format of the continuous `[0, 1]` translucent/VFX TAA reactive mask (`r8unorm`, max-blended). */
export const REACTIVE_FORMAT: GPUTextureFormat = 'r8unorm'

export interface TaaOptions {
  /** Allocate `rgba8unorm` 16-bit depth + luma-stability history textures (default `true`; disable on phones to save VRAM). */
  depthHistory?: boolean
  /**
   * Resolve through the prepared path (#704, default `true`): a render-size pass packs what each render texel offers
   * (colour, depth, face, plane tag, reactive, albedo) once, and the output-size pass reads only that. `false` keeps the
   * legacy single pass (`?tsr=legacy`), which reads every raw buffer for every output pixel. Unjittered 1:1
   * demodulation (`usesNativeDemod`) takes the legacy pass; jittered TSR Native uses the prepared path (#1129).
   */
  prepared?: boolean
}

export interface TaaInput {
  /** Linear HDR current frame color (may occupy the top-left `renderSize` sub-rect of `allocSize`). */
  color: GPUTextureView
  /** Current frame depth (reversed-Z `depth32float`, 1 = near, 0 = sky/infinity; same active sub-rect as `color`). */
  depth: GPUTextureView
  /** Screen-space UV motion vectors (`rg16float`, `prevUV - curUV`; same active sub-rect as `color`). */
  velocity: GPUTextureView
  /** Active rendered pixels `[width, height]` inside `color` / `depth` / `velocity`. */
  renderSize: readonly [number, number]
  /** Allocated dimensions `[width, height]` of `color` / `depth` / `velocity` (for zero-realloc `uvScale`). */
  allocSize: readonly [number, number]
  /** Native target output resolution `[width, height]` (e.g. canvas size). */
  outputSize: readonly [number, number]
  /** Current frame's pixel jitter `[jx, jy]` in render-resolution pixels (`[-0.5, 0.5]`). */
  jitter: readonly [number, number]
  /** Optional primary visibility buffer 0 (`march.vis0View`) for voxel plane/face-ID disocclusion & 90° corner anti-leak. */
  vis0?: GPUTextureView | null
  /** Optional primary visibility buffer 1 (`march.vis1View`) matching `vis0`. */
  vis1?: GPUTextureView | null
  /** Optional `surfaceAux` (`march.surfaceAuxView`: linear demodulation albedo rgb, property reactive weight a). */
  surfaceAux?: GPUTextureView | null
  /** Optional continuous `[0, 1]` translucent/VFX reactive mask (`r8unorm`, active `renderSize` inside `allocSize`). */
  reactive?: GPUTextureView | null
  /** Disable albedo/lighting demodulation (e.g. when additive 3D froxel fog is composited over the frame). */
  disableDemod?: boolean
  /** Hard history reset on teleport, camera cut, or realm switch. */
  reset?: boolean
  /** Seconds since the last rendered frame (not scaled by slow motion); a 60 Hz frame when left out. History settles in the same time at any frame rate. */
  dt?: number
  /** Optional perceptual FSR RCAS sharpening strength in `[0, 1]` (default `0.30`; `0` skips sharpening). */
  sharpness?: number
  /** Upscaling pipeline mode: `'tsr'` (temporal FSR/TSR + EASU, default) or `'easu'` (spatial FSR 1 EASU only). */
  mode?: 'tsr' | 'easu'
  /** This frame's resolve path, over the pass's own (`TaaOptions.prepared`): a measurement switch (`engine.off`, #957). */
  prepared?: boolean
}

export interface TaaStats {
  /** Number of internal history/output texture reallocations (always 0 across `renderSize` changes). */
  reallocs: number
  /** Total resolved frames since creation. */
  frames: number
  /** Total history resets (explicit or output-size change). */
  resets: number
  /** Whether temporal history is valid for the next frame. */
  historyValid: boolean
  /** Whether 16-bit depth + luma-stability metadata history is allocated. */
  depthHistory: boolean
  /** Active upscaling mode on the last resolved frame. */
  mode: 'tsr' | 'easu'
  /** Currently allocated persistent history/output capacity `[width, height]`. */
  capacity: readonly [number, number]
  /** Last resolved `outputSize` `[width, height]`. */
  outputSize: readonly [number, number]
  /** Last active `renderSize` `[width, height]`. */
  renderSize: readonly [number, number]
  /** Which resolve drew the last frame: `prepared` (render-size prepare + output-size accumulate), `legacy`, or `easu`. */
  path: 'prepared' | 'legacy' | 'easu'
}

export interface FrameInterpInput {
  /** Previous resolved linear HDR frame (`rgba16float`, frame `N - 1`). */
  prevColor: GPUTextureView
  /** Current resolved linear HDR frame (`rgba16float`, frame `N`). */
  currColor: GPUTextureView
  /** Current frame screen-space velocity (`rg16float`, `prevUV - curUV`; active `renderSize` inside `allocSize`). */
  velocity: GPUTextureView
  /** Current frame depth (reversed-Z `depth32float`, 1 = near, 0 = sky/infinity; active `renderSize` inside `allocSize`). */
  depth: GPUTextureView
  /** Optional previous frame depth (reversed-Z `depth32float`) for symmetric disocclusion detection. */
  prevDepth?: GPUTextureView | null
  /** Active rendered pixels `[width, height]` inside `velocity` / `depth`. */
  renderSize: readonly [number, number]
  /** Allocated dimensions `[width, height]` of `velocity` / `depth`. */
  allocSize: readonly [number, number]
  /** Output resolution `[width, height]` (matches `prevColor` / `currColor` active region). */
  outputSize: readonly [number, number]
  /** Interpolation fraction `alpha` in `[0, 1]` (`0` = `prevColor`, `0.5` = mid-frame, `1` = `currColor`; default `0.5`). */
  alpha?: number
  /** Bypass warping on camera cuts and output `currColor` directly. */
  reset?: boolean
}

export interface TaaPass {
  /** Resolves and upscales the current frame into a native-res linear HDR `GPUTextureView`. */
  resolve(encoder: GPUCommandEncoder, input: TaaInput, timing?: GPUComputePassTimestampWrites): GPUTextureView
  /**
   * Standalone optical-flow-free frame interpolation compute pass (#601):
   * forward/backward warping with foreground-priority velocity dilation and occlusion handling.
   * Lazily allocates its working textures only when first invoked (0 extra VRAM when unused).
   */
  interpolateFrame(encoder: GPUCommandEncoder, input: FrameInterpInput, timing?: GPUComputePassTimestampWrites): GPUTextureView
  /** Underlying `GPUTexture` of the most recently returned resolved output view. */
  readonly texture: GPUTexture
  /** Underlying `GPUTexture` of the most recently interpolated frame (null until `interpolateFrame` is called). */
  readonly interpTexture: GPUTexture | null
  /**
   * Lazily allocates (and grows as needed, zero-GC) a persistent `r8unorm` continuous VFX/translucent
   * reactive mask matching `allocSize` so puffs, billows, and froxel-fog write reactive weights into it.
   */
  reactiveTarget(allocSize: readonly [number, number]): GPUTextureView
  /** Marks whether the internal `reactiveTarget` contains fresh VFX/froxel reactive weights for this frame's `resolve()`. */
  setFrameReactive(active: boolean): void
  /** Marks temporal history invalid so the next `resolve()` starts fresh without blending stale history. */
  reset(): void
  /** Destroys screen-sized history/sharp/prep/reactive/interp textures (recreated on next resolve) for orientation re-fit or background trim (#1733). */
  releaseTargets(): void
  /** Returns allocation and frame statistics. */
  stats(): TaaStats
  /** Destroys all GPU resources owned by this upscaler instance. */
  destroy(): void
}

const DEFAULT_SHARPNESS = 0.34
const PARAMS_FLOATS = 28
const PARAMS_BYTES = PARAMS_FLOATS * 4
const RESOLVE_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-resolve' }
const EASU_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-easu' }
const SHARPEN_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-rcas' }
const PREPARE_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-prepare' }
const ACCUM_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-accumulate' }
// Functions, not constants: `GPUTextureUsage` exists only in a browser, and Node imports this module for its dt helpers.
const historyUsage = () =>
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.RENDER_ATTACHMENT |
  GPUTextureUsage.COPY_SRC
const metaUsage = () =>
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING

const COMMON_WGSL = /* wgsl */ `
struct TaaParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // xy: allocated input texture size, zw: 1 / allocSize
  allocInfo: vec4f,
  // xy: active outputSize, zw: 1 / outputSize
  outputInfo: vec4f,
  // xy: persistent history/output capacity, zw: 1 / capacity
  capInfo: vec4f,
  // xy: pixel jitter in render-res pixels, z: RCAS sharpness (0..1), w: reset flag (1 = reset, 0 = normal)
  jitterFlags: vec4f,
  // x: hasMeta (1 = depth/plane/luma history active, 0 = off), y: hasVis (vis0/vis1 bound), z: hasSurfAux (surfaceAux bound), w: demodMode (1 = native 1:1 irradiance demodulation active)
  metaFlags: vec4f,
  // x: frame ratio (dt * 60, clamped [0.25, 4]): every per-frame keep-factor below is raised to it;
  // y: hasReactive (1 = continuous VFX/translucent reactive mask bound, 0 = off); zw: pad
  timeInfo: vec4f,
}
${DT_BLEND_WGSL}

// Replace NaN/Inf/negative values so corrupt inputs can never poison history.
fn cleanRgb(c: vec3f) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(65000.0), nonNeg, nonNeg <= vec3f(65000.0));
}

// Luminance matching the Y channel of YCoCg so Karis tone-mapping stays strictly invertible inside YCoCg AABBs.
fn ycocgLuma(c: vec3f) -> f32 {
  return 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
}

// Reversible Karis / inverse-luminance HDR weighting: maps [0, inf) -> Y in [0, 1).
fn karisFwd(c: vec3f) -> vec3f {
  return c / (1.0 + ycocgLuma(c));
}

fn karisInv(c: vec3f) -> vec3f {
  let clamped = max(c, vec3f(0.0));
  let l = min(ycocgLuma(clamped), 0.9995);
  return clamped / max(1.0 - l, 0.0005);
}

fn rgbToYCoCg(c: vec3f) -> vec3f {
  let y  =  0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
  let co =  0.5  * c.r             - 0.5  * c.b;
  let cg = -0.25 * c.r + 0.5 * c.g - 0.25 * c.b;
  return vec3f(y, co, cg);
}

fn yCoCgToRgb(ycc: vec3f) -> vec3f {
  let tmp = ycc.x - ycc.z;
  return max(vec3f(tmp + ycc.y, ycc.x + ycc.z, tmp - ycc.y), vec3f(0.0));
}

// Matches engine/probe/gpu.ts NEAR = 1.0 (infinite reversed-Z depth32float: 1 = near, 0 = infinity/sky).
fn linearizeDepth(z: f32) -> f32 {
  if (z <= 1e-7) { return 100000.0; }
  return min(1.0 / z, 100000.0);
}

// 16-bit normalized log2 linear depth packed into two rgba8unorm channels (~0.02% precision across 0.5..131072).
fn depthToLogNorm(linZ: f32) -> f32 {
  return clamp((log2(max(linZ, 0.5)) + 1.0) / 18.0, 0.0, 1.0);
}

fn packDepthNorm16(norm: f32) -> vec2f {
  let v16 = floor(clamp(norm, 0.0, 1.0) * 65535.0 + 0.5);
  let hi = floor(v16 / 256.0);
  let lo = v16 - hi * 256.0;
  return vec2f(hi / 255.0, lo / 255.0);
}

fn unpackDepthNorm16(rg: vec2f) -> f32 {
  let hi = floor(clamp(rg.x, 0.0, 1.0) * 255.0 + 0.5);
  let lo = floor(clamp(rg.y, 0.0, 1.0) * 255.0 + 0.5);
  return (hi * 256.0 + lo) / 65535.0;
}

// Fast AMD FSR Lanczos2 polynomial approximation (exact zero crossings at r=1 and r=sqrt(clp), unit at r=0).
fn lanczos2Fast(d2: f32, lob: f32, clp: f32) -> f32 {
  let dc = min(d2, clp);
  let wB = 0.4 * dc - 1.0;
  let wA = lob * dc - 1.0;
  return (1.5625 * (wB * wB) - 0.5625) * (wA * wA);
}

// True when scene depth matches Pass 1 marched voxel depth (rejects rasterized foreground overlays).
fn isMarchedDepth(dScene: f32, dMarch: f32) -> bool {
  if (dMarch <= 1e-7) { return false; }
  return abs(dScene - dMarch) <= max(5e-7, dMarch * 1e-4);
}

${VIS_SURF_TAG_WGSL}

fn packLockReact(lockVal: f32, reactive: f32) -> f32 {
  let l4 = u32(floor(clamp(lockVal, 0.0, 1.0) * 15.0 + 0.5));
  let r4 = u32(floor(clamp(reactive, 0.0, 1.0) * 15.0 + 0.5));
  return f32((l4 << 4u) | r4) / 255.0;
}

fn unpackLock(packed: f32) -> f32 {
  let byte = u32(floor(clamp(packed, 0.0, 1.0) * 255.0 + 0.5));
  return f32(byte >> 4u) / 15.0;
}

fn unpackReactive(packed: f32) -> f32 {
  let byte = u32(floor(clamp(packed, 0.0, 1.0) * 255.0 + 0.5));
  return f32(byte & 15u) / 15.0;
}
`

// What the legacy resolve (`?tsr=legacy`) and the prepared accumulate share. Each module that includes it declares
// `loadKarisClamped`, `loadSurfTagClamped`, `historyIn`, `linSamp` and `metaOut` (WGSL resolves module scope in any order).
const RESOLVE_SHARED_WGSL = /* wgsl */ `
// Exact ray-to-AABB clip from history toward neighborhood mean mu.
// Returns (clippedYCoCg, clipFrac) where clipFrac = 0 means untouched and 1 means clipped all the way to mu.
struct ClipResult {
  col: vec3f,
  amount: f32,
}

fn clipTowardMu(boxMin: vec3f, boxMax: vec3f, mu: vec3f, hist: vec3f) -> ClipResult {
  let d = hist - mu;
  var t = 1.0;
  if (d.x > 1e-6) {
    t = min(t, (boxMax.x - mu.x) / d.x);
  } else if (d.x < -1e-6) {
    t = min(t, (boxMin.x - mu.x) / d.x);
  }
  if (d.y > 1e-6) {
    t = min(t, (boxMax.y - mu.y) / d.y);
  } else if (d.y < -1e-6) {
    t = min(t, (boxMin.y - mu.y) / d.y);
  }
  if (d.z > 1e-6) {
    t = min(t, (boxMax.z - mu.z) / d.z);
  } else if (d.z < -1e-6) {
    t = min(t, (boxMin.z - mu.z) / d.z);
  }
  let tc = clamp(t, 0.0, 1.0);
  return ClipResult(mu + d * tc, 1.0 - tc);
}

// AMD FidelityFX FSR 1.0 EASU (12-tap Edge-Adaptive Spatial Upsampling) in reversible Karis HDR space.
// Detects local edge direction & anisotropy across the 4 inner bilinear corners, rotates an anisotropic
// Lanczos2 kernel along the edge, and clamps strictly to the 4 inner taps [min4, max4] for zero ringing.
struct EasuGrad {
  dir: vec2f,
  len: f32,
}

fn easuAccumGrad(
  prev: EasuGrad,
  w: f32,
  lA: f32,
  lB: f32,
  lC: f32,
  lD: f32,
  lE: f32,
) -> EasuGrad {
  let dirX = lD - lB;
  let lenXMax = max(abs(lD - lC), abs(lC - lB));
  var lx = select(0.0, clamp(abs(dirX) / max(lenXMax, 1e-5), 0.0, 1.0), lenXMax > 1e-5);
  lx = lx * lx;

  let dirY = lE - lA;
  let lenYMax = max(abs(lE - lC), abs(lC - lA));
  var ly = select(0.0, clamp(abs(dirY) / max(lenYMax, 1e-5), 0.0, 1.0), lenYMax > 1e-5);
  ly = ly * ly;

  return EasuGrad(prev.dir + vec2f(dirX, dirY) * w, prev.len + (lx + ly) * w);
}

fn easuTapWeight(off: vec2f, dir: vec2f, aniso: vec2f, lob: f32, clp: f32) -> f32 {
  let v = vec2f(
    off.x * dir.x + off.y * dir.y,
   -off.x * dir.y + off.y * dir.x,
  ) * aniso;
  return lanczos2Fast(dot(v, v), lob, clp);
}

// Silhouette-guided AMD FidelityFX FSR 1.0 EASU (12-tap Edge-Adaptive Spatial Upsampling) in Karis HDR space.
// When visibility plane/face IDs (hasVis) are available, augments the local edge tensor with a 3x3 visSurfTag
// silhouette Sobel gradient and damps cross-plane outer taps so jagged building silhouettes smooth cleanly
// even on isoluminant facades, while keeping identical luma-only behavior when hasVis is false.
fn sampleEasuKaris(renderPos: vec2f, renderMaxI: vec2i, hasVis: bool) -> vec3f {
  let pp = renderPos - vec2f(0.5);
  let p0 = vec2i(floor(pp));
  let fp = pp - vec2f(p0);

  // Inner 4 bilinear taps bracketing renderPos.
  let f = loadKarisClamped(p0 + vec2i(0, 0), renderMaxI);
  let g = loadKarisClamped(p0 + vec2i(1, 0), renderMaxI);
  let j = loadKarisClamped(p0 + vec2i(0, 1), renderMaxI);
  let k = loadKarisClamped(p0 + vec2i(1, 1), renderMaxI);

  let lf = ycocgLuma(f); let lg = ycocgLuma(g);
  let lj = ycocgLuma(j); let lk = ycocgLuma(k);

  // Outer 8 tap luminances for local gradient tensor (scalar registers only).
  let lb = ycocgLuma(loadKarisClamped(p0 + vec2i( 0, -1), renderMaxI));
  let lc = ycocgLuma(loadKarisClamped(p0 + vec2i( 1, -1), renderMaxI));
  let le = ycocgLuma(loadKarisClamped(p0 + vec2i(-1,  0), renderMaxI));
  let lh = ycocgLuma(loadKarisClamped(p0 + vec2i( 2,  0), renderMaxI));
  let li = ycocgLuma(loadKarisClamped(p0 + vec2i(-1,  1), renderMaxI));
  let ll = ycocgLuma(loadKarisClamped(p0 + vec2i( 2,  1), renderMaxI));
  let ln = ycocgLuma(loadKarisClamped(p0 + vec2i( 0,  2), renderMaxI));
  let lo = ycocgLuma(loadKarisClamped(p0 + vec2i( 1,  2), renderMaxI));

  let omx = 1.0 - fp.x;
  let omy = 1.0 - fp.y;
  var grad = EasuGrad(vec2f(0.0), 0.0);
  grad = easuAccumGrad(grad, omx * omy, lb, le, lf, lg, lj);
  grad = easuAccumGrad(grad, fp.x * omy, lc, lf, lg, lh, lk);
  grad = easuAccumGrad(grad, omx * fp.y, lf, li, lj, lk, ln);
  grad = easuAccumGrad(grad, fp.x * fp.y, lg, lj, lk, ll, lo);

  var nearTag = 0u;
  var hasSilEdge = false;
  if (hasVis) {
    let nearI = p0 + vec2i(select(0, 1, fp.x >= 0.5), select(0, 1, fp.y >= 0.5));
    nearTag = loadSurfTagClamped(nearI, renderMaxI);
    // 3x3 Sobel on visSurfTag membership extracts the exact silhouette normal even across isoluminant walls.
    let sTL = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i(-1, -1), renderMaxI) == nearTag);
    let sTC = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i( 0, -1), renderMaxI) == nearTag);
    let sTR = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i( 1, -1), renderMaxI) == nearTag);
    let sML = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i(-1,  0), renderMaxI) == nearTag);
    let sMR = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i( 1,  0), renderMaxI) == nearTag);
    let sBL = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i(-1,  1), renderMaxI) == nearTag);
    let sBC = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i( 0,  1), renderMaxI) == nearTag);
    let sBR = select(0.0, 1.0, loadSurfTagClamped(nearI + vec2i( 1,  1), renderMaxI) == nearTag);

    let sameSum = sTL + sTC + sTR + sML + sMR + sBL + sBC + sBR;
    if (sameSum < 7.5) {
      hasSilEdge = true;
      let silGx = (sTR + 2.0 * sMR + sBR) - (sTL + 2.0 * sML + sBL);
      let silGy = (sBL + 2.0 * sBC + sBR) - (sTL + 2.0 * sTC + sTR);
      let silV = vec2f(silGx, silGy);
      let silLen = length(silV);
      if (silLen > 0.25) {
        let silDir = silV / silLen;
        let silStrength = clamp(silLen * 0.35, 0.0, 1.0);
        // Align gradient normal to the architectural silhouette and boost directional anisotropy along it.
        let lumaSign = select(1.0, -1.0, dot(grad.dir, silDir) < -1e-4);
        grad.dir = grad.dir * 0.45 + silDir * (lumaSign * 0.95 * silStrength);
        grad.len = max(grad.len, 1.85 * silStrength);
      }
    }
  }

  let dir2 = dot(grad.dir, grad.dir);
  let zro = dir2 < 1e-6;
  let dir = select(grad.dir * inverseSqrt(max(dir2, 1e-6)), vec2f(1.0, 0.0), zro);
  let edgeLen = select(clamp(grad.len * 0.5, 0.0, 1.0), 0.0, zro);
  let len2 = edgeLen * edgeLen;

  let stretch = dot(dir, dir) / max(abs(dir.x), abs(dir.y));
  let aniso = vec2f(1.0 + (stretch - 1.0) * len2, 1.0 - 0.5 * len2);
  let lob = 0.5 + (0.21 - 0.5) * len2;
  let clp = 1.0 / lob;

  let min4 = min(min(f, g), min(j, k));
  let max4 = max(max(f, g), max(j, k));

  var aC = vec3f(0.0);
  var aW = 0.0;

  var w = easuTapWeight(vec2f(0.0, 0.0) - fp, dir, aniso, lob, clp); aC += f * w; aW += w;
  w = easuTapWeight(vec2f(1.0, 0.0) - fp, dir, aniso, lob, clp); aC += g * w; aW += w;
  w = easuTapWeight(vec2f(0.0, 1.0) - fp, dir, aniso, lob, clp); aC += j * w; aW += w;
  w = easuTapWeight(vec2f(1.0, 1.0) - fp, dir, aniso, lob, clp); aC += k * w; aW += w;

  let silDamp = select(1.0, 0.30, hasSilEdge);
  let wB = easuTapWeight(vec2f( 0.0, -1.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 0, -1), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 0, -1), renderMaxI) * wB; aW += wB;
  let wC = easuTapWeight(vec2f( 1.0, -1.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 1, -1), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 1, -1), renderMaxI) * wC; aW += wC;
  let wE = easuTapWeight(vec2f(-1.0,  0.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i(-1,  0), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i(-1,  0), renderMaxI) * wE; aW += wE;
  let wH = easuTapWeight(vec2f( 2.0,  0.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 2,  0), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 2,  0), renderMaxI) * wH; aW += wH;
  let wI = easuTapWeight(vec2f(-1.0,  1.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i(-1,  1), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i(-1,  1), renderMaxI) * wI; aW += wI;
  let wL = easuTapWeight(vec2f( 2.0,  1.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 2,  1), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 2,  1), renderMaxI) * wL; aW += wL;
  let wN = easuTapWeight(vec2f( 0.0,  2.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 0,  2), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 0,  2), renderMaxI) * wN; aW += wN;
  let wO = easuTapWeight(vec2f( 1.0,  2.0) - fp, dir, aniso, lob, clp) * select(1.0, silDamp, hasSilEdge && loadSurfTagClamped(p0 + vec2i( 1,  2), renderMaxI) != nearTag);
  aC += loadKarisClamped(p0 + vec2i( 1,  2), renderMaxI) * wO; aW += wO;

  var outKaris = clamp(aC / max(aW, 1e-5), min4, max4);
  if (hasSilEdge) {
    let tang = vec2f(-dir.y, dir.x);
    let stepT = vec2i(round(tang));
    if (stepT.x != 0 || stepT.y != 0) {
      let nearI = p0 + vec2i(select(0, 1, fp.x >= 0.5), select(0, 1, fp.y >= 0.5));
      let tPlus = loadKarisClamped(nearI + stepT, renderMaxI);
      let tMinus = loadKarisClamped(nearI - stepT, renderMaxI);
      let tangAvg = 0.25 * tPlus + 0.50 * outKaris + 0.25 * tMinus;
      let tMin = min(outKaris, min(tPlus, tMinus));
      let tMax = max(outKaris, max(tPlus, tMinus));
      outKaris = clamp(mix(outKaris, tangAvg, 0.55 * len2), tMin, tMax);
    }
  }
  return outKaris;
}

// Anti-ringing 5-tap Catmull-Rom bicubic history fetch in Karis tone-mapped space.
// Clamps the bicubic result to the 5-tap bounds [min5, max5] so negative lobes never ring around HDR lights.
fn fetchHistoryBicubic(prevUV: vec2f, outSize: vec2f, invCap: vec2f) -> vec4f {
  let pos = prevUV * outSize;
  let texPos1 = floor(pos - 0.5) + 0.5;
  let f = pos - texPos1;

  // Exact Catmull-Rom identity when prevUV lands on a texel center (static camera / integer motion):
  // w0 = w2 = w3 = 0, w1 = 1 -> 1 textureLoad instead of 5 bicubic bilinear fetches (20 texels).
  if (abs(f.x) < 0.015 && abs(f.y) < 0.015) {
    let sp = clamp(vec2i(floor(texPos1)), vec2i(0), vec2i(outSize) - vec2i(1, 1));
    let s = textureLoad(historyIn, sp, 0);
    let conf = clamp(select(0.0, s.a, s.a >= 0.0 && s.a <= 1.0), 0.0, 1.0);
    return vec4f(karisFwd(cleanRgb(s.rgb)), conf);
  }

  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);

  let w12 = w1 + w2;
  let off12 = w2 / max(w12, vec2f(1e-5));

  let lo = vec2f(0.5);
  let hi = outSize - vec2f(0.5);
  let tc0 = clamp(texPos1 - 1.0, lo, hi) * invCap;
  let tc12 = clamp(texPos1 + off12, lo, hi) * invCap;
  let tc3 = clamp(texPos1 + 2.0, lo, hi) * invCap;

  let s0 = textureSampleLevel(historyIn, linSamp, vec2f(tc12.x, tc0.y), 0.0);
  let s1 = textureSampleLevel(historyIn, linSamp, vec2f(tc0.x, tc12.y), 0.0);
  let s2 = textureSampleLevel(historyIn, linSamp, vec2f(tc12.x, tc12.y), 0.0);
  let s3 = textureSampleLevel(historyIn, linSamp, vec2f(tc3.x, tc12.y), 0.0);
  let s4 = textureSampleLevel(historyIn, linSamp, vec2f(tc12.x, tc3.y), 0.0);

  let wt0 = w12.x * w0.y;
  let wt1 = w0.x * w12.y;
  let wt2 = w12.x * w12.y;
  let wt3 = w3.x * w12.y;
  let wt4 = w12.x * w3.y;
  let wtSum = max(wt0 + wt1 + wt2 + wt3 + wt4, 1e-4);

  let k0 = karisFwd(cleanRgb(s0.rgb));
  let k1 = karisFwd(cleanRgb(s1.rgb));
  let k2 = karisFwd(cleanRgb(s2.rgb));
  let k3 = karisFwd(cleanRgb(s3.rgb));
  let k4 = karisFwd(cleanRgb(s4.rgb));

  let min5 = min(k2, min(min(k0, k1), min(k3, k4)));
  let max5 = max(k2, max(max(k0, k1), max(k3, k4)));
  let rawBicubic = (k0 * wt0 + k1 * wt1 + k2 * wt2 + k3 * wt3 + k4 * wt4) / wtSum;
  // Soft anti-ringing: keep crisp Catmull-Rom detail on normal architectural/road edges while strictly
  // clamping high-contrast HDR edges (lights, neon, bright silhouettes) to [min5, max5] for zero halos.
  let span5 = max5 - min5;
  let hdrRingGuard = smoothstep(0.35, 0.72, max(span5.r, max(span5.g, span5.b)));
  let bicubic = mix(max(rawBicubic, vec3f(0.0)), clamp(rawBicubic, min5, max5), hdrRingGuard);

  // Confidence uses the central bilinear tap (no negative ringing on confidence).
  let conf = clamp(select(0.0, s2.a, s2.a >= 0.0 && s2.a <= 1.0), 0.0, 1.0);
  return vec4f(max(bicubic, vec3f(0.0)), conf);
}

fn storeMeta(px: vec2i, hasMeta: bool, depthNorm: f32, surfTag: u32, lockVal: f32, reactive: f32) {
  if (hasMeta) {
    let d16 = packDepthNorm16(depthNorm);
    textureStore(metaOut, px, vec4f(d16.x, d16.y, f32(surfTag) / 255.0, packLockReact(lockVal, reactive)));
  }
}
`

const RESOLVE_WGSL = /* wgsl */ `
${COMMON_WGSL}

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var velTex: texture_2d<f32>;
@group(0) @binding(3) var historyIn: texture_2d<f32>;
@group(0) @binding(4) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var linSamp: sampler;
@group(0) @binding(6) var<uniform> params: TaaParams;
@group(0) @binding(7) var metaIn: texture_2d<f32>;
@group(0) @binding(8) var metaOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(9) var vis0Tex: texture_2d<u32>;
@group(0) @binding(10) var vis1Tex: texture_2d<f32>;
@group(0) @binding(11) var surfaceAuxTex: texture_2d<f32>;
@group(0) @binding(12) var reactiveTex: texture_2d<f32>;

fn loadKarisClamped(coord: vec2i, maxI: vec2i) -> vec3f {
  return karisFwd(cleanRgb(textureLoad(colorTex, clamp(coord, vec2i(0), maxI), 0).rgb));
}

fn loadSurfTagClamped(coord: vec2i, maxI: vec2i) -> u32 {
  let q = clamp(coord, vec2i(0), maxI);
  let d = textureLoad(depthTex, q, 0);
  let marched = isMarchedDepth(d, textureLoad(vis1Tex, q, 0).w);
  return visSurfTag(textureLoad(vis0Tex, q, 0), marched);
}


${RESOLVE_SHARED_WGSL}

@compute @workgroup_size(8, 8)
fn cs_easu(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeF = params.outputInfo.xy;
  let outSizeI = vec2i(outSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) {
    return;
  }

  let curUV = (vec2f(px) + 0.5) * params.outputInfo.zw;
  let renderSizeF = params.renderInfo.xy;
  let renderMaxI = vec2i(renderSizeF) - vec2i(1, 1);
  let renderPos = curUV * renderSizeF;
  let hasVis = params.metaFlags.y > 0.5;
  let hasMeta = params.metaFlags.x > 0.5;

  let easuKaris = sampleEasuKaris(renderPos, renderMaxI, hasVis);
  textureStore(historyOut, px, vec4f(karisInv(easuKaris), 0.01));
  if (hasMeta) {
    let centerI = clamp(vec2i(floor(renderPos)), vec2i(0), renderMaxI);
    let dRaw = textureLoad(depthTex, centerI, 0);
    let tag = select(0u, loadSurfTagClamped(centerI, renderMaxI), hasVis);
    storeMeta(px, true, depthToLogNorm(linearizeDepth(dRaw)), tag, 0.0, 0.0);
  }
}

@compute @workgroup_size(8, 8)
fn cs_resolve(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeF = params.outputInfo.xy;
  let outSizeI = vec2i(outSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) {
    return;
  }

  let invOut = params.outputInfo.zw;
  let curUV = (vec2f(px) + 0.5) * invOut;
  let renderSizeF = params.renderInfo.xy;
  let invRender = params.renderInfo.zw;
  let renderMaxI = vec2i(renderSizeF) - vec2i(1, 1);
  let jitter = params.jitterFlags.xy;
  let resetFlag = params.jitterFlags.w;
  let hasMeta = params.metaFlags.x > 0.5;
  let hasVis = params.metaFlags.y > 0.5;
  let hasSurfAux = params.metaFlags.z > 0.5;
  let demodMode = params.metaFlags.w > 0.5;
  let hasReactive = params.timeInfo.y > 0.5;

  // Unjittered pixel coordinate in render-res space.
  let renderPos = curUV * renderSizeF;
  let unjitCenterI = clamp(vec2i(floor(renderPos)), vec2i(0), renderMaxI);
  let scaleRatio = outSizeF * invRender;

  // Untracked overlays / teleports / occlusions tagged with velocity == (2.0, 2.0) bypass temporal
  // blending and reconstruct via 12-tap FSR 1 EASU (or exact 1:1 demodulated passthrough under demodMode).
  let centerVel = textureLoad(velTex, unjitCenterI, 0).xy;
  if (centerVel.x > 1.5 && centerVel.y > 1.5) {
    let ovDepth = textureLoad(depthTex, unjitCenterI, 0);
    let ovDepthNorm = depthToLogNorm(linearizeDepth(ovDepth));
    let ovMarched = hasVis && isMarchedDepth(ovDepth, textureLoad(vis1Tex, unjitCenterI, 0).w);
    let ovTag = select(0u, visSurfTag(textureLoad(vis0Tex, unjitCenterI, 0), true), ovMarched);
    if (demodMode && ovMarched) {
      let cRaw = cleanRgb(textureLoad(colorTex, unjitCenterI, 0).rgb);
      let cAlb = clamp(textureLoad(surfaceAuxTex, unjitCenterI, 0).rgb, vec3f(0.25), vec3f(1.0));
      textureStore(historyOut, px, vec4f(cRaw / cAlb, 0.01));
    } else {
      let easuKaris = sampleEasuKaris(renderPos, renderMaxI, hasVis);
      textureStore(historyOut, px, vec4f(karisInv(easuKaris), 0.01));
    }
    storeMeta(px, hasMeta, ovDepthNorm, ovTag, 0.0, 1.0);
    return;
  }

  let centerI = clamp(vec2i(floor(renderPos - jitter)), vec2i(0), renderMaxI);
  let centerDepthRaw = textureLoad(depthTex, centerI, 0);
  var centerVis0 = vec4u(0u);
  var centerFace = 0u;
  var centerTag = 0u;
  var tagL = 0u;
  var tagR = 0u;
  var tagU = 0u;
  var tagD = 0u;
  var centerMarched = false;
  var surfReactive = 0.0;
  var centerVfxReact = 0.0;
  var maxNbrVfxReact = 0.0;
  if (hasVis) {
    let centerMarchD = textureLoad(vis1Tex, centerI, 0).w;
    centerMarched = isMarchedDepth(centerDepthRaw, centerMarchD);
    if (centerMarched) {
      centerVis0 = textureLoad(vis0Tex, centerI, 0);
      if (((centerVis0.w >> 23u) & 1u) != 0u) {
        centerFace = (centerVis0.w >> 20u) & 7u;
        centerTag = visSurfTag(centerVis0, true);
        if (hasMeta && centerTag != 0u) {
          let cL = clamp(centerI + vec2i(-1, 0), vec2i(0), renderMaxI);
          let cR = clamp(centerI + vec2i( 1, 0), vec2i(0), renderMaxI);
          let cU = clamp(centerI + vec2i( 0,-1), vec2i(0), renderMaxI);
          let cD = clamp(centerI + vec2i( 0, 1), vec2i(0), renderMaxI);
          tagL = visSurfTag(textureLoad(vis0Tex, cL, 0), isMarchedDepth(textureLoad(depthTex, cL, 0), textureLoad(vis1Tex, cL, 0).w));
          tagR = visSurfTag(textureLoad(vis0Tex, cR, 0), isMarchedDepth(textureLoad(depthTex, cR, 0), textureLoad(vis1Tex, cR, 0).w));
          tagU = visSurfTag(textureLoad(vis0Tex, cU, 0), isMarchedDepth(textureLoad(depthTex, cU, 0), textureLoad(vis1Tex, cU, 0).w));
          tagD = visSurfTag(textureLoad(vis0Tex, cD, 0), isMarchedDepth(textureLoad(depthTex, cD, 0), textureLoad(vis1Tex, cD, 0).w));
        }
      }
    }
  }
  if (hasSurfAux && centerMarched) {
    surfReactive = clamp(textureLoad(surfaceAuxTex, centerI, 0).a, 0.0, 0.90);
  }
  if (hasReactive) {
    centerVfxReact = clamp(textureLoad(reactiveTex, centerI, 0).r, 0.0, 1.0);
  }

  // Single 3x3 render-space pass:
  //   - Closest & farthest raw depth search (converted to linear Z only twice outside the loop).
  //   - 90-degree voxel face anti-leak weighting & albedo demodulation (native 1:1).
  //   - Strictly-positive output Gaussian accumulation + full 3x3 YCoCg moments/bounds.
  var closestDepth = -1.0;
  var farthestDepth = 2.0;
  var closestCoord = centerI;
  var centerDepth = centerDepthRaw;

  var sharpSum = vec3f(0.0);
  var sharpW = 0.0;
  var fallbackSum = vec3f(0.0);
  var fallbackW = 0.0;

  let upscaleT = smoothstep(1.02, 1.25, max(scaleRatio.x, scaleRatio.y));
  let kSharp = mix(-5.5, -4.2, upscaleT);

  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var boxMin = vec3f(1e6);
  var boxMax = vec3f(-1e6);
  var cM1 = vec3f(0.0);
  var cM2 = vec3f(0.0);
  var cMin = vec3f(1e6);
  var cMax = vec3f(-1e6);
  var albMin = vec3f(1.0);
  var albMax = vec3f(0.0);
  var statCount = 0.0;
  var crossCount = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tc = clamp(centerI + vec2i(dx, dy), vec2i(0), renderMaxI);

      let d = textureLoad(depthTex, tc, 0);
      if (hasReactive) {
        maxNbrVfxReact = max(maxNbrVfxReact, clamp(textureLoad(reactiveTex, tc, 0).r, 0.0, 1.0));
      }
      if (d > closestDepth) {
        closestDepth = d;
        closestCoord = tc;
      }
      farthestDepth = min(farthestDepth, d);

      var tapMarched = false;
      var tapFace = 0u;
      if (hasVis) {
        tapMarched = isMarchedDepth(d, textureLoad(vis1Tex, tc, 0).w);
        if (tapMarched) {
          let tv0 = textureLoad(vis0Tex, tc, 0);
          if (((tv0.w >> 23u) & 1u) != 0u) {
            tapFace = (tv0.w >> 20u) & 7u;
          }
        }
      }

      if (demodMode && tapMarched != centerMarched && (dx != 0 || dy != 0)) {
        continue;
      }

      let cRaw = cleanRgb(textureLoad(colorTex, tc, 0).rgb);
      var cWork = cRaw;
      if (hasSurfAux && tapMarched && (demodMode || centerMarched)) {
        let tapAlb = clamp(textureLoad(surfaceAuxTex, tc, 0).rgb, vec3f(0.25), vec3f(1.0));
        if (demodMode && centerMarched) {
          cWork = cRaw / tapAlb;
        } else if (!demodMode) {
          albMin = min(albMin, tapAlb);
          albMax = max(albMax, tapAlb);
        }
      }
      let cKaris = karisFwd(cWork);
      let cYcc = rgbToYCoCg(cKaris);

      statCount += 1.0;
      m1 += cYcc;
      m2 += cYcc * cYcc;
      boxMin = min(boxMin, cYcc);
      boxMax = max(boxMax, cYcc);
      if (abs(dx) + abs(dy) <= 1) {
        crossCount += 1.0;
        cM1 += cYcc;
        cM2 += cYcc * cYcc;
        cMin = min(cMin, cYcc);
        cMax = max(cMax, cYcc);
      }

      // Anti-leak 90-degree voxel face bilateral factor (prevents bright walls bleeding onto shaded corners).
      let faceWeight = select(1.0, 0.15, hasVis && centerFace != 0u && tapFace != 0u && tapFace != centerFace);

      // Exact distance from this render texel's jittered sample to the current output pixel center.
      let dRender = (vec2f(tc) + 0.5 + jitter) - renderPos;
      let dOut = dRender * scaleRatio;
      let dist2Out = dot(dOut, dOut);
      let dist2Render = dot(dRender, dRender);

      if (dist2Out < 3.2) {
        let ws = exp(kSharp * dist2Out) * faceWeight;
        sharpSum += cKaris * ws;
        sharpW += ws;
      }

      let wf = exp(-2.35 * dist2Render) * faceWeight;
      fallbackSum += cKaris * wf;
      fallbackW += wf;
    }
  }

  let fallbackKaris = fallbackSum / max(fallbackW, 1e-5);
  let sharpKaris = select(fallbackKaris, sharpSum / max(sharpW, 1e-5), sharpW > 1e-4);
  let curKaris = mix(fallbackKaris, sharpKaris, smoothstep(0.02, 0.18, sharpW));

  let minDepthNorm = depthToLogNorm(linearizeDepth(closestDepth));
  let maxDepthNorm = depthToLogNorm(linearizeDepth(farthestDepth));

  // Dilated velocity at closest foreground depth (prevUV - curUV).
  let velRaw = textureLoad(velTex, closestCoord, 0).xy;
  if (velRaw.x > 1.5 && velRaw.y > 1.5) {
    if (demodMode) {
      textureStore(historyOut, px, vec4f(karisInv(curKaris), 0.01));
    } else {
      let easuKaris = sampleEasuKaris(renderPos, renderMaxI, hasVis);
      textureStore(historyOut, px, vec4f(karisInv(easuKaris), 0.01));
    }
    storeMeta(px, hasMeta, minDepthNorm, centerTag, 0.0, 1.0);
    return;
  }
  let vel = select(vec2f(0.0), velRaw, abs(velRaw) < vec2f(10.0));
  let prevUV = curUV + vel;
  let velPx = length(vel * outSizeF);

  let offScreen = prevUV.x < 0.0 || prevUV.x > 1.0 || prevUV.y < 0.0 || prevUV.y > 1.0;

  // Max effective sample capacity scales with upscaling area to match adaptive Halton phase coverage.
  let upscaleArea = clamp(scaleRatio.x * scaleRatio.y, 1.0, 9.0);
  // Caps are tuned as frames at 60 Hz. Above 60 Hz the static cap grows to the same wall-clock window; below, it keeps
  // its 60 Hz count, because a still picture has nothing to ghost and fewer samples would only alias more at 30 fps.
  let fr = params.timeInfo.x;
  let cap60 = mix(10.0, 18.0, clamp((upscaleArea - 1.0) / 5.0, 0.0, 1.0));
  let maxSamples = max(cap60, dtCap(cap60, fr));

  if (resetFlag > 0.5 || offScreen) {
    let resetKaris = select(mix(fallbackKaris, sampleEasuKaris(renderPos - jitter, renderMaxI, hasVis), 0.5), curKaris, demodMode);
    let initConf = clamp(max(sharpW, 0.08) / maxSamples, 0.01, 1.0);
    textureStore(historyOut, px, vec4f(karisInv(resetKaris), initConf));
    storeMeta(px, hasMeta, minDepthNorm, centerTag, 0.0, 1.0);
    return;
  }

  let hist = fetchHistoryBicubic(prevUV, outSizeF, params.capInfo.zw);
  let histConf = hist.a;
  if (histConf <= 0.001) {
    let resetKaris = select(mix(fallbackKaris, sampleEasuKaris(renderPos - jitter, renderMaxI, hasVis), 0.5), curKaris, demodMode);
    let initConf = clamp(max(sharpW, 0.08) / maxSamples, 0.01, 1.0);
    textureStore(historyOut, px, vec4f(karisInv(resetKaris), initConf));
    storeMeta(px, hasMeta, minDepthNorm, centerTag, 0.0, 1.0);
    return;
  }

  // Depth + Voxel Plane/Face ID disocclusion & temporal luma-stability lock from metadata history.
  var disocc = 0.0;
  var prevLock = 0.0;
  var prevReactive = 0.0;
  if (hasMeta) {
    let outMaxI = outSizeI - vec2i(1, 1);
    let prevBase = vec2i(floor(prevUV * outSizeF - vec2f(0.5)));
    let m00 = textureLoad(metaIn, clamp(prevBase, vec2i(0), outMaxI), 0);
    let m10 = textureLoad(metaIn, clamp(prevBase + vec2i(1, 0), vec2i(0), outMaxI), 0);
    let m01 = textureLoad(metaIn, clamp(prevBase + vec2i(0, 1), vec2i(0), outMaxI), 0);
    let m11 = textureLoad(metaIn, clamp(prevBase + vec2i(1, 1), vec2i(0), outMaxI), 0);

    let p00 = unpackDepthNorm16(m00.xy);
    let p10 = unpackDepthNorm16(m10.xy);
    let p01 = unpackDepthNorm16(m01.xy);
    let p11 = unpackDepthNorm16(m11.xy);
    let prevMinNorm = min(min(p00, p10), min(p01, p11));
    let prevMaxNorm = max(max(p00, p10), max(p01, p11));

    // log2(1.25)/18 = 0.0179, log2(1.85)/18 = 0.0493.
    let logGap = max(minDepthNorm - prevMaxNorm, prevMinNorm - maxDepthNorm);
    disocc = smoothstep(0.0179, 0.0493, logGap);

    // Exact Voxel Plane/Face ID disocclusion & demodulation boundary rejection.
    if (hasVis) {
      let t00 = u32(floor(m00.z * 255.0 + 0.5));
      let t10 = u32(floor(m10.z * 255.0 + 0.5));
      let t01 = u32(floor(m01.z * 255.0 + 0.5));
      let t11 = u32(floor(m11.z * 255.0 + 0.5));
      if (centerTag != 0u && velPx > 0.25 && t00 != 0u && t10 != 0u && t01 != 0u && t11 != 0u) {
        let m00Hit = t00 == centerTag || t00 == tagL || t00 == tagR || t00 == tagU || t00 == tagD;
        let m10Hit = t10 == centerTag || t10 == tagL || t10 == tagR || t10 == tagU || t10 == tagD;
        let m01Hit = t01 == centerTag || t01 == tagL || t01 == tagR || t01 == tagU || t01 == tagD;
        let m11Hit = t11 == centerTag || t11 == tagL || t11 == tagR || t11 == tagU || t11 == tagD;
        if (!m00Hit && !m10Hit && !m01Hit && !m11Hit) {
          disocc = max(disocc, smoothstep(0.25, 0.85, velPx) * 0.88);
        }
      }
      if (demodMode && velPx > 0.1) {
        let crossBoundary = (!centerMarched && (t00 != 0u || t10 != 0u || t01 != 0u || t11 != 0u))
          || (centerMarched && (t00 == 0u || t10 == 0u || t01 == 0u || t11 == 0u));
        if (crossBoundary) {
          disocc = max(disocc, smoothstep(0.1, 0.5, velPx) * 0.85);
        }
      }
    }

    prevLock = 0.25 * (unpackLock(m00.w) + unpackLock(m10.w) + unpackLock(m01.w) + unpackLock(m11.w));
    prevReactive = max(max(unpackReactive(m00.w), unpackReactive(m10.w)), max(unpackReactive(m01.w), unpackReactive(m11.w)));
  } else {
    // Lightweight velocity-discontinuity fallback on phones when metaTex is disabled.
    let velDiffPx = length((vel - select(vec2f(0.0), centerVel, abs(centerVel) < vec2f(10.0))) * outSizeF);
    disocc = select(0.0, smoothstep(1.2, 4.0, velDiffPx) * 0.55, depthToLogNorm(linearizeDepth(centerDepth)) > minDepthNorm + 1e-4);
  }

  // Rounded (3x3 + 5-tap cross) YCoCg variance clipping:
  //   - Static: gamma ~ 1.28 (up to 1.48 when depth-stable & luma-locked for zero thin-line shimmer).
  //   - Moving: tightens to 0.78 (and tightens further where albedo texture variance is high under sub-native motion).
  //   - Depth/Plane disoccluded or property-reactive (water/lamps/mixed-glass): tightens fast for zero ghosts.
  let invStat = 1.0 / max(statCount, 1.0);
  let mu3 = m1 * invStat;
  let sig3 = sqrt(max(m2 * invStat - mu3 * mu3, vec3f(0.0)));
  let invCross = 1.0 / max(crossCount, 1.0);
  let mu5 = cM1 * invCross;
  let sig5 = sqrt(max(cM2 * invCross - mu5 * mu5, vec3f(0.0)));
  let mu = select(mu3, 0.5 * (mu3 + mu5), crossCount > 0.5);
  let sigma = select(sig3, 0.5 * (sig3 + sig5), crossCount > 0.5);
  let rBoxMin = select(boxMin, 0.5 * (boxMin + cMin), crossCount > 0.5);
  let rBoxMax = select(boxMax, 0.5 * (boxMax + cMax), crossCount > 0.5);

  let vfxReactive = max(centerVfxReact, 0.75 * maxNbrVfxReact);
  let effReactive = max(surfReactive, vfxReactive);
  let motionT = clamp(velPx * 0.16, 0.0, 1.0);
  let staticLock = prevLock * (1.0 - motionT) * (1.0 - disocc) * (1.0 - effReactive);
  var gamma = mix(1.28, 0.78, motionT);
  gamma = mix(gamma, 1.48, staticLock * 0.65);
  if (hasSurfAux && !demodMode && centerMarched) {
    let albDiff = max(albMax - albMin, vec3f(0.0));
    let albSpan = max(albDiff.r, max(albDiff.g, albDiff.b));
    gamma *= mix(1.0, 0.82, clamp(albSpan * 2.0, 0.0, 1.0) * motionT);
  }
  gamma = mix(gamma, 0.45, effReactive * 0.85);
  gamma = mix(gamma, 0.30, disocc);

  // Guard zero-span / collinear-chroma axes against rgba16float history quantization (~5e-4 ULP),
  // preventing clipTowardMu from collapsing t -> 0 on neutral concrete, roads, sky, and fog.
  let clipEps = vec3f(5e-4, 1.5e-3, 1.5e-3);
  let clipMin = min(max(rBoxMin, mu - gamma * sigma), mu) - clipEps;
  let clipMax = max(min(rBoxMax, mu + gamma * sigma), mu) + clipEps;

  let histYcc = rgbToYCoCg(hist.rgb);
  let clipped = clipTowardMu(clipMin, clipMax, mu, histYcc);
  let clippedKaris = yCoCgToRgb(clipped.col);

  // On strong depth/plane disocclusion, blend in crisp edge-adaptive EASU (when upscaling).
  var incomingKaris = curKaris;
  if (disocc > 0.40 && !demodMode && upscaleT > 0.05) {
    let easuFresh = sampleEasuKaris(renderPos - jitter, renderMaxI, hasVis);
    incomingKaris = mix(curKaris, easuFresh, smoothstep(0.40, 0.85, disocc) * 0.75 * upscaleT);
  }

  // Confidence-driven spatial-temporal accumulation:
  var hPrev = histConf * maxSamples;
  // Under motion history is held to the same time window at any rate. Rejection (clip, disocclusion, reactive) stays per
  // frame: a wrong history is wrong whenever it is seen, and spreading its rejection over time would ghost at 120 Hz.
  let motionCap = mix(maxSamples, dtCap(mix(4.0, 7.5, upscaleT), fr), motionT);
  hPrev = min(hPrev, motionCap);
  hPrev *= (1.0 - 0.72 * clipped.amount);
  hPrev *= (1.0 - 0.94 * disocc);
  hPrev *= (1.0 - 0.88 * effReactive);

  let invalidT = max(clipped.amount, disocc);
  let baseFloor = mix(0.42, 0.018, upscaleT);
  let motionFloor = mix(0.46, 0.11, upscaleT);
  var wFloor = mix(baseFloor, motionFloor, motionT);
  wFloor = mix(wFloor, 0.52, invalidT);
  wFloor = max(wFloor, effReactive * 0.75);
  let wIn = max(sharpW, wFloor);

  let reactFloor = dtAlpha(min(0.95, effReactive * effReactive * 1.45), fr);
  let alpha = max(clamp(wIn / max(hPrev + wIn, 1e-4), 0.005, 1.0), reactFloor);
  let resolvedKaris = mix(clippedKaris, incomingKaris, alpha);
  let hNew = min(hPrev + wIn, maxSamples);

  // Update temporal luma stability lock (high when static & luma-consistent, instantly released on disocc/motion/reactive).
  let lCur = ycocgLuma(incomingKaris);
  let lHist = ycocgLuma(hist.rgb);
  let lRelDiff = abs(lCur - lHist) / max(0.08, max(lCur, lHist));
  let stableNow = (1.0 - smoothstep(0.08, 0.25, lRelDiff)) * (1.0 - motionT) * (1.0 - disocc) * (1.0 - clipped.amount) * (1.0 - effReactive);
  let newLock = clamp(mix(prevLock * dtKeep(0.92, fr), stableNow, dtAlpha(select(0.32, 0.70, stableNow < prevLock), fr)), 0.0, 1.0);
  let newReactive = clamp(max(max(disocc, effReactive), prevReactive * dtKeep(0.5, fr)), 0.0, 1.0);

  textureStore(historyOut, px, vec4f(karisInv(resolvedKaris), clamp(hNew / maxSamples, 0.01, 1.0)));
  storeMeta(px, hasMeta, minDepthNorm, centerTag, newLock, newReactive);
}
`

// The prepared TSR path (#704): runs at render resolution once per render texel instead of once per output pixel
// (4x fewer pixels at scale 0.5, 8x at 0.35). Uses a 10x10 workgroup shared-memory tile to compute the entire 3x3
// render-space neighborhood (Karis YCoCg mean/stddev/AABB, dilated velocity, min/max log depth, albedo span) in one
// pass, packing into two render-size rgba32uint textures so output-size cs_accumulate only loads a 2x2 cell + 1 stat:
//   prepTex:
//     x: Karis-weighted colour r, g (f16 pair)
//     y: b (f16, low half) | 16-bit log depth (high half: center depth on bypass, else 3x3 min depth)
//     z: 3x3 closest-depth dilated velocity (f16 pair; (2,2) sentinel preserved)
//     w: face(3) | tag(8)<<3 | react7(7)<<11 | marched(1)<<18 | centerBypass(1)<<19 | depthDiff(1)<<20 | albSpan3(3)<<21 | maxDepthDelta8(8)<<24
//   statTex:
//     x: YCoCg mu.xy (f16)      y: mu.z, sigma.x (f16)      z: sigma.yz (f16)
//     w: 6 x 5-bit Chebyshev AABB ratios ((mu - boxMin) / (2.83*sigma), (boxMax - mu) / (2.83*sigma))
const PREPARE_WGSL = /* wgsl */ `
${COMMON_WGSL}

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
@group(0) @binding(4) var surfaceAuxTex: texture_2d<f32>;
@group(0) @binding(5) var velTex: texture_2d<f32>;
@group(0) @binding(6) var<uniform> params: TaaParams;
@group(0) @binding(7) var prepOut: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(8) var statOut: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(9) var reactiveTex: texture_2d<f32>;

var<workgroup> shCol: array<vec3f, 100>;
var<workgroup> shDepth: array<f32, 100>;
var<workgroup> shVel: array<vec2f, 100>;
var<workgroup> shAlb: array<vec4f, 100>;
var<workgroup> shMeta: array<u32, 100>;

@compute @workgroup_size(8, 8)
fn cs_prepare(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
  @builtin(workgroup_id) wid: vec3u,
) {
  let renderSizeI = vec2i(params.renderInfo.xy);
  let renderMaxI = renderSizeI - vec2i(1, 1);
  let hasVis = params.metaFlags.y > 0.5;
  let hasSurfAux = params.metaFlags.z > 0.5;
  let hasReactive = params.timeInfo.y > 0.5;
  let tileOrigin = vec2i(wid.xy) * 8 - vec2i(1, 1);

  // Cooperatively load the 10x10 render-space tile (8x8 workgroup + 1-texel halo) once into shared memory.
  for (var i = lidx; i < 100u; i += 64u) {
    let lx = i32(i % 10u);
    let ly = i32(i / 10u);
    let q = clamp(tileOrigin + vec2i(lx, ly), vec2i(0), renderMaxI);

    let d = textureLoad(depthTex, q, 0);
    var marched = false;
    var face = 0u;
    var tag = 0u;
    if (hasVis) {
      marched = isMarchedDepth(d, textureLoad(vis1Tex, q, 0).w);
      if (marched) {
        let v0 = textureLoad(vis0Tex, q, 0);
        if (((v0.w >> 23u) & 1u) != 0u) {
          face = (v0.w >> 20u) & 7u;
        }
        tag = visSurfTag(v0, true);
      }
    }
    var alb = vec4f(0.0);
    var surfReact7 = 0u;
    if (hasSurfAux && marched) {
      let aux = textureLoad(surfaceAuxTex, q, 0);
      alb = vec4f(clamp(aux.rgb, vec3f(0.25), vec3f(1.0)), 1.0);
      surfReact7 = u32(floor(clamp(aux.a, 0.0, 0.90) * 127.0 + 0.5));
    }
    var vfxReact8 = 0u;
    if (hasReactive) {
      vfxReact8 = u32(floor(clamp(textureLoad(reactiveTex, q, 0).r, 0.0, 1.0) * 255.0 + 0.5));
    }
    shCol[i] = karisFwd(cleanRgb(textureLoad(colorTex, q, 0).rgb));
    shDepth[i] = depthToLogNorm(linearizeDepth(d));
    shVel[i] = textureLoad(velTex, q, 0).xy;
    shAlb[i] = alb;
    shMeta[i] = face | (tag << 3u) | (surfReact7 << 11u) | (select(0u, 1u, marched) << 18u) | (vfxReact8 << 19u);
  }
  workgroupBarrier();

  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }

  let cx = lid.x + 1u;
  let cy = lid.y + 1u;
  let ci = cy * 10u + cx;
  let centerCol = shCol[ci];
  let centerNorm = shDepth[ci];
  let rawVel = shVel[ci];
  let centerMeta = shMeta[ci];
  let centerBypass = rawVel.x > 1.5 && rawVel.y > 1.5;

  var closestNorm = 2.0;
  var farthestNorm = -1.0;
  var closestVel = rawVel;
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var boxMin = vec3f(1e6);
  var boxMax = vec3f(-1e6);
  var cM1 = vec3f(0.0);
  var cM2 = vec3f(0.0);
  var cMin = vec3f(1e6);
  var cMax = vec3f(-1e6);
  var albMin = vec3f(1.0);
  var albMax = vec3f(0.0);
  var anyAlb = false;
  var maxNbrVfx8 = 0u;

  for (var dy: i32 = -1; dy <= 1; dy++) {
    let row = u32(i32(cy) + dy) * 10u;
    for (var dx: i32 = -1; dx <= 1; dx++) {
      let ti = row + u32(i32(cx) + dx);
      let dNorm = shDepth[ti];
      if (dNorm < closestNorm) {
        closestNorm = dNorm;
        closestVel = shVel[ti];
      }
      farthestNorm = max(farthestNorm, dNorm);
      if (hasReactive) {
        maxNbrVfx8 = max(maxNbrVfx8, (shMeta[ti] >> 19u) & 255u);
      }
      let a = shAlb[ti];
      if (a.w > 0.5) {
        albMin = min(albMin, a.rgb);
        albMax = max(albMax, a.rgb);
        anyAlb = true;
      }
      let cYcc = rgbToYCoCg(shCol[ti]);
      m1 += cYcc;
      m2 += cYcc * cYcc;
      boxMin = min(boxMin, cYcc);
      boxMax = max(boxMax, cYcc);
      if (abs(dx) + abs(dy) <= 1) {
        cM1 += cYcc;
        cM2 += cYcc * cYcc;
        cMin = min(cMin, cYcc);
        cMax = max(cMax, cYcc);
      }
    }
  }

  let baseMeta = centerMeta & 0x7ffffu;
  var mergedMeta = baseMeta;
  if (hasReactive) {
    let surfReact = f32((baseMeta >> 11u) & 127u) * (1.0 / 127.0);
    let centerVfx = f32((centerMeta >> 19u) & 255u) * (1.0 / 255.0);
    let nbrVfx = f32(maxNbrVfx8) * (1.0 / 255.0);
    let vfxReact = max(centerVfx, 0.75 * nbrVfx);
    let effReact7 = u32(floor(clamp(max(surfReact, vfxReact), 0.0, 1.0) * 127.0 + 0.5));
    mergedMeta = (baseMeta & ~(127u << 11u)) | (effReact7 << 11u);
  }

  // Rounded (3x3 + 5-tap cross) moments and AABB: tightens diagonal silhouette ghosts with zero extra reads.
  let mu3 = m1 * (1.0 / 9.0);
  let sig3 = sqrt(max(m2 * (1.0 / 9.0) - mu3 * mu3, vec3f(0.0)));
  let mu5 = cM1 * (1.0 / 5.0);
  let sig5 = sqrt(max(cM2 * (1.0 / 5.0) - mu5 * mu5, vec3f(0.0)));
  let mu = 0.5 * (mu3 + mu5);
  let sigma = 0.5 * (sig3 + sig5);
  let rBoxMin = min(0.5 * (boxMin + cMin), mu);
  let rBoxMax = max(0.5 * (boxMax + cMax), mu);

  // Chebyshev bound for rounded 3x3 + cross: pack ratios against 3.2 * sigma with ceil so bounds never over-tighten.
  let safeSig = max(sigma, vec3f(1e-6));
  let loR = clamp((mu - rBoxMin) / (safeSig * 3.2), vec3f(0.0), vec3f(1.0));
  let hiR = clamp((rBoxMax - mu) / (safeSig * 3.2), vec3f(0.0), vec3f(1.0));
  let bLo = vec3u(min(vec3f(31.0), ceil(loR * 31.0)));
  let bHi = vec3u(min(vec3f(31.0), ceil(hiR * 31.0)));
  let boxBits = bLo.x | (bLo.y << 5u) | (bLo.z << 10u) | (bHi.x << 15u) | (bHi.y << 20u) | (bHi.z << 25u);

  let albDiff = max(albMax - albMin, vec3f(0.0));
  let albSpan = select(0.0, max(albDiff.r, max(albDiff.g, albDiff.b)), anyAlb);
  let albSpan3 = u32(floor(clamp(albSpan * 2.0, 0.0, 1.0) * 7.0 + 0.5));
  let depthDiff = centerNorm > closestNorm + 1e-4;
  let dStore = select(closestNorm, centerNorm, centerBypass);
  let d16 = u32(floor(clamp(dStore, 0.0, 1.0) * 65535.0 + 0.5));
  let maxDepthDelta8 = u32(floor(clamp((farthestNorm - closestNorm) * 4.0, 0.0, 1.0) * 255.0 + 0.5));
  let flags = mergedMeta
    | (select(0u, 1u, centerBypass) << 19u)
    | (select(0u, 1u, depthDiff) << 20u)
    | (albSpan3 << 21u)
    | (maxDepthDelta8 << 24u);

  textureStore(prepOut, px, vec4u(
    pack2x16float(centerCol.rg),
    (pack2x16float(vec2f(centerCol.b, 0.0)) & 0xffffu) | (d16 << 16u),
    pack2x16float(closestVel),
    flags,
  ));
  textureStore(statOut, px, vec4u(
    pack2x16float(mu.xy),
    pack2x16float(vec2f(mu.z, sigma.x)),
    pack2x16float(sigma.yz),
    boxBits,
  ));
}
`

const ACCUM_WGSL = /* wgsl */ `
${COMMON_WGSL}

@group(0) @binding(0) var prepTex: texture_2d<u32>;
@group(0) @binding(1) var statTex: texture_2d<u32>;
@group(0) @binding(2) var historyIn: texture_2d<f32>;
@group(0) @binding(3) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var linSamp: sampler;
@group(0) @binding(5) var<uniform> params: TaaParams;
@group(0) @binding(6) var metaIn: texture_2d<f32>;
@group(0) @binding(7) var metaOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var velTex: texture_2d<f32>;

fn prepCol(q: vec4u) -> vec3f {
  return vec3f(unpack2x16float(q.x), unpack2x16float(q.y).x);
}

fn loadKarisClamped(coord: vec2i, maxI: vec2i) -> vec3f {
  let q = textureLoad(prepTex, clamp(coord, vec2i(0), maxI), 0);
  return vec3f(unpack2x16float(q.x), unpack2x16float(q.y).x);
}

fn prepBilinKaris(pos: vec2f, maxI: vec2i) -> vec3f {
  let p = pos - vec2f(0.5);
  let i0 = vec2i(floor(p));
  let f = fract(p);
  let c00 = prepCol(textureLoad(prepTex, clamp(i0, vec2i(0), maxI), 0));
  let c10 = prepCol(textureLoad(prepTex, clamp(i0 + vec2i(1, 0), vec2i(0), maxI), 0));
  let c01 = prepCol(textureLoad(prepTex, clamp(i0 + vec2i(0, 1), vec2i(0), maxI), 0));
  let c11 = prepCol(textureLoad(prepTex, clamp(i0 + vec2i(1, 1), vec2i(0), maxI), 0));
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}

fn loadSurfTagClamped(coord: vec2i, maxI: vec2i) -> u32 {
  return (textureLoad(prepTex, clamp(coord, vec2i(0), maxI), 0).w >> 3u) & 255u;
}

${RESOLVE_SHARED_WGSL}

@compute @workgroup_size(8, 8)
fn cs_accumulate(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeF = params.outputInfo.xy;
  let outSizeI = vec2i(outSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) {
    return;
  }

  let invOut = params.outputInfo.zw;
  let curUV = (vec2f(px) + 0.5) * invOut;
  let renderSizeF = params.renderInfo.xy;
  let invRender = params.renderInfo.zw;
  let renderMaxI = vec2i(renderSizeF) - vec2i(1, 1);
  let jitter = params.jitterFlags.xy;
  let resetFlag = params.jitterFlags.w;
  let hasMeta = params.metaFlags.x > 0.5;
  let hasVis = params.metaFlags.y > 0.5;
  let hasSurfAux = params.metaFlags.z > 0.5;
  let demodMode = false;

  let renderPos = curUV * renderSizeF;
  let unjitCenterI = clamp(vec2i(floor(renderPos)), vec2i(0), renderMaxI);
  let scaleRatio = outSizeF * invRender;
  let upscaleT = smoothstep(1.02, 1.25, max(scaleRatio.x, scaleRatio.y));

  // Since |jitter| <= 0.5, both unjitCenterI = floor(renderPos) and centerI = floor(renderPos - jitter)
  // are guaranteed to lie inside the 2x2 cell [base2 .. base2 + (1,1)], so 4 unconditional prepTex loads
  // cover bypass checks, center metadata, and sub-pixel Gaussian reconstruction with zero branch divergence.
  let sampleCenter = renderPos - jitter;
  let centerI = clamp(vec2i(floor(sampleCenter)), vec2i(0), renderMaxI);
  let base2 = vec2i(floor(sampleCenter - vec2f(0.5)));
  let c00 = clamp(base2, vec2i(0), renderMaxI);
  let c10 = clamp(base2 + vec2i(1, 0), vec2i(0), renderMaxI);
  let c01 = clamp(base2 + vec2i(0, 1), vec2i(0), renderMaxI);
  let c11 = clamp(base2 + vec2i(1, 1), vec2i(0), renderMaxI);

  let q00 = textureLoad(prepTex, c00, 0);
  let q10 = textureLoad(prepTex, c10, 0);
  let q01 = textureLoad(prepTex, c01, 0);
  let q11 = textureLoad(prepTex, c11, 0);

  let uX = unjitCenterI.x != c00.x;
  let uY = unjitCenterI.y != c00.y;
  let unjitQ = select(select(q00, q10, uX), select(q01, q11, uX), uY);

  // Single-exit state so sampleEasuKaris is inlined ONCE (not 5x) across bypass/reset/disocclusion paths,
  // avoiding GRF register spilling on iGPUs (#1677) and never eagerly evaluating EASU inside WGSL select().
  // easuExit: 0 = temporal resolve, 1 = overlay bypass, 2 = reset / offscreen / cold history.
  var easuExit = 0u;
  var easuNeeded = false;
  var easuPos = renderPos;
  var easuBase = vec3f(0.0);
  var easuBlend = 0.0;
  var outConf = 0.01;
  var outDepth = 0.0;
  var outTag = 0u;
  var outLock = 0.0;
  var outReact = 1.0;
  var blendHist = vec3f(0.0);
  var blendAlpha = 1.0;
  var histRgb = vec3f(0.0);
  var prevLock = 0.0;
  var stableMask = 0.0;
  let fr = params.timeInfo.x;

  // Check center overlay bypass ((2,2) velocity sentinel packed into prepTex.w bit 19).
  // Reconstruct upscaled overlays with 12-tap Silhouette-Guided EASU instead of blurry bilinear.
  if (((unjitQ.w >> 19u) & 1u) != 0u) {
    easuExit = 1u;
    easuBase = prepCol(unjitQ);
    easuPos = renderPos;
    easuNeeded = upscaleT > 0.05;
    easuBlend = 1.0;
    outConf = 0.01;
    outDepth = f32(unjitQ.y >> 16u) / 65535.0;
    outTag = (unjitQ.w >> 3u) & 255u;
  } else {
    let cX = centerI.x != c00.x;
    let cY = centerI.y != c00.y;
    let centerQ = select(select(q00, q10, cX), select(q01, q11, cX), cY);

    let cFlags = centerQ.w;
    let centerFace = cFlags & 7u;
    let centerTag = (cFlags >> 3u) & 255u;
    let centerMarched = ((cFlags >> 18u) & 1u) != 0u;
    let effReactive = f32((cFlags >> 11u) & 127u) * (1.0 / 127.0);
    let minDepthNorm = f32(centerQ.y >> 16u) / 65535.0;
    let maxDepthNorm = min(1.0, minDepthNorm + f32((cFlags >> 24u) & 255u) * (0.25 / 255.0));
    outDepth = minDepthNorm;
    outTag = centerTag;

    // Dilated velocity at closest foreground depth (precomputed in cs_prepare).
    let velRaw = unpack2x16float(centerQ.z);
    if (velRaw.x > 1.5 && velRaw.y > 1.5) {
      easuExit = 1u;
      easuBase = prepCol(unjitQ);
      easuPos = renderPos;
      easuNeeded = upscaleT > 0.05;
      easuBlend = 1.0;
      outConf = 0.01;
    } else {
      // Unrolled 4-tap tight sub-pixel reconstruction over the 2x2 cell using hardware exp2.
      // Tighter at 1:1 native (-5.5) so neighbor texels never pre-blur native AA; crisp FSR 2 footprint (-4.2) when upscaling.
      var sharpSum = vec3f(0.0);
      var sharpW = 0.0;
      var fallbackSum = vec3f(0.0);
      var fallbackW = 0.0;
      let kSharp = mix(-5.5, -4.2, upscaleT) * 1.44269504;
      let kFall = -3.3903333;  // -2.35 * log2(e)

      {
        let fw = select(1.0, 0.15, hasVis && centerFace != 0u && (q00.w & 7u) != 0u && (q00.w & 7u) != centerFace);
        let dR = (vec2f(c00) + 0.5 + jitter) - renderPos;
        let dO = dR * scaleRatio;
        let d2O = dot(dO, dO);
        let col = prepCol(q00);
        if (d2O < 3.2) { let ws = exp2(kSharp * d2O) * fw; sharpSum += col * ws; sharpW += ws; }
        let wf = exp2(kFall * dot(dR, dR)) * fw; fallbackSum += col * wf; fallbackW += wf;
      }
      {
        let fw = select(1.0, 0.15, hasVis && centerFace != 0u && (q10.w & 7u) != 0u && (q10.w & 7u) != centerFace);
        let dR = (vec2f(c10) + 0.5 + jitter) - renderPos;
        let dO = dR * scaleRatio;
        let d2O = dot(dO, dO);
        let col = prepCol(q10);
        if (d2O < 3.2) { let ws = exp2(kSharp * d2O) * fw; sharpSum += col * ws; sharpW += ws; }
        let wf = exp2(kFall * dot(dR, dR)) * fw; fallbackSum += col * wf; fallbackW += wf;
      }
      {
        let fw = select(1.0, 0.15, hasVis && centerFace != 0u && (q01.w & 7u) != 0u && (q01.w & 7u) != centerFace);
        let dR = (vec2f(c01) + 0.5 + jitter) - renderPos;
        let dO = dR * scaleRatio;
        let d2O = dot(dO, dO);
        let col = prepCol(q01);
        if (d2O < 3.2) { let ws = exp2(kSharp * d2O) * fw; sharpSum += col * ws; sharpW += ws; }
        let wf = exp2(kFall * dot(dR, dR)) * fw; fallbackSum += col * wf; fallbackW += wf;
      }
      {
        let fw = select(1.0, 0.15, hasVis && centerFace != 0u && (q11.w & 7u) != 0u && (q11.w & 7u) != centerFace);
        let dR = (vec2f(c11) + 0.5 + jitter) - renderPos;
        let dO = dR * scaleRatio;
        let d2O = dot(dO, dO);
        let col = prepCol(q11);
        if (d2O < 3.2) { let ws = exp2(kSharp * d2O) * fw; sharpSum += col * ws; sharpW += ws; }
        let wf = exp2(kFall * dot(dR, dR)) * fw; fallbackSum += col * wf; fallbackW += wf;
      }

      let fallbackKaris = fallbackSum / max(fallbackW, 1e-5);
      let sharpKaris = select(fallbackKaris, sharpSum / max(sharpW, 1e-5), sharpW > 1e-4);
      let curKaris = mix(fallbackKaris, sharpKaris, smoothstep(0.02, 0.18, sharpW));

      let vel = select(vec2f(0.0), velRaw, abs(velRaw) < vec2f(10.0));
      let prevUV = curUV + vel;
      let velPx = length(vel * outSizeF);
      let offScreen = prevUV.x < 0.0 || prevUV.x > 1.0 || prevUV.y < 0.0 || prevUV.y > 1.0;

      // Max effective sample capacity scales with upscaling area to match adaptive Halton phase coverage.
      let upscaleArea = clamp(scaleRatio.x * scaleRatio.y, 1.0, 9.0);
      let cap60 = mix(10.0, 18.0, clamp((upscaleArea - 1.0) / 5.0, 0.0, 1.0));
      let maxSamples = max(cap60, dtCap(cap60, fr));

      var hist = vec4f(0.0);
      if (!(resetFlag > 0.5 || offScreen)) {
        hist = fetchHistoryBicubic(prevUV, outSizeF, params.capInfo.zw);
      }
      if (resetFlag > 0.5 || offScreen || hist.a <= 0.001) {
        easuExit = 2u;
        easuBase = select(curKaris, fallbackKaris, upscaleT > 0.05);
        easuPos = renderPos - jitter;
        easuNeeded = upscaleT > 0.05;
        easuBlend = 0.65;
        outConf = clamp(max(sharpW, 0.08) / maxSamples, 0.01, 1.0);
      } else {
        let histConf = hist.a;
        histRgb = hist.rgb;

        // Depth + Voxel Plane/Face ID disocclusion & temporal luma-stability lock from metadata history.
        var disocc = 0.0;
        var prevReactive = 0.0;
        if (hasMeta) {
          if (velPx < 0.02) {
            let m00 = textureLoad(metaIn, px, 0);
            let p00 = unpackDepthNorm16(m00.xy);
            let logGap = max(minDepthNorm - p00, p00 - maxDepthNorm);
            disocc = smoothstep(0.0179, 0.0493, logGap);
            prevLock = unpackLock(m00.w);
            prevReactive = unpackReactive(m00.w);
          } else {
            let outMaxI = outSizeI - vec2i(1, 1);
            let prevBase = vec2i(floor(prevUV * outSizeF - vec2f(0.5)));
            let m00 = textureLoad(metaIn, clamp(prevBase, vec2i(0), outMaxI), 0);
            let m10 = textureLoad(metaIn, clamp(prevBase + vec2i(1, 0), vec2i(0), outMaxI), 0);
            let m01 = textureLoad(metaIn, clamp(prevBase + vec2i(0, 1), vec2i(0), outMaxI), 0);
            let m11 = textureLoad(metaIn, clamp(prevBase + vec2i(1, 1), vec2i(0), outMaxI), 0);

            let p00 = unpackDepthNorm16(m00.xy);
            let p10 = unpackDepthNorm16(m10.xy);
            let p01 = unpackDepthNorm16(m01.xy);
            let p11 = unpackDepthNorm16(m11.xy);
            let prevMinNorm = min(min(p00, p10), min(p01, p11));
            let prevMaxNorm = max(max(p00, p10), max(p01, p11));

            // log2(1.25)/18 = 0.0179, log2(1.85)/18 = 0.0493.
            let logGap = max(minDepthNorm - prevMaxNorm, prevMinNorm - maxDepthNorm);
            disocc = smoothstep(0.0179, 0.0493, logGap);

            // Exact Voxel Plane/Face ID disocclusion: check centerTag first and only load axial neighbor tags on mismatch.
            if (hasVis) {
              let t00 = u32(floor(m00.z * 255.0 + 0.5));
              let t10 = u32(floor(m10.z * 255.0 + 0.5));
              let t01 = u32(floor(m01.z * 255.0 + 0.5));
              let t11 = u32(floor(m11.z * 255.0 + 0.5));
              if (centerTag != 0u && velPx > 0.25 && t00 != 0u && t10 != 0u && t01 != 0u && t11 != 0u) {
                if (t00 != centerTag && t10 != centerTag && t01 != centerTag && t11 != centerTag) {
                  let tagL = loadSurfTagClamped(centerI + vec2i(-1, 0), renderMaxI);
                  let tagR = loadSurfTagClamped(centerI + vec2i( 1, 0), renderMaxI);
                  let tagU = loadSurfTagClamped(centerI + vec2i( 0,-1), renderMaxI);
                  let tagD = loadSurfTagClamped(centerI + vec2i( 0, 1), renderMaxI);
                  let m00Hit = t00 == tagL || t00 == tagR || t00 == tagU || t00 == tagD;
                  let m10Hit = t10 == tagL || t10 == tagR || t10 == tagU || t10 == tagD;
                  let m01Hit = t01 == tagL || t01 == tagR || t01 == tagU || t01 == tagD;
                  let m11Hit = t11 == tagL || t11 == tagR || t11 == tagU || t11 == tagD;
                  if (!m00Hit && !m10Hit && !m01Hit && !m11Hit) {
                    disocc = max(disocc, smoothstep(0.25, 0.85, velPx) * 0.88);
                  }
                }
              }
            }

            prevLock = 0.25 * (unpackLock(m00.w) + unpackLock(m10.w) + unpackLock(m01.w) + unpackLock(m11.w));
            prevReactive = max(max(unpackReactive(m00.w), unpackReactive(m10.w)), max(unpackReactive(m01.w), unpackReactive(m11.w)));
          }
        } else if (((cFlags >> 20u) & 1u) != 0u) {
          // Lightweight velocity-discontinuity fallback on phones when metaTex is disabled.
          let centerVel = textureLoad(velTex, unjitCenterI, 0).xy;
          let velDiffPx = length((vel - select(vec2f(0.0), centerVel, abs(centerVel) < vec2f(10.0))) * outSizeF);
          disocc = smoothstep(1.2, 4.0, velDiffPx) * 0.55;
        }

        // Unpack precomputed 3x3 YCoCg mean, stddev, and AABB from statTex (1 load instead of 9 taps).
        let st = textureLoad(statTex, centerI, 0);
        let s1 = unpack2x16float(st.y);
        let mu = vec3f(unpack2x16float(st.x), s1.x);
        let sigma = vec3f(s1.y, unpack2x16float(st.z));
        let bb = st.w;
        let loR = vec3f(f32(bb & 31u), f32((bb >> 5u) & 31u), f32((bb >> 10u) & 31u)) * (3.2 / 31.0);
        let hiR = vec3f(f32((bb >> 15u) & 31u), f32((bb >> 20u) & 31u), f32((bb >> 25u) & 31u)) * (3.2 / 31.0);
        let boxMin = mu - loR * sigma;
        let boxMax = mu + hiR * sigma;

        let motionT = clamp(velPx * 0.16, 0.0, 1.0);
        let staticLock = prevLock * (1.0 - motionT) * (1.0 - disocc) * (1.0 - effReactive);
        var gamma = mix(1.28, 0.78, motionT);
        gamma = mix(gamma, 1.48, staticLock * 0.65);
        if (hasSurfAux && !demodMode && centerMarched) {
          let albT = f32((cFlags >> 21u) & 7u) * (1.0 / 7.0);
          gamma *= mix(1.0, 0.82, albT * motionT);
        }
        gamma = mix(gamma, 0.45, effReactive * 0.85);
        gamma = mix(gamma, 0.30, disocc);

        // Guard zero-span / collinear-chroma axes against rgba16float history quantization (~5e-4 ULP),
        // preventing clipTowardMu from collapsing t -> 0 on neutral concrete, roads, sky, and fog.
        let clipEps = vec3f(5e-4, 1.5e-3, 1.5e-3);
        let clipMin = min(max(boxMin, mu - gamma * sigma), mu) - clipEps;
        let clipMax = max(min(boxMax, mu + gamma * sigma), mu) + clipEps;

        let histYcc = rgbToYCoCg(hist.rgb);
        let clipped = clipTowardMu(clipMin, clipMax, mu, histYcc);
        blendHist = yCoCgToRgb(clipped.col);

        // On strong depth/plane disocclusion while upscaling, blend crisp 12-tap Silhouette-Guided EASU.
        easuBase = curKaris;
        easuPos = renderPos - jitter;
        easuNeeded = disocc > 0.40 && upscaleT > 0.05;
        easuBlend = smoothstep(0.40, 0.85, disocc) * 0.75 * upscaleT;

        // Confidence-driven spatial-temporal accumulation:
        // Separate valid smooth motion from actual disocclusion/clipping so Quality/Balanced/Perf retain
        // accumulated sub-pixel super-resolution while driving instead of collapsing to single-frame blur.
        var hPrev = histConf * maxSamples;
        let motionCap = mix(maxSamples, dtCap(mix(4.0, 7.5, upscaleT), fr), motionT);
        hPrev = min(hPrev, motionCap);
        hPrev *= (1.0 - 0.72 * clipped.amount);
        hPrev *= (1.0 - 0.94 * disocc);
        hPrev *= (1.0 - 0.88 * effReactive);

        let invalidT = max(clipped.amount, disocc);
        let baseFloor = mix(0.42, 0.018, upscaleT);
        let motionFloor = mix(0.46, 0.11, upscaleT);
        var wFloor = mix(baseFloor, motionFloor, motionT);
        wFloor = mix(wFloor, 0.52, invalidT);
        wFloor = max(wFloor, effReactive * 0.75);
        let wIn = max(sharpW, wFloor);

        let reactFloor = dtAlpha(min(0.95, effReactive * effReactive * 1.45), fr);
        blendAlpha = max(clamp(wIn / max(hPrev + wIn, 1e-4), 0.005, 1.0), reactFloor);
        let hNew = min(hPrev + wIn, maxSamples);
        outConf = clamp(hNew / maxSamples, 0.01, 1.0);
        stableMask = (1.0 - motionT) * (1.0 - disocc) * (1.0 - clipped.amount) * (1.0 - effReactive);
        outReact = clamp(max(max(disocc, effReactive), prevReactive * dtKeep(0.5, fr)), 0.0, 1.0);
      }
    }
  }

  var incomingKaris = easuBase;
  if (easuNeeded) {
    let easuCol = sampleEasuKaris(easuPos, renderMaxI, hasVis);
    incomingKaris = mix(easuBase, easuCol, easuBlend);
  }
  var outCol = incomingKaris;
  if (easuExit == 0u) {
    outCol = mix(blendHist, incomingKaris, blendAlpha);
    // Update temporal luma stability lock (high when static & luma-consistent, instantly released on disocc/motion/reactive).
    let lCur = ycocgLuma(incomingKaris);
    let lHist = ycocgLuma(histRgb);
    let lRelDiff = abs(lCur - lHist) / max(0.08, max(lCur, lHist));
    let stableNow = (1.0 - smoothstep(0.08, 0.25, lRelDiff)) * stableMask;
    outLock = clamp(mix(prevLock * dtKeep(0.92, fr), stableNow, dtAlpha(select(0.32, 0.70, stableNow < prevLock), fr)), 0.0, 1.0);
  }

  textureStore(historyOut, px, vec4f(karisInv(outCol), outConf));
  storeMeta(px, hasMeta, outDepth, outTag, outLock, outReact);
}
`

const SHARPEN_WGSL = /* wgsl */ `
${COMMON_WGSL}

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: TaaParams;
@group(0) @binding(3) var surfaceAuxTex: texture_2d<f32>;
@group(0) @binding(4) var depthTex: texture_depth_2d;
@group(0) @binding(5) var vis1Tex: texture_2d<f32>;

fn percFwd(c: vec3f) -> vec3f {
  return sqrt(max(karisFwd(c), vec3f(0.0)));
}

fn percInv(p: vec3f) -> vec3f {
  let q = max(p, vec3f(0.0));
  return karisInv(q * q);
}

fn loadFinal(coord: vec2i) -> vec3f {
  var c = cleanRgb(textureLoad(srcTex, coord, 0).rgb);
  if (params.metaFlags.w > 0.5) {
    if (isMarchedDepth(textureLoad(depthTex, coord, 0), textureLoad(vis1Tex, coord, 0).w)) {
      c *= clamp(textureLoad(surfaceAuxTex, coord, 0).rgb, vec3f(0.25), vec3f(1.0));
    }
  }
  return c;
}

// Albedo/lighting remodulation (when 1:1 demodulation is active) + Perceptual-space AMD FidelityFX RCAS
// with per-channel contrast lobe limiting, speckle noise attenuation, and strict 5-tap anti-ringing bounds.
@compute @workgroup_size(8, 8)
fn cs_sharpen(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeI = vec2i(params.outputInfo.xy);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) {
    return;
  }

  let maxPx = outSizeI - vec2i(1, 1);
  let sharpness = clamp(params.jitterFlags.z, 0.0, 1.0);

  let cLin = loadFinal(px);
  if (sharpness <= 1e-4) {
    textureStore(dstTex, px, vec4f(cLin, 1.0));
    return;
  }
  let nLin = loadFinal(clamp(px + vec2i(0, -1), vec2i(0), maxPx));
  let sLin = loadFinal(clamp(px + vec2i(0, 1), vec2i(0), maxPx));
  let wLin = loadFinal(clamp(px + vec2i(-1, 0), vec2i(0), maxPx));
  let eLin = loadFinal(clamp(px + vec2i(1, 0), vec2i(0), maxPx));

  let c = percFwd(cLin);
  let n = percFwd(nLin);
  let s = percFwd(sLin);
  let w = percFwd(wLin);
  let e = percFwd(eLin);

  let min5 = min(c, min(min(n, s), min(w, e)));
  let max5 = max(c, max(max(n, s), max(w, e)));

  // Per-channel AMD RCAS bounds prevent chroma ringing on high-contrast colored edges (neon signs, sky).
  let limLo = min5 / max(4.0 * max5, vec3f(1e-4));
  let limHi = (vec3f(1.0) - max5) / max(4.0 * (vec3f(1.0) - min5), vec3f(1e-4));
  let minLo = min(limLo.r, min(limLo.g, limLo.b));
  let minHi = min(limHi.r, min(limHi.g, limHi.b));
  let peak = -min(minLo, minHi);

  // AMD RCAS speckle-noise attenuation: gently damp sharpening on isolated 1-px noise (GTAO/GI).
  let lC = ycocgLuma(c);
  let lN = ycocgLuma(n);
  let lS = ycocgLuma(s);
  let lW = ycocgLuma(w);
  let lE = ycocgLuma(e);
  let lMin = min(lC, min(min(lN, lS), min(lW, lE)));
  let lMax = max(lC, max(max(lN, lS), max(lW, lE)));
  let nz = 0.25 * (lN + lS + lW + lE) - lC;
  let noiseRatio = clamp(abs(nz) / max(lMax - lMin, 1e-4), 0.0, 1.0);
  let noiseDamp = 1.0 - 0.35 * smoothstep(0.65, 1.0, noiseRatio);

  // Gently boost RCAS strength for upscaled presets (Quality/Balanced/Perf/Ultra) without oversharpening Native 1:1.
  let upRatio = max(params.outputInfo.x * params.renderInfo.z, params.outputInfo.y * params.renderInfo.w);
  let scaleBoost = mix(1.0, 1.28, smoothstep(1.05, 1.85, upRatio));
  let effSharp = clamp(sharpness * scaleBoost, 0.0, 1.0);

  // FSR_RCAS_LIMIT = 0.25 - 1/16 = 0.1875.
  let lobe = max(peak, -0.1875) * effSharp * noiseDamp;

  let sharpened = ((n + s + w + e) * lobe + c) / (1.0 + 4.0 * lobe);
  let safePerc = clamp(sharpened, min5, max5);

  textureStore(dstTex, px, vec4f(percInv(safePerc), 1.0));
}
`

// Optical-flow-free frame interpolation compute passes (#601):
//   1. `cs_interp_dilate`: 3x3 foreground-depth-priority velocity dilation into `rgba16float` (vel.xy, logDepth, sentinel).
//   2. `cs_interp_frame`:  iterative midpoint velocity inversion + bidirectional Karis-HDR warping with occlusion handling.
const INTERP_PARAMS_BYTES = 48 // 3 vec4f
const INTERP_WGSL = /* wgsl */ `
${COMMON_WGSL}

struct InterpParams {
  // xy: renderSize (velocity/depth active size), zw: outputSize
  sizes: vec4f,
  // xy: 1 / outputSize, z: alpha (0..1), w: flags (bit 0 = reset, bit 1 = hasPrevDepth)
  cfg: vec4f,
  // xy: 1 / renderSize, zw: pad
  invRender: vec4f,
}

@group(0) @binding(0) var<uniform> ip: InterpParams;
@group(0) @binding(1) var prevColorTex: texture_2d<f32>;
@group(0) @binding(2) var currColorTex: texture_2d<f32>;
@group(0) @binding(3) var velTex: texture_2d<f32>;
@group(0) @binding(4) var depthTex: texture_depth_2d;
@group(0) @binding(5) var prevDepthTex: texture_depth_2d;
@group(0) @binding(6) var dilateInTex: texture_2d<f32>;
@group(0) @binding(7) var linSamp: sampler;
@group(0) @binding(8) var outStorage: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn cs_interp_dilate(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeI = vec2i(ip.sizes.zw);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) { return; }

  let renderSize = max(ip.sizes.xy, vec2f(1.0));
  let renderMaxI = vec2i(renderSize) - vec2i(1, 1);
  let uv = (vec2f(px) + 0.5) * ip.cfg.xy;
  let centerR = clamp(vec2i(floor(uv * renderSize)), vec2i(0), renderMaxI);

  var bestD = -1.0;
  var bestCoord = centerR;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tc = clamp(centerR + vec2i(dx, dy), vec2i(0), renderMaxI);
      let d = textureLoad(depthTex, tc, 0);
      if (d > bestD) {
        bestD = d;
        bestCoord = tc;
      }
    }
  }

  let vRaw = textureLoad(velTex, bestCoord, 0).xy;
  let isSent = (abs(vRaw.x) > 1.45 || abs(vRaw.y) > 1.45);
  let vel = select(vRaw, vec2f(0.0), isSent);
  let logZ = depthToLogNorm(linearizeDepth(bestD));
  textureStore(outStorage, px, vec4f(vel.x, vel.y, logZ, select(0.0, 1.0, isSent)));
}

fn sampleDilate(uv: vec2f, outSizeF: vec2f, outMaxI: vec2i) -> vec4f {
  let q = clamp(vec2i(floor(uv * outSizeF)), vec2i(0), outMaxI);
  return textureLoad(dilateInTex, q, 0);
}

fn sampleColorClean(tex: texture_2d<f32>, uv: vec2f, outSizeF: vec2f) -> vec3f {
  let dim = max(vec2f(textureDimensions(tex)), vec2f(1.0));
  let maxUv = (outSizeF - vec2f(0.5)) / dim;
  let minUv = vec2f(0.5) / dim;
  let suv = clamp(uv * (outSizeF / dim), minUv, max(minUv, maxUv));
  return cleanRgb(textureSampleLevel(tex, linSamp, suv, 0.0).rgb);
}

@compute @workgroup_size(8, 8)
fn cs_interp_frame(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeF = max(ip.sizes.zw, vec2f(1.0));
  let outSizeI = vec2i(outSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) { return; }

  let outMaxI = outSizeI - vec2i(1, 1);
  let invOut = ip.cfg.xy;
  let uv = (vec2f(px) + 0.5) * invOut;
  let alpha = clamp(ip.cfg.z, 0.0, 1.0);
  let flags = u32(ip.cfg.w + 0.5);
  let isReset = (flags & 1u) != 0u;
  let hasPrevDepth = (flags & 2u) != 0u;

  if (isReset) {
    textureStore(outStorage, px, vec4f(sampleColorClean(currColorTex, uv, outSizeF), 1.0));
    return;
  }

  let d0 = textureLoad(dilateInTex, px, 0);
  var bestVel = d0.xy;
  var bestZ = d0.z;
  var bestSent = d0.w;
  var bestErr = length(((uv + (1.0 - alpha) * d0.xy) - uv) * outSizeF);
  // Score favors candidates whose trajectory lands at uv, breaking ties toward foreground depth (smaller z).
  var bestScore = bestErr + bestZ * 0.25;

  // Iterative midpoint fixed-point + foreground radial probes locate fast moving objects at time alpha without optical flow.
  let probe1 = clamp(uv - (1.0 - alpha) * d0.xy, vec2f(0.0), vec2f(1.0));
  let d1 = sampleDilate(probe1, outSizeF, outMaxI);
  let probe2 = clamp(uv - (1.0 - alpha) * d1.xy, vec2f(0.0), vec2f(1.0));
  let d2 = sampleDilate(probe2, outSizeF, outMaxI);
  let probe3 = clamp(uv + alpha * d0.xy, vec2f(0.0), vec2f(1.0));
  let d3 = sampleDilate(probe3, outSizeF, outMaxI);

  // Evaluate fixed-point probes (probe1, probe2, probe3).
  for (var pIdx = 0; pIdx < 3; pIdx++) {
    let candUv = select(select(probe1, probe2, pIdx == 1), probe3, pIdx == 2);
    let cd = select(select(d1, d2, pIdx == 1), d3, pIdx == 2);
    let landUv = candUv + (1.0 - alpha) * cd.xy;
    let errPx = length((landUv - uv) * outSizeF);
    let score = errPx + cd.z * 0.25;
    if (score < bestScore - 0.05 || (errPx < 1.5 && cd.z + 0.02 < bestZ && bestErr > 0.75)) {
      bestVel = cd.xy;
      bestZ = cd.z;
      bestSent = cd.w;
      bestErr = errPx;
      bestScore = score;
    }
  }

  // Coarse 8-direction foreground sweep (catches fast foreground sprites/cars translating across static background).
  let sweepPx = max(6.0, min(length(bestVel * outSizeF) * 0.65, 24.0));
  for (var k = 0; k < 8; k++) {
    let ang = f32(k) * 0.78539816;
    let off = vec2f(cos(ang), sin(ang)) * sweepPx * invOut;
    let candUv = clamp(uv + off, vec2f(0.0), vec2f(1.0));
    let cd = sampleDilate(candUv, outSizeF, outMaxI);
    if (dot(cd.xy, cd.xy) > 1e-8) {
      let landUv = candUv + (1.0 - alpha) * cd.xy;
      let errPx = length((landUv - uv) * outSizeF);
      let score = errPx + cd.z * 0.25;
      if (errPx < 2.0 && (score < bestScore - 0.1 || cd.z + 0.03 < bestZ)) {
        bestVel = cd.xy;
        bestZ = cd.z;
        bestSent = cd.w;
        bestErr = errPx;
        bestScore = score;
      }
    }
  }

  // Bidirectional warping using exact velocity convention vel = prevUV - currUV.
  let uvPrev = uv + alpha * bestVel;
  let uvCurr = uv - (1.0 - alpha) * bestVel;
  let prevOff = uvPrev.x < 0.0 || uvPrev.x > 1.0 || uvPrev.y < 0.0 || uvPrev.y > 1.0;
  let currOff = uvCurr.x < 0.0 || uvCurr.x > 1.0 || uvCurr.y < 0.0 || uvCurr.y > 1.0;

  let colPrev = sampleColorClean(prevColorTex, uvPrev, outSizeF);
  let colCurr = sampleColorClean(currColorTex, uvCurr, outSizeF);

  var prevTrust = select(1.0, 0.0, prevOff);
  var currTrust = select(1.0, 0.0, currOff);

  // Occlusion & disocclusion rejection:
  if (bestSent < 0.5) {
    let dCurr = sampleDilate(uvCurr, outSizeF, outMaxI);
    let velGapPx = length((dCurr.xy - bestVel) * outSizeF);
    // If uvCurr is covered by a closer object in frame N than the tracked surface, prefer prevColor.
    if (dCurr.z + 0.025 < bestZ || velGapPx > 3.0) {
      currTrust *= 0.12;
    }
    if (hasPrevDepth && !prevOff) {
      let renderSize = max(ip.sizes.xy, vec2f(1.0));
      let renderMaxI = vec2i(renderSize) - vec2i(1, 1);
      let pR = clamp(vec2i(floor(uvPrev * renderSize)), vec2i(0), renderMaxI);
      let prevZ = depthToLogNorm(linearizeDepth(textureLoad(prevDepthTex, pR, 0)));
      // If uvPrev was occluded by a closer foreground object in frame N-1 (disoccluded in frame N), prefer currColor.
      if (prevZ + 0.025 < dCurr.z) {
        prevTrust *= 0.12;
      }
    }
  }

  let wPrev = (1.0 - alpha) * prevTrust;
  let wCurr = alpha * currTrust;
  let wSum = wPrev + wCurr;
  let tBlend = select(alpha, wCurr / wSum, wSum > 1e-4);

  let blended = karisInv(mix(karisFwd(colPrev), karisFwd(colCurr), tBlend));
  textureStore(outStorage, px, vec4f(cleanRgb(blended), 1.0));
}
`

/**
 * Creates a persistent, zero-GC WebGPU Image Upscaling Engine (Custom FSR/TSR + FSR 1 EASU + Perceptual RCAS).
 *
 * Persistent ping-pong `rgba16float` history textures are allocated once at `maxOutputSize` and
 * only grow if `input.outputSize` exceeds that capacity; dynamic `renderSize` changes never reallocate.
 */
export async function createTaa(
  device: GPUDevice,
  maxOutputSize: readonly [number, number],
  options: TaaOptions = {},
): Promise<TaaPass> {
  const useDepthHistory = options.depthHistory ?? true
  const usePreparedPath = options.prepared ?? true

  const [resolveModule, sharpenModule, interpModule, prepareModule, accumModule] = await Promise.all([
    shader(device, 'taa-resolve', RESOLVE_WGSL),
    shader(device, 'taa-sharpen', SHARPEN_WGSL),
    shader(device, 'taa-interp', INTERP_WGSL),
    shader(device, 'taa-prepare', PREPARE_WGSL),
    shader(device, 'taa-accumulate', ACCUM_WGSL),
  ])

  const prepareBindLayout = device.createBindGroupLayout({
    label: 'taa-prepare-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    ],
  })

  const accumBindLayout = device.createBindGroupLayout({
    label: 'taa-accumulate-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    ],
  })

  const resolveBindLayout = device.createBindGroupLayout({
    label: 'taa-resolve-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    ],
  })

  const sharpenBindLayout = device.createBindGroupLayout({
    label: 'taa-sharpen-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    ],
  })

  const interpBindLayout = device.createBindGroupLayout({
    label: 'taa-interp-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })

  const resolvePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [resolveBindLayout] })
  const interpPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [interpBindLayout] })
  const [resolvePipeline, easuPipeline, sharpenPipeline, interpDilatePipeline, interpFramePipeline, preparePipeline, accumPipeline] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'taa-resolve',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_resolve' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'fsr-easu',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_easu' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'fsr-rcas',
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharpenBindLayout] }),
      compute: { module: sharpenModule, entryPoint: 'cs_sharpen' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'taa-interp-dilate',
      layout: interpPipelineLayout,
      compute: { module: interpModule, entryPoint: 'cs_interp_dilate' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'taa-interp-frame',
      layout: interpPipelineLayout,
      compute: { module: interpModule, entryPoint: 'cs_interp_frame' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'taa-prepare',
      layout: device.createPipelineLayout({ bindGroupLayouts: [prepareBindLayout] }),
      compute: { module: prepareModule, entryPoint: 'cs_prepare' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'taa-accumulate',
      layout: device.createPipelineLayout({ bindGroupLayouts: [accumBindLayout] }),
      compute: { module: accumModule, entryPoint: 'cs_accumulate' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
  ])

  const sampler = device.createSampler({
    label: 'taa-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const uniformBuffer = device.createBuffer({
    label: 'taa-params',
    size: PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uniformRaw = new ArrayBuffer(PARAMS_BYTES)
  const uniformF32 = new Float32Array(uniformRaw)

  let capW = Math.max(1, Math.round(maxOutputSize[0]))
  let capH = Math.max(1, Math.round(maxOutputSize[1]))

  const makeTarget = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba16float', usage: historyUsage() })
  const makeMeta = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba8unorm', usage: metaUsage() })

  let histTex: [GPUTexture, GPUTexture] = [makeTarget('taa-hist-0', capW, capH), makeTarget('taa-hist-1', capW, capH)]
  let histView: [GPUTextureView, GPUTextureView] = [histTex[0].createView(), histTex[1].createView()]
  // Depth + luma-stability history (4 B/px on desktop/tablet; 1x1 dummy on phones for zero extra VRAM).
  const metaSize = (w: number, h: number): [number, number] => (useDepthHistory ? [w, h] : [1, 1])
  const [m0W, m0H] = metaSize(capW, capH)
  let metaTex: [GPUTexture, GPUTexture] = [makeMeta('taa-meta-0', m0W, m0H), makeMeta('taa-meta-1', m0W, m0H)]
  let metaView: [GPUTextureView, GPUTextureView] = [metaTex[0].createView(), metaTex[1].createView()]

  // 1x1 fallback textures when vis0/vis1/surfaceAux are omitted (keeps test callers zero-config).
  const dummyVis0Tex = device.createTexture({ label: 'taa-dummy-vis0', size: [1, 1], format: 'rgba32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyVis0Tex }, new Uint32Array([0, 0, 0, 0]), { bytesPerRow: 16 }, [1, 1])
  const dummyVis0View = dummyVis0Tex.createView()

  const dummyVis1Tex = device.createTexture({ label: 'taa-dummy-vis1', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyVis1Tex }, new Float32Array([0, 0, 0, 1]), { bytesPerRow: 16 }, [1, 1])
  const dummyVis1View = dummyVis1Tex.createView()

  const dummySurfAuxTex = device.createTexture({ label: 'taa-dummy-surfaux', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummySurfAuxTex }, new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0]), { bytesPerRow: 8 }, [1, 1])
  const dummySurfAuxView = dummySurfAuxTex.createView()

  const dummyReactiveTex = device.createTexture({ label: 'taa-dummy-reactive', size: [1, 1], format: REACTIVE_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyReactiveTex }, new Uint8Array([0]), { bytesPerRow: 1 }, [1, 1])
  const dummyReactiveView = dummyReactiveTex.createView()

  // Lazy-allocated continuous VFX/translucent reactive mask (`r8unorm`, 0 VRAM unless puffs/billows/froxels write to it).
  // Must match the active scene allocation dimensions exactly so targetFit shrink never mismatches render attachments.
  let reactiveTex: GPUTexture | null = null
  let reactiveView: GPUTextureView | null = null
  let reactiveCapW = 0
  let reactiveCapH = 0
  let frameReactiveActive = false
  const ensureReactiveTarget = (w: number, h: number): GPUTextureView => {
    const rw = Math.max(1, Math.round(w))
    const rh = Math.max(1, Math.round(h))
    if (!reactiveTex || !reactiveView || rw !== reactiveCapW || rh !== reactiveCapH) {
      reactiveTex?.destroy()
      reactiveCapW = rw
      reactiveCapH = rh
      reactiveTex = device.createTexture({
        label: 'taa-vfx-reactive',
        size: [reactiveCapW, reactiveCapH],
        format: REACTIVE_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
      reactiveView = reactiveTex.createView()
      prepBind = null
      resolveBinds = null
      cachedReactive = null
    }
    return reactiveView
  }

  // Lazy-allocate `taa-sharp` only when RCAS sharpening or 1:1 demodulation is actually used (saves 10+ MB on phones, #255).
  let sharpTex: GPUTexture | null = null
  let sharpView: GPUTextureView | null = null
  let sharpBinds: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedSharpDepth: GPUTextureView | null = null
  let cachedSharpVis1: GPUTextureView | null = null
  let cachedSharpSurfAux: GPUTextureView | null = null

  const getSharpBinds = (depth: GPUTextureView, vis1: GPUTextureView, surfAux: GPUTextureView): [GPUBindGroup, GPUBindGroup] => {
    if (!sharpTex || !sharpView) {
      sharpTex = makeTarget('taa-sharp', capW, capH)
      sharpView = sharpTex.createView()
      sharpBinds = null
    }
    if (!sharpBinds || cachedSharpDepth !== depth || cachedSharpVis1 !== vis1 || cachedSharpSurfAux !== surfAux) {
      cachedSharpDepth = depth
      cachedSharpVis1 = vis1
      cachedSharpSurfAux = surfAux
      sharpBinds = [
        device.createBindGroup({
          label: 'taa-sharpen-0',
          layout: sharpenBindLayout,
          entries: [
            { binding: 0, resource: histView[0] },
            { binding: 1, resource: sharpView },
            { binding: 2, resource: { buffer: uniformBuffer } },
            { binding: 3, resource: surfAux },
            { binding: 4, resource: depth },
            { binding: 5, resource: vis1 },
          ],
        }),
        device.createBindGroup({
          label: 'taa-sharpen-1',
          layout: sharpenBindLayout,
          entries: [
            { binding: 0, resource: histView[1] },
            { binding: 1, resource: sharpView },
            { binding: 2, resource: { buffer: uniformBuffer } },
            { binding: 3, resource: surfAux },
            { binding: 4, resource: depth },
            { binding: 5, resource: vis1 },
          ],
        }),
      ]
    }
    return sharpBinds
  }

  // Cached resolve bind groups for ping=0 and ping=1 so steady-state frames allocate zero bind groups.
  let cachedColor: GPUTextureView | null = null
  let cachedDepth: GPUTextureView | null = null
  let cachedVelocity: GPUTextureView | null = null
  let cachedVis0: GPUTextureView | null = null
  let cachedVis1: GPUTextureView | null = null
  let cachedSurfAux: GPUTextureView | null = null
  let cachedReactive: GPUTextureView | null = null
  let resolveBinds: [GPUBindGroup, GPUBindGroup] | null = null

  // The prepared path's render-size texture (16 B a render texel), grown to the largest render allocation seen; its
  // bind groups are cached on the views they read, so a steady frame makes none.
  let prepTex: GPUTexture | null = null
  let prepView: GPUTextureView | null = null
  let statTex: GPUTexture | null = null
  let statView: GPUTextureView | null = null
  let prepCapW = 0
  let prepCapH = 0
  let prepBind: GPUBindGroup | null = null
  let prepBindKey: readonly GPUTextureView[] = []
  let accumBinds: [GPUBindGroup, GPUBindGroup] | null = null
  let accumVelocity: GPUTextureView | null = null
  let accumPrep: GPUTextureView | null = null
  let accumStat: GPUTextureView | null = null
  let accumHist: GPUTextureView | null = null
  let lastPath: 'prepared' | 'legacy' | 'easu' = 'legacy'

  const ensurePrep = (w: number, h: number): { prep: GPUTextureView; stat: GPUTextureView } => {
    if (!prepTex || !statTex || w > prepCapW || h > prepCapH) {
      prepTex?.destroy()
      statTex?.destroy()
      const { size } = fittedAllocationSize([prepCapW, prepCapH], [w, h])
      prepCapW = size[0]
      prepCapH = size[1]
      prepTex = device.createTexture({
        label: 'taa-prepared',
        size: [prepCapW, prepCapH],
        format: 'rgba32uint',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      })
      statTex = device.createTexture({
        label: 'taa-prepared-stats',
        size: [prepCapW, prepCapH],
        format: 'rgba32uint',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      })
      prepView = prepTex.createView()
      statView = statTex.createView()
      prepBind = null
      accumBinds = null
    }
    return { prep: prepView!, stat: statView! }
  }

  const getPrepBind = (prep: GPUTextureView, stat: GPUTextureView, color: GPUTextureView, depth: GPUTextureView, vis0: GPUTextureView, vis1: GPUTextureView, surfAux: GPUTextureView, velocity: GPUTextureView, reactive: GPUTextureView): GPUBindGroup => {
    const key = [prep, stat, color, depth, vis0, vis1, surfAux, velocity, reactive]
    if (prepBind && key.every((v, i) => v === prepBindKey[i])) return prepBind
    prepBindKey = key
    prepBind = device.createBindGroup({
      label: 'taa-prepare-bg',
      layout: prepareBindLayout,
      entries: [
        { binding: 0, resource: color },
        { binding: 1, resource: depth },
        { binding: 2, resource: vis0 },
        { binding: 3, resource: vis1 },
        { binding: 4, resource: surfAux },
        { binding: 5, resource: velocity },
        { binding: 6, resource: { buffer: uniformBuffer } },
        { binding: 7, resource: prep },
        { binding: 8, resource: stat },
        { binding: 9, resource: reactive },
      ],
    })
    return prepBind
  }

  const getAccumBinds = (prep: GPUTextureView, stat: GPUTextureView, velocity: GPUTextureView): [GPUBindGroup, GPUBindGroup] => {
    if (accumBinds && accumPrep === prep && accumStat === stat && accumVelocity === velocity && accumHist === histView[0]) return accumBinds
    accumPrep = prep
    accumStat = stat
    accumVelocity = velocity
    accumHist = histView[0]
    const make = (from: 0 | 1): GPUBindGroup => {
      const to = from === 0 ? 1 : 0
      return device.createBindGroup({
        label: `taa-accumulate-${from}to${to}`,
        layout: accumBindLayout,
        entries: [
          { binding: 0, resource: prep },
          { binding: 1, resource: stat },
          { binding: 2, resource: histView[from] },
          { binding: 3, resource: histView[to] },
          { binding: 4, resource: sampler },
          { binding: 5, resource: { buffer: uniformBuffer } },
          { binding: 6, resource: metaView[from] },
          { binding: 7, resource: metaView[to] },
          { binding: 8, resource: velocity },
        ],
      })
    }
    accumBinds = [make(0), make(1)]
    return accumBinds
  }

  let readIdx: 0 | 1 = 0
  let historyValid = false
  let reallocs = 0
  let frames = 0
  let resets = 0
  let lastOutW = 0
  let lastOutH = 0
  let lastRenderW = 0
  let lastRenderH = 0
  let lastMode: 'tsr' | 'easu' = 'tsr'
  let lastDemodMode = false
  let lastTexture: GPUTexture = histTex[0]
  let destroyed = false

  const ensureCapacity = (outW: number, outH: number) => {
    if (outW <= capW && outH <= capH) return
    const { size } = fittedAllocationSize([capW, capH], [outW, outH])
    capW = size[0]
    capH = size[1]
    histTex[0].destroy()
    histTex[1].destroy()
    metaTex[0].destroy()
    metaTex[1].destroy()
    sharpTex?.destroy()
    sharpTex = null
    sharpView = null
    sharpBinds = null
    cachedSharpDepth = null
    cachedSharpVis1 = null
    cachedSharpSurfAux = null
    histTex = [makeTarget('taa-hist-0', capW, capH), makeTarget('taa-hist-1', capW, capH)]
    histView = [histTex[0].createView(), histTex[1].createView()]
    const [mw, mh] = metaSize(capW, capH)
    metaTex = [makeMeta('taa-meta-0', mw, mh), makeMeta('taa-meta-1', mw, mh)]
    metaView = [metaTex[0].createView(), metaTex[1].createView()]
    resolveBinds = null
    cachedColor = null
    cachedDepth = null
    cachedVelocity = null
    cachedVis0 = null
    cachedVis1 = null
    cachedSurfAux = null
    cachedReactive = null
    historyValid = false
    reallocs++
  }

  const getResolveBinds = (
    color: GPUTextureView,
    depth: GPUTextureView,
    velocity: GPUTextureView,
    vis0: GPUTextureView,
    vis1: GPUTextureView,
    surfAux: GPUTextureView,
    reactive: GPUTextureView,
  ): [GPUBindGroup, GPUBindGroup] => {
    if (
      resolveBinds &&
      cachedColor === color &&
      cachedDepth === depth &&
      cachedVelocity === velocity &&
      cachedVis0 === vis0 &&
      cachedVis1 === vis1 &&
      cachedSurfAux === surfAux &&
      cachedReactive === reactive
    ) {
      return resolveBinds
    }
    cachedColor = color
    cachedDepth = depth
    cachedVelocity = velocity
    cachedVis0 = vis0
    cachedVis1 = vis1
    cachedSurfAux = surfAux
    cachedReactive = reactive
    resolveBinds = [
      device.createBindGroup({
        label: 'taa-resolve-0to1',
        layout: resolveBindLayout,
        entries: [
          { binding: 0, resource: color },
          { binding: 1, resource: depth },
          { binding: 2, resource: velocity },
          { binding: 3, resource: histView[0] },
          { binding: 4, resource: histView[1] },
          { binding: 5, resource: sampler },
          { binding: 6, resource: { buffer: uniformBuffer } },
          { binding: 7, resource: metaView[0] },
          { binding: 8, resource: metaView[1] },
          { binding: 9, resource: vis0 },
          { binding: 10, resource: vis1 },
          { binding: 11, resource: surfAux },
          { binding: 12, resource: reactive },
        ],
      }),
      device.createBindGroup({
        label: 'taa-resolve-1to0',
        layout: resolveBindLayout,
        entries: [
          { binding: 0, resource: color },
          { binding: 1, resource: depth },
          { binding: 2, resource: velocity },
          { binding: 3, resource: histView[1] },
          { binding: 4, resource: histView[0] },
          { binding: 5, resource: sampler },
          { binding: 6, resource: { buffer: uniformBuffer } },
          { binding: 7, resource: metaView[1] },
          { binding: 8, resource: metaView[0] },
          { binding: 9, resource: vis0 },
          { binding: 10, resource: vis1 },
          { binding: 11, resource: surfAux },
          { binding: 12, resource: reactive },
        ],
      }),
    ]
    return resolveBinds
  }

  // Lazy-allocated optical-flow-free frame interpolation targets (0 VRAM unless `interpolateFrame` is invoked).
  let interpUbo: GPUBuffer | null = null
  const interpUniformRaw = new ArrayBuffer(INTERP_PARAMS_BYTES)
  const interpUniformF32 = new Float32Array(interpUniformRaw)
  let interpCapW = 0
  let interpCapH = 0
  let interpDilateTex: GPUTexture | null = null
  let interpDilateView: GPUTextureView | null = null
  let interpOutTex: GPUTexture | null = null
  let interpOutView: GPUTextureView | null = null
  let interpDummyTex: GPUTexture | null = null
  let interpDummyView: GPUTextureView | null = null

  const ensureInterpTargets = (w: number, h: number) => {
    if (!interpUbo) {
      interpUbo = device.createBuffer({
        label: 'taa-interp-params',
        size: INTERP_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
      interpDummyTex = device.createTexture({
        label: 'taa-interp-dummy',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture({ texture: interpDummyTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
      interpDummyView = interpDummyTex.createView()
    }
    if (!interpOutTex || w > interpCapW || h > interpCapH) {
      const { size } = fittedAllocationSize([interpCapW, interpCapH], [w, h])
      interpCapW = size[0]
      interpCapH = size[1]
      interpDilateTex?.destroy()
      interpOutTex?.destroy()
      interpDilateTex = makeTarget('taa-interp-dilate', interpCapW, interpCapH)
      interpDilateView = interpDilateTex.createView()
      interpOutTex = makeTarget('taa-interp-out', interpCapW, interpCapH)
      interpOutView = interpOutTex.createView()
    }
  }

  const self: TaaPass = {
    get texture() {
      return lastTexture
    },
    get interpTexture() {
      return interpOutTex
    },
    reactiveTarget(allocSize) {
      return ensureReactiveTarget(allocSize[0], allocSize[1])
    },
    setFrameReactive(active) {
      frameReactiveActive = Boolean(active)
    },
    interpolateFrame(encoder, input, timing) {
      if (destroyed) throw new Error('TaaPass was destroyed')
      const outW = Math.max(1, Math.round(input.outputSize[0]))
      const outH = Math.max(1, Math.round(input.outputSize[1]))
      const allocW = Math.max(1, Math.round(input.allocSize[0]))
      const allocH = Math.max(1, Math.round(input.allocSize[1]))
      const renderW = Math.max(1, Math.min(allocW, Math.round(input.renderSize[0])))
      const renderH = Math.max(1, Math.min(allocH, Math.round(input.renderSize[1])))
      const alpha = Math.max(0, Math.min(1, input.alpha ?? 0.5))
      const hasPrevDepth = Boolean(input.prevDepth)
      const flags = (input.reset ? 1 : 0) | (hasPrevDepth ? 2 : 0)

      ensureInterpTargets(outW, outH)

      interpUniformF32[0] = renderW
      interpUniformF32[1] = renderH
      interpUniformF32[2] = outW
      interpUniformF32[3] = outH
      interpUniformF32[4] = 1 / outW
      interpUniformF32[5] = 1 / outH
      interpUniformF32[6] = alpha
      interpUniformF32[7] = flags
      interpUniformF32[8] = 1 / renderW
      interpUniformF32[9] = 1 / renderH
      interpUniformF32[10] = 0
      interpUniformF32[11] = 0
      device.queue.writeBuffer(interpUbo!, 0, interpUniformRaw)

      const prevDepthView = input.prevDepth ?? input.depth
      const groupsX = (outW + 7) >> 3
      const groupsY = (outH + 7) >> 3

      const dilateBg = device.createBindGroup({
        label: 'taa-interp-dilate-bg',
        layout: interpBindLayout,
        entries: [
          { binding: 0, resource: { buffer: interpUbo! } },
          { binding: 1, resource: input.prevColor },
          { binding: 2, resource: input.currColor },
          { binding: 3, resource: input.velocity },
          { binding: 4, resource: input.depth },
          { binding: 5, resource: prevDepthView },
          { binding: 6, resource: interpDummyView! },
          { binding: 7, resource: sampler },
          { binding: 8, resource: interpDilateView! },
        ],
      })
      const p1 = encoder.beginComputePass(
        timing
          ? {
              label: 'taa-interp-dilate',
              timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex },
            }
          : { label: 'taa-interp-dilate' },
      )
      p1.setPipeline(interpDilatePipeline)
      p1.setBindGroup(0, dilateBg)
      p1.dispatchWorkgroups(groupsX, groupsY)
      p1.end()

      const frameBg = device.createBindGroup({
        label: 'taa-interp-frame-bg',
        layout: interpBindLayout,
        entries: [
          { binding: 0, resource: { buffer: interpUbo! } },
          { binding: 1, resource: input.prevColor },
          { binding: 2, resource: input.currColor },
          { binding: 3, resource: input.velocity },
          { binding: 4, resource: input.depth },
          { binding: 5, resource: prevDepthView },
          { binding: 6, resource: interpDilateView! },
          { binding: 7, resource: sampler },
          { binding: 8, resource: interpOutView! },
        ],
      })
      const p2 = encoder.beginComputePass(
        timing
          ? {
              label: 'taa-interp-frame',
              timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex },
            }
          : { label: 'taa-interp-frame' },
      )
      p2.setPipeline(interpFramePipeline)
      p2.setBindGroup(0, frameBg)
      p2.dispatchWorkgroups(groupsX, groupsY)
      p2.end()

      return interpOutView!
    },
    resolve(encoder, input, timing) {
      if (destroyed) throw new Error('TaaPass was destroyed')

      const outW = Math.max(1, Math.round(input.outputSize[0]))
      const outH = Math.max(1, Math.round(input.outputSize[1]))
      const allocW = Math.max(1, Math.round(input.allocSize[0]))
      const allocH = Math.max(1, Math.round(input.allocSize[1]))
      const renderW = Math.max(1, Math.min(allocW, Math.round(input.renderSize[0])))
      const renderH = Math.max(1, Math.min(allocH, Math.round(input.renderSize[1])))
      const mode: 'tsr' | 'easu' = input.mode === 'easu' ? 'easu' : 'tsr'
      const hasVis = Boolean(input.vis0 && input.vis1)
      const hasSurfAux = Boolean(input.surfaceAux)
      const activeReactiveView = input.reactive !== undefined ? input.reactive : (frameReactiveActive ? reactiveView : null)
      const hasReactive = Boolean(activeReactiveView)
      frameReactiveActive = false
      const demodMode = usesNativeDemod({
        depthHistory: useDepthHistory,
        hasSurfAux,
        hasVis,
        mode,
        renderW,
        renderH,
        outW,
        outH,
        jitter: input.jitter,
        disableDemod: input.disableDemod || hasReactive,
      })

      ensureCapacity(outW, outH)

      const sizeChanged = historyValid && (outW !== lastOutW || outH !== lastOutH)
      const modeChanged = historyValid && (mode !== lastMode || demodMode !== lastDemodMode)
      const doReset = mode === 'easu' || !historyValid || !!input.reset || sizeChanged || modeChanged
      if (doReset && mode === 'tsr') resets++

      const sharpness = Math.max(0, Math.min(1, input.sharpness ?? DEFAULT_SHARPNESS))

      uniformF32[0] = renderW
      uniformF32[1] = renderH
      uniformF32[2] = 1 / renderW
      uniformF32[3] = 1 / renderH
      uniformF32[4] = allocW
      uniformF32[5] = allocH
      uniformF32[6] = 1 / allocW
      uniformF32[7] = 1 / allocH
      uniformF32[8] = outW
      uniformF32[9] = outH
      uniformF32[10] = 1 / outW
      uniformF32[11] = 1 / outH
      uniformF32[12] = capW
      uniformF32[13] = capH
      uniformF32[14] = 1 / capW
      uniformF32[15] = 1 / capH
      uniformF32[16] = input.jitter[0]
      uniformF32[17] = input.jitter[1]
      uniformF32[18] = sharpness
      uniformF32[19] = doReset ? 1 : 0
      uniformF32[20] = useDepthHistory ? 1 : 0
      uniformF32[21] = hasVis ? 1 : 0
      uniformF32[22] = hasSurfAux ? 1 : 0
      uniformF32[23] = demodMode ? 1 : 0
      uniformF32[24] = frameRatio(input.dt ?? 0)
      uniformF32[25] = hasReactive ? 1 : 0
      device.queue.writeBuffer(uniformBuffer, 0, uniformRaw)

      const vis0 = input.vis0 ?? dummyVis0View
      const vis1 = input.vis1 ?? dummyVis1View
      const surfAux = input.surfaceAux ?? dummySurfAuxView
      const reactive = activeReactiveView ?? dummyReactiveView
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0
      const groupsX = (outW + 7) >> 3
      const groupsY = (outH + 7) >> 3
      const useSharpen = sharpness > 1e-4
      const runPass2 = useSharpen || demodMode

      const prepared = (input.prepared ?? usePreparedPath) && mode === 'tsr' && !demodMode
      lastPath = mode === 'easu' ? 'easu' : prepared ? 'prepared' : 'legacy'
      if (prepared) {
        // Render size first (where the clock starts), then the output-size accumulate (where it ends unless RCAS runs).
        const { prep, stat } = ensurePrep(allocW, allocH)
        const prepPass = encoder.beginComputePass(
          timing
            ? { label: PREPARE_PASS_DESC.label, timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } }
            : PREPARE_PASS_DESC,
        )
        prepPass.setPipeline(preparePipeline)
        prepPass.setBindGroup(0, getPrepBind(prep, stat, input.color, input.depth, vis0, vis1, surfAux, input.velocity, reactive))
        prepPass.dispatchWorkgroups((renderW + 7) >> 3, (renderH + 7) >> 3)
        prepPass.end()
        const accumPass = encoder.beginComputePass(
          timing && !runPass2
            ? { label: ACCUM_PASS_DESC.label, timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex } }
            : ACCUM_PASS_DESC,
        )
        accumPass.setPipeline(accumPipeline)
        accumPass.setBindGroup(0, getAccumBinds(prep, stat, input.velocity)[readIdx])
        accumPass.dispatchWorkgroups(groupsX, groupsY)
        accumPass.end()
      } else {
        const passDesc = mode === 'easu' ? EASU_PASS_DESC : RESOLVE_PASS_DESC
        const resolvePass = encoder.beginComputePass(
          timing
            ? {
                label: passDesc.label,
                timestampWrites: runPass2
                  ? { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex }
                  : timing,
              }
            : passDesc,
        )
        resolvePass.setPipeline(mode === 'easu' ? easuPipeline : resolvePipeline)
        resolvePass.setBindGroup(0, getResolveBinds(input.color, input.depth, input.velocity, vis0, vis1, surfAux, reactive)[readIdx])
        resolvePass.dispatchWorkgroups(groupsX, groupsY)
        resolvePass.end()
      }

      readIdx = writeIdx
      historyValid = mode === 'tsr'
      frames++
      lastOutW = outW
      lastOutH = outH
      lastRenderW = renderW
      lastRenderH = renderH
      lastMode = mode
      lastDemodMode = demodMode

      if (!runPass2) {
        lastTexture = histTex[writeIdx]
        return histView[writeIdx]
      }

      const sBinds = getSharpBinds(input.depth, vis1, surfAux)
      const sharpPass = encoder.beginComputePass(
        timing
          ? {
              label: 'fsr-rcas',
              timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex },
            }
          : SHARPEN_PASS_DESC,
      )
      sharpPass.setPipeline(sharpenPipeline)
      sharpPass.setBindGroup(0, sBinds[writeIdx])
      sharpPass.dispatchWorkgroups(groupsX, groupsY)
      sharpPass.end()

      lastTexture = sharpTex!
      return sharpView!
    },
    reset() {
      historyValid = false
    },
    stats() {
      return {
        reallocs,
        frames,
        resets,
        historyValid,
        depthHistory: useDepthHistory,
        mode: lastMode,
        capacity: [capW, capH] as const,
        outputSize: [lastOutW, lastOutH] as const,
        renderSize: [lastRenderW, lastRenderH] as const,
        path: lastPath,
      }
    },
    releaseTargets() {
      if (destroyed) return
      histTex[0].destroy()
      histTex[1].destroy()
      metaTex[0].destroy()
      metaTex[1].destroy()
      reactiveTex?.destroy(); reactiveTex = null; reactiveView = null; reactiveCapW = 0; reactiveCapH = 0
      sharpTex?.destroy(); sharpTex = null; sharpView = null; sharpBinds = null
      prepTex?.destroy(); prepTex = null; prepView = null
      statTex?.destroy(); statTex = null; statView = null; prepCapW = 0; prepCapH = 0; prepBind = null; accumBinds = null
      interpDilateTex?.destroy(); interpDilateTex = null; interpDilateView = null
      interpOutTex?.destroy(); interpOutTex = null; interpOutView = null; interpCapW = 0; interpCapH = 0
      capW = 1; capH = 1
      histTex = [makeTarget('taa-hist-0', 1, 1), makeTarget('taa-hist-1', 1, 1)]
      histView = [histTex[0].createView(), histTex[1].createView()]
      metaTex = [makeMeta('taa-meta-0', 1, 1), makeMeta('taa-meta-1', 1, 1)]
      metaView = [metaTex[0].createView(), metaTex[1].createView()]
      lastTexture = histTex[0]
      resolveBinds = null
      cachedColor = null; cachedDepth = null; cachedVelocity = null
      cachedVis0 = null; cachedVis1 = null; cachedSurfAux = null; cachedReactive = null
      cachedSharpDepth = null; cachedSharpVis1 = null; cachedSharpSurfAux = null
      accumVelocity = null; accumPrep = null; accumStat = null; accumHist = null
      historyValid = false
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      histTex[0].destroy()
      histTex[1].destroy()
      metaTex[0].destroy()
      metaTex[1].destroy()
      dummyVis0Tex.destroy()
      dummyVis1Tex.destroy()
      dummySurfAuxTex.destroy()
      dummyReactiveTex.destroy()
      reactiveTex?.destroy()
      reactiveTex = null
      reactiveView = null
      cachedReactive = null
      sharpTex?.destroy()
      sharpTex = null
      sharpView = null
      sharpBinds = null
      prepTex?.destroy()
      prepTex = null
      prepView = null
      statTex?.destroy()
      statTex = null
      statView = null
      prepBind = null
      accumBinds = null
      interpDilateTex?.destroy()
      interpDilateTex = null
      interpDilateView = null
      interpOutTex?.destroy()
      interpOutTex = null
      interpOutView = null
      interpDummyTex?.destroy()
      interpDummyTex = null
      interpDummyView = null
      interpUbo?.destroy()
      interpUbo = null
      uniformBuffer.destroy()
      resolveBinds = null
      cachedColor = null
      cachedDepth = null
      cachedVelocity = null
      cachedVis0 = null
      cachedVis1 = null
      cachedSurfAux = null
      cachedSharpDepth = null
      cachedSharpVis1 = null
      cachedSharpSurfAux = null
    },
  }

  return self
}

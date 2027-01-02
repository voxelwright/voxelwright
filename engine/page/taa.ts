// WebGPU temporal super-resolution, spatial EASU and optional perceptual RCAS.
// Both temporal paths use the same reconstruction and history validation. The prepared
// path caches render-pixel neighbourhoods in shared memory (using a compact rg32uint
// stat target when depthHistory is off); the single pass supports unjittered native
// irradiance demodulation and the `?tsr=legacy` fallback.
// Inputs occupy the top-left active rectangle. History is full output size, scene-linear HDR.
import { shader, type Camera, type V3 } from '../probe/gpu.ts'
import { VIS_SURF_TAG_WGSL } from './march-trace.ts'
import {
  DT_BLEND_WGSL,
  dtSampleCap,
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
  createUpscaleJitter,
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
  /** Allocate `rg32uint` depth, stability and subpixel luminance histories (default `true`; disable on phones to save VRAM). */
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
  /** Unjittered camera pair used for the motion vectors. Omit both for a screen-space source. */
  view?: Camera
  prevView?: Camera | null
  prevAspect?: number
  /** Marched depth units per world cell. Raster depth stays in world cells. */
  marchScale?: number
  /** Glow's most recent exposure (first f32, COPY_SRC). Input and history stay scene-linear. */
  exposureBuffer?: GPUBuffer | null
  /** Omit on edits or when geometry changes are unknown. Streaming may replace nearby sectors. */
  voxelHistory?: 'steady' | 'streaming'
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
  /** Seconds since the last rendered frame (not scaled by slow motion); a 60 Hz frame when left out. Static sample budgets retain a minimum number of frames at low refresh rates. */
  dt?: number
  /** Optional perceptual FSR RCAS sharpening strength in `[0, 1]` (default `0.30`; `0` skips sharpening). */
  sharpness?: number
  /** Upscaling pipeline mode: `'tsr'` (temporal reconstruction, default) or `'easu'` (spatial FSR 1 EASU only). */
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
  /** Whether depth, stability and subpixel luminance history is allocated. */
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
const PARAMS_FLOATS = 40
const PARAMS_BYTES = PARAMS_FLOATS * 4
const RESOLVE_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-resolve' }
const EASU_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-easu' }
const SHARPEN_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-rcas' }
const PREPARE_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-prepare' }
const ACCUM_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-accumulate' }

/** Deterministic WGSL f16 header for shader-f16 capable GPUs (Intel Gen12+, Apple Silicon, AMD RDNA3). */
function withF16(canF16: boolean, body: string): string {
  return canF16
    ? `enable f16;\nalias h3 = vec3<f16>;\nalias h4 = vec4<f16>;\n${body}`
    : `alias h3 = vec3f;\nalias h4 = vec4f;\n${body}`
}
// Functions, not constants: `GPUTextureUsage` exists only in a browser, and Node imports this module for its dt helpers.
const historyUsage = () =>
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.RENDER_ATTACHMENT |
  GPUTextureUsage.COPY_SRC
const metaUsage = () =>
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING

// Compose current view rays with the previous camera once per frame. Subtract city-sized eyes
// in doubles before writing the 3x4 transform. For q = (ndc.x * z, ndc.y * z, z, 1), the three
// dot products give previous clip x,y (in signed half-UV units) and previous view depth.
function putCameraRow(dst: Float32Array, i: number, view: Camera, prev: Camera, aspect: number, axis: V3, scale: number) {
  const x = axis[0] * scale, y = axis[1] * scale, z = axis[2] * scale
  const { right, up, forward, eye, tanHalf } = view
  dst[i] = (right[0] * x + right[1] * y + right[2] * z) * tanHalf * aspect
  dst[i + 1] = (up[0] * x + up[1] * y + up[2] * z) * tanHalf
  dst[i + 2] = forward[0] * x + forward[1] * y + forward[2] * z
  dst[i + 3] = (eye[0] - prev.eye[0]) * x + (eye[1] - prev.eye[1]) * y + (eye[2] - prev.eye[2]) * z
}

// Roll, jitter and FOV alone cannot change view-space depth. Avoid
// projecting every output sample again if the depth axis did not move.
function changesViewDepth(view: Camera, prev: Camera): boolean {
  for (let i = 0; i < 3; i++) {
    if (view.eye[i] !== prev.eye[i] || view.forward[i] !== prev.forward[i]) return true
  }
  return false
}

const COMMON_WGSL = /* wgsl */ `
struct TaaParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // x: current sample cap, y: moving sample cap, z: previous exposure, w: upscale blend
  sampleInfo: vec4f,
  // xy: active outputSize, zw: 1 / outputSize
  outputInfo: vec4f,
  // xy: persistent history/output capacity, zw: 1 / capacity
  capInfo: vec4f,
  // xy: pixel jitter in render-res pixels, z: RCAS sharpness (0..1), w: reset flag (1 = reset, 0 = normal)
  jitterFlags: vec4f,
  // x: subpixel sampling active, y: visibility (0 absent, 1 present, 2 streaming, 3 steady), z: hasSurfAux (surfaceAux bound), w: demodMode (1 = native 1:1 irradiance demodulation active)
  metaFlags: vec4f,
  // x: frame ratio (dt * 60, clamped [0.25, 4]): every per-frame keep-factor below is raised to it;
  // y: hasReactive, z: previous frame's sample cap, w: march units per cell (0 without a camera pair)
  timeInfo: vec4f,
  prevX: vec4f,
  prevY: vec4f,
  prevZ: vec4f,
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

// Log depth over 0.5..131072, so rejecting a relative separation costs one subtraction.
fn depthToLogNorm(linZ: f32) -> f32 {
  return clamp((log2(max(linZ, 0.5)) + 1.0) / 18.0, 0.0, 1.0);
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

`

const TEMPORAL_WGSL = /* wgsl */ `
// Compare current and historical colours at the same adaptation gain. The ping-pong
// textures themselves contain radiance, so there is no exposure ratio to compound.
fn workExposure() -> f32 {
  let x = params.sampleInfo.z;
  return select(1.0, x, x >= 0.05 && x <= 16.0);
}
fn workFwd(c: vec3f) -> vec3f { return karisFwd(c * workExposure()); }
fn workInv(c: vec3f) -> vec3f { return cleanRgb(karisInv(c) / workExposure()); }

fn unknownMotion(v: vec2f) -> bool { return !all(abs(v) < vec2f(1.5)); }

// Sum differences to the eight neighbours. Smooth camera motion cancels
// across the footprint, including the linear expansion of a dolly. A wire
// with the sky's depth still leaves a residual. Ignore the (2,2) sentinel
// and allow for half-float rounding on long vectors.
fn motionDelta(own: vec2f, neighbour: vec2f) -> vec2f {
  return select(own - neighbour, vec2f(0.0), unknownMotion(neighbour));
}
fn separateMotion(own: vec2f, sum: vec2f) -> bool {
  let delta = sum * params.outputInfo.xy;
  let motion = own * params.outputInfo.xy;
  return dot(delta, delta) > 0.10 + 0.000016 * dot(motion, motion);
}

// Where motion separates two depths, track the foreground for the
// silhouette's whole footprint. Motion alone (a blended, depthless wire)
// has no reliable owner, and cannot safely carry old detail forward.
const LAYER_GAP = 0.008;
fn followFront(separate: bool, gap: f32, bypass: bool) -> bool {
  return separate && gap > LAYER_GAP && !bypass;
}
fn colourCorrelation(moment: vec2f, mu: vec3f, sigma: vec3f) -> vec2f {
  let cov = moment - mu.x * mu.yz;
  return clamp(cov / max(vec2f(1e-6), sigma.x * sigma.yz), vec2f(-1.0), vec2f(1.0));
}

// A compact, signed Lanczos reconstruction. Distance in output pixels sets which
// phases carry information. Keep a separate positive estimate for a sparse footprint.
fn tapWeights(d: vec2f, scale: vec2f) -> vec2f {
  let r = d * scale;
  let d2 = dot(r, r);
  let bilinear = max(vec2f(0.0), 1.0 - abs(d));
  return vec2f(lanczos2Fast(d2, 0.5, 2.0), bilinear.x * bilinear.y);
}
fn reconstruct(sum: vec3f, weight: f32, fallback: vec3f, lo: vec3f, hi: vec3f) -> vec3f {
  let sharp = clamp(sum / max(weight, 1e-4), lo, hi);
  return mix(fallback, sharp, smoothstep(0.02, 0.24, weight));
}

// Only damp signed taps on another face. The positive estimate must
// preserve coverage of both sides when the history is rejected.
fn faceWeight(a: u32, b: u32) -> vec2f {
  return vec2f(select(1.0, 0.15, a != 0u && b != 0u && a != b), 1.0);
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
  let limit = select(mu - boxMin, boxMax - mu, d >= vec3f(0.0));
  let t = limit / max(abs(d), vec3f(1e-6));
  let tc = clamp(min(t.x, min(t.y, t.z)), 0.0, 1.0);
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

// The full path reconstructs detail on the denser luminance grid below.
// Keep colour and confidence on the native grid. On devices without the
// extra history, retain the 5-tap Catmull-Rom reconstruction of colour on edges
// and fast-path flat/smooth regions to 1-tap hardware bilinear (#1880).
// Isoluminant stripes have no useful luminance signal. Reconstruct those
// with a sharper Keys cubic, including when the denser history is present.
override DENSE_HISTORY: bool = true;

fn histWorkFwd(c: vec3f, exp: f32) -> vec3f {
  let s = max(c, vec3f(0.0)) * exp;
  return s / (1.0 + ycocgLuma(s));
}

fn fetchHistory(prevUV: vec2f, outSize: vec2f, invCap: vec2f, chroma: bool, flat: bool) -> vec4f {
  let pos = prevUV * outSize;
  let exp = workExposure();
  if ((DENSE_HISTORY && !chroma) || (!DENSE_HISTORY && flat && !chroma)) {
    let sp = clamp(pos, vec2f(0.5), outSize - 0.5);
    let s = textureSampleLevel(historyIn, linSamp, sp * invCap, 0.0);
    return vec4f(histWorkFwd(s.rgb, exp), clamp(select(0.0, s.a, s.a >= 0.0 && s.a <= 1.0), 0.0, 1.0));
  }
  let texPos1 = floor(pos - 0.5) + 0.5;
  let f = pos - texPos1;

  // Exact cubic identity when prevUV lands on a texel center (static camera / integer motion):
  // w0 = w2 = w3 = 0, w1 = 1 -> 1 textureLoad instead of 5 bicubic bilinear fetches (20 texels).
  if (all(min(f, 1.0 - f) < vec2f(0.001))) {
    let sp = clamp(vec2i(floor(pos)), vec2i(0), vec2i(outSize) - vec2i(1, 1));
    let s = textureLoad(historyIn, sp, 0);
    let conf = clamp(select(0.0, s.a, s.a >= 0.0 && s.a <= 1.0), 0.0, 1.0);
    return vec4f(histWorkFwd(s.rgb, exp), conf);
  }

  let k = select(0.5, 0.75, chroma);
  let w0 = -k * f * (1.0 - f) * (1.0 - f);
  let w1 = 1.0 + f * f * (k - 3.0 + (2.0 - k) * f);
  let w2 = f * (k + f * (3.0 - 2.0 * k + (k - 2.0) * f));
  let w3 = -k * f * f * (1.0 - f);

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

  let k0 = histWorkFwd(s0.rgb, exp);
  let k1 = histWorkFwd(s1.rgb, exp);
  let k2 = histWorkFwd(s2.rgb, exp);
  let k3 = histWorkFwd(s3.rgb, exp);
  let k4 = histWorkFwd(s4.rgb, exp);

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

// Keep depth, plane ID, the local luminance range and recent sign changes in
// the first word. The second holds four subpixel luminances, never exposed.
// 11 log depth bits give 0.61% steps versus the 5% minimum rejection interval.
fn storeMeta(px: vec2i, depth: f32, tag: u32, rangeY: vec2f, state: u32, sub: vec4f, reactive: f32) {
  if (DENSE_HISTORY) {
    let y = clamp(rangeY, vec2f(0.0), vec2f(1.0));
    let scene = y / max(y + (1.0 - y) * workExposure(), vec2f(1e-5));
    // An inverted interval cannot be a luminance range. Use it for the
    // strength of a reactive layer, which carries the background's motion.
    let bounds = select(vec2u(round(scene * 31.0)), vec2u(max(1u, u32(round(reactive * 31.0))), 0u), reactive > 0.0);
    let bits = u32(round(depth * 2047.0)) | (tag << 11u) | (state << 19u) | (bounds.x << 22u) | (bounds.y << 27u);
    // Below -1 the shoulder turns over and would pack black as the brightest code.
    let y4 = max(sub, vec4f(0.0));
    textureStore(metaOut, px, vec4u(bits, pack4x8unorm(y4 / (1.0 + y4)), 0u, 0u));
  }
}

// One word per output pixel stores the four luminances at (+/-0.25, +/-0.25).
// Ordinary history only keeps their average. Repeated fractional reprojection
// low-passes that image every frame. A half-pixel pan here is an exact shift.
// Pack/display in scene-linear units with a reversible shoulder for highlights.
fn loadSub(p: vec2i) -> vec4f {
  let q = clamp(p, vec2i(0), vec2i(params.outputInfo.xy) - 1);
  return unpack4x8unorm(textureLoad(metaIn, q, 0).y);
}

// Each invocation shifts both rows (or both columns) in parallel. For offsets
// up to one subpixel the entire cubic support fits into three adjacent pairs.
fn shiftPair(a: vec4f, b: vec4f, c: vec4f, left: vec4f, right: vec4f, delta: f32) -> vec4f {
  let f = abs(delta);
  let g = 1.0 - f;
  let slope = select(left - right, right - left, delta >= 0.0);
  let mid = select(left, right, delta >= 0.0);
  let outer = select(a, c, delta >= 0.0);
  let t = f * f * (3.0 - 2.0 * f);
  let tangent = fma(vec4f(g), slope, f * (b - outer));
  let v = fma(vec4f(0.64 * f * g), tangent, fma(vec4f(t), mid - b, b));
  // Bound the cubic before the inverse shoulder turns ringing into a bright
  // outlier. Leave a few code steps for phase detail, tapering to zero in HDR.
  let hi = max(b, mid);
  return clamp(v, max(min(b, mid) - 0.012, vec4f(0.0)), hi + 0.018 * (1.0 - hi));
}

fn subRow(p: vec2i, delta: f32) -> vec4f {
  if (abs(delta) < 0.002) { return loadSub(p); }
  let a = loadSub(p - vec2i(1, 0));
  let b = loadSub(p);
  let c = loadSub(p + vec2i(1, 0));
  return shiftPair(a, b, c, vec4f(a.y, b.x, a.w, b.z), vec4f(b.y, c.x, b.w, c.z), delta);
}

fn subHistory(prevUV: vec2f) -> vec4f {
  let pos = prevUV * params.outputInfo.xy;
  let p = vec2i(floor(pos));
  let delta = 2.0 * fract(pos) - 1.0;
  // Integer motion (including a still view) is an exact copy of one quartet.
  if (all(abs(delta) < vec2f(0.002))) { return loadSub(p); }
  // Pure horizontal motion (3 loads instead of 9).
  if (abs(delta.y) < 0.002) { return subRow(p, delta.x); }
  let a = subRow(p - vec2i(0, 1), delta.x);
  let b = subRow(p, delta.x);
  let c = subRow(p + vec2i(0, 1), delta.x);
  return shiftPair(a, b, c, vec4f(a.zw, b.xy), vec4f(b.zw, c.xy), delta.y);
}

fn subWeights(d: vec2f) -> vec4f {
  // Expand 1 - 2 * |d + (+/-0.25, +/-0.25)|² for all four samples.
  let k = 0.75 - 2.0 * dot(d, d);
  let w = max(vec4f(k - d.x, k + d.x, k - d.x, k + d.x)
    + vec4f(-d.y, -d.y, d.y, d.y), vec4f(0.0));
  return w * w;
}

// A still frame moves a quadrant 2% of the way to its sample. Up to 25 codes
// away that is less than half a code and rounds to nothing, so on its own the
// quadrant never reaches new light (#3121). histY is the luminance of the
// colour history, which holds the quartet's mean from before it was rounded.
// It is negative where that is not so. Give the rounding back before the
// update, first to the quadrants this phase moves the same way.
fn accumulateSub(prevUV: vec2f, renderPos: vec2f, taps: vec4f, prior: f32, histY: f32) -> vec4f {
  // Reproject before computing the four tap weights. Keeping those
  // vectors live across the cubic raises register pressure on integrated GPUs.
  let code = subHistory(prevUV);
  let scale = params.outputInfo.xy * params.renderInfo.zw;
  let d = -fract(renderPos - params.jitterFlags.xy - 0.5) * scale;
  let a = subWeights(d);
  let b = subWeights(d + vec2f(scale.x, 0.0));
  let c = subWeights(d + vec2f(0.0, scale.y));
  let e = subWeights(d + scale);
  let lum = taps / (max(1.0 - taps, vec4f(1e-4)) * workExposure());
  let sum = a * lum.x + b * lum.y + c * lum.z + e * lum.w;
  let w = a + b + c + e;
  var old = code / max(1.0 - code, vec4f(1.0 / 255.0));
  if (histY >= 0.0 && all(abs(2.0 * fract(prevUV * params.outputInfo.xy) - 1.0) < vec2f(0.002))) {
    let lost = histY / (max(1.0 - histY, 1e-4) * workExposure()) - dot(old, vec4f(0.25));
    // Rounding took at most half a code from each quadrant and never made one
    // negative. What does not fit in the first ones goes to the others.
    let halfCode = (1.0 + old) * (1.0 + old) / 510.0;
    let room = select(halfCode, min(halfCode, old), lost < 0.0);
    let give = min(abs(lost), dot(room, vec4f(0.25)));
    let share = max((sum - old * w) * sign(lost), vec4f(0.0)) + 0.001 * (old + 0.004);
    let first = min(give * share / dot(share, vec4f(0.25)), room);
    let left = room - first;
    let rest = min(1.0, max(0.0, give - dot(first, vec4f(0.25))) / max(dot(left, vec4f(0.25)), 1e-9));
    old = max(old + sign(lost) * (first + left * rest), vec4f(0.0));
  }
  return old + (sum - old * w) * min(0.95, 1.3 / max(prior, 1.0));
}

struct Surface {
  depth: f32,
  span: f32,
  vel: vec2f,
  tag: u32,
  marched: bool,
  divergent: bool,
  mixed: bool,
  albedoEdge: f32,
  reactive: f32,
  effect: bool,
}

struct ColourFit {
  corr: vec2f,
  lo: vec2f,
  hi: vec2f,
}

struct Footprint {
  taps: vec4f,
  // colourFit reads the correlation from here. cs_accumulate holds its 4-bit fields as one whole number in a float:
  // from plain bits the driver decodes early, holds six values across accumulateSub and spills 16 B (#2855).
  fitCode: f32,
  corr: vec2f,
  colour: vec3f,
  spatial: vec3f,
  weight: f32,
  mean: vec3f,
  sigma: vec3f,
  lo: vec3f,
  hi: vec3f,
}

// The projection is relative to the current eye. Test at the actual jittered sample
// that supplied the vector. A moving object or a virtual reflection can have a different
// trajectory. In that case the camera cannot tell us its previous depth.
fn expectedDepth(s: Surface, centerI: vec2i) -> f32 {
  let units = params.timeInfo.w;
  var expected = s.depth;
  if (units > 0.0 && s.depth < 0.978) {
    let uv = (vec2f(centerI) + 0.5 + params.jitterFlags.xy) * params.renderInfo.zw;
    let ndc = (uv - 0.5) * vec2f(2.0, -2.0);
    let z = exp2(s.depth * 18.0 - 1.0);
    let q = vec4f(ndc * z, z, select(1.0, units, s.marched));
    let prevZ = dot(q, params.prevZ);
    if (prevZ <= 1e-4) {
      expected = -1.0;
    } else {
      let cameraUV = 0.5 + vec2f(dot(q, params.prevX), dot(q, params.prevY)) / prevZ;
      let delta = abs(cameraUV - (uv + s.vel)) * params.renderInfo.xy;
      if (max(delta.x, delta.y) <= 1.0) { expected = depthToLogNorm(prevZ); }
    }
  }
  return expected;
}

struct Validation {
  stretch: f32,
  reject: f32,
  shading: f32,
  keepDetail: f32,
  state: u32,
  left: f32,
  was: f32, // how deep this surface lay in the last picture
}

// Jitter can swap the visible side of a corner. Find the same plane at its
// expected depth in the opposite frame. At a still grazing edge, streaming
// can change which facets were sampled. In that case each depth must fit
// the range of the other frame. An edit always needs the exact match.
fn sameBoundary(
  p: vec2i, outMax: vec2i, tag: u32, depth: f32, centerI: vec2i, oldTag: u32, oldDepth: f32, grazing: bool,
) -> bool {
  var nearest = vec2f(1.0);
  var farthest = vec2f(0.0);
  let renderMax = vec2i(params.renderInfo.xy) - 1;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let offset = vec2i(x, y);
      let bits = textureLoad(metaIn, clamp(p + offset, vec2i(0), outMax), 0).x;
      let z = f32(bits & 2047u) / 2047.0;
      if (((bits >> 11u) & 255u) == tag && abs(z - depth) < 0.004) { return true; }
      if (oldTag != 0u || grazing) {
        let near = nearbySurface(clamp(centerI + offset, vec2i(0), renderMax));
        if (oldTag != 0u && u32(near.y) == oldTag && abs(near.x - oldDepth) < 0.004) { return true; }
        nearest = min(nearest, vec2f(z, near.x));
        farthest = max(farthest, vec2f(z, near.x));
      }
    }
  }
  let targets = vec2f(depth, oldDepth);
  return grazing && all(targets >= nearest - 0.004) && all(targets <= farthest + 0.004);
}

// A cubic tap can include a moving wire even when the central sample
// was clear. Never lock its trail as a strand missed by the current jitter.
fn wasMovingEdge(p: vec2i, outMax: vec2i) -> bool {
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let bits = textureLoad(metaIn, clamp(p + vec2i(x, y), vec2i(0), outMax), 0).x;
      if (((bits >> 19u) & 7u) == 7u) { return true; }
    }
  }
  return false;
}

// The same for a mesh: a body or a car, its edge or all of it, never the voxels round it (a plane of theirs has a tag). A
// street's own edges move with its walls as the eye goes by, and those keep their detail. Costs no new memory:
// accumulateSub reads the same nine texels.
fn leftByMesh(p: vec2i, outMax: vec2i, tag: u32, still: bool) -> bool {
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let bits = textureLoad(metaIn, clamp(p + vec2i(x, y), vec2i(0), outMax), 0).x;
      let mesh = ((bits >> 11u) & 255u) == 0u;
      if (((bits >> 19u) & 7u) == 7u && (mesh || tag == 0u)) { return true; }
      if (mesh && tag != 0u && !still) { return true; }
    }
  }
  return false;
}

// Whether the light on this ground has just changed: a shadow's edge went over it (#3308). A shadow has no depth or tag to
// tell it by, and from one pixel a crack missed by this frame's samples looks the same. So look to each side, on the same
// plane only, at the depth it had before the camera moved. Past the edge's own blur, four samples away, the last picture was
// all brighter, or all darker, than it is here. That is so beside paint and beside a shadow that stands still, too. But only
// an edge that moved had that light nearer by as well, one to three samples away, where it is gone now. Each place looked at
// is taken to have moved as the centre did: a known limit at a steep slope close by, and beside another surface.
const BESIDE = array<vec2f, 8>(vec2f(4.0, 0.0), vec2f(-4.0, 0.0), vec2f(0.0, 4.0), vec2f(0.0, -4.0),
  vec2f(2.83, 2.83), vec2f(-2.83, 2.83), vec2f(2.83, -2.83), vec2f(-2.83, -2.83));
fn leftByLight(s: Surface, cur: Footprint, depth: f32, prevUV: vec2f, renderPos: vec2f) -> bool {
  let outMax = vec2i(params.outputInfo.xy) - 1;
  let renderMax = vec2i(params.renderInfo.xy) - 1;
  let jitter = params.jitterFlags.xy;
  let exposure = workExposure();
  let own = clamp(vec2i(floor(renderPos - jitter)), vec2i(0), renderMax);
  let here = vec2i(floor(prevUV * params.outputInfo.xy));
  for (var i = 0u; i < 8u; i++) {
    let far = (prevUV + BESIDE[i] * params.renderInfo.zw) * params.outputInfo.xy;
    let bits = textureLoad(metaIn, clamp(vec2i(floor(far)), vec2i(0), outMax), 0).x;
    if (((bits >> 11u) & 255u) != s.tag || abs(f32(bits & 2047u) / 2047.0 - depth) > 0.012) { continue; }
    let y = vec2f(vec2u(bits >> 22u, bits >> 27u) & vec2u(31u)) / 31.0;
    let den = max(1.0 + y * (exposure - 1.0), vec2f(1e-5));
    let old = y * exposure / den + vec2f(-0.55 / 31.0, 0.55 / 31.0) * exposure / (den * den);
    // An inverted range is a reactive layer's strength, not light.
    if (y.x > y.y || (old.x <= cur.hi.x && old.y >= cur.lo.x)) { continue; }
    for (var n = 0u; n < 3u; n++) {
      let tap = clamp(vec2i(floor(renderPos + BESIDE[i] * (0.3 + 0.25 * f32(n)) - jitter)), vec2i(0), renderMax);
      let now = ycocgLuma(loadKarisClamped(tap, renderMax));
      // The very spot this sample shows, in the last picture, and half a pixel nearer the centre: the stored picture is a pixel
      // wide, so right beside an edge that stands still it would hold some of the light from the other side.
      let before = ((vec2f(tap) + 0.5 + jitter) * params.renderInfo.zw + s.vel) * params.outputInfo.xy - BESIDE[i] * 0.125;
      // Not the pixel itself: a thin line this frame missed, as bright as a wider one beside it, would pass for old light.
      let spot = vec2i(floor(before));
      if (all(tap == own) || all(spot == here)) { continue; }
      let sub = loadSub(spot);
      let lit = sub * exposure / max(1.0 + sub * (exposure - 1.0), vec4f(1e-5));
      let mean = dot(lit, vec4f(0.25));
      // On a strong texture one sample can still have the old light, however far it is from the mean here.
      if (mean >= old.x && mean <= old.y && (now < old.x || now > old.y)
        && abs(now - cur.mean.x) < 0.75 * abs(mean - cur.mean.x)) { return true; }
    }
  }
  return false;
}

fn validateHistory(s: Surface, cur: Footprint, centerI: vec2i, prevUV: vec2f, histY: f32) -> Validation {
  var stretch = 0.0;
  var reject = select(0.0, 1.0, s.divergent);
  var shading = 0.0;
  var keep = 0.0;
  var state = 0u;
  var left = 0.0;
  var was = s.depth;
  if (DENSE_HISTORY) {
    let outMax = vec2i(params.outputInfo.xy) - 1;
    let texel = clamp(vec2i(floor(prevUV * params.outputInfo.xy)), vec2i(0), outMax);
    let bits = textureLoad(metaIn, texel, 0).x;
    let tag = (bits >> 11u) & 255u;
    let storedZ = f32(bits & 2047u) * (1.0 / 2047.0);
    let expected = expectedDepth(s, centerI);
    was = expected;
    let gap = abs(expected - storedZ);
    // For small changes d(log z) ~= dz/z. A forward camera move spreads
    // one old sample over a larger footprint on the next frame.
    stretch = max(0.0, expected - s.depth) * 12.47665; // 18 * ln(2)
    // Allow a one-texel depth slope on a grazing surface, never the entire interval
    // between near and far layers. 0.004..0.012 in log units is a 5..16% separation.
    let tolerance = min(s.span * 0.5, 0.008);
    reject = max(reject, smoothstep(0.004, 0.012, gap - tolerance));
    if (s.tag != tag && (params.metaFlags.w > 0.5 || (s.tag != 0u && tag != 0u))) {
      // Use the same owner for colour, depth and plane validation, including still-camera edits.
      reject = 1.0;
    }

    // A lighting step tends to shift both dark and light samples together. A
    // subpixel edge repeatedly vanishes from one end of the range as we jitter.
    // Evaluate the range at one exposure, allowing for its quantization step.
    let y = vec2f(vec2u(bits >> 22u, bits >> 27u) & vec2u(31u)) / 31.0;
    let den = 1.0 + y * (workExposure() - 1.0);
    let oldRange = y * workExposure() / den;
    let delta = vec2f(cur.lo.x, cur.hi.x) - oldRange;
    let margin = (0.55 / 31.0) * workExposure() / (den * den);
    let shift = max(min(delta.x - margin.x, delta.y - margin.y),
                    min(-delta.x - margin.x, -delta.y - margin.y));
    // A bright strand leaving as a dark one enters can move both bounds
    // without changing the background. Check for that shared endpoint too.
    let sharedEnd = min(abs(cur.hi.x - oldRange.x) - margin.x, abs(cur.lo.x - oldRange.y) - margin.y);
    shading = smoothstep(0.007, 0.036, min(shift, sharedEnd)) * smoothstep(0.06, 0.15, abs(delta.x + delta.y));

    // On uncovering the background, its current mask is empty. Drop the
    // previous subpixel samples before a moving particle can leave a trail.
    let wasReactive = y.x > y.y;
    if (wasReactive) { shading = smoothstep(0.04, 0.15, y.x - select(0.0, s.reactive, s.effect)); }

    let prevState = (bits >> 19u) & 7u;
    let prevSign = prevState & 3u;
    // Jitter can alternate between two layers of one edge. While moving,
    // also require a depth match so a newly uncovered wall stays clean.
    let edge = s.span > 0.012 || s.mixed;
    let stationary = !s.divergent && all(abs(s.vel * params.outputInfo.xy) < vec2f(0.05))
        && abs(expected - s.depth) < 0.004 && any(abs(params.jitterFlags.xy) > vec2f(1e-4));
    let stillEdge = stationary && edge;
    let sameCorner = gap < 0.004 && (edge || prevState == 3u) && s.tag != 0u && tag != 0u
        && (all(abs(delta) < margin + 0.008) || (stationary && !wasReactive && !s.effect));
    let boundary = (prevSign == 3u || (stillEdge && !wasReactive && !s.effect)) && edge && (stationary || gap < 0.004);
    // A distant strip can be narrower than a sample. Different phases
    // can see disjoint sets of faces at different depths along one street.
    let stable = stationary && !wasReactive && !s.effect;
    let steadyEdge = stable && edge && prevState == 3u;
    let grazing = steadyEdge && params.metaFlags.y > 1.5 && gap < s.span + 0.004 && (s.tag != 0u || tag != 0u);
    if (grazing && params.metaFlags.y > 2.5) { reject = 0.0; }
    if (stable && (reject == 0.0 || grazing) && shading > 0.0) {
      // Jitter can move both endpoints unequally. Retain overlapping
      // distributions unless a common lighting gain explains the shift.
      // For each endpoint bound the ratio of scene luminances Y/(1-Y).
      // The prepared pass rounded its bounds outwards by up to 3.2/31
      // standard deviations. A gain inside both intervals is plausible.
      let range = clamp(vec2f(cur.lo.x, cur.hi.x), vec2f(0.0), vec2f(1.0));
      // On a persistent mixed edge use half the quantisation interval.
      // A single endpoint moving through jitter is common on these edges.
      let sensitivity = select(1.0, 0.5, steadyEdge);
      let radius = sensitivity * (3.2 / 31.0) * cur.sigma.x + 5e-4;
      let lowOld = max(vec2f(0.0), oldRange - margin * sensitivity);
      let highOld = min(vec2f(1.0), oldRange + margin * sensitivity);
      let lowNow = max(vec2f(0.0), range - vec2f(0.0, radius));
      let highNow = min(vec2f(1.0), range + vec2f(radius, 0.0));
      let low = lowOld * (1.0 - highNow) / max(vec2f(1e-5), highNow * (1.0 - lowOld));
      let high = highOld * (1.0 - lowNow) / max(vec2f(1e-5), lowNow * (1.0 - highOld));
      let unequal = smoothstep(0.0, select(0.15, 0.02, steadyEdge), max(low.x, low.y) - min(high.x, high.y));
      let width = max(0.025, min(range.y - range.x, oldRange.y - oldRange.x));
      let overlap = min(range.y, oldRange.y) - max(range.x, oldRange.x);
      let close = 1.0 - smoothstep(0.22, 0.32, abs(delta.x + delta.y));
      let extent = select(0.55 * width, 0.001, steadyEdge);
      shading *= 1.0 - unequal * select(close, 1.0, steadyEdge) * smoothstep(0.0, extent, overlap);
    }
    let reverseTag = select(0u, tag, sameCorner || stationary);
    if (!s.divergent && reject > 0.0 && (shading < 0.1 || stable) && (boundary || sameCorner)
        && sameBoundary(texel, outMax, s.tag, expected, centerI, reverseTag, storedZ + s.depth - expected, grazing)) {
      reject = 0.0;
    }
    let change = ycocgLuma(cur.colour) - histY;
    let signNow = select(0u, select(1u, 2u, change > 0.0), abs(change) > 0.012);
    let flip = signNow != 0u && prevSign + signNow == 3u;
    let trust = (1.0 - reject) * (1.0 - shading) * (1.0 - s.reactive);
    let flicker = flip || (prevState >= 4u && prevState != 7u);
    // One more frame for a missed thin feature. A flat run must let it go.
    let spread = oldRange.y - oldRange.x;
    let missed = spread > 0.04 && cur.sigma.x < 0.008;
    let detail = smoothstep(0.012, 0.06, max(cur.sigma.x, select(spread * 0.4, 0.06, flicker)));
    keep = trust * detail * select(0.60, 1.0, flicker);
    state = select(0u, signNow | select(0u, 4u, flip || missed), trust > 0.6);
    // Low two bits 0/1/2 are flat/darker/brighter. Bit 2 extends a
    // lock by one frame. Reserve 3 and 7 for stationary and moving edges.
    if (wasReactive || (prevSign == 3u && !stillEdge)) { keep = 0.0; }
    if (cur.sigma.x < 0.008 && keep > 0.05 && wasMovingEdge(texel, outMax)) { keep = 0.0; }
    // Ground somebody's shoe has just left. The colour is clipped to what is there now. The finer samples of the shoe's
    // edge would be kept for detail wherever the ground has a grain of its own, and lie there as an outline (#2498).
    if (!edge && !s.divergent && (cur.sigma.x >= 0.008 || keep > 0.05) && leftByMesh(texel, outMax, s.tag, stationary)) { left = 1.0; keep = 0.0; }
    if (edge || s.divergent) { state = select(7u, 3u, stillEdge); }
  }
  return Validation(stretch, reject, shading, keep, state, left, was);
}

// No correspondence for a procedural overlay. Reconstruct it at the fixed
// display position even while the underlying geometry follows the jitter.
fn untrackedColour(pos: vec2f) -> vec3f {
  let tl = vec2i(floor(pos - 0.5));
  let f = fract(pos - 0.5);
  let hi = vec2i(params.renderInfo.xy) - 1;
  return mix(
    mix(loadKarisClamped(tl, hi), loadKarisClamped(tl + vec2i(1, 0), hi), f.x),
    mix(loadKarisClamped(tl + vec2i(0, 1), hi), loadKarisClamped(tl + 1, hi), f.x), f.y);
}

// Both temporal passes converge here with the same current neighbourhood.
fn finishTsr(px: vec2i, centerI: vec2i, s: Surface, cur: Footprint, bypass: bool) {
  let outSize = params.outputInfo.xy;
  let curUV = (vec2f(px) + 0.5) * params.outputInfo.zw;
  let renderPos = curUV * params.renderInfo.xy;
  let prevUV = curUV + s.vel;
  let demod = params.metaFlags.w > 0.5;
  let upscale = params.sampleInfo.w;
  let cap = params.sampleInfo.x;
  let fr = params.timeInfo.x;
  var hist = vec4f(0.0);
  let inView = all(prevUV >= vec2f(0.0)) && all(prevUV <= vec2f(1.0));
  if (!bypass && params.jitterFlags.w < 0.5 && inView) {
    let chroma = max(cur.sigma.y, cur.sigma.z) > max(0.02, cur.sigma.x);
    let flat = max(cur.sigma.x, max(cur.sigma.y, cur.sigma.z)) < 0.012;
    hist = fetchHistory(prevUV, outSize, params.capInfo.zw, chroma, flat);
  }

  // Bound the finer samples' luminance on mixed layers and strong colour edges. On
  // a flat footprint keep the brief hold for a missed subpixel feature.
  let bounded = cur.sigma.x >= 0.008 && (s.span > 0.004 || s.mixed || s.effect || max(cur.sigma.y, cur.sigma.z) > 0.04);
  var history = vec3f(0.0);
  var alpha = 1.0;
  var state = 0u;
  var useDetail = 0.0;
  var fresh = cur.colour;
  var weight = max(cur.weight, 0.08);
  if (bypass) {
    if (upscale > 0.05) { fresh = untrackedColour(renderPos); }
    weight = 0.0;
  } else if (hist.a <= 0.001) {
    if (upscale > 0.05) {
      // At the screen edge a single sparse sample can exaggerate a thin
      // line. As sample spacing grows, include more of the local average.
      let missing = clamp(1.0 - params.renderInfo.x * params.outputInfo.z, 0.0, 1.0);
      let uncovered = !inView && params.jitterFlags.w < 0.5 && !s.divergent;
      fresh = mix(cur.spatial, yCoCgToRgb(cur.mean), select(0.0, missing * (1.0 - s.reactive), uncovered));
    }
  } else {
    let histYcc = rgbToYCoCg(hist.rgb);
    let v = validateHistory(s, cur, centerI, prevUV, histYcc.x);
    state = v.state;
    let motion = clamp(length(s.vel * outSize) * 0.16, 0.0, 1.0);
    let invalid = max(v.reject, v.shading);
    // Static reflective facades (glass/metal) write surfaceAux.a without VFX (s.effect).
    // Gate stationary anti-boil damping strictly on DENSE_HISTORY (where validateHistory computes v.shading),
    // exclude water (reactive >= 0.65), and attenuate surfaceAux.a ONLY on stationary geometric voxel edges
    // (s.mixed || s.span > 0.004) whose history YCoCg sits inside the current 3x3 box [cur.lo, cur.hi].
    // Flat reflective panes (moving reflections/glints), hue shifts, water, and lighting steps stay 100% reactive (#2883).
    let stillSurface = DENSE_HISTORY && !s.divergent && !s.effect && motion < 0.02 && invalid < 0.05;
    let geomEdge = s.mixed || s.span > 0.004;
    let histInBox = all(histYcc >= cur.lo - vec3f(0.015)) && all(histYcc <= cur.hi + vec3f(0.015));
    let steadyReflective = stillSurface && geomEdge && s.reactive < 0.65 && any(abs(params.jitterFlags.xy) > vec2f(1e-4)) && histInBox;
    let effReactive = select(s.reactive, s.reactive * 0.15, steadyReflective);
    let response = max(invalid, effReactive);
    let hdr = smoothstep(0.56, 0.86, max(cur.hi.x, histYcc.x));
    if (DENSE_HISTORY && !s.divergent && params.metaFlags.x > 0.5) {
      let coverage = select(0.0, 1.0, cur.sigma.x > 0.008 || v.keepDetail > 0.05);
      useDetail = coverage * (1.0 - v.left) * (1.0 - invalid) * (1.0 - smoothstep(0.0, 0.65, effReactive)) * (1.0 - hdr);
    }
    var gamma = mix(select(1.28, 1.85, stillSurface), 0.92, motion);
    gamma *= 1.0 - 0.18 * motion * s.albedoEdge;
    gamma = mix(gamma, 2.1, v.keepDetail);
    gamma = mix(gamma, 0.30, response);
    // The low-memory path has no phase history to rescue a missed line.
    // Leave a small margin on detailed footprints. At speed accumulate
    // positive samples for longer. Flat colours, HDR and effects stay tight.
    let lite = select(0.0, (1.0 - response) * (1.0 - hdr), !DENSE_HISTORY && params.metaFlags.x > 0.5);
    let hold = lite * smoothstep(0.60, 1.0, motion);
    gamma = mix(gamma, 1.6, lite);
    let pad = min(0.05, cur.sigma.x) * lite;
    let eps = vec3f(5e-4, 1.5e-3, 1.5e-3) + pad * vec3f(1.0, 0.33, 0.33);
    let lo = min(max(cur.lo, cur.mean - gamma * cur.sigma), cur.mean) - eps;
    let hi = max(min(cur.hi, cur.mean + gamma * cur.sigma), cur.mean) + eps;
    let clipped = clipTowardMu(lo, hi, cur.mean, histYcc);
    // The finer samples are not bounded on plain ground, for a thin feature this frame missed. Where the history is
    // clearly off from the ground here and a shadow has passed, they hold its old light and would lie there as specks (#3308).
    // Only in motion: under a still view a shadow that goes by still leaves them for a while (#3143).
    if (DENSE_HISTORY && useDetail > 0.0 && !bounded && motion >= 0.02 && abs(histYcc.x - cur.mean.x) > 0.012
        && leftByLight(s, cur, v.was, prevUV, renderPos)) { useDetail = 0.0; }
    history = yCoCgToRgb(clipped.col);
    let spatial = mix(invalid, 0.75 * smoothstep(0.40, 0.85, v.reject), smoothstep(0.0, 0.05, motion));
    fresh = mix(fresh, cur.spatial, max(spatial * upscale, 0.70 * hold));

    let motionCap = mix(cap, params.sampleInfo.y, motion * (1.0 - max(v.keepDetail, hold)));
    var prior = min(hist.a * params.timeInfo.z, motionCap);
    // Halve the weight on detailed surfaces when the footprint roughly
    // doubles over a typical 14-sample window. A receding wall stays sharp.
    prior /= 1.0 + 14.0 * v.stretch * smoothstep(0.008, 0.03, cur.sigma.x);
    let clipDrain = select(0.72, 0.20, stillSurface);
    prior *= (1.0 - clipDrain * clipped.amount * (1.0 - max(useDetail, hold))) * (1.0 - invalid) * (1.0 - 0.88 * effReactive);
    let floorW = mix(mix(select(0.32, 0.14, stillSurface), 0.018, upscale), 0.52, max(invalid, select(clipped.amount, clipped.amount * 0.25, stillSurface)));
    let incoming = max(cur.weight, max(floorW, effReactive * 0.75));
    let reactiveAlpha = dtAlpha(min(0.95, effReactive * effReactive * 1.45), fr);
    weight = prior + incoming;
    alpha = max(clamp(incoming / max(weight, 1e-4), 0.005, 1.0), reactiveAlpha);
    // Once a stationary jittered pixel has settled past initial disocclusion (>= 4 samples), dampen
    // both the color blend alpha and quadrant sub-luminance step (~45-sample effective EMA) so
    // 8-phase Halton jitter on 1-px edges settles cleanly without altering the confidence cap (#2883).
    if (stillSurface && any(abs(params.jitterFlags.xy) > vec2f(1e-4)) && hist.a > 0.35) {
      alpha = max(alpha * 0.14, reactiveAlpha);
    }
  }
  var rgb = workInv(mix(history, fresh, alpha));
  let luma = ycocgLuma(rgb);
  var sub = vec4f(luma);
  let histY = ycocgLuma(hist.rgb);
  let fineDetail = cur.sigma.x > 0.008 || abs(histY - cur.mean.x) > 0.01;
  if (DENSE_HISTORY && useDetail > 0.0 && !demod && fineDetail) {
    // Clipping at a stationary edge can drain colour confidence even
    // while the quadrants still cover both sides. Treat the previous
    // grid as at least four samples to limit the influence of one phase.
    var subPrior = max(hist.a * params.timeInfo.z, select(0.0, 4.0, state == 3u && !s.effect));
    let still = !s.divergent && !s.effect && length(s.vel * outSize) < 0.12 && any(abs(params.jitterFlags.xy) > vec2f(1e-4)) && hist.a > 0.35;
    if (still) { subPrior *= 6.5; }
    // A gold line on green can have nearly constant blue. Scaling it by
    // the recovered luminance makes it flash. Convert the fitted slopes
    // to RGB, then undo the Karis shoulder to get dRGB/dY in scene space.
    // Use the local mean where a channel barely responds to luminance.
    var constant = vec3f(0.0);
    var held = 0.0; // how much of the luminance those channels carry
    if (max(cur.sigma.y, cur.sigma.z) > 0.002) {
      let slope = colourFit(cur).corr * cur.sigma.yz / max(cur.sigma.x, 0.008);
      let gradient = vec3f(1.0 + slope.x - slope.y, 1.0 + slope.y, 1.0 - slope.x - slope.y);
      constant = 1.0 - smoothstep(vec3f(0.025), vec3f(0.095), abs(yCoCgToRgb(cur.mean) + (1.0 - cur.mean.x) * gradient));
      held = ycocgLuma(constant * yCoCgToRgb(cur.mean));
    }
    // Such a channel is written over after the quartet is made, so there the
    // colour does not hold the quartet's mean and a sign would go on changing
    // for seconds after the camera stops. In motion nothing stalls. An orange
    // lamp also has a flat blue, but too little of it to matter.
    let exact = still && held < 0.05 * cur.mean.x;
    var gathered = accumulateSub(prevUV, renderPos, cur.taps, subPrior, select(-1.0, histY, exact));
    if (bounded) {
      let y = clamp(vec2f(cur.lo.x, cur.hi.x), vec2f(0.0), vec2f(0.9999));
      let bounds = y / ((1.0 - y) * workExposure());
      gathered = clamp(gathered, vec4f(bounds.x), vec4f(bounds.y));
    }
    // Keep the colour resolve in charge of hue and HDR outliers. The denser
    // history contributes only detail when the surface and lighting agree.
    let subY = dot(gathered, vec4f(0.25));
    let contrast = max(abs(subY - luma), cur.sigma.x);
    let strength = useDetail * smoothstep(0.005, 0.025, contrast);
    sub = mix(sub, gathered, useDetail);
    rgb *= mix(1.0, clamp(subY / max(luma, 1e-5), 0.15, 3.5), strength);
    if (max(cur.sigma.y, cur.sigma.z) > 0.002) {
      let chroma = colourFit(cur);
      // A two-colour edge has nearly linear chroma as a function of luma.
      // Follow the recovered detail only on channels with a good fit. At
      // unrelated colour changes leave the clipped RGB history in control.
      let ycc = rgbToYCoCg(rgb);
      let denom = ycc.x + 1.0 / workExposure();
      let slope = chroma.corr * cur.sigma.yz / max(cur.sigma.x, 0.008);
      let pred = cur.mean.yz + (ycc.x / denom - cur.mean.x) * slope;
      let fit = clamp(pred, chroma.lo, chroma.hi);
      // At rest the colour sample is already aligned. Fitting it to each
      // phase of a multi-colour edge can make the hue pulse as we jitter.
      let moving = smoothstep(0.02, 0.18, length(s.vel * outSize));
      let trust = smoothstep(vec2f(0.7), vec2f(1.0), abs(chroma.corr)) * strength * moving;
      rgb = yCoCgToRgb(vec3f(ycc.x, mix(ycc.yz, fit * denom, trust)));
      let mean = yCoCgToRgb(cur.mean);
      rgb = mix(rgb, workInv(mean), constant * strength);
    }
  }
  var stored = cleanRgb(rgb);
  // A storage write may truncate to half float. Against a 2% step that is a
  // constant pull towards black, so round to the nearest half here.
  if (DENSE_HISTORY) { stored = bitcast<vec3f>((bitcast<vec3u>(stored) + 0x1000u) & vec3u(0xffffe000u)); }
  textureStore(historyOut, px, vec4f(stored, clamp(weight / cap, 0.0, 1.0)));
  storeMeta(px, s.depth, s.tag, vec2f(cur.lo.x, cur.hi.x), state, sub, select(0.0, s.reactive, s.effect));
}
`

const RESOLVE_WGSL = /* wgsl */ `
${COMMON_WGSL}
${TEMPORAL_WGSL}

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var velTex: texture_2d<f32>;
@group(0) @binding(3) var historyIn: texture_2d<f32>;
@group(0) @binding(4) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var linSamp: sampler;
@group(0) @binding(6) var<uniform> params: TaaParams;
@group(0) @binding(7) var metaIn: texture_2d<u32>;
@group(0) @binding(8) var metaOut: texture_storage_2d<rg32uint, write>;
@group(0) @binding(9) var vis0Tex: texture_2d<u32>;
@group(0) @binding(10) var vis1Tex: texture_2d<f32>;
@group(0) @binding(11) var surfaceAuxTex: texture_2d<f32>;
@group(0) @binding(12) var reactiveTex: texture_2d<f32>;

fn colourFit(cur: Footprint) -> ColourFit { return ColourFit(cur.corr, cur.lo.yz, cur.hi.yz); }

fn loadKarisClamped(coord: vec2i, maxI: vec2i) -> vec3f {
  return workFwd(cleanRgb(textureLoad(colorTex, clamp(coord, vec2i(0), maxI), 0).rgb));
}

fn loadSurfTagClamped(coord: vec2i, maxI: vec2i) -> u32 {
  let q = clamp(coord, vec2i(0), maxI);
  let d = textureLoad(depthTex, q, 0);
  let marched = isMarchedDepth(d, textureLoad(vis1Tex, q, 0).w);
  return visSurfTag(textureLoad(vis0Tex, q, 0), marched);
}

fn nearbySurface(q: vec2i) -> vec2f {
  let d = textureLoad(depthTex, q, 0);
  let march = isMarchedDepth(d, textureLoad(vis1Tex, q, 0).w);
  return vec2f(depthToLogNorm(linearizeDepth(d)), f32(visSurfTag(textureLoad(vis0Tex, q, 0), march)));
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

  let easuKaris = sampleEasuKaris(renderPos, renderMaxI, hasVis);
  textureStore(historyOut, px, vec4f(workInv(easuKaris), 0.01));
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
  let hasVis = params.metaFlags.y > 0.5;
  let hasSurfAux = params.metaFlags.z > 0.5;
  let demodMode = params.metaFlags.w > 0.5;
  let hasReactive = params.timeInfo.y > 0.5;

  // Unjittered pixel coordinate in render-res space.
  let renderPos = curUV * renderSizeF;
  let unjitCenterI = clamp(vec2i(floor(renderPos)), vec2i(0), renderMaxI);
  let scaleRatio = outSizeF * invRender;

  let unjitVel = textureLoad(velTex, unjitCenterI, 0).xy;
  let bypass = unknownMotion(unjitVel);
  let nearest = clamp(vec2i(floor(renderPos - jitter)), vec2i(0), renderMaxI);
  let nearestVel = textureLoad(velTex, nearest, 0).xy;
  let useUnjittered = bypass || unknownMotion(nearestVel);
  let centerI = select(nearest, unjitCenterI, useUnjittered);
  let ownVel = select(nearestVel, unjitVel, useUnjittered);
  let centerDepthRaw = textureLoad(depthTex, centerI, 0);
  var centerVis0 = vec4u(0u);
  var centerFace = 0u;
  var centerTag = 0u;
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
      }
    }
  }
  if (hasSurfAux && centerMarched) {
    surfReactive = clamp(textureLoad(surfaceAuxTex, centerI, 0).a, 0.0, 0.90);
  }
  if (hasReactive) {
    centerVfxReact = clamp(textureLoad(reactiveTex, centerI, 0).r, 0.0, 1.0);
  }

  var closestDepth = centerDepthRaw;
  var frontCoord = centerI;
  var frontVel = ownVel;
  var frontTag = centerTag;
  var frontMarched = centerMarched;
  var farthestDepth = centerDepthRaw;
  var flow = vec2f(0.0);
  var mixed = false;
  var centerColour = vec3f(0.0);
  var minTap = vec3f(1e6);
  var maxTap = vec3f(0.0);
  var sharpSum = vec3f(0.0);
  var sharpW = 0.0;
  var fallbackSum = vec3f(0.0);
  var fallbackW = 0.0;
  var taps = vec4f(0.0);

  var m1 = vec3f(0.0);
  var crossMom = vec2f(0.0);
  var m2 = vec3f(0.0);
  var boxMin = vec3f(1e6);
  var boxMax = vec3f(-1e6);
  var albMin = vec3f(1.0);
  var albMax = vec3f(0.0);
  var statCount = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let tc = clamp(centerI + vec2i(dx, dy), vec2i(0), renderMaxI);

      let d = textureLoad(depthTex, tc, 0);
      if (hasReactive) {
        maxNbrVfxReact = max(maxNbrVfxReact, clamp(textureLoad(reactiveTex, tc, 0).r, 0.0, 1.0));
      }
      let tapVel = textureLoad(velTex, tc, 0).xy;
      flow += motionDelta(ownVel, tapVel);
      if (!unknownMotion(tapVel)) { farthestDepth = min(farthestDepth, d); }

      var tapMarched = false;
      var tapFace = 0u;
      var tapTag = 0u;
      if (hasVis) {
        tapMarched = isMarchedDepth(d, textureLoad(vis1Tex, tc, 0).w);
        if (tapMarched) {
          let tv0 = textureLoad(vis0Tex, tc, 0);
          if (DENSE_HISTORY) { tapTag = visSurfTag(tv0, true); }
          if (((tv0.w >> 23u) & 1u) != 0u) {
            tapFace = (tv0.w >> 20u) & 7u;
          }
        }
      }

      if (d > closestDepth && !unknownMotion(tapVel)) {
        closestDepth = d;
        frontCoord = tc;
        frontVel = tapVel;
        frontTag = tapTag;
        frontMarched = tapMarched;
      }
      mixed = mixed || tapTag != centerTag;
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
      let cKaris = workFwd(cWork);
      let cYcc = rgbToYCoCg(cKaris);

      statCount += 1.0;
      m1 += cYcc;
      crossMom += cYcc.x * cYcc.yz;
      m2 += cYcc * cYcc;
      boxMin = min(boxMin, cYcc);
      boxMax = max(boxMax, cYcc);

      if (dx == 0 && dy == 0) { centerColour = cKaris; }
      let dist = vec2f(centerI + vec2i(dx, dy)) + 0.5 + jitter - renderPos;
      if (all(abs(dist) < vec2f(1.0))) {
        let slot = select(0u, 1u, dist.x > 0.0) + select(0u, 2u, dist.y > 0.0);
        taps[slot] = cYcc.x;
        let weight = tapWeights(dist, scaleRatio) * faceWeight(centerFace, tapFace);
        minTap = min(minTap, cKaris);
        maxTap = max(maxTap, cKaris);
        sharpSum += cKaris * weight.x;
        sharpW += weight.x;
        fallbackSum += cKaris * weight.y;
        fallbackW += weight.y;
      }
    }
  }

  let invStat = 1.0 / max(statCount, 1.0);
  let mu3 = m1 * invStat;
  let sig3 = sqrt(max(m2 * invStat - mu3 * mu3, vec3f(0.0)));

  let spatial = fallbackSum / max(fallbackW, 1e-5);
  let current = reconstruct(sharpSum, sharpW, spatial, minTap, maxTap);
  let minDepthNorm = depthToLogNorm(linearizeDepth(closestDepth));
  let maxDepthNorm = depthToLogNorm(linearizeDepth(farthestDepth));
  let albDiff = max(albMax - albMin, vec3f(0.0));
  let albedoEdge = clamp(max(albDiff.r, max(albDiff.g, albDiff.b)) * 2.0, 0.0, 1.0);
  let effect = max(centerVfxReact, 0.75 * maxNbrVfxReact);
  let centerDepth = depthToLogNorm(linearizeDepth(centerDepthRaw));
  let span = maxDepthNorm - minDepthNorm;
  let separate = separateMotion(ownVel, flow);
  let front = followFront(separate, centerDepth - minDepthNorm, bypass || demodMode);
  let surface = Surface(select(centerDepth, minDepthNorm, front), span,
    select(ownVel, frontVel, front), select(centerTag, frontTag, front), select(centerMarched, frontMarched, front),
    separate && (span < LAYER_GAP || demodMode), mixed, albedoEdge, max(surfReactive, effect), effect > 0.015);
  let corr = colourCorrelation(crossMom * invStat, mu3, sig3);
  let local = Footprint(taps, 0.0, corr, select(current, centerColour, bypass), spatial, sharpW, mu3, sig3, boxMin, boxMax);
  finishTsr(px, select(centerI, frontCoord, front), surface, local, bypass);
}
`

// The prepared TSR path (#704, #1880): runs at render resolution once per render texel instead of once per output pixel.
// Uses a 16x16 workgroup (18x18 shared-memory tile = 1.265x halo overhead vs 1.56x at 8x8) to compute the entire 3x3
// render-space neighborhood in one pass, packing into render-size prepTex + statTex:
//   Dense history (`DENSE_HISTORY == true`, desktop high/ultra):
//     prepTex (`rgba32uint`, 16 B/px):
//       x: Karis-weighted colour r, g (f16 pair)
//       y: b (f16, low half) | 12-bit log depth | owner offset x,y (2 bits each)
//       z: surface velocity (f16 pair, with (2,2) preserved)
//       w: face(3) | tag(8)<<3 | react7(7)<<11 | marched(1)<<18 | centerBypass(1)<<19 | divergentVelocity(1)<<20 | albSpan3(3)<<21 | maxDepthDelta8(8)<<24
//     statTex (`rgba32uint`, 16 B/px):
//       x: YCoCg mu.xy (f16)      y: mu.z, sigma.x (f16)      z: sigma.yz (f16)
//       w: lower/upper bounds relative to mu in units of 3.2*sigma (5/3/3 bits each),
//          two signed luma-chroma correlations (4 bits each), mixed planes in bit 30, effects in bit 31
//   Compact mode (`DENSE_HISTORY == false`, phone & desktop med, 24 B/px total = -25% VRAM & bandwidth):
//     prepTex (`rgba32uint`, 16 B/px):
//       x: Karis-weighted colour r, g (f16 pair)
//       y: b (f16, low half) | react7(7)<<16 | centerBypass(1)<<23 | divergentVelocity(1)<<24 | albSpan3(3)<<25 | hiR.z(4)<<28
//       z: surface velocity (f16 pair, with (2,2) preserved)
//       w: sigma.y(6) | sigma.z(6)<<6 (sqrt-encoded over [0, 2]) | loR.x(4)<<12 | hiR.x(4, 0..3.2s)<<16 | loR.y(4)<<20 | hiR.y(4)<<24 | loR.z(4)<<28
//     statTex (`rg32uint`, 8 B/px):
//       x: YCoCg mu.xy (f16)      y: mu.z, sigma.x (f16)
function prepareWgsl(statFormat: 'rgba32uint' | 'rg32uint'): string {
  return /* wgsl */ `
${COMMON_WGSL}
${TEMPORAL_WGSL}

override DENSE_HISTORY: bool = true;

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
@group(0) @binding(4) var surfaceAuxTex: texture_2d<f32>;
@group(0) @binding(5) var velTex: texture_2d<f32>;
@group(0) @binding(6) var<uniform> params: TaaParams;
@group(0) @binding(7) var prepOut: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(8) var statOut: texture_storage_2d<${statFormat}, write>;
@group(0) @binding(9) var reactiveTex: texture_2d<f32>;

var<workgroup> shYcc: array<h4, 324>;
var<workgroup> shDepth: array<f32, 324>;
var<workgroup> shVel: array<u32, 324>;
var<workgroup> shAlb: array<u32, 324>;
var<workgroup> shMeta: array<u32, 324>;

@compute @workgroup_size(16, 16)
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
  let tileOrigin = vec2i(wid.xy) * 16 - vec2i(1, 1);

  // Cooperatively load the 18x18 render-space tile (16x16 workgroup + 1-texel halo) once into shared memory.
  for (var i = lidx; i < 324u; i += 256u) {
    let lx = i32(i % 18u);
    let ly = i32(i / 18u);
    let q = clamp(tileOrigin + vec2i(lx, ly), vec2i(0), renderMaxI);

    let d = textureLoad(depthTex, q, 0);
    var marched = false;
    var face = 0u;
    var tag = 0u;
    if (hasVis && (DENSE_HISTORY || hasSurfAux)) {
      marched = isMarchedDepth(d, textureLoad(vis1Tex, q, 0).w);
      if (DENSE_HISTORY && marched) {
        let v0 = textureLoad(vis0Tex, q, 0);
        if (((v0.w >> 23u) & 1u) != 0u) {
          face = (v0.w >> 20u) & 7u;
        }
        tag = visSurfTag(v0, true);
      }
    }
    var albPacked = 0u;
    var surfReact7 = 0u;
    if (hasSurfAux && marched) {
      let aux = textureLoad(surfaceAuxTex, q, 0);
      albPacked = pack4x8unorm(vec4f(clamp(aux.rgb, vec3f(0.25), vec3f(1.0)), 1.0));
      surfReact7 = u32(floor(clamp(aux.a, 0.0, 0.90) * 127.0 + 0.5));
    }
    var vfxReact8 = 0u;
    if (hasReactive) {
      vfxReact8 = u32(floor(clamp(textureLoad(reactiveTex, q, 0).r, 0.0, 1.0) * 255.0 + 0.5));
    }
    let cKaris = workFwd(cleanRgb(textureLoad(colorTex, q, 0).rgb));
    shYcc[i] = h4(vec4f(rgbToYCoCg(cKaris), 0.0));
    shDepth[i] = depthToLogNorm(linearizeDepth(d));
    shVel[i] = pack2x16float(textureLoad(velTex, q, 0).xy);
    shAlb[i] = albPacked;
    shMeta[i] = face | (tag << 3u) | (surfReact7 << 11u) | (select(0u, 1u, marched) << 18u) | (vfxReact8 << 19u);
  }
  workgroupBarrier();

  let px = vec2i(gid.xy);
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }

  let cx = lid.x + 1u;
  let cy = lid.y + 1u;
  let ci = cy * 18u + cx;
  let centerCol = yCoCgToRgb(vec3f(shYcc[ci].xyz));
  let centerNorm = shDepth[ci];
  let rawVel = unpack2x16float(shVel[ci]);
  let centerMeta = shMeta[ci];
  let centerBypass = unknownMotion(rawVel);

  var closestNorm = centerNorm;
  var frontOffset = vec2i(0);
  var farthestNorm = centerNorm;
  var flow = vec2f(0.0);
  var mixed = false;
  var m1 = vec3f(0.0);
  var crossMom = vec2f(0.0);
  var m2 = vec3f(0.0);
  var boxMin = vec3f(1e6);
  var boxMax = vec3f(-1e6);
  var albMin = vec3f(1.0);
  var albMax = vec3f(0.0);
  var anyAlb = false;
  var maxNbrVfx8 = 0u;

  for (var dy: i32 = -1; dy <= 1; dy++) {
    let row = u32(i32(cy) + dy) * 18u;
    for (var dx: i32 = -1; dx <= 1; dx++) {
      let ti = row + u32(i32(cx) + dx);
      let dNorm = shDepth[ti];
      let tapVel = unpack2x16float(shVel[ti]);
      if (!unknownMotion(tapVel)) {
        if (dNorm < closestNorm) {
          frontOffset = vec2i(dx, dy);
          closestNorm = dNorm;
        }
        farthestNorm = max(farthestNorm, dNorm);
      }
      if (dx != 0 || dy != 0) {
        flow += motionDelta(rawVel, tapVel);
        if (DENSE_HISTORY) {
          mixed = mixed || ((shMeta[ti] ^ centerMeta) & (255u << 3u)) != 0u;
        }
      }
      if (hasReactive) {
        maxNbrVfx8 = max(maxNbrVfx8, (shMeta[ti] >> 19u) & 255u);
      }
      if (hasSurfAux) {
        let a = unpack4x8unorm(shAlb[ti]);
        if (a.w > 0.5) {
          albMin = min(albMin, a.rgb);
          albMax = max(albMax, a.rgb);
          anyAlb = true;
        }
      }
      let cYcc = vec3f(shYcc[ti].xyz);
      m1 += cYcc;
      if (DENSE_HISTORY) { crossMom += cYcc.x * cYcc.yz; }
      m2 += cYcc * cYcc;
      boxMin = min(boxMin, cYcc);
      boxMax = max(boxMax, cYcc);
    }
  }

  let separate = separateMotion(rawVel, flow);
  let front = followFront(separate, centerNorm - closestNorm, centerBypass);
  let offset = select(vec2i(0), frontOffset, front);
  let owner = u32(i32(ci) + offset.x + 18 * offset.y);
  // The face and reaction belong to the current tap. The vector, depth,
  // plane and march/raster units must all come from one motion sample.
  let ownerMask = (255u << 3u) | (1u << 18u);
  let baseMeta = (centerMeta & (7u | (127u << 11u))) | (shMeta[owner] & ownerMask);
  var mergedMeta = baseMeta;
  var effect = false;
  if (hasReactive) {
    let surfReact = f32((baseMeta >> 11u) & 127u) * (1.0 / 127.0);
    let centerVfx = f32((centerMeta >> 19u) & 255u) * (1.0 / 255.0);
    let nbrVfx = f32(maxNbrVfx8) * (1.0 / 255.0);
    let vfxReact = max(centerVfx, 0.75 * nbrVfx);
    effect = vfxReact > 0.015;
    let effReact7 = u32(floor(clamp(max(surfReact, vfxReact), 0.0, 1.0) * 127.0 + 0.5));
    mergedMeta = (baseMeta & ~(127u << 11u)) | (effReact7 << 11u);
  }

  // Keep the full local range. A corner tap can be the only sample of a
  // thin strand. Trimming it makes a shift in coverage look like relighting.
  let mu = m1 * (1.0 / 9.0);
  let sigma = sqrt(max(m2 * (1.0 / 9.0) - mu * mu, vec3f(0.0)));
  // For nine samples the greatest possible deviation is sqrt(8) sigma.
  let safeSig = max(sigma, vec3f(1e-6));
  let loR = clamp((mu - boxMin) / (safeSig * 3.2), vec3f(0.0), vec3f(1.0));
  let hiR = clamp((boxMax - mu) / (safeSig * 3.2), vec3f(0.0), vec3f(1.0));

  let albDiff = max(albMax - albMin, vec3f(0.0));
  let albSpan = select(0.0, max(albDiff.r, max(albDiff.g, albDiff.b)), anyAlb);
  let albSpan3 = u32(floor(clamp(albSpan * 2.0, 0.0, 1.0) * 7.0 + 0.5));
  let divergent = separate && (farthestNorm - closestNorm < LAYER_GAP);

  if (DENSE_HISTORY) {
    let scale = vec3f(31.0, 7.0, 7.0);
    let bLo = vec3u(ceil(loR * scale));
    let bHi = vec3u(ceil(hiR * scale));
    let corr = colourCorrelation(crossMom * (1.0 / 9.0), mu, sigma);
    let cov = vec2u(round(corr * 7.0 + 7.0));
    let boxBits = bLo.x | (bLo.y << 5u) | (bLo.z << 8u) | (bHi.x << 11u) | (bHi.y << 16u) | (bHi.z << 19u)
      | (cov.x << 22u) | (cov.y << 26u);
    let d12 = u32(round(shDepth[owner] * 4095.0));
    let ownerBits = (u32(offset.x + 1) << 28u) | (u32(offset.y + 1) << 30u);
    let maxDepthDelta8 = u32(floor(clamp((farthestNorm - closestNorm) * 4.0, 0.0, 1.0) * 255.0 + 0.5));
    let flags = mergedMeta
      | (select(0u, 1u, centerBypass) << 19u)
      | (select(0u, 1u, divergent) << 20u)
      | (albSpan3 << 21u)
      | (maxDepthDelta8 << 24u);

    textureStore(prepOut, px, vec4u(
      pack2x16float(centerCol.rg),
      (pack2x16float(vec2f(centerCol.b, 0.0)) & 0xffffu) | (d12 << 16u) | ownerBits,
      shVel[owner],
      flags,
    ));
    textureStore(statOut, px, vec4u(
      pack2x16float(mu.xy),
      pack2x16float(vec2f(mu.z, sigma.x)),
      pack2x16float(sigma.yz),
      boxBits | select(0u, 1u << 30u, mixed) | select(0u, 1u << 31u, effect),
    ));
  } else {
    // When !DENSE_HISTORY, gamma <= 1.6 in finishTsr so variance clipping clamps bounds past 1.6*sigma;
    // encode loC.xyz and hiC.yz over [0, 1.6] for 2x chroma precision, but keep hiR.x over the full [0, 3.2]
    // range (rounded up) so finishTsr's isolated-HDR highlight guard (cur.hi.x) never misses bright 1-px peaks (#1880).
    let loC = clamp((mu - boxMin) / (safeSig * 1.6), vec3f(0.0), vec3f(1.0));
    let hiC = clamp((boxMax - mu) / (safeSig * 1.6), vec3f(0.0), vec3f(1.0));
    let react7 = (mergedMeta >> 11u) & 127u;
    let hiZ4 = u32(round(hiC.z * 15.0));
    let flags16 = react7
      | (select(0u, 1u, centerBypass) << 7u)
      | (select(0u, 1u, divergent) << 8u)
      | (albSpan3 << 9u)
      | (hiZ4 << 12u);
    let sigY6 = u32(round(sqrt(clamp(sigma.y * 0.5, 0.0, 1.0)) * 63.0));
    let sigZ6 = u32(round(sqrt(clamp(sigma.z * 0.5, 0.0, 1.0)) * 63.0));
    let loX4 = u32(round(loC.x * 15.0));
    let hiX4 = u32(ceil(hiR.x * 15.0));
    let loY4 = u32(round(loC.y * 15.0));
    let hiY4 = u32(round(hiC.y * 15.0));
    let loZ4 = u32(round(loC.z * 15.0));
    let compactStat = sigY6 | (sigZ6 << 6u) | (loX4 << 12u) | (hiX4 << 16u)
      | (loY4 << 20u) | (hiY4 << 24u) | (loZ4 << 28u);

    textureStore(prepOut, px, vec4u(
      pack2x16float(centerCol.rg),
      (pack2x16float(vec2f(centerCol.b, 0.0)) & 0xffffu) | (flags16 << 16u),
      shVel[owner],
      compactStat,
    ));
    textureStore(statOut, px, vec4u(
      pack2x16float(mu.xy),
      pack2x16float(vec2f(mu.z, sigma.x)),
      0u,
      0u,
    ));
  }
}
`
}

const ACCUM_WGSL = /* wgsl */ `
${COMMON_WGSL}
${TEMPORAL_WGSL}

@group(0) @binding(0) var prepTex: texture_2d<u32>;
@group(0) @binding(1) var statTex: texture_2d<u32>;
@group(0) @binding(2) var historyIn: texture_2d<f32>;
@group(0) @binding(3) var historyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var linSamp: sampler;
@group(0) @binding(5) var<uniform> params: TaaParams;
@group(0) @binding(6) var metaIn: texture_2d<u32>;
@group(0) @binding(7) var metaOut: texture_storage_2d<rg32uint, write>;

fn prepCol(q: vec4u) -> vec3f {
  return vec3f(unpack2x16float(q.x), unpack2x16float(q.y).x);
}

// The same values cs_accumulate unpacks into lo.yz and hi.yz, with the correlation.
fn colourFit(cur: Footprint) -> ColourFit {
  let code = u32(cur.fitCode);
  let lo = vec2f(f32(code & 7u), f32((code >> 3u) & 7u)) * vec2f(3.2 / 7.0);
  let hi = vec2f(f32((code >> 6u) & 7u), f32((code >> 9u) & 7u)) * vec2f(3.2 / 7.0);
  let corr = vec2f(f32((code >> 12u) & 15u), f32((code >> 16u) & 15u)) / 7.0 - 1.0;
  return ColourFit(corr, cur.mean.yz - lo * cur.sigma.yz, cur.mean.yz + hi * cur.sigma.yz);
}

fn loadKarisClamped(coord: vec2i, maxI: vec2i) -> vec3f {
  let q = textureLoad(prepTex, clamp(coord, vec2i(0), maxI), 0);
  return vec3f(unpack2x16float(q.x), unpack2x16float(q.y).x);
}

fn loadSurfTagClamped(coord: vec2i, maxI: vec2i) -> u32 {
  return (textureLoad(prepTex, clamp(coord, vec2i(0), maxI), 0).w >> 3u) & 255u;
}

fn nearbySurface(coord: vec2i) -> vec2f {
  let q = textureLoad(prepTex, coord, 0);
  return vec2f(f32((q.y >> 16u) & 4095u) / 4095.0, f32((q.w >> 3u) & 255u));
}

${RESOLVE_SHARED_WGSL}

@compute @workgroup_size(16, 8)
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

  let renderPos = curUV * renderSizeF;
  let unjitCenterI = clamp(vec2i(floor(renderPos)), vec2i(0), renderMaxI);
  let scaleRatio = outSizeF * invRender;

  // Since |jitter| <= 0.5, both unjitCenterI = floor(renderPos) and centerI = floor(renderPos - jitter)
  // are guaranteed to lie inside the 2x2 cell [base2 .. base2 + (1,1)], so 4 unconditional prepTex loads
  // cover bypass checks, center metadata, and sub-pixel reconstruction with zero branch divergence.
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
  let cX = centerI.x != c00.x;
  let cY = centerI.y != c00.y;
  let nearest = select(select(q00, q10, cX), select(q01, q11, cX), cY);

  let bypass = select(((unjitQ.y >> 23u) & 1u) != 0u, ((unjitQ.w >> 19u) & 1u) != 0u, DENSE_HISTORY);
  let nearBypass = select(((nearest.y >> 23u) & 1u) != 0u, ((nearest.w >> 19u) & 1u) != 0u, DENSE_HISTORY);
  let useUnjittered = bypass || nearBypass;
  let centerQ = select(nearest, unjitQ, useUnjittered);
  let coord = select(centerI, unjitCenterI, useUnjittered);
  let st = textureLoad(statTex, coord, 0);

  let d = vec2f(base2) + 0.5 - sampleCenter;
  let a = prepCol(q00);
  let b = prepCol(q10);
  let c = prepCol(q01);
  let e = prepCol(q11);
  // Compact (!DENSE_HISTORY) mode skips vis0 (16 B/px) in cs_prepare, so voxel face-ID tap attenuation
  // runs only when DENSE_HISTORY is enabled; compact mode relies on its 2x2 min/max reconstruction bounds.
  let face = select(0u, centerQ.w & 7u, DENSE_HISTORY);
  let wa = tapWeights(d, scaleRatio) * select(vec2f(1.0), faceWeight(face, q00.w & 7u), DENSE_HISTORY);
  let wb = tapWeights(d + vec2f(1, 0), scaleRatio) * select(vec2f(1.0), faceWeight(face, q10.w & 7u), DENSE_HISTORY);
  let wc = tapWeights(d + vec2f(0, 1), scaleRatio) * select(vec2f(1.0), faceWeight(face, q01.w & 7u), DENSE_HISTORY);
  let we = tapWeights(d + 1.0, scaleRatio) * select(vec2f(1.0), faceWeight(face, q11.w & 7u), DENSE_HISTORY);
  let weights = wa + wb + wc + we;
  let spatial = (a * wa.y + b * wb.y + c * wc.y + e * we.y) / max(weights.y, 1e-5);
  let current = reconstruct(a * wa.x + b * wb.x + c * wc.x + e * we.x, weights.x, spatial,
    min(min(a, b), min(c, e)), max(max(a, b), max(c, e)));

  let s1 = unpack2x16float(st.y);
  let mu = vec3f(unpack2x16float(st.x), s1.x);
  var surface: Surface;
  var sigma: vec3f;
  var loR: vec3f;
  var hiR: vec3f;
  var fitCode = 0.0;
  var offset = vec2i(0);
  if (DENSE_HISTORY) {
    let flags = centerQ.w;
    offset = vec2i(i32((centerQ.y >> 28u) & 3u), i32(centerQ.y >> 30u)) - 1;
    surface = Surface(
      f32((centerQ.y >> 16u) & 4095u) / 4095.0, f32(flags >> 24u) * (0.25 / 255.0),
      unpack2x16float(centerQ.z), (flags >> 3u) & 255u, ((flags >> 18u) & 1u) != 0u,
      ((flags >> 20u) & 1u) != 0u, ((st.w >> 30u) & 1u) != 0u,
      f32((flags >> 21u) & 7u) / 7.0, f32((flags >> 11u) & 127u) / 127.0, (st.w >> 31u) != 0u,
    );
    sigma = vec3f(s1.y, unpack2x16float(st.z));
    let bb = st.w;
    let unscale = vec3f(3.2 / 31.0, 3.2 / 7.0, 3.2 / 7.0);
    loR = vec3f(f32(bb & 31u), f32((bb >> 5u) & 7u), f32((bb >> 8u) & 7u)) * unscale;
    hiR = vec3f(f32((bb >> 11u) & 31u), f32((bb >> 16u) & 7u), f32((bb >> 19u) & 7u)) * unscale;
    // Chroma low, chroma high and correlation: 6 + 14 bits, exact in a float.
    fitCode = f32(((bb >> 5u) & 63u) | (((bb >> 16u) & 0x3fffu) << 6u));
  } else {
    let flags16 = centerQ.y >> 16u;
    surface = Surface(
      0.0, 0.0,
      unpack2x16float(centerQ.z), 0u, false,
      ((flags16 >> 8u) & 1u) != 0u, false,
      f32((flags16 >> 9u) & 7u) / 7.0, f32(flags16 & 127u) / 127.0, false,
    );
    let cs = centerQ.w;
    let sy = f32(cs & 63u) * (1.0 / 63.0);
    let sz = f32((cs >> 6u) & 63u) * (1.0 / 63.0);
    sigma = vec3f(s1.y, sy * sy * 2.0, sz * sz * 2.0);
    loR = vec3f(f32((cs >> 12u) & 15u), f32((cs >> 20u) & 15u), f32((cs >> 28u) & 15u)) * (1.6 / 15.0);
    hiR = vec3f(f32((cs >> 16u) & 15u), f32((cs >> 24u) & 15u), f32((flags16 >> 12u) & 15u))
      * vec3f(3.2 / 15.0, 1.6 / 15.0, 1.6 / 15.0);
  }
  let taps = select(vec4f(0.0), vec4f(ycocgLuma(a), ycocgLuma(b), ycocgLuma(c), ycocgLuma(e)), DENSE_HISTORY);
  let local = Footprint(taps, fitCode, vec2f(0.0), select(current, prepCol(unjitQ), bypass), spatial, weights.x,
    mu, sigma, mu - loR * sigma, mu + hiR * sigma);
  finishTsr(px, clamp(coord + offset, vec2i(0), renderMaxI), surface, local, bypass);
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
// with an 18x18 f32 workgroup shared-memory tile (16x16 workgroup, computes percFwd 1.265x/px instead of 5x, #1880),
// per-channel contrast lobe limiting, speckle noise attenuation, and strict 5-tap anti-ringing bounds.
var<workgroup> shPercR: array<f32, 324>;
var<workgroup> shPercG: array<f32, 324>;
var<workgroup> shPercB: array<f32, 324>;

@compute @workgroup_size(16, 16)
fn cs_sharpen(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
  @builtin(workgroup_id) wid: vec3u,
) {
  let outSizeI = vec2i(params.outputInfo.xy);
  let px = vec2i(gid.xy);
  let maxPx = outSizeI - vec2i(1, 1);
  let sharpness = clamp(params.jitterFlags.z, 0.0, 1.0);

  // Uniform early-out for 1:1 demodulation-only pass (sharpness == 0).
  if (sharpness <= 1e-4) {
    if (px.x < outSizeI.x && px.y < outSizeI.y) {
      textureStore(dstTex, px, vec4f(loadFinal(px), 1.0));
    }
    return;
  }

  let tileOrigin = vec2i(wid.xy) * 16 - vec2i(1, 1);
  for (var i = lidx; i < 324u; i += 256u) {
    let lx = i32(i % 18u);
    let ly = i32(i / 18u);
    let q = clamp(tileOrigin + vec2i(lx, ly), vec2i(0), maxPx);
    let p = percFwd(loadFinal(q));
    shPercR[i] = p.r;
    shPercG[i] = p.g;
    shPercB[i] = p.b;
  }
  workgroupBarrier();

  if (px.x >= outSizeI.x || px.y >= outSizeI.y) {
    return;
  }

  let ci = (lid.y + 1u) * 18u + (lid.x + 1u);
  let c = vec3f(shPercR[ci], shPercG[ci], shPercB[ci]);
  let n = vec3f(shPercR[ci - 18u], shPercG[ci - 18u], shPercB[ci - 18u]);
  let s = vec3f(shPercR[ci + 18u], shPercG[ci + 18u], shPercB[ci + 18u]);
  let w = vec3f(shPercR[ci - 1u], shPercG[ci - 1u], shPercB[ci - 1u]);
  let e = vec3f(shPercR[ci + 1u], shPercG[ci + 1u], shPercB[ci + 1u]);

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
 * Creates a persistent WebGPU upscaler with a temporal or spatial resolve and optional RCAS.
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
  const canF16 = device.features?.has?.('shader-f16') ?? false
  const statFormat: 'rgba32uint' | 'rg32uint' = useDepthHistory ? 'rgba32uint' : 'rg32uint'

  const [resolveModule, sharpenModule, interpModule, prepareModule, accumModule] = await Promise.all([
    shader(device, 'taa-resolve', RESOLVE_WGSL),
    shader(device, 'taa-sharpen', withF16(canF16, SHARPEN_WGSL)),
    shader(device, 'taa-interp', INTERP_WGSL),
    shader(device, 'taa-prepare', withF16(canF16, prepareWgsl(statFormat))),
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
      { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: statFormat } },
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
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rg32uint' } },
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
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rg32uint' } },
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
  const constants = { DENSE_HISTORY: useDepthHistory ? 1 : 0 }
  const [resolvePipeline, easuPipeline, sharpenPipeline, interpDilatePipeline, interpFramePipeline, preparePipeline, accumPipeline] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'taa-resolve',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_resolve', constants },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'fsr-easu',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_easu', constants },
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
      compute: { module: prepareModule, entryPoint: 'cs_prepare', constants },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'taa-accumulate',
      layout: device.createPipelineLayout({ bindGroupLayouts: [accumBindLayout] }),
      compute: { module: accumModule, entryPoint: 'cs_accumulate', constants },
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
    device.createTexture({ label, size: [w, h], format: 'rg32uint', usage: metaUsage() })

  let histTex: [GPUTexture, GPUTexture] = [makeTarget('taa-hist-0', capW, capH), makeTarget('taa-hist-1', capW, capH)]
  let histView: [GPUTextureView, GPUTextureView] = [histTex[0].createView(), histTex[1].createView()]
  // Two 32-bit words per pixel. Phones bind only 1x1 dummies and skip the metadata path.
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
  let accumPrep: GPUTextureView | null = null
  let accumStat: GPUTextureView | null = null
  let accumHist: GPUTextureView | null = null
  let lastPath: 'prepared' | 'legacy' | 'easu' = 'legacy'

  const ensurePrep = (w: number, h: number): { prep: GPUTextureView; stat: GPUTextureView } => {
    if (!prepTex || !statTex || w > prepCapW || h > prepCapH) {
      if (prepTex) reallocs++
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
        format: statFormat,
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

  const getAccumBinds = (prep: GPUTextureView, stat: GPUTextureView): [GPUBindGroup, GPUBindGroup] => {
    if (accumBinds && accumPrep === prep && accumStat === stat && accumHist === histView[0]) return accumBinds
    accumPrep = prep
    accumStat = stat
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
  let lastSampleCap = 1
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
      // Cap confidence in samples, independent of scale and refresh rate. The history alpha
      // was normalized by the previous cap, even when the governor changed the active rect.
      const cap60 = 10 + 8 * Math.max(0, Math.min(1, (outW * outH / (renderW * renderH) - 1) / 5))
      const up = Math.max(0, Math.min(1, (Math.max(outW / renderW, outH / renderH) - 1.02) / 0.23))
      const upscaleT = up * up * (3 - 2 * up)
      uniformF32[4] = Math.max(cap60, dtSampleCap(cap60, input.dt ?? 0))
      uniformF32[5] = dtSampleCap(4 + 3.5 * upscaleT, input.dt ?? 0)
      uniformF32[6] = 1
      uniformF32[7] = upscaleT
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
      uniformF32[20] = upscaleT > 0 || Math.max(Math.abs(input.jitter[0]), Math.abs(input.jitter[1])) > 1e-4 ? 1 : 0
      uniformF32[21] = !hasVis ? 0 : input.voxelHistory === 'steady' ? 3 : input.voxelHistory === 'streaming' ? 2 : 1
      uniformF32[22] = hasSurfAux ? 1 : 0
      uniformF32[23] = demodMode ? 1 : 0
      uniformF32[24] = frameRatio(input.dt ?? 0)
      uniformF32[25] = hasReactive ? 1 : 0
      uniformF32[26] = lastSampleCap
      uniformF32[27] = 0
      const { view, prevView } = input
      if (!doReset && useDepthHistory && view && prevView && changesViewDepth(view, prevView)) {
        const aspect = renderW / renderH
        const prevAspect = input.prevAspect ?? lastRenderW / lastRenderH
        uniformF32[27] = input.marchScale ?? 1
        putCameraRow(uniformF32, 28, view, prevView, aspect, prevView.right, 0.5 / (prevView.tanHalf * prevAspect))
        putCameraRow(uniformF32, 32, view, prevView, aspect, prevView.up, -0.5 / prevView.tanHalf)
        putCameraRow(uniformF32, 36, view, prevView, aspect, prevView.forward, 1)
      }
      device.queue.writeBuffer(uniformBuffer, 0, uniformRaw)
      if (input.exposureBuffer && mode === 'tsr') encoder.copyBufferToBuffer(input.exposureBuffer, 0, uniformBuffer, 6 * 4, 4)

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
        // Allocate at allocSize (already capped by target-fit.ts growScaleFor) so DRS governor steps never reallocate (#1880).
        const { prep, stat } = ensurePrep(allocW, allocH)
        const prepPass = encoder.beginComputePass(
          timing
            ? { label: PREPARE_PASS_DESC.label, timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } }
            : PREPARE_PASS_DESC,
        )
        prepPass.setPipeline(preparePipeline)
        prepPass.setBindGroup(0, getPrepBind(prep, stat, input.color, input.depth, vis0, vis1, surfAux, input.velocity, reactive))
        prepPass.dispatchWorkgroups((renderW + 15) >> 4, (renderH + 15) >> 4)
        prepPass.end()
        const accumPass = encoder.beginComputePass(
          timing && !runPass2
            ? { label: ACCUM_PASS_DESC.label, timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex } }
            : ACCUM_PASS_DESC,
        )
        accumPass.setPipeline(accumPipeline)
        accumPass.setBindGroup(0, getAccumBinds(prep, stat)[readIdx])
        accumPass.dispatchWorkgroups((outW + 15) >> 4, groupsY)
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
      lastSampleCap = uniformF32[4]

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
      sharpPass.dispatchWorkgroups((outW + 15) >> 4, (outH + 15) >> 4)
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
      accumPrep = null; accumStat = null; accumHist = null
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

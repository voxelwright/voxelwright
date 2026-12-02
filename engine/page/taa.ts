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

/** Default 16-sample Halton(2, 3) cycle length (backward-compatible with `haltonJitter`). */
export const HALTON_COUNT = 16
/** Maximum adaptive Halton(2, 3) phase count for aggressive upscaling ratios (FSR 2/3 formula). */
export const MAX_HALTON_COUNT = 64

export type UpscaleMode = 'tsr' | 'easu' | 'off'
export type UpscalePreset = 'auto' | 'native' | 'quality' | 'balanced' | 'performance' | 'ultra'

export interface UpscalePresetSpec {
  readonly id: UpscalePreset
  readonly label: string
  readonly shortLabel: string
  readonly auto: boolean
  readonly scale: number | null
}

/** Industry-standard super-resolution quality tiers (matching FSR / DLSS / MetalFX scale factors). */
export const UPSCALE_PRESETS: readonly UpscalePresetSpec[] = [
  { id: 'auto', label: 'Dynamic', shortLabel: 'Auto', auto: true, scale: null },
  { id: 'native', label: 'Native AA', shortLabel: 'Native', auto: false, scale: 1.0 },
  { id: 'quality', label: 'Quality (67%)', shortLabel: 'Quality', auto: false, scale: 0.67 },
  { id: 'balanced', label: 'Balanced (59%)', shortLabel: 'Balanced', auto: false, scale: 0.59 },
  { id: 'performance', label: 'Performance (50%)', shortLabel: 'Perf', auto: false, scale: 0.5 },
  { id: 'ultra', label: 'Ultra Perf (35%)', shortLabel: 'Ultra', auto: false, scale: 0.35 },
] as const

export const UPSCALE_MODES: readonly UpscaleMode[] = ['tsr', 'easu', 'off'] as const

function halton(index: number, base: number): number {
  let factor = 1
  let result = 0
  let i = index
  while (i > 0) {
    factor /= base
    result += factor * (i % base)
    i = Math.floor(i / base)
  }
  return result
}

const HALTON_64: readonly (readonly [number, number])[] = Array.from({ length: MAX_HALTON_COUNT }, (_, i) => [
  halton(i + 1, 2) - 0.5,
  halton(i + 1, 3) - 0.5,
] as const)

/**
 * FSR 2/3 scale-adaptive jitter phase count: `clamp(ceil(8 * (outputWidth / renderWidth)^2), 8, 64)`.
 * Ensures native 1.0x converges in 8 frames while 0.5x/0.35x upscaling fills every output sub-pixel.
 */
export function jitterPhaseCount(renderWidth: number, outputWidth: number): number {
  const ratio = Math.max(1, outputWidth) / Math.max(1, renderWidth)
  return Math.max(8, Math.min(MAX_HALTON_COUNT, Math.ceil(8 * ratio * ratio)))
}

/**
 * Returns the 16-sample Halton(2, 3) pixel jitter centered in `[-0.5, 0.5]` render-resolution pixels.
 * Zero-GC: returns a pre-allocated tuple.
 *
 * Sign convention: render pixel `(ix, iy)` samples the scene at `(ix + 0.5 + jx, iy + 0.5 + jy)`.
 */
export function haltonJitter(
  frameIndex: number,
  _renderWidth = 1,
  _renderHeight = 1,
): readonly [number, number] {
  return HALTON_64[(frameIndex | 0) & 15]
}

/**
 * Scale-adaptive Halton(2, 3) pixel jitter using `jitterPhaseCount(renderWidth, outputWidth)`.
 * Zero-GC: returns a pre-allocated tuple from `HALTON_64`.
 */
export function upscaleJitter(
  frameIndex: number,
  renderWidth: number,
  outputWidth: number,
): readonly [number, number] {
  const count = jitterPhaseCount(renderWidth, outputWidth)
  const idx = (((frameIndex | 0) % count) + count) % count
  return HALTON_64[idx]
}

/**
 * Converts the frame's Halton(2, 3) pixel jitter into WebGPU clip/NDC offset `[+2*jx/w, -2*jy/h]`.
 * Raymarchers add this offset to the primary ray NDC; rasterizers subtract it from clip XY
 * (`clip.xy -= ndcJitter * clip.w`) so pixel centers sample the same continuous scene point.
 */
export function haltonJitterNdc(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
): readonly [number, number] {
  const [jx, jy] = HALTON_64[(frameIndex | 0) & 15]
  const w = Math.max(1, renderWidth)
  const h = Math.max(1, renderHeight)
  return [(2 * jx) / w, (-2 * jy) / h]
}

export function upscaleJitterNdc(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  outputWidth: number,
): readonly [number, number] {
  const [jx, jy] = upscaleJitter(frameIndex, renderWidth, outputWidth)
  const w = Math.max(1, renderWidth)
  const h = Math.max(1, renderHeight)
  return [(2 * jx) / w, (-2 * jy) / h]
}

export interface TaaOptions {
  /** Allocate `rgba8unorm` 16-bit depth + luma-stability history textures (default `true`; disable on phones to save VRAM). */
  depthHistory?: boolean
}

export interface TaaInput {
  /** Linear HDR current frame color (may occupy the top-left `renderSize` sub-rect of `allocSize`). */
  color: GPUTextureView
  /** Current frame depth (`depth24plus`, 0 = near, 1 = far; same active sub-rect as `color`). */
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
  /** Disable albedo/lighting demodulation (e.g. when additive 3D froxel fog is composited over the frame). */
  disableDemod?: boolean
  /** Hard history reset on teleport, camera cut, or realm switch. */
  reset?: boolean
  /** Optional perceptual FSR RCAS sharpening strength in `[0, 1]` (default `0.30`; `0` skips sharpening). */
  sharpness?: number
  /** Upscaling pipeline mode: `'tsr'` (temporal FSR/TSR + EASU, default) or `'easu'` (spatial FSR 1 EASU only). */
  mode?: 'tsr' | 'easu'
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
}

export interface TaaPass {
  /** Resolves and upscales the current frame into a native-res linear HDR `GPUTextureView`. */
  resolve(encoder: GPUCommandEncoder, input: TaaInput, timing?: GPUComputePassTimestampWrites): GPUTextureView
  /** Underlying `GPUTexture` of the most recently returned resolved output view. */
  readonly texture: GPUTexture
  /** Marks temporal history invalid so the next `resolve()` starts fresh without blending stale history. */
  reset(): void
  /** Returns allocation and frame statistics. */
  stats(): TaaStats
  /** Destroys all GPU resources owned by this upscaler instance. */
  destroy(): void
}

const DEFAULT_SHARPNESS = 0.30
const PARAMS_FLOATS = 24
const PARAMS_BYTES = PARAMS_FLOATS * 4
const RESOLVE_PASS_DESC: GPUComputePassDescriptor = { label: 'taa-resolve' }
const EASU_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-easu' }
const SHARPEN_PASS_DESC: GPUComputePassDescriptor = { label: 'fsr-rcas' }
const HISTORY_USAGE =
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.RENDER_ATTACHMENT |
  GPUTextureUsage.COPY_SRC
const META_USAGE =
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
}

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

// Matches engine/probe/gpu.ts NEAR = 1.0, FAR = 100000.0 (standard Z: 0 = near, 1 = far).
fn linearizeDepth(z: f32) -> f32 {
  return 1.0 / max(1.0 - clamp(z, 0.0, 0.999999) * 0.99999, 1e-6);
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
  if (dMarch >= 0.99999) { return false; }
  return abs(dScene - dMarch) <= 5e-7;
}

// Compact 8-bit voxel plane hash (1..255, 0 = sky/unmarched/overlay) from (face, level, planeCoord).
fn visSurfTag(v0: vec4u, marched: bool) -> u32 {
  if (!marched || ((v0.w >> 23u) & 1u) == 0u) { return 0u; }
  let face = (v0.w >> 20u) & 7u;
  if (face == 0u) { return 0u; }
  let level = (v0.w >> 16u) & 15u;
  let cell = bitcast<vec3i>(v0.xyz);
  let planeCoord = select(select(cell.z, cell.y, face == 3u || face == 4u), cell.x, face == 1u || face == 2u);
  var h = (u32(planeCoord) * 73856093u) ^ (face * 19349663u) ^ (level * 83492791u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return (h % 255u) + 1u;
}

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

fn loadKarisClamped(coord: vec2i, maxI: vec2i) -> vec3f {
  return karisFwd(cleanRgb(textureLoad(colorTex, clamp(coord, vec2i(0), maxI), 0).rgb));
}

// Low-register AMD FidelityFX FSR 1.0 EASU (12-tap Edge-Adaptive Spatial Upsampling) in Karis HDR space.
// Streams the outer 8 taps in a second pass after gradient analysis to keep register pressure low inside cs_resolve.
fn sampleEasuKaris(renderPos: vec2f, renderMaxI: vec2i) -> vec3f {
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

  w = easuTapWeight(vec2f( 0.0, -1.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 0, -1), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f( 1.0, -1.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 1, -1), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f(-1.0,  0.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i(-1,  0), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f( 2.0,  0.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 2,  0), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f(-1.0,  1.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i(-1,  1), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f( 2.0,  1.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 2,  1), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f( 0.0,  2.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 0,  2), renderMaxI) * w; aW += w;
  w = easuTapWeight(vec2f( 1.0,  2.0) - fp, dir, aniso, lob, clp); aC += loadKarisClamped(p0 + vec2i( 1,  2), renderMaxI) * w; aW += w;

  return clamp(aC / max(aW, 1e-5), min4, max4);
}

// Anti-ringing 5-tap Catmull-Rom bicubic history fetch in Karis tone-mapped space.
// Clamps the bicubic result to the 5-tap bounds [min5, max5] so negative lobes never ring around HDR lights.
fn fetchHistoryBicubic(prevUV: vec2f, outSize: vec2f, invCap: vec2f) -> vec4f {
  let pos = prevUV * outSize;
  let texPos1 = floor(pos - 0.5) + 0.5;
  let f = pos - texPos1;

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
  // Soft anti-ringing: keep crisp Catmull-Rom detail on smooth/mid-contrast edges while strictly
  // clamping high-contrast HDR edges (lights, neon, silhouettes) to [min5, max5] for zero halos.
  let span5 = max5 - min5;
  let hdrRingGuard = smoothstep(0.18, 0.45, max(span5.r, max(span5.g, span5.b)));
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

  let easuKaris = sampleEasuKaris(renderPos, renderMaxI);
  textureStore(historyOut, px, vec4f(karisInv(easuKaris), 0.01));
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
      let easuKaris = sampleEasuKaris(renderPos, renderMaxI);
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
  if (hasVis) {
    let centerMarchD = textureLoad(vis1Tex, centerI, 0).w;
    centerMarched = isMarchedDepth(centerDepthRaw, centerMarchD);
    if (centerMarched) {
      centerVis0 = textureLoad(vis0Tex, centerI, 0);
      if (((centerVis0.w >> 23u) & 1u) != 0u) {
        centerFace = (centerVis0.w >> 20u) & 7u;
        centerTag = visSurfTag(centerVis0, true);
        if (centerTag != 0u) {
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

  // Single 3x3 render-space pass:
  //   - Closest & farthest raw depth search (converted to linear Z only twice outside the loop).
  //   - 90-degree voxel face anti-leak weighting & albedo demodulation (native 1:1).
  //   - Strictly-positive output Gaussian accumulation + full 3x3 YCoCg moments/bounds.
  var closestDepth = 2.0;
  var farthestDepth = -1.0;
  var closestCoord = centerI;
  var centerDepth = centerDepthRaw;

  var sharpSum = vec3f(0.0);
  var sharpW = 0.0;
  var fallbackSum = vec3f(0.0);
  var fallbackW = 0.0;

  var m1 = vec3f(0.0);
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
      if (d < closestDepth) {
        closestDepth = d;
        closestCoord = tc;
      }
      farthestDepth = max(farthestDepth, d);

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
      if (hasSurfAux && tapMarched) {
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

      // Anti-leak 90-degree voxel face bilateral factor (prevents bright walls bleeding onto shaded corners).
      let faceWeight = select(1.0, 0.15, hasVis && centerFace != 0u && tapFace != 0u && tapFace != centerFace);

      // Exact distance from this render texel's jittered sample to the current output pixel center.
      let dRender = (vec2f(tc) + 0.5 + jitter) - renderPos;
      let dOut = dRender * scaleRatio;
      let dist2Out = dot(dOut, dOut);
      let dist2Render = dot(dRender, dRender);

      if (dist2Out < 3.2) {
        let ws = exp(-3.0 * dist2Out) * faceWeight;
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
      let easuKaris = sampleEasuKaris(renderPos, renderMaxI);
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
  let maxSamples = mix(10.0, 18.0, clamp((upscaleArea - 1.0) / 5.0, 0.0, 1.0));

  if (resetFlag > 0.5 || offScreen) {
    let resetKaris = select(mix(fallbackKaris, sampleEasuKaris(renderPos - jitter, renderMaxI), 0.5), curKaris, demodMode);
    let initConf = clamp(max(sharpW, 0.08) / maxSamples, 0.01, 1.0);
    textureStore(historyOut, px, vec4f(karisInv(resetKaris), initConf));
    storeMeta(px, hasMeta, minDepthNorm, centerTag, 0.0, 1.0);
    return;
  }

  let hist = fetchHistoryBicubic(prevUV, outSizeF, params.capInfo.zw);
  let histConf = hist.a;
  if (histConf <= 0.001) {
    let resetKaris = select(mix(fallbackKaris, sampleEasuKaris(renderPos - jitter, renderMaxI), 0.5), curKaris, demodMode);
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
    disocc = select(0.0, smoothstep(1.2, 4.0, velDiffPx) * 0.55, centerDepth > closestDepth + 1e-4);
  }

  // 3x3 YCoCg variance clipping:
  //   - Static: gamma ~ 1.28 (up to 1.48 when depth-stable & luma-locked for zero thin-line shimmer).
  //   - Moving: tightens to 0.78 (and tightens further where albedo texture variance is high under sub-native motion).
  //   - Depth/Plane disoccluded or property-reactive (water/lamps/mixed-glass): tightens fast for zero ghosts.
  let invStat = 1.0 / max(statCount, 1.0);
  let mu = m1 * invStat;
  let variance = max(m2 * invStat - mu * mu, vec3f(0.0));
  let sigma = sqrt(variance);

  let motionT = clamp(velPx * 0.16, 0.0, 1.0);
  let staticLock = prevLock * (1.0 - motionT) * (1.0 - disocc);
  var gamma = mix(1.28, 0.78, motionT);
  gamma = mix(gamma, 1.48, staticLock * 0.65);
  if (hasSurfAux && !demodMode && centerMarched) {
    let albDiff = max(albMax - albMin, vec3f(0.0));
    let albSpan = max(albDiff.r, max(albDiff.g, albDiff.b));
    gamma *= mix(1.0, 0.82, clamp(albSpan * 2.0, 0.0, 1.0) * motionT);
  }
  gamma = mix(gamma, 0.55, surfReactive * 0.75);
  gamma = mix(gamma, 0.30, disocc);

  // Guard zero-span / collinear-chroma axes against rgba16float history quantization (~5e-4 ULP),
  // preventing clipTowardMu from collapsing t -> 0 on neutral concrete, roads, sky, and fog.
  let clipEps = vec3f(5e-4, 1.5e-3, 1.5e-3);
  let clipMin = min(max(boxMin, mu - gamma * sigma), mu) - clipEps;
  let clipMax = max(min(boxMax, mu + gamma * sigma), mu) + clipEps;

  let histYcc = rgbToYCoCg(hist.rgb);
  let clipped = clipTowardMu(clipMin, clipMax, mu, histYcc);
  let clippedKaris = yCoCgToRgb(clipped.col);

  // On strong depth/plane disocclusion, blend in crisp edge-adaptive EASU (when upscaling).
  var incomingKaris = curKaris;
  if (disocc > 0.45 && !demodMode) {
    let easuFresh = sampleEasuKaris(renderPos - jitter, renderMaxI);
    incomingKaris = mix(curKaris, easuFresh, smoothstep(0.45, 0.90, disocc) * 0.7);
  }

  // Confidence-driven spatial-temporal accumulation:
  var hPrev = histConf * maxSamples;
  let motionCap = mix(maxSamples, 5.5, motionT);
  hPrev = min(hPrev, motionCap);
  hPrev *= (1.0 - 0.72 * clipped.amount);
  hPrev *= (1.0 - 0.94 * disocc);
  hPrev *= (1.0 - 0.80 * surfReactive);

  let upscaleT = smoothstep(1.02, 1.25, max(scaleRatio.x, scaleRatio.y));
  let baseFloor = mix(0.45, 0.015, upscaleT);
  var wFloor = mix(baseFloor, 0.48, max(max(motionT, clipped.amount), disocc));
  wFloor = max(wFloor, surfReactive * 0.65);
  let wIn = max(sharpW, wFloor);

  let reactFloor = min(0.88, surfReactive * surfReactive * 1.45);
  let alpha = max(clamp(wIn / max(hPrev + wIn, 1e-4), 0.005, 1.0), reactFloor);
  let resolvedKaris = mix(clippedKaris, incomingKaris, alpha);
  let hNew = min(hPrev + wIn, maxSamples);

  // Update temporal luma stability lock (high when static & luma-consistent, instantly released on disocc/motion/reactive).
  let lCur = ycocgLuma(incomingKaris);
  let lHist = ycocgLuma(hist.rgb);
  let lRelDiff = abs(lCur - lHist) / max(0.08, max(lCur, lHist));
  let stableNow = (1.0 - smoothstep(0.08, 0.25, lRelDiff)) * (1.0 - motionT) * (1.0 - disocc) * (1.0 - clipped.amount) * (1.0 - surfReactive);
  let newLock = clamp(mix(prevLock * 0.92, stableNow, select(0.32, 0.70, stableNow < prevLock)), 0.0, 1.0);
  let newReactive = clamp(max(max(disocc, surfReactive), prevReactive * 0.5), 0.0, 1.0);

  textureStore(historyOut, px, vec4f(karisInv(resolvedKaris), clamp(hNew / maxSamples, 0.01, 1.0)));
  storeMeta(px, hasMeta, minDepthNorm, centerTag, newLock, newReactive);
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
  let noiseDamp = 1.0 - 0.5 * smoothstep(0.55, 1.0, noiseRatio);

  // FSR_RCAS_LIMIT = 0.25 - 1/16 = 0.1875.
  let lobe = max(peak, -0.1875) * sharpness * noiseDamp;

  let sharpened = ((n + s + w + e) * lobe + c) / (1.0 + 4.0 * lobe);
  let safePerc = clamp(sharpened, min5, max5);

  textureStore(dstTex, px, vec4f(percInv(safePerc), 1.0));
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

  const [resolveModule, sharpenModule] = await Promise.all([
    shader(device, 'taa-resolve', RESOLVE_WGSL),
    shader(device, 'taa-sharpen', SHARPEN_WGSL),
  ])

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

  const resolvePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [resolveBindLayout] })
  const [resolvePipeline, easuPipeline, sharpenPipeline] = await Promise.all([
    device.createComputePipelineAsync({
      label: 'taa-resolve',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_resolve' },
    }),
    device.createComputePipelineAsync({
      label: 'fsr-easu',
      layout: resolvePipelineLayout,
      compute: { module: resolveModule, entryPoint: 'cs_easu' },
    }),
    device.createComputePipelineAsync({
      label: 'fsr-rcas',
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharpenBindLayout] }),
      compute: { module: sharpenModule, entryPoint: 'cs_sharpen' },
    }),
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
    device.createTexture({ label, size: [w, h], format: 'rgba16float', usage: HISTORY_USAGE })
  const makeMeta = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba8unorm', usage: META_USAGE })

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
  let resolveBinds: [GPUBindGroup, GPUBindGroup] | null = null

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
    capW = Math.max(capW, outW)
    capH = Math.max(capH, outH)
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
  ): [GPUBindGroup, GPUBindGroup] => {
    if (
      resolveBinds &&
      cachedColor === color &&
      cachedDepth === depth &&
      cachedVelocity === velocity &&
      cachedVis0 === vis0 &&
      cachedVis1 === vis1 &&
      cachedSurfAux === surfAux
    ) {
      return resolveBinds
    }
    cachedColor = color
    cachedDepth = depth
    cachedVelocity = velocity
    cachedVis0 = vis0
    cachedVis1 = vis1
    cachedSurfAux = surfAux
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
        ],
      }),
    ]
    return resolveBinds
  }

  const self: TaaPass = {
    get texture() {
      return lastTexture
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
      const demodMode = Boolean(
        useDepthHistory && hasSurfAux && hasVis && mode === 'tsr' && renderW === outW && renderH === outH && !input.disableDemod,
      )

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
      device.queue.writeBuffer(uniformBuffer, 0, uniformRaw)

      const vis0 = input.vis0 ?? dummyVis0View
      const vis1 = input.vis1 ?? dummyVis1View
      const surfAux = input.surfaceAux ?? dummySurfAuxView
      const binds = getResolveBinds(input.color, input.depth, input.velocity, vis0, vis1, surfAux)
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0
      const groupsX = (outW + 7) >> 3
      const groupsY = (outH + 7) >> 3
      const useSharpen = sharpness > 1e-4
      const runPass2 = useSharpen || demodMode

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
      resolvePass.setBindGroup(0, binds[readIdx])
      resolvePass.dispatchWorkgroups(groupsX, groupsY)
      resolvePass.end()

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
      }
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
      sharpTex?.destroy()
      sharpTex = null
      sharpView = null
      sharpBinds = null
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

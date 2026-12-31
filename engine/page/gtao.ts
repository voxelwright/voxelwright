// Standalone WebGPU compute Ground-Truth Ambient Occlusion (GTAO, Jimenez 2016 / XeGTAO) (#165).
//
// Three-pass compute pipeline designed for zero per-frame allocations and zero reallocations across
// dynamic resolution scale changes (steer):
//   Pass 1: Depth Prefilter / 5-mip Hi-Z linear depth pyramid (r32float, depth-weighted downsample)
//           split across 1A (mips 0..3 in shared memory, 4 storage bindings) and 1B (mip 4) so it
//           stays within WebGPU's baseline maxStorageTexturesPerShaderStage = 4 limit.
//   Pass 2: Horizon-Based GTAO compute with spatio-temporal Hilbert + R2 blue-noise slice rotation,
//           exact cosine-weighted horizon integration (IntegrateArc) normalized by the analytic
//           open-hemisphere integral, thin-occluder falloff, and optional depth-derived normals.
//   Pass 3: Edge-preserving 3x3 depth + normal bilateral spatial denoiser into a persistent
//           rgba16float target (.r = AO, .g = linear depth edge key, .ba = view normal XY).
import { FAR, NEAR, shader } from '../probe/gpu.ts'
import { SELF_LIT_FLOATS, SELF_LIT_LIMBS } from './character-renderer.ts'
import { GLOBALS_BYTES, MAX_LEVELS } from './march/config.ts'
import { GLOBALS, SUN_PROUD } from './march/wgsl-lib.ts'
import { VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './march-trace.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

export { GTAO_WGSL } from './march-shade-wgsl.ts'

export interface GtaoProjParams {
  /** Tangent of half the vertical field of view (`camera.tanHalf`). */
  tanHalfFovY: number
  /** Active viewport aspect ratio (`width / height`). Defaults to `renderSize[0] / renderSize[1]`. */
  aspect?: number
  /** Near clip distance in world units (cells). Defaults to `NEAR` (1). */
  near?: number
  /** Far clip distance in world units (cells). Defaults to `FAR` (100000). */
  far?: number
  /** World-space camera right vector, used when `normalSpace === 'world'`. */
  right?: readonly [number, number, number]
  /** World-space camera up vector, used when `normalSpace === 'world'`. */
  up?: readonly [number, number, number]
  /** World-space camera forward vector, used when `normalSpace === 'world'`. */
  forward?: readonly [number, number, number]
}

export interface GtaoTimestampWrites {
  prefilter0?: GPUComputePassTimestampWrites
  prefilter4?: GPUComputePassTimestampWrites
  gtao?: GPUComputePassTimestampWrites
  denoise?: GPUComputePassTimestampWrites
}

export interface GtaoDispatchOptions {
  /** Scene depth texture view (reversed-Z `depth32float` or compatible `texture_depth_2d`). Required unless `vis0` and `vis1` are given. */
  depth?: GPUTextureView
  /** Optional scene normal texture view (`rgba8snorm`, `rgba16float`, or `rgba8unorm`). Reconstructed from depth when omitted. */
  normal?: GPUTextureView
  /** Direct Pass 1 visibility buffer 0 (`rgba32uint`, `march-vis0`) — eliminates `march-vis-depth` render pass (#1182). */
  vis0?: GPUTextureView
  /** Direct Pass 1 visibility buffer 1 (`rgba32float`, `march-vis1`, `.x` = ray hit distance `t` or `< 0` for sky). */
  vis1?: GPUTextureView
  /** Coordinate space of `normal`. Default `'view'` (right-handed: +X right, +Y up, +Z toward eye). */
  normalSpace?: 'view' | 'world'
  /** Channel encoding of `normal`. Default `'snorm'` (values already in `[-1, 1]`, e.g. `rgba8snorm`/`rgba16float`). */
  normalEncoding?: 'snorm' | 'unorm'
  /** Active sub-viewport size `[width, height]` rendered inside the depth texture. */
  renderSize: readonly [number, number]
  /** Physical allocation size `[width, height]` of the input depth/normal textures. */
  allocSize: readonly [number, number]
  /** Camera projection and optional basis parameters. */
  projParams: GtaoProjParams
  /** World-space occlusion radius (cells; 1 cell = 0.1 m). Default `12.0`. */
  radius?: number
  /** Final AO contrast exponent (`pow(ao, power)`). Default `1.0`. */
  power?: number
  /** Fraction of `radius` over which thin/distant occluders fade out (`[0.05, 1.0]`). Default `0.5`. */
  falloffRange?: number
  /** Maximum horizon search radius in full-res pixels. Default `128`. */
  maxScreenRadius?: number
  /** Number of horizon slice pairs per pixel. Default `2`. */
  slices?: number
  /** Number of horizon steps per side per slice. Default `3`. */
  steps?: number
  /** Monotonic frame counter seeding spatio-temporal Hilbert + R2 rotation. Default `0`. */
  frameIndex?: number
  /** When `true`, computes and denoises AO at half resolution (`ceil(renderSize / 2)`). Default `false`. */
  halfRes?: boolean
  /** Optional per-pass WebGPU timestamp query writes. */
  timestampWrites?: GtaoTimestampWrites
  /** Previous-frame unjittered view-projection matrix (anchor-relative, 16 floats) for temporal GTAO. */
  prevViewProj?: Float32Array | readonly number[] | null
  /** Current camera eye position relative to the march anchor (cells). */
  eyeLocal?: readonly [number, number, number]
  /** Current eye minus previous eye (cells, computed in f64 on CPU) for exact previous linear Z. */
  eyeDelta?: readonly [number, number, number]
  /** Previous frame camera forward unit vector. */
  prevForward?: readonly [number, number, number]
  /** Reset temporal history on cuts/teleports. */
  reset?: boolean
  /** Current full-res sub-pixel Halton jitter offset in pixels (`[-0.5, 0.5]`). Default `[0, 0]`. */
  jitter?: readonly [number, number]
  /** When true and `normal` is provided, `.a` holds normalized 8-bit voxel plane tag (`visSurfTag / 255`). */
  surfTagInNormalAlpha?: boolean
  /** Optional Render Graph transient texture view overriding internal `rawTexture` for VRAM aliasing (#1495). */
  rawView?: GPUTextureView
}

export interface GtaoStats {
  maxSize: readonly [number, number]
  renderSize: readonly [number, number]
  aoSize: readonly [number, number]
  halfRes: boolean
  temporal: boolean
  reallocs: number
  dispatches: number
  mips: number
}

export interface GtaoPass {
  /** True when screen-sized GTAO textures are allocated and ready to dispatch (false after `releaseTargets()` until `resize()`). */
  readonly ready: boolean
  /** Persistent denoised AO texture (`rgba16float`: `.r` = AO, `.g` = linear depth, `.ba` = view normal XY). */
  readonly texture: GPUTexture
  /** Default view of `texture`. */
  readonly view: GPUTextureView
  /** Persistent pre-denoise GTAO texture (`rgba16float`). */
  readonly rawTexture: GPUTexture
  /** Persistent 5-mip linear depth pyramid (`r32float`). */
  readonly depthPyramid: GPUTexture
  /** Encodes the 3-stage GTAO compute pipeline and returns the denoised AO `GPUTextureView`. */
  dispatch(encoder: GPUCommandEncoder, options: GtaoDispatchOptions): GPUTextureView
  /**
   * Releases all screen-sized GTAO textures while keeping compiled compute pipelines, layouts, uniform buffer,
   * and 1x1 dummy normal alive so orientation refits and background trims never recompile shaders (#2114).
   */
  releaseTargets(): void
  /**
   * Reallocates screen-sized GTAO textures in place for `maxSize`, reusing the existing compiled pipelines
   * (zero shader/pipeline compilation, resets temporal history, #2114).
   */
  resize(maxSize: readonly [number, number]): void
  /** Reports active dimensions, half-res mode, dispatch count, and reallocation count. */
  stats(): GtaoStats
  /** Releases all GPU resources owned by this pass. */
  destroy(): void
}

const UNIFORM_BYTES = 272
const MIP_COUNT = 5

const UNIFORMS_WGSL = /* wgsl */ `
struct GtaoUniforms {
  renderSize: vec2f,
  allocSize: vec2f,
  aoSize: vec2f,
  invRenderSize: vec2f,
  tanHalf: vec2f,
  clipRange: vec2f,
  params0: vec4f, // x=radius, y=power, z=falloffRange, w=maxScreenRadius
  params1: vec4u, // x=frameIndex, y=isHalfRes, z=normalFlags (bit0=world, bit1=unorm), w=sliceCount
  params2: vec4u, // x=stepsPerSide, y=maxMip, z=mip4W, w=mip4H
  camRight: vec4f,
  camUp: vec4f,
  camForward: vec4f,
  prevViewProj: mat4x4f,
  // xyz: eyeLocal (anchor-relative cells), w: temporalValid (1 = reproject history, 0 = reset)
  camEye: vec4f,
  // xyz: eyeDelta (cells), w: surfTagInNormalAlpha (1 = read .a from inNormal, 0 = off)
  eyeDelta: vec4f,
  // xyz: prevForward, w: temporalAllocated (1 = write outHistAo, 0 = off)
  prevForward: vec4f,
  // xy: prevAoSize, zw: prevRenderSize
  prevAoSize: vec4f,
}
`

function prefilterCode(visInput: boolean): string {
  return /* wgsl */ `
${UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u: GtaoUniforms;
@group(0) @binding(1) var ${visInput ? 'vis1Tex: texture_2d<f32>' : 'rawDepth: texture_depth_2d'};
@group(0) @binding(2) var outMip0: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var outMip1: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var outMip2: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var outMip3: texture_storage_2d<r32float, write>;

var<workgroup> scratch: array<f32, 64>;

${visInput ? /* wgsl */ `
fn loadLinearRaw(coord: vec2i) -> f32 {
  let maxCoord = max(vec2i(u.renderSize) - vec2i(1), vec2i(0));
  let c = clamp(coord, vec2i(0), maxCoord);
  let v1 = textureLoad(vis1Tex, c, 0);
  let nearZ = u.clipRange.x;
  let farZ = u.clipRange.y;
  if (v1.x < 0.0) { return farZ; }
  let jitUV = (vec2f(c) + vec2f(0.5) + vec2f(u.camRight.w, u.camUp.w)) * u.invRenderSize;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(
    u.camForward.xyz
    + u.camRight.xyz * (uv.x * u.tanHalf.x)
    - u.camUp.xyz * (uv.y * u.tanHalf.y)
  );
  return clamp(v1.x * dot(rd, u.camForward.xyz), nearZ, farZ);
}
` : /* wgsl */ `
fn linearizeDepth(d: f32) -> f32 {
  let nearZ = u.clipRange.x;
  let farZ = u.clipRange.y;
  if (d <= 0.0) { return farZ; }
  return min(nearZ / d, farZ);
}

fn loadLinearRaw(coord: vec2i) -> f32 {
  let maxCoord = max(vec2i(u.renderSize) - vec2i(1), vec2i(0));
  let c = clamp(coord, vec2i(0), maxCoord);
  return linearizeDepth(textureLoad(rawDepth, c, 0));
}
`}

// XeGTAO-style depth-weighted 2x2 downsample: anchors weights to the farthest depth in the quad so
// foreground silhouettes never blend with distant backgrounds into phantom mid-air depths.
fn blendDepth4(d0: f32, d1: f32, d2: f32, d3: f32) -> f32 {
  let maxD = max(max(d0, d1), max(d2, d3));
  let span = max(u.params0.x * 0.65, maxD * 0.08);
  let invSpan = 1.0 / max(span, 1e-4);
  let w0 = clamp(1.0 - (maxD - d0) * invSpan, 0.0001, 1.0);
  let w1 = clamp(1.0 - (maxD - d1) * invSpan, 0.0001, 1.0);
  let w2 = clamp(1.0 - (maxD - d2) * invSpan, 0.0001, 1.0);
  let w3 = clamp(1.0 - (maxD - d3) * invSpan, 0.0001, 1.0);
  return (d0 * w0 + d1 * w1 + d2 * w2 + d3 * w3) / (w0 + w1 + w2 + w3);
}

@compute @workgroup_size(8, 8, 1)
fn prefilter0to3(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lx = lid.x;
  let ly = lid.y;
  let m1 = vec2u(wg.x * 8u + lx, wg.y * 8u + ly);
  let base0 = vec2i(m1 * 2u);

  let d00 = loadLinearRaw(base0 + vec2i(0, 0));
  let d10 = loadLinearRaw(base0 + vec2i(1, 0));
  let d01 = loadLinearRaw(base0 + vec2i(0, 1));
  let d11 = loadLinearRaw(base0 + vec2i(1, 1));

  let dim0 = vec2i(textureDimensions(outMip0));
  let lim0 = min(vec2i(u.renderSize), dim0);
  if (base0.x < lim0.x && base0.y < lim0.y) { textureStore(outMip0, base0, vec4f(d00, 0.0, 0.0, 0.0)); }
  if (base0.x + 1 < lim0.x && base0.y < lim0.y) { textureStore(outMip0, base0 + vec2i(1, 0), vec4f(d10, 0.0, 0.0, 0.0)); }
  if (base0.x < lim0.x && base0.y + 1 < lim0.y) { textureStore(outMip0, base0 + vec2i(0, 1), vec4f(d01, 0.0, 0.0, 0.0)); }
  if (base0.x + 1 < lim0.x && base0.y + 1 < lim0.y) { textureStore(outMip0, base0 + vec2i(1, 1), vec4f(d11, 0.0, 0.0, 0.0)); }

  let dm1 = blendDepth4(d00, d10, d01, d11);
  let dim1 = vec2i(textureDimensions(outMip1));
  let lim1 = min(vec2i(vec2u((u32(u.renderSize.x) + 1u) >> 1u, (u32(u.renderSize.y) + 1u) >> 1u)), dim1);
  if (i32(m1.x) < lim1.x && i32(m1.y) < lim1.y) {
    textureStore(outMip1, vec2i(m1), vec4f(dm1, 0.0, 0.0, 0.0));
  }
  scratch[ly * 8u + lx] = dm1;
  workgroupBarrier();

  if ((lx & 1u) == 0u && (ly & 1u) == 0u) {
    let a00 = scratch[ly * 8u + lx];
    let a10 = scratch[ly * 8u + lx + 1u];
    let a01 = scratch[(ly + 1u) * 8u + lx];
    let a11 = scratch[(ly + 1u) * 8u + lx + 1u];
    let dm2 = blendDepth4(a00, a10, a01, a11);
    let m2 = vec2i(m1 >> vec2u(1u));
    let dim2 = vec2i(textureDimensions(outMip2));
    let lim2 = min(vec2i(vec2u((u32(u.renderSize.x) + 3u) >> 2u, (u32(u.renderSize.y) + 3u) >> 2u)), dim2);
    if (m2.x < lim2.x && m2.y < lim2.y) {
      textureStore(outMip2, m2, vec4f(dm2, 0.0, 0.0, 0.0));
    }
    scratch[ly * 8u + lx] = dm2;
  }
  workgroupBarrier();

  if ((lx & 3u) == 0u && (ly & 3u) == 0u) {
    let b00 = scratch[ly * 8u + lx];
    let b10 = scratch[ly * 8u + lx + 2u];
    let b01 = scratch[(ly + 2u) * 8u + lx];
    let b11 = scratch[(ly + 2u) * 8u + lx + 2u];
    let dm3 = blendDepth4(b00, b10, b01, b11);
    let m3 = vec2i(m1 >> vec2u(2u));
    let dim3 = vec2i(textureDimensions(outMip3));
    let lim3 = min(vec2i(vec2u((u32(u.renderSize.x) + 7u) >> 3u, (u32(u.renderSize.y) + 7u) >> 3u)), dim3);
    if (m3.x < lim3.x && m3.y < lim3.y) {
      textureStore(outMip3, m3, vec4f(dm3, 0.0, 0.0, 0.0));
    }
  }
}
`
}

const PREFILTER4_WGSL = /* wgsl */ `
${UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> u: GtaoUniforms;
@group(0) @binding(1) var inMip3: texture_2d<f32>;
@group(0) @binding(2) var outMip4: texture_storage_2d<r32float, write>;

fn blendDepth4(d0: f32, d1: f32, d2: f32, d3: f32) -> f32 {
  let maxD = max(max(d0, d1), max(d2, d3));
  let span = max(u.params0.x * 0.65, maxD * 0.08);
  let invSpan = 1.0 / max(span, 1e-4);
  let w0 = clamp(1.0 - (maxD - d0) * invSpan, 0.0001, 1.0);
  let w1 = clamp(1.0 - (maxD - d1) * invSpan, 0.0001, 1.0);
  let w2 = clamp(1.0 - (maxD - d2) * invSpan, 0.0001, 1.0);
  let w3 = clamp(1.0 - (maxD - d3) * invSpan, 0.0001, 1.0);
  return (d0 * w0 + d1 * w1 + d2 * w2 + d3 * w3) / (w0 + w1 + w2 + w3);
}

@compute @workgroup_size(8, 8, 1)
fn prefilter4(@builtin(global_invocation_id) gid: vec3u) {
  let m4 = vec2i(gid.xy);
  let dim4 = vec2i(textureDimensions(outMip4));
  let lim4 = min(vec2i(i32(u.params2.z), i32(u.params2.w)), dim4);
  if (m4.x >= lim4.x || m4.y >= lim4.y) { return; }

  let dim3 = vec2i(textureDimensions(inMip3));
  let lim3 = min(vec2i(vec2u((u32(u.renderSize.x) + 7u) >> 3u, (u32(u.renderSize.y) + 7u) >> 3u)), dim3);
  let max3 = max(lim3 - vec2i(1), vec2i(0));
  let base3 = m4 * 2;
  let d00 = textureLoad(inMip3, clamp(base3 + vec2i(0, 0), vec2i(0), max3), 0).x;
  let d10 = textureLoad(inMip3, clamp(base3 + vec2i(1, 0), vec2i(0), max3), 0).x;
  let d01 = textureLoad(inMip3, clamp(base3 + vec2i(0, 1), vec2i(0), max3), 0).x;
  let d11 = textureLoad(inMip3, clamp(base3 + vec2i(1, 1), vec2i(0), max3), 0).x;
  let dm4 = blendDepth4(d00, d10, d01, d11);
  textureStore(outMip4, m4, vec4f(dm4, 0.0, 0.0, 0.0));
}
`

function horizonCode(visInput: boolean): string {
  return /* wgsl */ `
${UNIFORMS_WGSL}
${visInput ? VIS_PACK_WGSL : ''}

${visInput ? '' : 'override HAS_NORMAL: bool = false;'}

@group(0) @binding(0) var<uniform> u: GtaoUniforms;
@group(0) @binding(1) var depthPyr: texture_2d<f32>;
@group(0) @binding(2) var ${visInput ? 'vis0Tex: texture_2d<u32>' : 'normalTex: texture_2d<f32>'};
@group(0) @binding(3) var outRawAo: texture_storage_2d<rgba16float, write>;
${visInput ? '@group(0) @binding(4) var vis1Tex: texture_2d<f32>;' : ''}

const PI: f32 = 3.14159265359;
const HALF_PI: f32 = 1.57079632679;

// Fast XeGTAO acos approximation (exact at 0 and +-1, max error < 0.00007 rad).
fn fastAcos(inX: f32) -> f32 {
  let x = clamp(inX, -1.0, 1.0);
  let ax = abs(x);
  var res = -0.156583 * ax + HALF_PI;
  res *= sqrt(max(1.0 - ax, 0.0));
  return select(PI - res, res, x >= 0.0);
}

fn viewPosFast(px: vec2f, linearZ: f32, ndcScale: vec2f, ndcBias: vec2f) -> vec3f {
  return vec3f((px * ndcScale + ndcBias) * linearZ, -linearZ);
}

fn loadDepthMip0(coord: vec2i) -> f32 {
  let maxC = max(vec2i(u.renderSize) - vec2i(1), vec2i(0));
  return textureLoad(depthPyr, clamp(coord, vec2i(0), maxC), 0).x;
}

// 6-level (64x64) Hilbert curve index for spatial blue-noise stratification (XeGTAO).
fn hilbertIndex(posX: u32, posY: u32) -> u32 {
  var x = posX & 63u;
  var y = posY & 63u;
  var idx = 0u;
  for (var lvl = 5i; lvl >= 0i; lvl--) {
    let mask = 1u << u32(lvl);
    let rx = select(0u, 1u, (x & mask) != 0u);
    let ry = select(0u, 1u, (y & mask) != 0u);
    idx += ((3u * rx) ^ ry) << u32(lvl * 2);
    if (ry == 0u) {
      if (rx == 1u) {
        x = 63u - x;
        y = 63u - y;
      }
      let tmp = x;
      x = y;
      y = tmp;
    }
  }
  return idx;
}

fn spatioTemporalNoise(pix: vec2u, frameIndex: u32) -> vec2f {
  let h = hilbertIndex(pix.x, pix.y);
  let idx = f32(h + 288u * (frameIndex & 63u));
  return fract(vec2f(0.5) + idx * vec2f(0.75487766624669276, 0.56984029099805322));
}

fn reconstructNormal(cPx: vec2i, stride: i32, zC: f32, pC: vec3f, viewVec: vec3f, ndcScale: vec2f, ndcBias: vec2f) -> vec3f {
  let lim = vec2i(u.renderSize) - vec2i(1);
  let lPx = vec2i(max(cPx.x - stride, 0), cPx.y);
  let rPx = vec2i(min(cPx.x + stride, lim.x), cPx.y);
  let tPx = vec2i(cPx.x, max(cPx.y - stride, 0));
  let bPx = vec2i(cPx.x, min(cPx.y + stride, lim.y));

  let zL = loadDepthMip0(lPx);
  let zR = loadDepthMip0(rPx);
  let zT = loadDepthMip0(tPx);
  let zB = loadDepthMip0(bPx);

  let pL = viewPosFast(vec2f(lPx) + vec2f(0.5), zL, ndcScale, ndcBias);
  let pR = viewPosFast(vec2f(rPx) + vec2f(0.5), zR, ndcScale, ndcBias);
  let pT = viewPosFast(vec2f(tPx) + vec2f(0.5), zT, ndcScale, ndcBias);
  let pB = viewPosFast(vec2f(bPx) + vec2f(0.5), zB, ndcScale, ndcBias);

  let useLeft = (cPx.x > 0) && (cPx.x == lim.x || abs(zC - zL) < abs(zR - zC));
  let useTop = (cPx.y > 0) && (cPx.y == lim.y || abs(zC - zT) < abs(zB - zC));
  let dX = select(pR - pC, pC - pL, useLeft);
  let dY = select(pB - pC, pC - pT, useTop);

  // dX points +X (right), dY points -Y (down in screen -> -Y in view), so cross(dY, dX) points +Z (toward eye).
  var n = cross(dY, dX);
  let nLenSq = dot(n, n);
  if (nLenSq <= 1e-16) { return viewVec; }
  n = n * inverseSqrt(nLenSq);
  if (dot(n, viewVec) < 0.0) { n = -n; }
  return n;
}

fn integrateArc(h: f32, n: f32, cosN: f32, sinN: f32) -> f32 {
  return 0.25 * (cosN + 2.0 * h * sinN - cos(2.0 * h - n));
}

@compute @workgroup_size(8, 8, 1)
fn gtaoMain(@builtin(global_invocation_id) gid: vec3u) {
  let aoPx = vec2i(gid.xy);
  let aoLim = vec2i(u.aoSize);
  if (aoPx.x >= aoLim.x || aoPx.y >= aoLim.y) { return; }

  let renderLim = vec2i(u.renderSize) - vec2i(1);
  let fullPx = select(aoPx, min(aoPx * 2, renderLim), u.params1.y != 0u);
  let zC = loadDepthMip0(fullPx);
  let farZ = u.clipRange.y;

  // Sky / far-plane pixels are always unoccluded.
  if (zC >= farZ * 0.999) {
    textureStore(outRawAo, aoPx, vec4f(1.0, min(zC, 65500.0), 0.0, 0.0));
    return;
  }

  let ndcScale = vec2f(2.0 * u.invRenderSize.x * u.tanHalf.x, -2.0 * u.invRenderSize.y * u.tanHalf.y);
  let ndcBias = vec2f(-u.tanHalf.x, u.tanHalf.y);

  let centerPx = vec2f(fullPx) + vec2f(0.5);
  let pC = viewPosFast(centerPx, zC, ndcScale, ndcBias);
  let viewVec = normalize(-pC);

  var viewN: vec3f;
  var riserBias = 0.0;
${visInput ? /* wgsl */ `
  let cPx = clamp(fullPx, vec2i(0), renderLim);
  let v0 = textureLoad(vis0Tex, cPx, 0);
  let stuff = v0.w & 15u;
  let onWall = (v0.w & 0x20000000u) != 0u;
  let face = (v0.w >> 20u) & 7u;
  var roadMeta = 0.0;
  if (stuff == 1u || stuff == 2u || stuff == 4u || stuff == 6u || stuff == 7u || stuff == 9u) {
    roadMeta = textureLoad(vis1Tex, cPx, 0).z;
  }
  let cell = f32(1u << ((v0.w >> 16u) & 15u));
  let stride = i32(clamp(round(cell / (-ndcScale.y * zC)), 1.0, 8.0));
  var tread = stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u || (stuff == 7u && face == 3u);
  if (stuff == 7u && face != 3u && !onWall) {
    // A sidewalk riser has more sidewalk on both sides of the step.
    // Keep the vertical face where a kerb meets asphalt.
    let above = textureLoad(vis0Tex, vec2i(cPx.x, max(cPx.y - stride, 0)), 0);
    let below = textureLoad(vis0Tex, vec2i(cPx.x, min(cPx.y + stride, renderLim.y)), 0);
    tread = (above.w & 15u) == 7u && (below.w & 15u) == 7u && above.y != below.y;
  }

  if (onWall) {
    // A stepped wall's depth is its plane (wall-surface.ts), and its cells' faces are not.
    viewN = reconstructNormal(cPx, 1, zC, pC, viewVec, ndcScale, ndcBias);
  } else if (face == 0u) {
    let jitter = vec2f(u.camRight.w, u.camUp.w);
    viewN = normalize(-viewPosFast(centerPx + jitter, 1.0, ndcScale, ndcBias));
  } else if (tread && face != 4u && !refinedRoad(v0.w, roadMeta)) {
    // Span a projected cell on stepped hills. Reject vertical risers and
    // silhouettes rather than borrowing a wall normal for the ground.
    let up = vec3f(u.camRight.y, u.camUp.y, -u.camForward.y);
    let slope = reconstructNormal(cPx, stride, zC, pC, viewVec, ndcScale, ndcBias);
    let uphillPlane = dot(slope, up) > 0.707; // within 45 degrees of world up
    viewN = select(up, slope, uphillPlane);
    // Back off the step toward the eye so taps on the same vertical
    // riser cannot occlude the uphill plane. Leave flat contacts alone.
    if (face != 3u && uphillPlane) { riserBias = 0.5 * cell; }
  } else {
    // Refined roads store +Y in vis0 and the actual grade in vis1. Keep
    // upward normals upward even at grazing incidence above eye height (#2606).
    let rawN = surfaceNormal(v0.w, roadMeta);
    viewN = vec3f(dot(rawN, u.camRight.xyz), dot(rawN, u.camUp.xyz), -dot(rawN, u.camForward.xyz));
    if (rawN.y <= 0.0 && dot(viewN, viewVec) < 0.0) { viewN = -viewN; }
  }
` : /* wgsl */ `
  if (HAS_NORMAL) {
    var rawN = textureLoad(normalTex, clamp(fullPx, vec2i(0), renderLim), 0).xyz;
    if ((u.params1.z & 2u) != 0u) {
      rawN = rawN * 2.0 - vec3f(1.0);
    }
    if ((u.params1.z & 1u) != 0u) {
      viewN = vec3f(
        dot(rawN, u.camRight.xyz),
        dot(rawN, u.camUp.xyz),
        -dot(rawN, u.camForward.xyz),
      );
    } else {
      viewN = rawN;
    }
    let nLenSq = dot(viewN, viewN);
    viewN = select(viewVec, viewN * inverseSqrt(max(nLenSq, 1e-12)), nLenSq > 1e-8);
    if (dot(viewN, viewVec) < 0.0) { viewN = -viewN; }
  } else {
    viewN = reconstructNormal(fullPx, 1, zC, pC, viewVec, ndcScale, ndcBias);
  }
`}

  let effectRadius = max(u.params0.x, 1e-3);
  let effectRadiusSq = effectRadius * effectRadius;
  let falloffFrac = clamp(u.params0.z, 0.05, 1.0);
  let maxScreenRadius = max(u.params0.w, 4.0);
  let rawScreenRadius = (effectRadius * u.renderSize.y) / max(2.0 * zC * u.tanHalf.y, 1e-4);

  // Fade smoothly to 1.0 when the effect radius shrinks below 1.5 pixels.
  let subPixelFade = smoothstep(0.6, 2.0, rawScreenRadius);
  if (subPixelFade <= 0.001) {
    textureStore(outRawAo, aoPx, vec4f(1.0, min(zC, 65500.0), viewN.x, viewN.y));
    return;
  }

  let screenRadius = min(rawScreenRadius, maxScreenRadius);
  let falloffStart = effectRadius * (1.0 - falloffFrac);
  let invFalloffSpan = 1.0 / max(effectRadius - falloffStart, 1e-4);

  // Tiny normal bias eliminates depth quantization self-occlusion on flat planes at all angles.
  let pOrigin = pC + viewVec * riserBias + viewN * (zC * 0.002 + 0.012);

  let noise = spatioTemporalNoise(gid.xy, u.params1.x);
  let sliceCount = max(u.params1.w, 1u);
  let stepsPerSide = max(u.params2.x, 1u);
  let invSteps = 1.0 / f32(stepsPerSide);
  let maxMip = i32(u.params2.y);
  let renderMaxPx = u.renderSize - vec2f(0.5);
  let renderMaxI = vec2i(u.renderSize) - vec2i(1);
  let farLimit = farZ * 0.999;

  var visSum = 0.0;
  var weightSum = 0.0;

  for (var slice = 0u; slice < sliceCount; slice++) {
    let phi = (f32(slice) + noise.x) * (PI / f32(sliceCount));
    let cosPhi = cos(phi);
    let sinPhi = sin(phi);
    // Screen-space (+x right, +y down) paired with view-space (+X right, +Y up).
    let dirScreen = vec2f(cosPhi, -sinPhi);
    let dirView = vec3f(cosPhi, sinPhi, 0.0);

    let orthoDir = dirView - dot(dirView, viewVec) * viewVec;
    let axisRaw = cross(orthoDir, viewVec);
    let axisLenSq = dot(axisRaw, axisRaw);
    let axisVec = select(vec3f(0.0, 1.0, 0.0), axisRaw * inverseSqrt(max(axisLenSq, 1e-12)), axisLenSq > 1e-12);

    let projN = viewN - axisVec * dot(viewN, axisVec);
    let projNLen = length(projN);
    let cosN = clamp(dot(projN, viewVec) / max(projNLen, 1e-6), 0.0, 1.0);
    let signN = select(-1.0, 1.0, dot(projN, orthoDir) >= 0.0);
    let nAngle = signN * fastAcos(cosN);
    let sinN = sin(nAngle);

    // Tangent-plane horizon cosines on side 1 (-dirScreen, angle n - pi/2) and side 2 (+dirScreen, angle n + pi/2).
    let lowCos1 = sinN;
    let lowCos2 = -sinN;
    var maxCos1 = lowCos1;
    var maxCos2 = lowCos2;

    let sliceJitter = fract(noise.y + f32(slice) * 0.61803399);

    for (var stepIdx = 0u; stepIdx < stepsPerSide; stepIdx++) {
      let t = (f32(stepIdx) + sliceJitter) * invSteps;
      let sNorm = t * sqrt(t);
      let stepPx = max(sNorm * screenRadius, 1.0);
      let mip = clamp(i32(31u - countLeadingZeros(max(u32(stepPx), 1u))) - 1, 0, maxMip);
      let mipShift = u32(mip);
      let mipScale = f32(1u << mipShift);
      let invMipScale = 1.0 / mipScale;
      let mipMax = vec2i(max(0, renderMaxI.x >> mipShift), max(0, renderMaxI.y >> mipShift));
      let offsetPx = dirScreen * stepPx;

      // Side 1: -dirScreen (negative angle toward -orthoDir)
      let rawPx1 = centerPx - offsetPx;
      if (rawPx1.x >= 0.0 && rawPx1.y >= 0.0 && rawPx1.x < u.renderSize.x && rawPx1.y < u.renderSize.y) {
        let mipCoord1 = clamp(vec2i(floor(rawPx1 * invMipScale)), vec2i(0), mipMax);
        let tapZ1 = textureLoad(depthPyr, mipCoord1, mip).x;
        if (tapZ1 < farLimit) {
          let snappedPx1 = min((vec2f(mipCoord1) + vec2f(0.5)) * mipScale, renderMaxPx);
          let hVec1 = viewPosFast(snappedPx1, tapZ1, ndcScale, ndcBias) - pOrigin;
          let hDistSq1 = dot(hVec1, hVec1);
          if (hDistSq1 > 1e-8 && hDistSq1 < effectRadiusSq) {
            let invDist1 = inverseSqrt(hDistSq1);
            let hDist1 = hDistSq1 * invDist1;
            let falloff1 = clamp((effectRadius - hDist1) * invFalloffSpan, 0.0, 1.0);
            let shc1 = dot(hVec1, viewVec) * invDist1;
            maxCos1 = max(maxCos1, mix(lowCos1, shc1, falloff1));
          }
        }
      }

      // Side 2: +dirScreen (positive angle toward +orthoDir)
      let rawPx2 = centerPx + offsetPx;
      if (rawPx2.x >= 0.0 && rawPx2.y >= 0.0 && rawPx2.x < u.renderSize.x && rawPx2.y < u.renderSize.y) {
        let mipCoord2 = clamp(vec2i(floor(rawPx2 * invMipScale)), vec2i(0), mipMax);
        let tapZ2 = textureLoad(depthPyr, mipCoord2, mip).x;
        if (tapZ2 < farLimit) {
          let snappedPx2 = min((vec2f(mipCoord2) + vec2f(0.5)) * mipScale, renderMaxPx);
          let hVec2 = viewPosFast(snappedPx2, tapZ2, ndcScale, ndcBias) - pOrigin;
          let hDistSq2 = dot(hVec2, hVec2);
          if (hDistSq2 > 1e-8 && hDistSq2 < effectRadiusSq) {
            let invDist2 = inverseSqrt(hDistSq2);
            let hDist2 = hDistSq2 * invDist2;
            let falloff2 = clamp((effectRadius - hDist2) * invFalloffSpan, 0.0, 1.0);
            let shc2 = dot(hVec2, viewVec) * invDist2;
            maxCos2 = max(maxCos2, mix(lowCos2, shc2, falloff2));
          }
        }
      }
    }

    var h1 = -fastAcos(maxCos1);
    var h2 = fastAcos(maxCos2);
    h1 = nAngle + max(h1 - nAngle, -HALF_PI);
    h2 = nAngle + min(h2 - nAngle, HALF_PI);

    let openArc = max(cosN + nAngle * sinN, 1e-4);
    let iarc1 = clamp(integrateArc(h1, nAngle, cosN, sinN), 0.0, openArc);
    let iarc2 = clamp(integrateArc(h2, nAngle, cosN, sinN), 0.0, openArc);
    let sliceVis = clamp(iarc1 + iarc2, 0.0, openArc);

    visSum += projNLen * sliceVis;
    weightSum += projNLen * openArc;
  }

  let rawVis = clamp(visSum / max(weightSum, 1e-5), 0.0, 1.0);
  let ao = mix(1.0, rawVis, subPixelFade);
  textureStore(outRawAo, aoPx, vec4f(ao, min(zC, 65500.0), viewN.x, viewN.y));
}
`
}

function denoiseCode(visInput: boolean): string {
  return /* wgsl */ `
${UNIFORMS_WGSL}
${visInput ? VIS_SURF_TAG_WGSL : ''}

@group(0) @binding(0) var<uniform> u: GtaoUniforms;
@group(0) @binding(1) var inRawAo: texture_2d<f32>;
@group(0) @binding(2) var ${visInput ? 'vis0Tex: texture_2d<u32>' : 'inNormal: texture_2d<f32>'};
@group(0) @binding(3) var inHistAo: texture_2d<f32>;
@group(0) @binding(4) var outDenoisedAo: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var outHistAo: texture_storage_2d<rgba16float, write>;

fn decodeGtaoTag(val: f32) -> u32 {
  return u32(floor(clamp(val, 0.0, 1.0) * 255.0 + 0.5));
}

fn loadSurfTag(fullCoord: vec2i) -> u32 {
  ${visInput ? 'return visSurfTag(textureLoad(vis0Tex, fullCoord, 0), true);' : 'return decodeGtaoTag(textureLoad(inNormal, fullCoord, 0).a);'}
}

@compute @workgroup_size(8, 8, 1)
fn denoiseMain(@builtin(global_invocation_id) gid: vec3u) {
  let aoPx = vec2i(gid.xy);
  let aoLim = vec2i(u.aoSize);
  if (aoPx.x >= aoLim.x || aoPx.y >= aoLim.y) { return; }

  let temporalAllocated = u.prevForward.w > 0.5;
  let temporalValid = temporalAllocated && (u.camEye.w > 0.5) && u.prevAoSize.x > 0.5 && u.prevAoSize.y > 0.5;
  let surfTagOn = u.eyeDelta.w > 0.5;
  let halfScale = select(1, 2, u.params1.y != 0u);
  let renderLim = max(vec2i(u.renderSize) - vec2i(1), vec2i(0));

  let center = textureLoad(inRawAo, aoPx, 0);
  let zC = center.y;
  let farZ = u.clipRange.y;
  if (zC >= min(farZ * 0.999, 65400.0)) {
    textureStore(outDenoisedAo, aoPx, vec4f(1.0, zC, 0.0, 0.0));
    if (temporalAllocated) { textureStore(outHistAo, aoPx, vec4f(1.0, zC, 0.0, 0.0)); }
    return;
  }

  var curTag = 0u;
  if (surfTagOn) {
    curTag = loadSurfTag(min(aoPx * halfScale, renderLim));
  }

  let nCxy = center.zw;
  let nCz = sqrt(max(0.0, 1.0 - dot(nCxy, nCxy)));
  let nC = vec3f(nCxy, nCz);

  // Tight depth threshold on front-facing walls, wider on grazing floors so flat slopes smooth cleanly
  // while silhouettes, depth jumps, and distinct voxel planes remain razor sharp.
  let depthSigma = max(zC * (0.015 + 0.055 * (1.0 - nCz)), 0.2);
  let invDepthSigma = 1.0 / depthSigma;

  var aoAcc = center.x;
  var wAcc = 1.0;
  var minAo = center.x;
  var maxAo = center.x;
  let maxAoPx = aoLim - vec2i(1);

  for (var dy = -1i; dy <= 1i; dy++) {
    for (var dx = -1i; dx <= 1i; dx++) {
      if (dx == 0i && dy == 0i) { continue; }
      let tapPx = clamp(aoPx + vec2i(dx, dy), vec2i(0), maxAoPx);
      if (surfTagOn && curTag > 0u) {
        let tapTag = loadSurfTag(min(tapPx * halfScale, renderLim));
        if (tapTag > 0u && tapTag != curTag) { continue; }
      }
      let tap = textureLoad(inRawAo, tapPx, 0);
      let zT = tap.y;
      let dz = (zT - zC) * invDepthSigma;
      let wDepth = exp(-dz * dz * 2.5);

      let nTxy = tap.zw;
      let nTz = sqrt(max(0.0, 1.0 - dot(nTxy, nTxy)));
      let nDot = max(dot(nC, vec3f(nTxy, nTz)), 0.0);
      let nDot2 = nDot * nDot;
      let nDot4 = nDot2 * nDot2;
      let wNormal = nDot4 * nDot4;

      let wSpatial = select(0.25, 0.5, dx == 0i || dy == 0i);
      let w = wSpatial * wDepth * wNormal;
      if (wDepth * wNormal > 0.15) {
        minAo = min(minAo, tap.x);
        maxAo = max(maxAo, tap.x);
      }
      aoAcc += tap.x * w;
      wAcc += w;
    }
  }

  let aoSmooth = clamp(aoAcc / max(wAcc, 1e-5), 0.0, 1.0);
  var aoFinal = aoSmooth;
  var histLen = 1.0;

  if (temporalValid) {
    let fullPx = vec2f(min(aoPx * halfScale, renderLim)) + vec2f(0.5) + vec2f(u.camRight.w, u.camUp.w);
    let curUV = fullPx * u.invRenderSize;
    let ndcX = curUV.x * 2.0 - 1.0;
    let ndcY = 1.0 - curUV.y * 2.0;
    let rayStep = u.camForward.xyz + u.camRight.xyz * (ndcX * u.tanHalf.x) + u.camUp.xyz * (ndcY * u.tanHalf.y);
    let relP = rayStep * zC;
    let prevClip = u.prevViewProj * vec4f(u.camEye.xyz + relP, 1.0);
    if (prevClip.w > 1e-4) {
      let prevNdc = prevClip.xy / prevClip.w;
      let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if (all(prevUV >= vec2f(0.0)) && all(prevUV < vec2f(1.0))) {
        let expectedPrevZ = dot(relP + u.eyeDelta.xyz, u.prevForward.xyz);
        if (expectedPrevZ > 0.0) {
          let prevLimF = u.prevAoSize.xy;
          let prevLimI = vec2i(prevLimF) - vec2i(1);
          let prevHalfScale = select(1.0, 2.0, u.prevAoSize.z > u.prevAoSize.x);
          let prevPos = (prevUV * u.prevAoSize.zw - 0.5) / prevHalfScale;
          let b0 = vec2i(floor(prevPos));
          let frac = clamp(prevPos - vec2f(b0), vec2f(0.0), vec2f(1.0));
          let wArr = array<f32, 4>(
            (1.0 - frac.x) * (1.0 - frac.y),
            frac.x * (1.0 - frac.y),
            (1.0 - frac.x) * frac.y,
            frac.x * frac.y,
          );
          let oArr = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 0), vec2i(0, 1), vec2i(1, 1));
          var hAoSum = 0.0;
          var hLenSum = 0.0;
          var hWSum = 0.0;
          for (var i = 0u; i < 4u; i++) {
            let tc = b0 + oArr[i];
            if (tc.x < 0 || tc.y < 0 || tc.x > prevLimI.x || tc.y > prevLimI.y) { continue; }
            let hTap = textureLoad(inHistAo, tc, 0);
            let hZ = hTap.y;
            if (hZ <= 0.0 || hZ >= min(farZ * 0.999, 65400.0)) { continue; }
            let relDz = abs(expectedPrevZ - hZ) / max(expectedPrevZ, 1.0);
            if (relDz > 0.05) { continue; }
            if (surfTagOn && curTag > 0u) {
              let hTag = decodeGtaoTag(hTap.z);
              if (hTag > 0u && hTag != curTag) { continue; }
            }
            let hw = wArr[i];
            hAoSum += hTap.x * hw;
            hLenSum += hTap.w * hw;
            hWSum += hw;
          }
          if (hWSum > 0.05) {
            let invHW = 1.0 / hWSum;
            let histAo = clamp(hAoSum * invHW, max(0.0, minAo - 0.04), min(1.0, maxAo + 0.04));
            histLen = min(max(hLenSum * invHW, 0.0) + 1.0, 8.0);
            let alpha = max(1.0 / histLen, 0.14);
            aoFinal = mix(histAo, aoSmooth, alpha);
          }
        }
      }
    }
  }

  let aoOut = pow(clamp(aoFinal, 0.0, 1.0), max(u.params0.y, 0.01));
  textureStore(outDenoisedAo, aoPx, vec4f(aoOut, zC, nCxy.x, nCxy.y));
  if (temporalAllocated) {
    textureStore(outHistAo, aoPx, vec4f(aoFinal, zC, f32(curTag) / 255.0, histLen));
  }
}
`
}

const ceilDiv = (n: number, d: number) => Math.max(1, Math.ceil(n / d))

/** Creates a persistent, zero-GC WebGPU compute GTAO pass allocated once at `maxSize`. When `options.halfRes` is true, AO textures allocate at half `maxSize` (saving 75% VRAM, #255). When `options.visInput` is true, reads Pass 1 `vis0`/`vis1` directly without `march-vis-depth` (#1182). */
export async function createGtao(device: GPUDevice, maxSize: readonly [number, number], options?: { halfRes?: boolean; temporal?: boolean; visInput?: boolean; skipPrivateRaw?: boolean }): Promise<GtaoPass> {
  const halfAlloc = options?.halfRes === true
  const temporalAlloc = options?.temporal === true
  const visInput = options?.visInput === true
  const skipPrivateRaw = options?.skipPrivateRaw === true

  const [prefilterModule, prefilter4Module, horizonModule, denoiseModule] = await Promise.all([
    shader(device, visInput ? 'gtao-prefilter-vis' : 'gtao-prefilter', prefilterCode(visInput)),
    shader(device, 'gtao-prefilter4', PREFILTER4_WGSL),
    shader(device, visInput ? 'gtao-horizon-vis' : 'gtao-horizon', horizonCode(visInput)),
    shader(device, visInput ? 'gtao-denoise-vis' : 'gtao-denoise', denoiseCode(visInput)),
  ])

  const prefilterLayout = device.createBindGroupLayout({
    label: visInput ? 'gtao-prefilter-vis-bgl' : 'gtao-prefilter-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: visInput ? 'unfilterable-float' : 'depth' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })

  const prefilter4Layout = device.createBindGroupLayout({
    label: 'gtao-prefilter4-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })

  const horizonLayout = device.createBindGroupLayout({
    label: visInput ? 'gtao-horizon-vis-bgl' : 'gtao-horizon-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: visInput ? 'uint' : 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ...(visInput ? [{ binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' as const } }] : []),
    ],
  })

  const denoiseLayout = device.createBindGroupLayout({
    label: visInput ? 'gtao-denoise-vis-bgl' : 'gtao-denoise-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: visInput ? 'uint' : 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })

  const horizonPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [horizonLayout] })

  const [prefilterPipeline, prefilter4Pipeline, horizonNoNormalPipeline, horizonWithNormalPipeline, denoisePipeline] = await Promise.all([
    createComputePipelineAsync(device, {
      label: visInput ? 'gtao-prefilter-vis-0-3' : 'gtao-prefilter-0-3',
      layout: device.createPipelineLayout({ bindGroupLayouts: [prefilterLayout] }),
      compute: { module: prefilterModule, entryPoint: 'prefilter0to3' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'gtao-prefilter-4',
      layout: device.createPipelineLayout({ bindGroupLayouts: [prefilter4Layout] }),
      compute: { module: prefilter4Module, entryPoint: 'prefilter4' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    visInput
      ? Promise.resolve<GPUComputePipeline | null>(null)
      : createComputePipelineAsync(device, {
          label: 'gtao-horizon-depth-normal',
          layout: horizonPipelineLayout,
          compute: { module: horizonModule, entryPoint: 'gtaoMain', constants: { HAS_NORMAL: 0 } },
        }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: visInput ? 'gtao-horizon-vis' : 'gtao-horizon-tex-normal',
      layout: horizonPipelineLayout,
      compute: visInput ? { module: horizonModule, entryPoint: 'gtaoMain' } : { module: horizonModule, entryPoint: 'gtaoMain', constants: { HAS_NORMAL: 1 } },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: visInput ? 'gtao-denoise-vis' : 'gtao-denoise',
      layout: device.createPipelineLayout({ bindGroupLayouts: [denoiseLayout] }),
      compute: { module: denoiseModule, entryPoint: 'denoiseMain' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
  ])

  const uniformBuffer = device.createBuffer({
    label: 'gtao-uniforms',
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uniformBacking = new ArrayBuffer(UNIFORM_BYTES)
  const uf = new Float32Array(uniformBacking)
  const uu = new Uint32Array(uniformBacking)

  // 1x1 dummy normal bound when caller omits `normal`, keeping the explicit pipeline layout valid.
  const dummyNormal = device.createTexture({
    label: 'gtao-dummy-normal',
    size: [1, 1, 1],
    format: visInput ? 'rgba32uint' : 'rgba8snorm',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  const dummyNormalView = dummyNormal.createView()

  let maxW = 0
  let maxH = 0
  let reportedMax: [number, number] = [0, 0]
  let targetsLive = false
  let depthPyramid!: GPUTexture
  let depthPyrAllView!: GPUTextureView
  let depthMipViews: GPUTextureView[] = []
  let rawTexture!: GPUTexture
  let rawView!: GPUTextureView
  let denoisedTexture!: GPUTexture
  let denoisedView!: GPUTextureView
  let histTextures!: [GPUTexture, GPUTexture]
  let histViews!: [GPUTextureView, GPUTextureView]
  let prefilter4BindGroup!: GPUBindGroup
  let prefilterCache = new WeakMap<GPUTextureView, GPUBindGroup>()
  let horizonCache = new WeakMap<GPUTextureView, { vis1: GPUTextureView | undefined; raw: GPUTextureView; bg: GPUBindGroup }>()
  let denoiseCache = new WeakMap<GPUTextureView, { raw: GPUTextureView; pair: [GPUBindGroup, GPUBindGroup] }>()

  let lastRenderW = 0
  let lastRenderH = 0
  let lastAoW = 0
  let lastAoH = 0
  let prevAoW = 0
  let prevAoH = 0
  let prevRenderW = 0
  let prevRenderH = 0
  let histIdx: 0 | 1 = 0
  let hasHist = false
  let lastHalfRes = false
  let dispatches = 0
  let reallocs = 0
  let destroyed = false

  function freeTargets(): void {
    if (!targetsLive) return
    targetsLive = false
    maxW = 0
    maxH = 0
    reportedMax = [0, 0]
    hasHist = false
    prevAoW = 0
    prevAoH = 0
    prevRenderW = 0
    prevRenderH = 0
    depthPyramid.destroy()
    rawTexture.destroy()
    denoisedTexture.destroy()
    histTextures[0].destroy()
    histTextures[1].destroy()
    depthMipViews = []
    prefilterCache = new WeakMap()
    horizonCache = new WeakMap()
    denoiseCache = new WeakMap()
  }

  function allocateTargets(nextSize: readonly [number, number]): void {
    freeTargets()
    maxW = Math.max(16, Math.floor(nextSize[0]))
    maxH = Math.max(16, Math.floor(nextSize[1]))
    const aoMaxW = halfAlloc ? Math.max(8, (maxW + 1) >> 1) : maxW
    const aoMaxH = halfAlloc ? Math.max(8, (maxH + 1) >> 1) : maxH
    reportedMax = [Math.max(1, Math.floor(nextSize[0])), Math.max(1, Math.floor(nextSize[1]))]

    depthPyramid = device.createTexture({
      label: 'gtao-depth-pyramid',
      size: [maxW, maxH, 1],
      mipLevelCount: MIP_COUNT,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    depthPyrAllView = depthPyramid.createView({ baseMipLevel: 0, mipLevelCount: MIP_COUNT })
    depthMipViews = []
    for (let m = 0; m < MIP_COUNT; m++) {
      depthMipViews.push(depthPyramid.createView({ baseMipLevel: m, mipLevelCount: 1 }))
    }

    rawTexture = device.createTexture({
      label: 'gtao-raw-ao',
      size: skipPrivateRaw ? [1, 1, 1] : [aoMaxW, aoMaxH, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    rawView = rawTexture.createView()

    denoisedTexture = device.createTexture({
      label: 'gtao-denoised-ao',
      size: [aoMaxW, aoMaxH, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    denoisedView = denoisedTexture.createView()

    // Temporal history ping-pong (1x1 placeholders when temporal is off -> zero extra phone VRAM).
    const histW = temporalAlloc ? aoMaxW : 1
    const histH = temporalAlloc ? aoMaxH : 1
    histTextures = [
      device.createTexture({
        label: 'gtao-hist-0',
        size: [histW, histH, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      }),
      device.createTexture({
        label: 'gtao-hist-1',
        size: [histW, histH, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      }),
    ]
    histViews = [histTextures[0].createView(), histTextures[1].createView()]

    prefilter4BindGroup = device.createBindGroup({
      label: 'gtao-prefilter4-bg',
      layout: prefilter4Layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: depthMipViews[3] },
        { binding: 2, resource: depthMipViews[4] },
      ],
    })

    prefilterCache = new WeakMap()
    horizonCache = new WeakMap()
    denoiseCache = new WeakMap()
    lastRenderW = reportedMax[0]
    lastRenderH = reportedMax[1]
    lastAoW = reportedMax[0]
    lastAoH = reportedMax[1]
    targetsLive = true
  }

  allocateTargets(maxSize)

  function getPrefilterBindGroup(depthView: GPUTextureView): GPUBindGroup {
    let bg = prefilterCache.get(depthView)
    if (!bg) {
      bg = device.createBindGroup({
        label: 'gtao-prefilter-bg',
        layout: prefilterLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: depthView },
          { binding: 2, resource: depthMipViews[0] },
          { binding: 3, resource: depthMipViews[1] },
          { binding: 4, resource: depthMipViews[2] },
          { binding: 5, resource: depthMipViews[3] },
        ],
      })
      prefilterCache.set(depthView, bg)
    }
    return bg
  }

  function getHorizonBindGroup(normalView: GPUTextureView, vis1: GPUTextureView | undefined, activeRaw: GPUTextureView): GPUBindGroup {
    const cached = horizonCache.get(normalView)
    if (cached && cached.vis1 === vis1 && cached.raw === activeRaw) return cached.bg
    const bg = device.createBindGroup({
      label: 'gtao-horizon-bg',
      layout: horizonLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: depthPyrAllView },
        { binding: 2, resource: normalView },
        { binding: 3, resource: activeRaw },
        ...(vis1 ? [{ binding: 4, resource: vis1 }] : []),
      ],
    })
    horizonCache.set(normalView, { vis1, raw: activeRaw, bg })
    return bg
  }

  function getDenoiseBindGroup(normalView: GPUTextureView, readHistIdx: 0 | 1, activeRaw: GPUTextureView): GPUBindGroup {
    const cached = denoiseCache.get(normalView)
    if (cached && cached.raw === activeRaw) return cached.pair[readHistIdx]
    const make = (r: 0 | 1) => {
      const w: 0 | 1 = r === 0 ? 1 : 0
      return device.createBindGroup({
        label: `gtao-denoise-bg-${r}`,
        layout: denoiseLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: activeRaw },
          { binding: 2, resource: normalView },
          { binding: 3, resource: histViews[r] },
          { binding: 4, resource: denoisedView },
          { binding: 5, resource: histViews[w] },
        ],
      })
    }
    const pair: [GPUBindGroup, GPUBindGroup] = [make(0), make(1)]
    denoiseCache.set(normalView, { raw: activeRaw, pair })
    return pair[readHistIdx]
  }

  return {
    get ready() { return !destroyed && targetsLive },
    get texture() { return denoisedTexture },
    get view() { return denoisedView },
    get rawTexture() { return rawTexture },
    get depthPyramid() { return depthPyramid },

    dispatch(encoder: GPUCommandEncoder, options: GtaoDispatchOptions): GPUTextureView {
      if (destroyed) throw new Error('gtao: dispatch called after destroy()')
      if (!targetsLive) throw new Error('gtao: dispatch called while targets are released; call resize() first')
      const allocW = Math.max(1, Math.min(maxW, Math.floor(options.allocSize[0])))
      const allocH = Math.max(1, Math.min(maxH, Math.floor(options.allocSize[1])))
      const renderW = Math.max(1, Math.min(allocW, Math.floor(options.renderSize[0])))
      const renderH = Math.max(1, Math.min(allocH, Math.floor(options.renderSize[1])))
      const halfRes = halfAlloc || options.halfRes === true
      const aoW = halfRes ? Math.max(1, (renderW + 1) >> 1) : renderW
      const aoH = halfRes ? Math.max(1, (renderH + 1) >> 1) : renderH

      const { projParams } = options
      const nearZ = Math.max(1e-4, projParams.near ?? NEAR)
      const farZ = Math.max(nearZ + 1e-3, projParams.far ?? FAR)
      const tanHalfY = Math.max(1e-4, projParams.tanHalfFovY)
      const aspect = projParams.aspect ?? renderW / renderH
      const tanHalfX = tanHalfY * aspect

      const radius = options.radius ?? 12.0
      const power = options.power ?? 1.0
      const falloffRange = options.falloffRange ?? 0.5
      const maxScreenRadius = options.maxScreenRadius ?? 128.0
      const frameIndex = (options.frameIndex ?? 0) >>> 0
      const slices = Math.max(1, Math.min(8, Math.floor(options.slices ?? 2)))
      const steps = Math.max(1, Math.min(8, Math.floor(options.steps ?? 3)))
      const normalFlags = (options.normalSpace === 'world' ? 1 : 0) | (options.normalEncoding === 'unorm' ? 2 : 0)
      const mip4W = Math.max(1, (renderW + 15) >> 4)
      const mip4H = Math.max(1, (renderH + 15) >> 4)

      const right = projParams.right ?? [1, 0, 0]
      const up = projParams.up ?? [0, 1, 0]
      const forward = projParams.forward ?? [0, 0, -1]
      const temporalValid = temporalAlloc && hasHist && !options.reset && Boolean(options.prevViewProj)

      // Pack uniforms into the pre-allocated staging buffer (zero GC).
      uf[0] = renderW; uf[1] = renderH
      uf[2] = allocW; uf[3] = allocH
      uf[4] = aoW; uf[5] = aoH
      uf[6] = 1 / renderW; uf[7] = 1 / renderH
      uf[8] = tanHalfX; uf[9] = tanHalfY
      uf[10] = nearZ; uf[11] = farZ
      uf[12] = radius; uf[13] = power; uf[14] = falloffRange; uf[15] = maxScreenRadius
      uu[16] = frameIndex; uu[17] = halfRes ? 1 : 0; uu[18] = normalFlags; uu[19] = slices
      uu[20] = steps; uu[21] = MIP_COUNT - 1; uu[22] = mip4W; uu[23] = mip4H
      const jit = options.jitter
      uf[24] = right[0]; uf[25] = right[1]; uf[26] = right[2]; uf[27] = jit ? jit[0] : 0
      uf[28] = up[0]; uf[29] = up[1]; uf[30] = up[2]; uf[31] = jit ? jit[1] : 0
      uf[32] = forward[0]; uf[33] = forward[1]; uf[34] = forward[2]; uf[35] = 0

      const pvp = options.prevViewProj
      if (temporalValid && pvp && pvp.length >= 16) {
        for (let i = 0; i < 16; i++) uf[36 + i] = pvp[i]
      } else {
        uf.fill(0, 36, 52)
      }
      const eyeL = options.eyeLocal
      uf[52] = eyeL ? eyeL[0] : 0
      uf[53] = eyeL ? eyeL[1] : 0
      uf[54] = eyeL ? eyeL[2] : 0
      uf[55] = temporalValid ? 1 : 0
      const eyeD = options.eyeDelta
      uf[56] = eyeD ? eyeD[0] : 0
      uf[57] = eyeD ? eyeD[1] : 0
      uf[58] = eyeD ? eyeD[2] : 0
      uf[59] = options.surfTagInNormalAlpha && (visInput ? Boolean(options.vis0) : Boolean(options.normal)) ? 1 : 0
      const pFwd = options.prevForward ?? forward
      uf[60] = pFwd[0]; uf[61] = pFwd[1]; uf[62] = pFwd[2]; uf[63] = temporalAlloc ? 1 : 0
      uf[64] = prevAoW; uf[65] = prevAoH
      uf[66] = prevRenderW
      uf[67] = prevRenderH

      device.queue.writeBuffer(uniformBuffer, 0, uu)

      const ts = options.timestampWrites
      const depthSource = visInput ? options.vis1 : options.depth
      if (!depthSource) throw new Error(visInput ? 'gtao: visInput requires options.vis1' : 'gtao: options.depth is required')
      const normalSource = visInput ? options.vis0 : options.normal
      if (visInput && !normalSource) throw new Error('gtao: visInput requires options.vis0')

      // Pass 1A: Linearize raw depth (or Pass 1 vis1.x directly) to mip 0 and downsample mips 1..3 in shared memory.
      {
        const p = encoder.beginComputePass({ label: 'gtao-prefilter-0-3', timestampWrites: ts?.prefilter0 })
        p.setPipeline(prefilterPipeline)
        p.setBindGroup(0, getPrefilterBindGroup(depthSource))
        p.dispatchWorkgroups(ceilDiv(renderW, 16), ceilDiv(renderH, 16))
        p.end()
      }

      // Pass 1B: Downsample mip 3 -> mip 4.
      {
        const p = encoder.beginComputePass({ label: 'gtao-prefilter-4', timestampWrites: ts?.prefilter4 })
        p.setPipeline(prefilter4Pipeline)
        p.setBindGroup(0, prefilter4BindGroup)
        p.dispatchWorkgroups(ceilDiv(mip4W, 8), ceilDiv(mip4H, 8))
        p.end()
      }

      const activeRaw = options.rawView ?? rawView

      // Pass 2: Horizon-based GTAO compute.
      {
        const p = encoder.beginComputePass({ label: 'gtao-horizon', timestampWrites: ts?.gtao })
        p.setPipeline(visInput || normalSource ? horizonWithNormalPipeline : horizonNoNormalPipeline!)
        p.setBindGroup(0, getHorizonBindGroup(normalSource ?? dummyNormalView, visInput ? depthSource : undefined, activeRaw))
        p.dispatchWorkgroups(ceilDiv(aoW, 8), ceilDiv(aoH, 8))
        p.end()
      }

      // Pass 3: Edge-preserving 3x3 depth + normal + plane-ID bilateral spatial/temporal denoiser.
      const readHistIdx = histIdx
      {
        const p = encoder.beginComputePass({ label: 'gtao-denoise', timestampWrites: ts?.denoise })
        p.setPipeline(denoisePipeline)
        p.setBindGroup(0, getDenoiseBindGroup(normalSource ?? dummyNormalView, readHistIdx, activeRaw))
        p.dispatchWorkgroups(ceilDiv(aoW, 8), ceilDiv(aoH, 8))
        p.end()
      }

      if (temporalAlloc) {
        histIdx = readHistIdx === 0 ? 1 : 0
        hasHist = true
        prevAoW = aoW
        prevAoH = aoH
        prevRenderW = renderW
        prevRenderH = renderH
      }
      lastRenderW = renderW
      lastRenderH = renderH
      lastAoW = aoW
      lastAoH = aoH
      lastHalfRes = halfRes
      dispatches++
      return denoisedView
    },

    releaseTargets(): void {
      if (destroyed) return
      freeTargets()
    },

    resize(nextSize: readonly [number, number]): void {
      if (destroyed) throw new Error('gtao: resize called after destroy()')
      allocateTargets(nextSize)
      reallocs++
    },

    stats(): GtaoStats {
      return {
        maxSize: reportedMax,
        renderSize: [lastRenderW, lastRenderH],
        aoSize: [lastAoW, lastAoH],
        halfRes: lastHalfRes,
        temporal: temporalAlloc,
        reallocs,
        dispatches,
        mips: MIP_COUNT,
      }
    },

    destroy(): void {
      if (destroyed) return
      destroyed = true
      freeTargets()
      uniformBuffer.destroy()
      dummyNormal.destroy()
    },
  }
}

/** How many bodies the contact pass can leave to their own light, nearest first. */
export const CONTACT_BODIES = 4
const CONTACT_BODIES_AT = 32, CONTACT_UNIFORM_FLOATS = CONTACT_BODIES_AT + CONTACT_BODIES * SELF_LIT_FLOATS

/**
 * Screen-space micro contact shadows over unified reversed-Z `depth32float` scene depth (#1557).
 * Short 6-step raymarch toward the sun in view space so curbs, tires, character shoes, debris,
 * and props receive crisp contact darkening where shadow maps peter-pan.
 * Gated on direct sun visibility via the shared `Globals` + `sunMap` cascade (#2648) so indoor
 * rooms under a roof and pixels already inside cast building shadows stay untouched (`factor = 1.0`).
 * Multiplicative hardware blend (`dst * src`) leaves open sunlit and shadowed surfaces bit-for-bit untouched (`1.0`).
 */
export const CONTACT_SHADOW_WGSL = /* wgsl */ `
${GLOBALS}
${SUN_PROUD}

struct ContactU {
  // xy: active renderSize, zw: invRenderSize
  size: vec4f,
  // xy: tanHalf (X, Y), z: nearZ, w: farZ
  proj: vec4f,
  // xyz: camRight, w: jitterX (px)
  camRight: vec4f,
  // xyz: camUp, w: jitterY (px)
  camUp: vec4f,
  // xyz: camForward, w: useVisFilter (1 = only darken overlay-involved contacts; 0 = all scene geometry)
  camForward: vec4f,
  // xyz: unit sun direction in view space (+X right, +Y up, -Z forward), w: strength (0..1)
  sunView: vec4f,
  // x: rayLenCells, y: thicknessCells, z: maxDepthCells, w: shadowFloor (e.g. 0.45)
  params: vec4f,
  // xyz: the world's up in view space, w: how many bodies
  up: vec4f,
  // Bodies that answer for their own sun (#2498), in view space.
  bodies: array<LitBody, ${CONTACT_BODIES}>,
}

struct LitBody {
  // xyz: where it stands
  stands: vec4f,
  // Rods with round ends: one end and how thick it is, then the other end.
  rods: array<vec4f, ${SELF_LIT_LIMBS * 2}>,
}

@group(0) @binding(0) var<uniform> cu: ContactU;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(2) var vis1Tex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;

struct VsOut { @builtin(position) pos: vec4f }

@vertex fn vs_contact(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4f(p * 2.0 - 1.0, 0.5, 1.0));
}

fn csLinearDepth(coord: vec2i, maxPx: vec2i) -> f32 {
  let c = clamp(coord, vec2i(0), maxPx);
  let d = textureLoad(sceneDepth, c, 0);
  if (d <= 0.0) { return cu.proj.w; }
  return min(cu.proj.z / d, cu.proj.w);
}

fn csVisLinearDepth(coord: vec2i, maxPx: vec2i) -> f32 {
  let c = clamp(coord, vec2i(0), maxPx);
  let t = textureLoad(vis1Tex, c, 0).x;
  if (t <= 0.0) { return cu.proj.w; }
  let uv = (vec2f(c) + vec2f(0.5) + vec2f(cu.camRight.w, cu.camUp.w)) * cu.size.zw;
  let ndc = uv * 2.0 - 1.0;
  let rd = normalize(
    cu.camForward.xyz
    + cu.camRight.xyz * (ndc.x * cu.proj.x)
    - cu.camUp.xyz * (ndc.y * cu.proj.y)
  );
  return min(t * dot(rd, cu.camForward.xyz), cu.proj.w);
}

fn csViewPos(px: vec2f, linearZ: f32, ndcScale: vec2f, ndcBias: vec2f) -> vec3f {
  return vec3f((px * ndcScale + ndcBias) * linearZ, -linearZ);
}

/**
 * How much of a pixel is a body lit by its own surfaces: this pass sees only that body's flat triangles, each turned from
 * the sun or not. Whatever stands beside the body, a wall or a neighbour, is outside its rods and keeps its contacts.
 */
fn csOwnLight(p: vec3f) -> f32 {
  var own = 0.0;
  for (var i = 0; i < i32(cu.up.w); i++) {
    let d = p - cu.bodies[i].stands.xyz;
    // The soles keep their contact with the ground.
    let clear = smoothstep(0.8, 2.2, dot(d, cu.up.xyz));
    if (clear <= own || dot(d, d) > 900.0) { continue; }
    var off = 1e3;
    for (var k = 0; k < ${SELF_LIT_LIMBS * 2}; k += 2) {
      let a = cu.bodies[i].rods[k];
      let ab = cu.bodies[i].rods[k + 1].xyz - a.xyz;
      let ap = p - a.xyz;
      off = min(off, length(ap - ab * clamp(dot(ap, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0)) - a.w);
    }
    own = max(own, clear * (1.0 - smoothstep(0.1, 0.5, off)));
  }
  return own;
}

/**
 * Runtime-dimensioned direct sun visibility lookup against the march's sunMap cascade (#2648).
 * Matches wgsl-lib.ts sunlitText(false) without baking module-load SUN_SIDE, so 512 and 1024
 * sun maps always wrap correctly and standalone callers without bound sun maps default to 1.0.
 */
fn csSunVisibility(p: vec3f, n: vec3f) -> f32 {
  var vis = 1.0;
  let sunSide = i32(textureDimensions(sunMap).x);
  if (g.levels > 0u && g.sunMaps != 0u && sunSide >= 128) {
    let wrap = vec2i(sunSide - 1);
    let tilesSide = u32(sunSide >> 6);
    let aroundLimit = f32(((sunSide >> 6) >> 1) - 1) * 64.0 - 2.0;
    let levels = min(min(g.levels, ${MAX_LEVELS}u), textureNumLayers(sunMap));
    let baseScale = max(g.level[0].scale, 1e-4);
    let pU = dot(p, g.sunU);
    let pV = dot(p, g.sunV);
    let pS = dot(p, g.sun) + g.sunFar;
    let nU = dot(n, g.sunU);
    let nV = dot(n, g.sunV);
    let nS = dot(n, g.sun);
    let eU = dot(g.eye, g.sunU);
    let eV = dot(g.eye, g.sunV);
    for (var L = 0u; L < levels; L++) {
      let scale = g.level[L].scale;
      if (scale <= 0.0) { continue; }
      let proud = sunProud(n, scale / baseScale);
      let off = select(0.6, 0.0, proud > 0.0);
      let uv = vec2f(pU * scale + off * nU, pV * scale + off * nV);
      let eye = vec2f(eU * scale, eV * scale);
      if (any(abs(uv - eye) > vec2f(aroundLimit))) { continue; }
      let sl = g.sunLevel[L];
      let at = (vec2i(floor(uv + sl.base)) + sunSide) & wrap;
      let tile = u32(at.x >> 6) + tilesSide * u32(at.y >> 6);
      let word = select(sl.drawn0, sl.drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
      if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
      let d = pS + select(0.6 * nS + 0.35, proud / max(nS, 0.05), proud > 0.0) / scale;
      let slope = select(vec2f(0.0), vec2f(nU, nV) / (-max(nS, 0.05) * scale), proud > 0.0 || n.y > 0.5);
      let between = uv + sl.base - 0.5;
      let low = vec2i(floor(between)) + sunSide;
      let f = fract(between);
      let d00 = d - dot(slope, f);
      let d10 = d00 + slope.x;
      let d01 = d00 + slope.y;
      let d11 = d10 + slope.y;
      let s00 = step(textureLoad(sunMap, low & wrap, L, 0).r, d00);
      let s10 = step(textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r, d10);
      let s01 = step(textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r, d01);
      let s11 = step(textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r, d11);
      vis = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
      break;
    }
  }
  return vis;
}

@fragment fn fs_contact_shadow(in: VsOut) -> @location(0) vec4f {
  var factor = 1.0;
  let px = vec2i(floor(in.pos.xy));
  let lim = vec2i(cu.size.xy);
  let maxPx = max(lim - vec2i(1), vec2i(0));
  let cPx = clamp(px, vec2i(0), maxPx);
  let zC = csLinearDepth(cPx, maxPx);
  let ndcScale = vec2f(2.0 * cu.size.z * cu.proj.x, -2.0 * cu.size.w * cu.proj.y);
  let ndcBias = vec2f(-cu.proj.x, cu.proj.y);
  let pC = csViewPos(vec2f(cPx) + vec2f(0.5), zC, ndcScale, ndcBias);
  // Hardware screen-space derivatives in uniform control flow replace 4 depth texture fetches per pixel (~0.15 ms faster on iGPU).
  let dX = dpdx(pC);
  let dY = dpdy(pC);
  let strength = clamp(cu.sunView.w, 0.0, 1.0);
  let maxD = cu.params.z;
  if (strength > 0.001 && px.x >= 0 && px.y >= 0 && px.x < lim.x && px.y < lim.y && zC > cu.proj.z && zC < maxD) {
    let pxSize = max(zC * cu.proj.y * 2.0 * cu.size.w, 0.02);
    // Reject 2x2 derivative quads straddling depth silhouettes (box/post/person over far road) to prevent 1-px dark fringes.
    let edgeJump = max(abs(dX.z), abs(dY.z));
    if (edgeJump < max(zC * 0.045, pxSize * 6.0)) {
      let viewVec = normalize(-pC);
      var nV = cross(dY, dX);
      let lenSq = dot(nV, nV);
      nV = select(viewVec, nV * inverseSqrt(max(lenSq, 1e-16)), lenSq > 1e-16);
      if (dot(nV, viewVec) < 0.0) { nV = -nV; }
      let sunV = cu.sunView.xyz;
      let ndl = dot(nV, sunV);
      if (ndl > 0.08) {
        let pJit = csViewPos(vec2f(cPx) + vec2f(0.5) + vec2f(cu.camRight.w, cu.camUp.w), zC, ndcScale, ndcBias);
        let pOffsetW = cu.camRight.xyz * pJit.x + cu.camUp.xyz * pJit.y - cu.camForward.xyz * pJit.z;
        let nW = normalize(cu.camRight.xyz * nV.x + cu.camUp.xyz * nV.y - cu.camForward.xyz * nV.z);
        let sunVis = csSunVisibility(g.eye + pOffsetW, nW);
        if (sunVis > 0.001) {
          let useVisFilter = cu.camForward.w > 0.5;
          let visZC = select(0.0, csVisLinearDepth(px, maxPx), useVisFilter);
          let selfIsOverlay = !useVisFilter || (visZC >= cu.proj.w * 0.99) || (zC < visZC - 0.18);

          let rayLen = clamp(cu.params.x + zC * 0.007, cu.params.x, cu.params.x * 1.9);
          let thickness = clamp(cu.params.y + zC * 0.004, cu.params.y, cu.params.y * 1.9);
          // Slope- and pixel-footprint-aware bias prevents false comb/stipple self-occlusion on diagonal curb faces & slopes.
          let minBias = max(0.11, max(zC * 0.0024, pxSize * 1.15)) / max(ndl, 0.30);
          let pOrigin = pC + nV * max(0.09, pxSize * 0.95);
          let ign = fract(52.9829189 * fract(dot(vec2f(px), vec2f(0.06711056, 0.00583715))));
          let invTan = vec2f(1.0 / max(cu.proj.x, 1e-4), 1.0 / max(cu.proj.y, 1e-4));

          var occ = 0.0;
          for (var k = 0; k < 6; k++) {
            let s = (f32(k) + 0.35 + 0.55 * ign) * (1.0 / 6.0);
            let q = pOrigin + sunV * (rayLen * s);
            let qz = -q.z;
            if (qz <= cu.proj.z) { break; }
            let ndc = (q.xy / qz) * invTan;
            let suv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
            if (suv.x < 0.0 || suv.x >= 1.0 || suv.y < 0.0 || suv.y >= 1.0) { break; }
            let spx = clamp(vec2i(floor(suv * cu.size.xy)), vec2i(0), maxPx);
            if (all(spx == px)) { continue; }
            let zS = csLinearDepth(spx, maxPx);
            let delta = qz - zS;
            if (delta > minBias && delta < thickness) {
              var accept = true;
              if (!selfIsOverlay) {
                let visZS = csVisLinearDepth(spx, maxPx);
                accept = (visZS >= cu.proj.w * 0.99) || (zS < visZS - 0.18);
              }
              if (accept) {
                let hitW = smoothstep(minBias, minBias * 2.2, delta)
                  * (1.0 - smoothstep(thickness * 0.55, thickness, delta))
                  * (1.0 - smoothstep(0.72, 1.0, s));
                occ = max(occ, hitW);
              }
            }
          }
          let distFade = 1.0 - smoothstep(maxD * 0.68, maxD, zC);
          let uvC = (vec2f(px) + vec2f(0.5)) * cu.size.zw;
          let edgeD = min(min(uvC.x, 1.0 - uvC.x), min(uvC.y, 1.0 - uvC.y));
          let edgeFade = smoothstep(0.0, 0.04, edgeD);
          let facingFade = smoothstep(0.08, 0.24, ndl);
          if (occ > 0.0) { occ *= 1.0 - csOwnLight(pC); }
          factor = mix(1.0, clamp(cu.params.w, 0.0, 1.0), occ * strength * sunVis * distFade * edgeFade * facingFade);
        }
      }
    }
  }
  return vec4f(factor, factor, factor, 1.0);
}
`

export interface ContactShadowPrepare {
  readonly depth: GPUTextureView
  /** Optional Pass-1 `vis1` texture view; when set, skips pure world-on-world hits already shadowed in `march-shade.ts`. */
  readonly vis1?: GPUTextureView | null
  /** Optional march `Globals` uniform buffer paired with `sunMap` to gate contact shadows on direct sunlight (#2648). */
  readonly globals?: GPUBuffer | null
  /** Optional march `sunMap` (`texture_2d_array<f32>`) paired with `globals` to suppress contact shadows indoors and in cast shadow (#2648). */
  readonly sunMap?: GPUTextureView | null
  readonly renderSize: readonly [number, number]
  readonly projParams: GtaoProjParams
  /** Unit sun direction in world space (toward sun). */
  readonly sunDir: readonly [number, number, number]
  /** Contact shadow intensity in `[0, 1]`. */
  readonly strength?: number
  /** Sub-pixel Halton jitter in pixels. */
  readonly jitter?: readonly [number, number]
  /** World-space ray length in cells (default 3.4 = 34 cm). */
  readonly rayLength?: number
  /** Depth thickness threshold in cells (default 1.7 = 17 cm). */
  readonly thickness?: number
  /** Maximum depth distance in cells (default 420 = 42 m). */
  readonly maxDepth?: number
  /** Minimum multiplicative brightness at full contact occlusion (default 0.48). */
  readonly shadowFloor?: number
  /** Bodies this pass leaves alone above the ankle: what `CharacterRenderer.selfLit` wrote, and how many. */
  readonly bodies?: Float32Array
  readonly bodyCount?: number
}

export interface ContactShadowPass {
  readonly ready: boolean
  warm(): Promise<void>
  prepare(opts: ContactShadowPrepare): boolean
  record(pass: GPURenderPassEncoder): void
  destroy(): void
}

/**
 * Creates an async-compiled screen-space micro contact shadow pass over unified reversed-Z scene depth (#1557).
 * Uses multiplicative blending on the scene HDR target with zero steady-state allocations or bind-group churn.
 */
export function createContactShadowPass(device: GPUDevice, format: GPUTextureFormat): ContactShadowPass {
  const bgl = device.createBindGroupLayout({
    label: 'contact-shadow-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: CONTACT_UNIFORM_FLOATS * 4 } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: GLOBALS_BYTES } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    ],
  })
  const pl = device.createPipelineLayout({ label: 'contact-shadow-pl', bindGroupLayouts: [bgl] })
  const ubo = device.createBuffer({
    label: 'contact-shadow-u',
    size: CONTACT_UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uScratch = new Float32Array(CONTACT_UNIFORM_FLOATS)
  const dummyVisTex = device.createTexture({
    label: 'contact-shadow-dummy-vis',
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummyVisTex }, new Float32Array([-1, -1, 0, 1]), { bytesPerRow: 16 }, [1, 1])
  const dummyVisView = dummyVisTex.createView()
  const dummyGlobals = device.createBuffer({
    label: 'contact-shadow-dummy-globals',
    size: GLOBALS_BYTES,
    usage: GPUBufferUsage.UNIFORM,
  })
  const dummySunTex = device.createTexture({
    label: 'contact-shadow-dummy-sun',
    size: [1, 1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummySunTex }, new Float32Array([-1e30]), { bytesPerRow: 4 }, [1, 1, 1])
  const dummySunView = dummySunTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 1 })

  let pipe: GPURenderPipeline | null = null
  let warmPromise: Promise<void> | null = null
  let dead = false
  let activeBg: GPUBindGroup | null = null
  const bgCache = new WeakMap<
    GPUTextureView,
    WeakMap<GPUTextureView, WeakMap<GPUBuffer, WeakMap<GPUTextureView, GPUBindGroup>>>
  >()

  const warm = (): Promise<void> => {
    if (pipe) return Promise.resolve()
    if (warmPromise) return warmPromise
    warmPromise = shader(device, 'contact-shadow', CONTACT_SHADOW_WGSL).then((module) =>
      createRenderPipelineAsync(device, {
        label: 'contact-shadow-pipe',
        layout: pl,
        vertex: { module, entryPoint: 'vs_contact' },
        fragment: {
          module,
          entryPoint: 'fs_contact_shadow',
          targets: [{
            format,
            blend: {
              color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
      }, { warmPhase: 'first5m', minTier: 'med' }),
    ).then((p) => {
      if (!dead) pipe = p
    })
    return warmPromise
  }
  void warm().catch(() => {})

  return {
    get ready() { return !dead && pipe !== null },
    warm,
    prepare(opts) {
      if (dead || !pipe) return false
      const strength = Math.max(0, Math.min(1, opts.strength ?? 1))
      if (strength <= 0.001) return false
      const rw = Math.max(1, Math.floor(opts.renderSize[0]))
      const rh = Math.max(1, Math.floor(opts.renderSize[1]))
      const { projParams, sunDir } = opts
      const nearZ = Math.max(1e-4, projParams.near ?? NEAR)
      const farZ = Math.max(nearZ + 1e-3, projParams.far ?? FAR)
      const tanHalfY = Math.max(1e-4, projParams.tanHalfFovY)
      const aspect = projParams.aspect ?? rw / rh
      const tanHalfX = tanHalfY * aspect
      const right = projParams.right ?? [1, 0, 0]
      const up = projParams.up ?? [0, 1, 0]
      const forward = projParams.forward ?? [0, 0, -1]
      const jit = opts.jitter
      const svx = sunDir[0] * right[0] + sunDir[1] * right[1] + sunDir[2] * right[2]
      const svy = sunDir[0] * up[0] + sunDir[1] * up[1] + sunDir[2] * up[2]
      const svz = -(sunDir[0] * forward[0] + sunDir[1] * forward[1] + sunDir[2] * forward[2])
      const sLen = Math.hypot(svx, svy, svz) || 1
      const hasVis = Boolean(opts.vis1)

      uScratch[0] = rw; uScratch[1] = rh; uScratch[2] = 1 / rw; uScratch[3] = 1 / rh
      uScratch[4] = tanHalfX; uScratch[5] = tanHalfY; uScratch[6] = nearZ; uScratch[7] = farZ
      uScratch[8] = right[0]; uScratch[9] = right[1]; uScratch[10] = right[2]; uScratch[11] = jit ? jit[0] : 0
      uScratch[12] = up[0]; uScratch[13] = up[1]; uScratch[14] = up[2]; uScratch[15] = jit ? jit[1] : 0
      uScratch[16] = forward[0]; uScratch[17] = forward[1]; uScratch[18] = forward[2]; uScratch[19] = hasVis ? 1 : 0
      uScratch[20] = svx / sLen; uScratch[21] = svy / sLen; uScratch[22] = svz / sLen; uScratch[23] = strength
      uScratch[24] = opts.rayLength ?? 3.4
      uScratch[25] = opts.thickness ?? 1.7
      uScratch[26] = opts.maxDepth ?? 420.0
      uScratch[27] = opts.shadowFloor ?? 0.58
      const bodies = opts.bodies
      const count = bodies ? Math.min(CONTACT_BODIES, opts.bodyCount ?? 0) : 0
      for (let o = 0; o < count * SELF_LIT_FLOATS; o += 4) {
        const to = CONTACT_BODIES_AT + o, x = bodies![o], y = bodies![o + 1], z = bodies![o + 2]
        uScratch[to] = x * right[0] + y * right[1] + z * right[2]
        uScratch[to + 1] = x * up[0] + y * up[1] + z * up[2]
        uScratch[to + 2] = -(x * forward[0] + y * forward[1] + z * forward[2])
        uScratch[to + 3] = bodies![o + 3]
      }
      uScratch[28] = right[1]; uScratch[29] = up[1]; uScratch[30] = -forward[1]; uScratch[31] = count
      device.queue.writeBuffer(ubo, 0, uScratch, 0, CONTACT_BODIES_AT + count * SELF_LIT_FLOATS)

      const visView = opts.vis1 ?? dummyVisView
      const hasSun = Boolean(opts.globals && opts.sunMap)
      const globalsBuf = hasSun ? opts.globals! : dummyGlobals
      const sunMapView = hasSun ? opts.sunMap! : dummySunView
      let byVis = bgCache.get(opts.depth)
      if (!byVis) { byVis = new WeakMap(); bgCache.set(opts.depth, byVis) }
      let byGlobals = byVis.get(visView)
      if (!byGlobals) { byGlobals = new WeakMap(); byVis.set(visView, byGlobals) }
      let bySun = byGlobals.get(globalsBuf)
      if (!bySun) { bySun = new WeakMap(); byGlobals.set(globalsBuf, bySun) }
      let bg = bySun.get(sunMapView)
      if (!bg) {
        bg = device.createBindGroup({
          label: 'contact-shadow-bg',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: opts.depth },
            { binding: 2, resource: visView },
            { binding: 3, resource: { buffer: globalsBuf } },
            { binding: 4, resource: sunMapView },
          ],
        })
        bySun.set(sunMapView, bg)
      }
      activeBg = bg
      return true
    },
    record(pass) {
      if (dead || !pipe || !activeBg) return
      pass.setPipeline(pipe)
      pass.setBindGroup(0, activeBg)
      pass.draw(3)
    },
    destroy() {
      if (dead) return
      dead = true
      activeBg = null
      ubo.destroy()
      dummyVisTex.destroy()
      dummyGlobals.destroy()
      dummySunTex.destroy()
    },
  }
}

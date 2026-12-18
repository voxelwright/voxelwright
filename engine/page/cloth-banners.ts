// GPU spring-mass dynamic cloth street banners & awnings (#1561).
//
// Mounts lightweight 4x6 cloth panels on San Francisco street poles (and optional custom awning valances),
// simulated directly on the GPU in a single compute pass (`cs_cloth_step`, `@workgroup_size(24, 1, 1)`,
// 1 workgroup per banner) sampling the shared 3D wind & shockwave field for bay-breeze billow, passing
// car slipstream flutter, blast waves, and pole-knockdown snap-whip (#1450).
//
// Rendered inside `overlay-tbdr` alongside `catenary-wires.ts` with reversed-Z depth testing, warm
// San Francisco civic palette shading, backlit sunlit cloth translucency, and exact per-vertex TAA
// motion vectors. Completely skipped (0 ms GPU) on Mobile/Low or `?wind=0`.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import type { CatenaryLighting } from './catenary-wires.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { WIND_SAMPLE_UNIFORM_BYTES, WIND_SAMPLE_WGSL, windFieldBindings, type WindFieldPass } from './wind-field.ts'
import { createComputePipelineAsync, createRenderPipelineAsync, registerWarmDraw, warmupTargets, warmupDispatch } from './pipeline-registry.ts'

export const CLOTH_COLS = 4
export const CLOTH_ROWS = 6
export const CLOTH_NODES = CLOTH_COLS * CLOTH_ROWS // 24 nodes per banner
export const CLOTH_QUADS = (CLOTH_COLS - 1) * (CLOTH_ROWS - 1) // 15 quads = 30 tris = 90 indices
export const CLOTH_INDICES = CLOTH_QUADS * 6
export const MAX_CLOTH_BANNERS = 128

const BANNER_STRIDE_FLOATS = 12 // 3 x vec4f (48 bytes)
const BANNER_UNIFORM_BYTES = 240 // 15 x vec4f
const CLOTH_SIM_UNIFORM_BYTES = 64 // 4 x vec4f

export interface ClothBannerInput {
  /** Top-inner mounting anchor on the pole arm (world 10 cm cells). */
  readonly x: number
  readonly y: number
  readonly z: number
  /** Horizontal unit width direction along the banner bracket. */
  readonly dirX: number
  readonly dirZ: number
  /** Banner width in 10 cm cells (default ~7.5 = 0.75 m). */
  readonly width?: number
  /** Banner drop height in 10 cm cells (default ~18.0 = 1.8 m). */
  readonly height?: number
  /** Deterministic palette seed (0..3). */
  readonly palette?: number
  /** True when the supporting pole was knocked down (#1450). */
  readonly downed?: boolean
}

export interface ClothBannersStats {
  readonly banners: number
  readonly enabled: boolean
  readonly active: boolean
  readonly steps: number
}

export interface ClothBanners {
  /** Uploads banner mounts anchored in f64 to `anchor`; detects pole knockdowns to fire snap-whip impulses. */
  setBanners(banners: readonly ClothBannerInput[], anchor: readonly [number, number, number]): number
  /** Enables/disables compute & rendering (false on Mobile/Low for 0 ms cost). */
  setEnabled(enabled: boolean): void
  /** Advances the 4x6 GPU spring-mass cloth compute solver sampling `windField`. */
  stepPhysics(
    encoder: GPUCommandEncoder,
    dt: number,
    time: number,
    windField?: WindFieldPass | null,
    timestampWrites?: GPUComputePassTimestampWrites,
  ): boolean
  /** Uploads camera, lighting, and temporal uniforms before `overlay-tbdr`. */
  prepare(to: Target, view: View, lighting: CatenaryLighting, temporal?: OverlayTemporal): boolean
  /** Records the single instanced indexed draw call into `overlay-tbdr`. */
  record(pass: GPURenderPassEncoder): void
  /** GPU storage buffer of current cloth node displacements (`vec4f` x 24 per banner) for diagnostics/tests. */
  readonly simDispBuffer: GPUBuffer
  readonly count: number
  stats(): ClothBannersStats
  clear(): void
  destroy(): void
}

const CLOTH_SIM_WGSL = /* wgsl */ `
struct BannerMount {
  // xyz: top-inner mount pos relative to anchor (cells), w: width (cells)
  originW: vec4f,
  // xz: unit width dir, y: height (cells), w: palette/flags
  dirHPal: vec4f,
  // xyz: one-shot snap-whip impulse velocity (cells/s), w: bottomTether (0 = free hem, 0.35 = soft tie)
  snapTether: vec4f,
}

struct ClothSimU {
  // xyz: windGridOrigin - bannerAnchor (cells), w: hasWindField
  windOffset: vec4f,
  // x: dt (<= 1/30), y: time, z: bannerCount, w: resetAll
  stepInfo: vec4f,
  // x: structK, y: shearK, z: restoreK, w: damping
  spring: vec4f,
  // x: maxVel, y: maxDisp, z: aeroLift, w: pad
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> simU: ClothSimU;
@group(0) @binding(1) var<storage, read> mounts: array<BannerMount>;
@group(0) @binding(2) var<storage, read_write> clothDisp: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> clothPrevDisp: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> clothVel: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> clothSnap: array<vec4f>;
${windFieldBindings(1, 0)}
${WIND_SAMPLE_WGSL}

const COLS: u32 = ${CLOTH_COLS}u;
const ROWS: u32 = ${CLOTH_ROWS}u;
const NODES: u32 = ${CLOTH_NODES}u;

var<workgroup> shD: array<vec3f, 24>;

@compute @workgroup_size(24, 1, 1)
fn cs_cloth_step(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let bIdx = wid.x;
  let k = lid.x;
  let isLive = bIdx < u32(simU.stepInfo.z) && k < NODES;
  let col = k % COLS;
  let row = k / COLS;
  let u = f32(col) / f32(COLS - 1u);
  let vCoord = f32(row) / f32(ROWS - 1u);
  let nodeIdx = bIdx * NODES + k;

  var d = vec3f(0.0);
  var vel = vec3f(0.0);
  var m: BannerMount;
  var snap = vec4f(0.0);
  if (isLive) {
    m = mounts[bIdx];
    snap = clothSnap[bIdx];
    // snap.w < -0.5 => clean per-banner reset on slot re-index; snap.w > 1.5 => reset + whip impulse.
    let resetBanner = simU.stepInfo.w >= 0.5 || snap.w < -0.5 || snap.w > 1.5;
    if (!resetBanner) {
      d = clothDisp[nodeIdx].xyz;
      vel = clothVel[nodeIdx].xyz;
      if (!(dot(d, d) >= 0.0 && dot(d, d) < 1e8)) { d = vec3f(0.0); }
      if (!(dot(vel, vel) >= 0.0 && dot(vel, vel) < 1e8)) { vel = vec3f(0.0); }
    }
    clothPrevDisp[nodeIdx] = vec4f(d, 0.0);
  }
  shD[k] = d;
  workgroupBarrier();

  let fullDt = clamp(simU.stepInfo.x, 0.0, 0.0333333);
  let h = fullDt * 0.5;
  // Top edge (row == 0) is rigidly clamped to the street pole cross-arm.
  let freeNode = isLive && row > 0u;
  let widthDir = vec3f(m.dirHPal.x, 0.0, m.dirHPal.z);
  let faceN = vec3f(-m.dirHPal.z, 0.0, m.dirHPal.x);
  let wLen = max(m.originW.w, 2.0);
  let hLen = max(m.dirHPal.y, 4.0);
  let maxDisp = min(simU.limits.y, hLen * 0.42);
  let maxVel = simU.limits.x;

  if (freeNode && snap.w >= -0.5 && dot(snap.xyz, snap.xyz) > 1e-4) {
    vel += snap.xyz * (0.45 + 0.75 * vCoord);
  }
  if (isLive && k == 0u && (snap.w < -0.5 || snap.w > 1.5 || dot(snap.xyz, snap.xyz) > 1e-4)) {
    clothSnap[bIdx] = vec4f(0.0);
  }

  for (var sub = 0u; sub < 2u; sub++) {
    // Read all structural neighbors before barrier, then write shD[k] after barrier (zero shared-memory data race).
    var fSpring = vec3f(0.0);
    if (freeNode && h > 1e-5) {
      if (col > 0u) { fSpring += (shD[k - 1u] - d) * simU.spring.x; }
      if (col + 1u < COLS) { fSpring += (shD[k + 1u] - d) * simU.spring.x; }
      if (row > 0u) { fSpring += (shD[k - COLS] - d) * simU.spring.x; }
      if (row + 1u < ROWS) { fSpring += (shD[k + COLS] - d) * simU.spring.x; }
    }
    workgroupBarrier();
    if (freeNode && h > 1e-5) {
      let pRest = m.originW.xyz + widthDir * (u * wLen) - vec3f(0.0, vCoord * hLen, 0.0);
      var windCells = vec3f(0.0);
      var gustE = 0.0;
      if (simU.windOffset.w > 0.5) {
        let wf = sampleWindFieldAt(pRest + d, simU.windOffset.xyz);
        windCells = wf.xyz * 10.0;
        gustE = wf.a;
      }

      // Cloth billow + traveling ripple flutter along banner drop.
      let relAir = windCells - vel;
      let normalWind = dot(relAir, faceN);
      let phase = simU.stepInfo.y * (5.4 + gustE * 2.2) - vCoord * 5.2 + u * 2.1 + f32(bIdx) * 1.37;
      let ripple = sin(phase) * (10.0 + min(length(windCells), 160.0) * 0.16) * vCoord;
      let fAero = faceN * (normalWind * simU.limits.z + ripple) + relAir * 0.42;

      // Soft bottom bracket tether on inner corner + geometric gravity tension restoring force.
      let tether = select(1.0, 1.0 + m.snapTether.w * 2.5, row == ROWS - 1u && col == 0u);
      let fRestore = -d * (simU.spring.z * tether);

      let acc = fSpring + fAero + fRestore;
      let damp = exp(-simU.spring.w * h);
      vel = (vel + acc * h) * damp;
      let v2 = dot(vel, vel);
      if (!(v2 >= 0.0 && v2 < 1e9)) {
        vel = vec3f(0.0);
      } else if (v2 > maxVel * maxVel) {
        vel *= maxVel * inverseSqrt(v2);
      }
      d += vel * h;
      let d2 = dot(d, d);
      if (!(d2 >= 0.0 && d2 < 1e9)) {
        d = vec3f(0.0);
        vel = vec3f(0.0);
      } else if (d2 > maxDisp * maxDisp) {
        d *= maxDisp * inverseSqrt(d2);
        vel *= 0.65;
      }
    }
    if (isLive) {
      shD[k] = select(vec3f(0.0), d, freeNode);
    }
    workgroupBarrier();
  }

  if (isLive) {
    let fd = select(vec3f(0.0), d, freeNode);
    let fv = select(vec3f(0.0), vel, freeNode);
    clothDisp[nodeIdx] = vec4f(fd, 0.0);
    clothVel[nodeIdx] = vec4f(fv, 0.0);
  }
}
`

const CLOTH_RENDER_WGSL = /* wgsl */ `
struct BannerMount {
  originW: vec4f,
  dirHPal: vec4f,
  snapTether: vec4f,
}

struct BannerU {
  eyeRel: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, goldenLow: f32,
  sunDir: vec3f, hasPrevCam: f32,
  sunColor: vec3f, hazeNear: f32,
  ambientColor: vec3f, hazeDensity: f32,
  hazeColor: vec3f, maxDist: f32,
  jitter: vec2f, fogMax: f32, pad0: f32,
  prevViewProj: mat4x4f,
}

@group(0) @binding(0) var<uniform> u: BannerU;
@group(0) @binding(1) var<storage, read> mounts: array<BannerMount>;
@group(0) @binding(2) var<storage, read> clothDisp: array<vec4f>;
@group(0) @binding(3) var<storage, read> clothPrevDisp: array<vec4f>;

const NEAR_Z = ${NEAR}.0;
const COLS: u32 = ${CLOTH_COLS}u;
const ROWS: u32 = ${CLOTH_ROWS}u;
const NODES: u32 = ${CLOTH_NODES}u;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) worldN: vec3f,
  @location(2) viewDir: vec3f,
  @location(3) @interpolate(flat) palIdx: f32,
  @location(4) dist: f32,
  @location(5) curClip: vec4f,
  @location(6) prevClip: vec4f,
}

fn nodePos(m: BannerMount, base: u32, c: u32, r: u32, usePrev: bool) -> vec3f {
  let uCoord = f32(c) / f32(COLS - 1u);
  let vCoord = f32(r) / f32(ROWS - 1u);
  let widthDir = vec3f(m.dirHPal.x, 0.0, m.dirHPal.z);
  let pRest = m.originW.xyz + widthDir * (uCoord * m.originW.w) - vec3f(0.0, vCoord * m.dirHPal.y, 0.0);
  let idx = base + r * COLS + c;
  let disp = select(clothDisp[idx].xyz, clothPrevDisp[idx].xyz, usePrev);
  return pRest + disp;
}

@vertex fn vs(
  @location(0) nodeGrid: vec2u,
  @builtin(instance_index) inst: u32,
) -> Out {
  let m = mounts[inst];
  let base = inst * NODES;
  let c = nodeGrid.x;
  let r = nodeGrid.y;
  let p = nodePos(m, base, c, r, false);
  let pPrev = nodePos(m, base, c, r, true);

  let cL = select(c - 1u, 0u, c == 0u);
  let cR = min(c + 1u, COLS - 1u);
  let rU = select(r - 1u, 0u, r == 0u);
  let rD = min(r + 1u, ROWS - 1u);
  let tU = nodePos(m, base, cR, r, false) - nodePos(m, base, cL, r, false);
  let tV = nodePos(m, base, c, rD, false) - nodePos(m, base, c, rU, false);
  let rawN = cross(tU, tV);
  let nLen = length(rawN);
  let worldN = select(vec3f(-m.dirHPal.z, 0.0, m.dirHPal.x), rawN / nLen, nLen > 1e-4);

  let rel = p - u.eyeRel;
  let dist = max(length(rel), 1.0);
  let d = dot(rel, u.forward);
  let clip = vec4f(
    dot(rel, u.right) / (u.tanHalf * u.aspect),
    dot(rel, u.up) / u.tanHalf,
    NEAR_Z,
    d,
  );
  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitter.x * clip.w, clip.y - u.jitter.y * clip.w, clip.z, clip.w);
  out.prevClip = u.prevViewProj * vec4f(pPrev, 1.0);
  out.uv = vec2f(f32(c) / f32(COLS - 1u), f32(r) / f32(ROWS - 1u));
  out.worldN = worldN;
  out.viewDir = rel / dist;
  out.palIdx = m.dirHPal.w;
  out.dist = dist;
  return out;
}

fn bannerAlbedo(uv: vec2f, pal: u32) -> vec3f {
  // Restrained San Francisco civic architectural fabric tones (linear HDR, matching #1407 palette).
  var base = vec3f(0.36, 0.12, 0.08); // coastal terracotta
  var trim = vec3f(0.76, 0.66, 0.48); // warm cream linen
  if (pal == 1u) {
    base = vec3f(0.08, 0.24, 0.28); // bay teal
    trim = vec3f(0.78, 0.72, 0.56);
  } else if (pal == 2u) {
    base = vec3f(0.46, 0.30, 0.09); // golden ochre
    trim = vec3f(0.16, 0.20, 0.26);
  } else if (pal == 3u) {
    base = vec3f(0.11, 0.16, 0.26); // harbor slate navy
    trim = vec3f(0.72, 0.58, 0.36);
  }
  // Crisp woven top/bottom border stripe + subtle center emblem band.
  let hem = step(uv.y, 0.09) + step(0.91, uv.y) + step(uv.x, 0.06) + step(0.94, uv.x);
  let band = smoothstep(0.02, 0.0, abs(uv.y - 0.50) - 0.06) * step(0.18, uv.x) * step(uv.x, 0.82);
  let weave = 0.96 + 0.04 * sin(uv.x * 48.0) * cos(uv.y * 84.0);
  return mix(base, trim, clamp(max(hem, band * 0.85), 0.0, 1.0)) * weave;
}

fn evalClothFs(in: Out, frontFacing: bool) -> vec4f {
  let distFade = 1.0 - smoothstep(u.maxDist * 0.65, u.maxDist, in.dist);
  if (distFade < 0.02) { discard; }
  let n = normalize(select(-in.worldN, in.worldN, frontFacing));
  let vDir = normalize(in.viewDir);
  let alb = bannerAlbedo(in.uv, u32(round(in.palIdx)) & 3u);
  let ndl = max(dot(n, u.sunDir), 0.0);
  // Warm backlit cloth subsurface transmission when the sun shines through the fabric.
  let backDot = max(dot(-n, u.sunDir), 0.0);
  let viewBack = pow(clamp(dot(vDir, u.sunDir), 0.0, 1.0), 2.5);
  let trans = (backDot * 0.42 + viewBack * 0.52) * u.day;
  let upFill = 0.55 + 0.45 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
  var col = alb * (u.ambientColor * upFill * 0.95 + u.sunColor * (ndl * 0.85 + trans * 0.65));
  let hazeDist = max(0.0, in.dist - u.hazeNear);
  let fogT = clamp(1.0 - exp(-hazeDist * u.hazeDensity), 0.0, u.fogMax);
  col = mix(col, u.hazeColor, fogT);
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

struct BannerVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

@fragment fn fs(in: Out, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  return evalClothFs(in, ff);
}

@fragment fn fs_vel(in: Out, @builtin(front_facing) ff: bool) -> BannerVelOut {
  let col = evalClothFs(in, ff);
  if (u.hasPrevCam < 0.5) { return BannerVelOut(col, vec2f(0.0)); }
  if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) { return BannerVelOut(col, vec2f(2.0, 2.0)); }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return BannerVelOut(col, prevUV - curUV);
}
`

export async function createClothBanners(device: GPUDevice, format: GPUTextureFormat): Promise<ClothBanners> {
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const [renderMod, simMod] = await Promise.all([
    shader(device, 'cloth-banners-render', CLOTH_RENDER_WGSL),
    hasCompute ? shader(device, 'cloth-banners-sim', CLOTH_SIM_WGSL) : Promise.resolve(null),
  ])

  const renderBgl = device.createBindGroupLayout({
    label: 'cloth-banners-render-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const renderLayout = device.createPipelineLayout({ label: 'cloth-banners-render-layout', bindGroupLayouts: [renderBgl] })
  const vbLayout: GPUVertexBufferLayout = {
    arrayStride: 8,
    stepMode: 'vertex',
    attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32x2' }],
  }
  const depthStencil: GPUDepthStencilState = {
    format: DEPTH,
    depthWriteEnabled: true,
    depthCompare: 'greater',
  }

  const simBgl0 = hasCompute
    ? device.createBindGroupLayout({
        label: 'cloth-banners-sim-bgl0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: CLOTH_SIM_UNIFORM_BYTES } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
    : null
  const simBgl1 = hasCompute
    ? device.createBindGroupLayout({
        label: 'cloth-banners-sim-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: WIND_SAMPLE_UNIFORM_BYTES } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        ],
      })
    : null
  const simLayout = simBgl0 && simBgl1
    ? device.createPipelineLayout({ label: 'cloth-banners-sim-layout', bindGroupLayouts: [simBgl0, simBgl1] })
    : null

  const [pipeline, pipelineVel, simPipeline] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'cloth-banners',
      layout: renderLayout,
      vertex: { module: renderMod, entryPoint: 'vs', buffers: [vbLayout] },
      fragment: { module: renderMod, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil,
    }, { warmPhase: 'idle', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'cloth-banners-vel',
      layout: renderLayout,
      vertex: { module: renderMod, entryPoint: 'vs', buffers: [vbLayout] },
      fragment: { module: renderMod, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil,
    }, { warmPhase: 'idle', minTier: 'med' }),
    simMod && simLayout
      ? createComputePipelineAsync(device, {
          label: 'cloth-banners-sim',
          layout: simLayout,
          compute: { module: simMod, entryPoint: 'cs_cloth_step' },
        }, { warmPhase: 'idle', minTier: 'med' })
      : Promise.resolve(null),
  ])

  // Static 4x6 cloth grid vertex + index buffers.
  const gridVerts = new Uint32Array(new ArrayBuffer(CLOTH_NODES * 8))
  for (let r = 0; r < CLOTH_ROWS; r++) {
    for (let c = 0; c < CLOTH_COLS; c++) {
      const idx = (r * CLOTH_COLS + c) * 2
      gridVerts[idx] = c
      gridVerts[idx + 1] = r
    }
  }
  const gridIndices = new Uint16Array(new ArrayBuffer(CLOTH_INDICES * 2))
  let io = 0
  for (let r = 0; r < CLOTH_ROWS - 1; r++) {
    for (let c = 0; c < CLOTH_COLS - 1; c++) {
      const a = r * CLOTH_COLS + c
      const b = a + 1
      const d = a + CLOTH_COLS
      const e = d + 1
      gridIndices[io++] = a; gridIndices[io++] = d; gridIndices[io++] = b
      gridIndices[io++] = b; gridIndices[io++] = d; gridIndices[io++] = e
    }
  }
  const gridVB = device.createBuffer({ label: 'cloth-banners-vb', size: gridVerts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const gridIB = device.createBuffer({ label: 'cloth-banners-ib', size: gridIndices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(gridVB, 0, gridVerts)
  device.queue.writeBuffer(gridIB, 0, gridIndices)

  const uniformBuf = device.createBuffer({ label: 'cloth-banners-u', size: BANNER_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const mountsBuf = device.createBuffer({ label: 'cloth-banners-mounts', size: MAX_CLOTH_BANNERS * BANNER_STRIDE_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const nodeBytes = MAX_CLOTH_BANNERS * CLOTH_NODES * 16
  const dispBuf = device.createBuffer({ label: 'cloth-banners-disp', size: nodeBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const prevDispBuf = device.createBuffer({ label: 'cloth-banners-prev', size: nodeBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const velBuf = device.createBuffer({ label: 'cloth-banners-vel', size: nodeBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const snapBuf = device.createBuffer({ label: 'cloth-banners-snap', size: MAX_CLOTH_BANNERS * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const simUBuf = device.createBuffer({ label: 'cloth-banners-sim-u', size: CLOTH_SIM_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

  const windFallbackU = device.createBuffer({ label: 'cloth-banners-wind-fb-u', size: WIND_SAMPLE_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM })
  const windFallbackTex = device.createTexture({ label: 'cloth-banners-wind-fb-3d', dimension: '3d', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const windFallbackView = windFallbackTex.createView({ dimension: '3d' })
  const windFallbackSamp = device.createSampler({ label: 'cloth-banners-wind-fb-samp', magFilter: 'linear', minFilter: 'linear' })

  const renderBg = device.createBindGroup({
    label: 'cloth-banners-render-bg',
    layout: renderBgl,
    entries: [
      { binding: 0, resource: { buffer: uniformBuf } },
      { binding: 1, resource: { buffer: mountsBuf } },
      { binding: 2, resource: { buffer: dispBuf } },
      { binding: 3, resource: { buffer: prevDispBuf } },
    ],
  })
  const simBg0 = simBgl0
    ? device.createBindGroup({
        label: 'cloth-banners-sim-bg0',
        layout: simBgl0,
        entries: [
          { binding: 0, resource: { buffer: simUBuf } },
          { binding: 1, resource: { buffer: mountsBuf } },
          { binding: 2, resource: { buffer: dispBuf } },
          { binding: 3, resource: { buffer: prevDispBuf } },
          { binding: 4, resource: { buffer: velBuf } },
          { binding: 5, resource: { buffer: snapBuf } },
        ],
      })
    : null
  let simBg1Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const resolveSimBg1 = (wf?: WindFieldPass | null): GPUBindGroup | null => {
    if (!simBgl1) return null
    const wView = wf?.textureView ?? windFallbackView
    let bg = simBg1Cache.get(wView)
    if (!bg) {
      bg = device.createBindGroup({
        label: 'cloth-banners-sim-bg1',
        layout: simBgl1,
        entries: [
          { binding: 0, resource: { buffer: wf?.sampleUniformBuffer ?? windFallbackU } },
          { binding: 1, resource: wView },
          { binding: 2, resource: wf?.sampler ?? windFallbackSamp },
        ],
      })
      simBg1Cache.set(wView, bg)
    }
    return bg
  }

  const uData = new Float32Array(new ArrayBuffer(BANNER_UNIFORM_BYTES))
  const simUData = new Float32Array(new ArrayBuffer(CLOTH_SIM_UNIFORM_BYTES))
  const mountData = new Float32Array(MAX_CLOTH_BANNERS * BANNER_STRIDE_FLOATS)
  const snapData = new Float32Array(MAX_CLOTH_BANNERS * 4)
  interface PrevBannerRec { x: number; y: number; z: number; downed: boolean; idx: number }
  const prevBannersByKey = new Map<string, PrevBannerRec>()
  const nextBannersByKey = new Map<string, PrevBannerRec>()
  const bannerKeyOf = (x: number, z: number) => `${Math.round(x)},${Math.round(z)}`
  const prevCamEye: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamEye,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }

  let bannerAnchor: [number, number, number] = [0, 0, 0]
  let bannerCount = 0
  let enabled = Boolean(simPipeline)
  let prepared = false
  let preparedWriteVel = false
  let simNeedsReset = true
  let pausedSynced = true
  let snapDirty = false
  const remapFrom = new Int32Array(MAX_CLOTH_BANNERS).fill(-1)
  const remapTmp = new Int32Array(MAX_CLOTH_BANNERS).fill(-1)
  let remapDirty = false
  let remapPrevCount = 0
  let remapScratchBuf: GPUBuffer | null = null
  let steps = 0

  registerWarmDraw(device, 'cloth', (ctx) => {
    if (simPipeline && simBg0) warmupDispatch(ctx, simPipeline, simBg0, resolveSimBg1(null)!)
    for (const [pipe, velocity] of [[pipeline, false], [pipelineVel, true]] as const) {
      const pass = warmupTargets(ctx, 'warmup-cloth-banners', velocity)
      pass.setPipeline(pipe)
      pass.setBindGroup(0, renderBg)
      pass.setVertexBuffer(0, gridVB)
      pass.setIndexBuffer(gridIB, 'uint16')
      pass.drawIndexed(CLOTH_INDICES, 0)
      pass.end()
    }
    return true
  })

  return {
    setBanners(banners, anchor) {
      const ax0 = anchor[0], ay0 = anchor[1], az0 = anchor[2]
      bannerAnchor = [ax0, ay0, az0]
      const prevCount = bannerCount
      const n = Math.min(MAX_CLOTH_BANNERS, banners.length)
      nextBannersByKey.clear()
      let needRemap = false
      for (let i = 0; i < n; i++) {
        const b = banners[i]
        const o = i * BANNER_STRIDE_FLOATS
        const dLen = Math.hypot(b.dirX, b.dirZ) || 1
        mountData[o + 0] = b.x - ax0
        mountData[o + 1] = b.y - ay0
        mountData[o + 2] = b.z - az0
        mountData[o + 3] = b.width ?? 7.5
        mountData[o + 4] = b.dirX / dLen
        mountData[o + 5] = b.height ?? 18.0
        mountData[o + 6] = b.dirZ / dLen
        mountData[o + 7] = b.palette ?? (i & 3)
        mountData[o + 8] = 0
        mountData[o + 9] = 0
        mountData[o + 10] = 0
        mountData[o + 11] = b.downed ? 0.0 : 0.25
        const key = bannerKeyOf(b.x, b.z)
        const prev = prevBannersByKey.get(key)
        if (prev) {
          const origIdx = remapDirty ? remapFrom[prev.idx] : prev.idx
          remapTmp[i] = origIdx
          if (origIdx >= 0 && origIdx !== i) needRemap = true
          const dx = b.x - prev.x
          const dy = b.y - prev.y
          const dz = b.z - prev.z
          const jmp = Math.hypot(dx, dy, dz)
          const newlyDowned = Boolean(b.downed) && !prev.downed
          if ((jmp > 0.6 && jmp < 400) || newlyDowned) {
            if (jmp > 0.6 && jmp < 400) {
              const gain = Math.min(120, jmp * 14) / Math.max(jmp, 1e-4)
              snapData[i * 4 + 0] = dx * gain
              snapData[i * 4 + 1] = dy * gain - 22
              snapData[i * 4 + 2] = dz * gain
            } else {
              // Pole knocked down (#1450): strong downward + outward bracket whip impulse.
              snapData[i * 4 + 0] = (b.dirX / dLen) * 52
              snapData[i * 4 + 1] = -64
              snapData[i * 4 + 2] = (b.dirZ / dLen) * 52
            }
            snapData[i * 4 + 3] = origIdx < 0 ? 2 : 1
            snapDirty = true
          } else if (origIdx < 0 && prevCount > 0) {
            snapData[i * 4 + 0] = 0
            snapData[i * 4 + 1] = 0
            snapData[i * 4 + 2] = 0
            snapData[i * 4 + 3] = -1
            snapDirty = true
          }
        } else if (prevCount > 0) {
          // Brand-new pole streamed into slot i: clean zero-reset, zero phantom whip.
          remapTmp[i] = -1
          snapData[i * 4 + 0] = 0
          snapData[i * 4 + 1] = 0
          snapData[i * 4 + 2] = 0
          snapData[i * 4 + 3] = -1
          snapDirty = true
        } else {
          remapTmp[i] = -1
        }
        nextBannersByKey.set(key, { x: b.x, y: b.y, z: b.z, downed: Boolean(b.downed), idx: i })
      }
      if (!remapDirty) remapPrevCount = prevCount
      for (let i = 0; i < n; i++) remapFrom[i] = remapTmp[i]
      if (needRemap && prevCount > 0) remapDirty = true
      prevBannersByKey.clear()
      for (const [k, v] of nextBannersByKey) prevBannersByKey.set(k, v)
      if (prevCount === 0 && n > 0) simNeedsReset = true
      bannerCount = n
      if (n > 0) {
        device.queue.writeBuffer(mountsBuf, 0, mountData.subarray(0, n * BANNER_STRIDE_FLOATS))
      } else {
        simNeedsReset = true
      }
      return n
    },
    setEnabled(v) {
      const next = Boolean(v && simPipeline)
      if (next !== enabled) {
        enabled = next
        if (next) simNeedsReset = true
      }
    },
    stepPhysics(encoder, dt, time, windField = null, timestampWrites) {
      if (!enabled || !simPipeline || !simBg0 || bannerCount <= 0) return false
      const bg1 = resolveSimBg1(windField)
      if (!bg1) return false
      const safeDt = Math.max(0, Math.min(1 / 30, Number.isFinite(dt) ? dt : 0))
      if (safeDt <= 1e-6 && pausedSynced && !simNeedsReset && !snapDirty && !remapDirty) return true
      if (remapDirty && !simNeedsReset && remapPrevCount > 0) {
        if (!remapScratchBuf) {
          remapScratchBuf = device.createBuffer({
            label: 'cloth-banners-remap-scratch',
            size: nodeBytes,
            usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
          })
        }
        const stride = CLOTH_NODES * 16
        const copyBytes = Math.min(remapPrevCount, MAX_CLOTH_BANNERS) * stride
        const bufs = [dispBuf, prevDispBuf, velBuf]
        for (let b = 0; b < bufs.length; b++) {
          const buf = bufs[b]
          encoder.copyBufferToBuffer(buf, 0, remapScratchBuf, 0, copyBytes)
          for (let i = 0; i < bannerCount; i++) {
            const src = remapFrom[i]
            if (src >= 0 && src < remapPrevCount) {
              encoder.copyBufferToBuffer(remapScratchBuf, src * stride, buf, i * stride, stride)
            }
          }
        }
        remapDirty = false
        remapPrevCount = bannerCount
      } else if (remapDirty) {
        remapDirty = false
        remapPrevCount = bannerCount
      }
      if (snapDirty) {
        device.queue.writeBuffer(snapBuf, 0, snapData.subarray(0, bannerCount * 4))
        snapData.fill(0, 0, bannerCount * 4)
        snapDirty = false
      }
      const hasWind = Boolean(windField && windField.enabled)
      const wOrig = windField?.gridOrigin
      simUData[0] = hasWind && wOrig ? wOrig[0] - bannerAnchor[0] : 0
      simUData[1] = hasWind && wOrig ? wOrig[1] - bannerAnchor[1] : 0
      simUData[2] = hasWind && wOrig ? wOrig[2] - bannerAnchor[2] : 0
      simUData[3] = hasWind ? 1 : 0
      simUData[4] = safeDt
      simUData[5] = Number.isFinite(time) ? time % 3600 : 0
      simUData[6] = bannerCount
      simUData[7] = simNeedsReset ? 1 : 0
      simUData[8] = 62.0  // structural spring K
      simUData[9] = 28.0  // shear K
      simUData[10] = 22.0 // gravity/pendulum restore K
      simUData[11] = 3.2  // damping (1/s)
      simUData[12] = 160.0 // maxVel (cells/s)
      simUData[13] = 8.5   // maxDisp (cells)
      simUData[14] = 1.45  // aero normal wind gain
      simUData[15] = 0
      device.queue.writeBuffer(simUBuf, 0, simUData)

      const cpass = encoder.beginComputePass(
        timestampWrites ? { label: 'cloth-banners-sim', timestampWrites } : { label: 'cloth-banners-sim' },
      )
      cpass.setPipeline(simPipeline)
      cpass.setBindGroup(0, simBg0)
      cpass.setBindGroup(1, bg1)
      cpass.dispatchWorkgroups(bannerCount, 1, 1)
      cpass.end()
      simNeedsReset = false
      pausedSynced = safeDt <= 1e-6
      steps++
      return true
    },
    prepare(to, view, lighting, temporal) {
      if (!enabled || bannerCount <= 0) {
        prepared = false
        return false
      }
      const aspect = to.size[0] / Math.max(1, to.size[1])
      const slen = Math.hypot(lighting.sunDir[0], lighting.sunDir[1], lighting.sunDir[2]) || 1
      uData[0] = view.eye[0] - bannerAnchor[0]
      uData[1] = view.eye[1] - bannerAnchor[1]
      uData[2] = view.eye[2] - bannerAnchor[2]
      uData[3] = view.tanHalf
      uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = aspect
      uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = lighting.day
      uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = lighting.goldenLow
      uData[16] = lighting.sunDir[0] / slen; uData[17] = lighting.sunDir[1] / slen; uData[18] = lighting.sunDir[2] / slen
      uData[19] = temporal?.prevView ? 1 : 0
      uData[20] = lighting.sunColor[0]; uData[21] = lighting.sunColor[1]; uData[22] = lighting.sunColor[2]; uData[23] = lighting.hazeNear
      uData[24] = lighting.ambientColor[0]; uData[25] = lighting.ambientColor[1]; uData[26] = lighting.ambientColor[2]; uData[27] = lighting.hazeDensity
      uData[28] = lighting.hazeColor[0]; uData[29] = lighting.hazeColor[1]; uData[30] = lighting.hazeColor[2]; uData[31] = lighting.maxDist ?? 1600
      uData[32] = temporal?.ndcJitter[0] ?? 0
      uData[33] = temporal?.ndcJitter[1] ?? 0
      uData[34] = 0.22
      uData[35] = 0
      if (temporal?.prevView) {
        const pv = temporal.prevView
        prevCamEye[0] = pv.eye[0] - bannerAnchor[0]
        prevCamEye[1] = pv.eye[1] - bannerAnchor[1]
        prevCamEye[2] = pv.eye[2] - bannerAnchor[2]
        prevCamWrap.forward = pv.forward
        prevCamWrap.right = pv.right
        prevCamWrap.up = pv.up
        prevCamWrap.tanHalf = pv.tanHalf
        uData.set(viewProjection(prevCamWrap, temporal.prevAspect, NEAR, FAR), 36)
      } else {
        uData.fill(0, 36, 52)
      }
      device.queue.writeBuffer(uniformBuf, 0, uData)
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      prepared = true
      return true
    },
    record(pass) {
      if (!prepared || bannerCount <= 0) return
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, renderBg)
      pass.setVertexBuffer(0, gridVB)
      pass.setIndexBuffer(gridIB, 'uint16')
      pass.drawIndexed(CLOTH_INDICES, bannerCount)
    },
    simDispBuffer: dispBuf,
    get count() { return bannerCount },
    stats() {
      return { banners: bannerCount, enabled, active: prepared && bannerCount > 0, steps }
    },
    clear() {
      bannerCount = 0
      prevBannersByKey.clear()
      nextBannersByKey.clear()
      prepared = false
      simNeedsReset = true
      pausedSynced = true
      remapDirty = false
      remapPrevCount = 0
      snapDirty = false
    },
    destroy() {
      gridVB.destroy()
      gridIB.destroy()
      uniformBuf.destroy()
      mountsBuf.destroy()
      dispBuf.destroy()
      prevDispBuf.destroy()
      velBuf.destroy()
      snapBuf.destroy()
      remapScratchBuf?.destroy()
      simUBuf.destroy()
      windFallbackU.destroy()
      windFallbackTex.destroy()
    },
  }
}

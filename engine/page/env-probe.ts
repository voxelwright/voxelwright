// Tiered HDR City Environment Reflection Cubemap + Seamless Mip Prefilter (#584).
//
// Raytraces the static 64-tree voxel world around the active hero vehicle (lifted +12 fine cells = +1.2 m)
// into mip 0 of a SIZE x SIZE x 6 rgba16float cubemap, SIZE by budget tier (phone 64, tablet/xr 128,
// desktop/ultra 256; mips run down to 4 px: 5, 6 or 7 levels). Mip prefiltering writes mip m directly
// from a single-mip cube view of mip m-1 inside ONE compute pass with zero scratch texture or copies
// (#1182). The 64 tier costs 261,888 bytes VRAM; 256 costs about 4.2 MB.
// Rolls `facesPerFrame` faces per frame (wrapping 5 -> 0) from the probe's current position, so driving
// never causes a 6-face spike; a synchronous 6-face warmup runs only on the first frame, a camera cut,
// or a sun/weather change so frame-1 captures always see all 6 faces valid.
//
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).

import { shader } from '../probe/gpu.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

export const ENV_PROBE_SIZE = 64
export const ENV_PROBE_MIPS = 5
export const ENV_PROBE_FACES = 6
/** Legacy: probe movement no longer forces a warmup (the rolling schedule re-centres every frame). */
export const ENV_PROBE_MOVE_THRESHOLD = 30 // fine cells (3.0 m)
export const ENV_PROBE_LIFT_CELLS = 12 // +1.2 m above hero center
export const ENV_PROBE_T0 = 4.0 // start rays outside vehicle core (dynamic pieces are not in 64-tree)
/** Uniform bytes for `EnvProbeParams`: originT0 (16) + faceInfo (16) + fogInfo (16) = 48 bytes. */
export const ENV_PROBE_PARAMS_BYTES = 48

function mipChainBytes(baseSize: number, mips: number, faces: number, bytesPerTexel: number): number {
  let total = 0
  let s = baseSize
  for (let i = 0; i < mips; i++) {
    total += s * s * faces * bytesPerTexel
    s = Math.max(1, s >> 1)
  }
  return total
}

export const ENV_PROBE_CUBEMAP_BYTES = mipChainBytes(ENV_PROBE_SIZE, ENV_PROBE_MIPS, ENV_PROBE_FACES, 8)
export const ENV_PROBE_SCRATCH_BYTES = 0
export const ENV_PROBE_VRAM_BYTES = ENV_PROBE_CUBEMAP_BYTES

export type EnvProbeSize = 64 | 128 | 256
export type EnvProbeTier = 'phone' | 'tablet' | 'igpu' | 'xr' | 'desktop' | 'ultra'

/** Cubemap face size for a budget tier: phone/igpu 64, tablet/xr 128, desktop/ultra 256. */
export function envProbeSizeForTier(tier: EnvProbeTier): EnvProbeSize {
  if (tier === 'phone' || tier === 'igpu') return 64
  if (tier === 'tablet' || tier === 'xr') return 128
  return 256
}

/** Whether `v` is one of the supported cubemap face sizes. */
export function isEnvProbeSize(v: unknown): v is EnvProbeSize {
  return v === 64 || v === 128 || v === 256
}

/** Mip count so the chain always ends at a 4 px face: 64 -> 5, 128 -> 6, 256 -> 7. */
export function envProbeMipsForSize(size: EnvProbeSize): number {
  return Math.log2(size) - 1
}

/** Cubemap VRAM bytes for a face size (64 -> ENV_PROBE_VRAM_BYTES; zero scratch texture, #1182). */
export function envProbeBytesForSize(size: EnvProbeSize): number {
  const mips = envProbeMipsForSize(size)
  return mipChainBytes(size, mips, ENV_PROBE_FACES, 8)
}

/** Number of cubemap faces prefiltered at `dstSize` when `faceCount` faces were traced this frame (#1182). */
export function envProbePrefilterFaces(dstSize: number, faceCount: number): number {
  return dstSize >= 32 && faceCount > 0 && faceCount < ENV_PROBE_FACES ? faceCount : ENV_PROBE_FACES
}

/**
 * Per-destination-size angular spread (tangent-disc radius) for the incremental prefilter. Keyed by the
 * destination face size, so the 32..4 px tail blurs the same at every tier and the 64 tier is unchanged.
 */
const PREFILTER_SPREAD_BY_SIZE: Readonly<Record<number, number>> = { 128: 0.009, 64: 0.02, 32: 0.045, 16: 0.11, 8: 0.24, 4: 0.46 }

/** Canonical Vulkan/WebGPU cubemap face direction (+X, -X, +Y, -Y, +Z, -Z; +Y-down UV in [0, 1]). */
export const CUBE_FACE_DIR_WGSL = /* wgsl */ `
fn cubeFaceDir(face: u32, uv: vec2f) -> vec3f {
  let s = uv.x * 2.0 - 1.0;
  let t = uv.y * 2.0 - 1.0;
  switch face {
    case 0u: { return normalize(vec3f( 1.0, -t, -s)); }
    case 1u: { return normalize(vec3f(-1.0, -t,  s)); }
    case 2u: { return normalize(vec3f( s,  1.0,  t)); }
    case 3u: { return normalize(vec3f( s, -1.0, -t)); }
    case 4u: { return normalize(vec3f( s, -t,  1.0)); }
    default: { return normalize(vec3f(-s, -t, -1.0)); }
  }
}
`

/** CPU mirror of `cubeFaceDir` for orientation unit tests. */
export function cubeFaceDirCpu(face: number, u: number, v: number): [number, number, number] {
  const s = u * 2 - 1
  const t = v * 2 - 1
  let x = 0, y = 0, z = 0
  switch (face) {
    case 0: x = 1; y = -t; z = -s; break
    case 1: x = -1; y = -t; z = s; break
    case 2: x = s; y = 1; z = t; break
    case 3: x = s; y = -1; z = -t; break
    case 4: x = s; y = -t; z = 1; break
    default: x = -s; y = -t; z = -1; break
  }
  const len = Math.hypot(x, y, z) || 1
  return [x / len, y / len, z / len]
}

const PREFILTER_WGSL = /* wgsl */ `
struct PrefilterParams {
  // x: dstSize, y: srcMip, z: angularSpread, w: dirtyOnly (1 = filter only traced faces on rolling frames, 0 = all 6 faces)
  info: vec4f,
}
struct EnvFaceParams {
  originT0: vec4f,
  // x: faceStart, y: faceCount, z: shadows, w: size
  faceInfo: vec4u,
}

@group(0) @binding(0) var<uniform> pf: PrefilterParams;
@group(0) @binding(1) var srcCube: texture_cube<f32>;
@group(0) @binding(2) var srcSampler: sampler;
@group(0) @binding(3) var dstMipOut: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(4) var<uniform> envFace: EnvFaceParams;

${CUBE_FACE_DIR_WGSL}

@compute @workgroup_size(8, 8, 1)
fn cs_env_prefilter(@builtin(global_invocation_id) gid: vec3u) {
  let size = u32(pf.info.x + 0.5);
  let traced = envFace.faceInfo.y;
  let activeFaces = select(traced, 6u, traced == 0u || traced >= 6u);
  let dirtyOnly = pf.info.w > 0.5 && activeFaces < 6u;
  let maxZ = select(6u, activeFaces, dirtyOnly);
  if (gid.x >= size || gid.y >= size || gid.z >= maxZ) { return; }
  let face = select(gid.z, (envFace.faceInfo.x + gid.z) % 6u, dirtyOnly);
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(size);
  let n = cubeFaceDir(face, uv);
  let upRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.92);
  let tangent = normalize(cross(upRef, n));
  let bitangent = cross(n, tangent);
  let srcMip = pf.info.y;
  let spread = pf.info.z;

  // 13-tap concentric tangent-disc filter sampled via texture_cube so cube seams stay completely invisible.
  var sum = textureSampleLevel(srcCube, srcSampler, n, srcMip).rgb * 1.4;
  var wSum = 1.4;
  let rInner = spread * 0.52;
  let rOuter = spread;
  let dOuter = rOuter * 0.70710678;

  // 4 inner cardinal taps
  let innerOffsets = array<vec2f, 4>(
    vec2f(rInner, 0.0),
    vec2f(-rInner, 0.0),
    vec2f(0.0, rInner),
    vec2f(0.0, -rInner),
  );
  for (var i = 0u; i < 4u; i++) {
    let o = innerOffsets[i];
    let dir = normalize(n + tangent * o.x + bitangent * o.y);
    sum += textureSampleLevel(srcCube, srcSampler, dir, srcMip).rgb * 0.95;
    wSum += 0.95;
  }

  // 8 outer ring taps (4 diagonal + 4 cardinal)
  let outerOffsets = array<vec2f, 8>(
    vec2f(dOuter, dOuter),
    vec2f(-dOuter, dOuter),
    vec2f(dOuter, -dOuter),
    vec2f(-dOuter, -dOuter),
    vec2f(rOuter, 0.0),
    vec2f(-rOuter, 0.0),
    vec2f(0.0, rOuter),
    vec2f(0.0, -rOuter),
  );
  for (var i = 0u; i < 8u; i++) {
    let o = outerOffsets[i];
    let dir = normalize(n + tangent * o.x + bitangent * o.y);
    sum += textureSampleLevel(srcCube, srcSampler, dir, srcMip).rgb * 0.55;
    wSum += 0.55;
  }

  let outCol = min(max(sum / wSum, vec3f(0.0)), vec3f(60000.0));
  textureStore(dstMipOut, vec2i(gid.xy), i32(face), vec4f(outCol, 1.0));
}
`

export interface EnvProbePlanInput {
  readonly worldPos: readonly [number, number, number]
  readonly anchor: readonly [number, number, number]
  readonly fineScale: number
  readonly cameraCut: boolean
  readonly sunDir: readonly [number, number, number]
  readonly day: number
  readonly fog: number
  readonly rain: number
  readonly cloud: number
}

export interface EnvProbePlanResult {
  readonly faceStart: number
  readonly faceCount: number
  readonly isWarmup: boolean
  readonly originAnchorRel: [number, number, number]
}

/** Mutable schedule state owned by one probe; `planEnvProbe` advances it. */
export interface EnvProbePlanState {
  warmed: boolean
  nextFace: number
  warmups: number
  faceUpdates: number
  lastTraceFaces: number
  lastSun: [number, number, number]
  lastDay: number
  lastFog: number
  lastRain: number
  lastCloud: number
}

export function createEnvProbePlanState(): EnvProbePlanState {
  return {
    warmed: false,
    nextFace: 0,
    warmups: 0,
    faceUpdates: 0,
    lastTraceFaces: 0,
    lastSun: [NaN, NaN, NaN],
    lastDay: NaN,
    lastFog: NaN,
    lastRain: NaN,
    lastCloud: NaN,
  }
}

/** Clamps a requested faces-per-frame to an integer in 1..6 (non-finite -> 1). */
export function clampFacesPerFrame(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.min(ENV_PROBE_FACES, Math.floor(n))) : 1
}

/**
 * Pure (CPU-testable) rolling schedule. Warmup (all 6 faces) only on the first plan, a camera cut or a
 * sun/weather change; probe movement never forces one. Otherwise traces `facesPerFrame` faces starting at
 * `state.nextFace`, wrapping modulo 6. Every face is traced from the probe's current position, so the
 * origin re-centres continuously; faces traced on earlier frames lag by at most 6 / facesPerFrame frames.
 */
export function planEnvProbe(state: EnvProbePlanState, input: EnvProbePlanInput, facesPerFrame: number): EnvProbePlanResult {
  const sunChanged = !Number.isFinite(state.lastSun[0])
    || Math.hypot(input.sunDir[0] - state.lastSun[0], input.sunDir[1] - state.lastSun[1], input.sunDir[2] - state.lastSun[2]) > 0.04
    || Math.abs(input.day - state.lastDay) > 0.04
    || Math.abs(input.fog - state.lastFog) > 0.04
    || Math.abs(input.rain - state.lastRain) > 0.04
    || Math.abs(input.cloud - state.lastCloud) > 0.05
  const isWarmup = !state.warmed || input.cameraCut || sunChanged
  const rolling = clampFacesPerFrame(facesPerFrame)
  const faceStart = isWarmup ? 0 : state.nextFace
  const faceCount = isWarmup ? ENV_PROBE_FACES : rolling
  if (isWarmup) {
    state.warmed = true
    state.nextFace = 0
    state.warmups++
    state.lastSun = [input.sunDir[0], input.sunDir[1], input.sunDir[2]]
    state.lastDay = input.day
    state.lastFog = input.fog
    state.lastRain = input.rain
    state.lastCloud = input.cloud
  } else {
    state.nextFace = (faceStart + faceCount) % ENV_PROBE_FACES
  }
  state.faceUpdates += faceCount
  state.lastTraceFaces = faceCount
  const s = input.fineScale
  const originAnchorRel: [number, number, number] = [
    input.worldPos[0] * s - input.anchor[0],
    input.worldPos[1] * s - input.anchor[1],
    input.worldPos[2] * s - input.anchor[2],
  ]
  return { faceStart, faceCount, isWarmup, originAnchorRel }
}

export interface EnvProbeStats {
  readonly active: boolean
  readonly warmed: boolean
  readonly size: number
  readonly mips: number
  readonly cubemapBytes: number
  readonly scratchBytes: number
  readonly vramBytes: number
  readonly warmups: number
  readonly faceUpdates: number
  readonly lastTraceFaces: number
  readonly lastPrefilterFaceGroups: number
  readonly nextFace: number
  readonly facesPerFrame: number
}

export interface EnvProbe {
  /** Cubemap face size in texels (64, 128 or 256). */
  readonly size: EnvProbeSize
  /** Mip count (5, 6 or 7); the last mip is always a 4 px face. */
  readonly mips: number
  readonly cubeTexture: GPUTexture
  readonly cubeView: GPUTextureView
  readonly mip0StorageView: GPUTextureView
  readonly sampler: GPUSampler
  readonly paramsBuffer: GPUBuffer
  readonly ready: boolean
  readonly stats: EnvProbeStats
  plan(input: EnvProbePlanInput): EnvProbePlanResult
  writeParams(
    originAnchorRel: readonly [number, number, number],
    faceStart: number,
    faceCount: number,
    shadows: boolean,
    fogLvl: number,
    fogTint: readonly [number, number, number],
    t0?: number,
  ): void
  prefilterMips(encoder: GPUCommandEncoder, faceCount?: number): void
  invalidate(): void
  destroy(): void
}

const prefilterCache = new WeakMap<GPUDevice, Promise<{ readonly bgl: GPUBindGroupLayout; readonly pipeline: GPUComputePipeline }>>()

function getEnvProbePrefilter(device: GPUDevice): Promise<{ readonly bgl: GPUBindGroupLayout; readonly pipeline: GPUComputePipeline }> {
  const existing = prefilterCache.get(device)
  if (existing) return existing
  const promise = (async () => {
    const prefilterMod = await shader(device, 'env-probe-prefilter', PREFILTER_WGSL)
    const bgl = device.createBindGroupLayout({
      label: 'env-probe-prefilter-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: 'cube' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 32 } },
      ],
    })
    const pipeline = await createComputePipelineAsync(device, {
      label: 'env-probe-prefilter',
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      compute: { module: prefilterMod, entryPoint: 'cs_env_prefilter' },
    }, { warmPhase: 'first5m' })
    return { bgl, pipeline }
  })().catch((err) => {
    if (prefilterCache.get(device) === promise) prefilterCache.delete(device)
    throw err
  })
  prefilterCache.set(device, promise)
  return promise
}

export async function createEnvProbe(device: GPUDevice, opts?: { size?: EnvProbeSize; facesPerFrame?: number }): Promise<EnvProbe> {
  const size: EnvProbeSize = isEnvProbeSize(opts?.size) ? opts.size : ENV_PROBE_SIZE
  const mips = envProbeMipsForSize(size)
  const facesPerFrame = clampFacesPerFrame(opts?.facesPerFrame ?? 1)
  const cubemapBytes = mipChainBytes(size, mips, ENV_PROBE_FACES, 8)
  const scratchBytes = 0
  const { bgl, pipeline } = await getEnvProbePrefilter(device)

  const cubeTexture = device.createTexture({
    label: `env-probe-cubemap-${size}`,
    size: [size, size, ENV_PROBE_FACES],
    mipLevelCount: mips,
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
  })

  const cubeView = cubeTexture.createView({
    label: 'env-probe-cube-view',
    dimension: 'cube',
    baseMipLevel: 0,
    mipLevelCount: mips,
    baseArrayLayer: 0,
    arrayLayerCount: ENV_PROBE_FACES,
  })
  const mip0StorageView = cubeTexture.createView({
    label: 'env-probe-mip0-storage',
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    baseArrayLayer: 0,
    arrayLayerCount: ENV_PROBE_FACES,
  })
  const sampler = device.createSampler({
    label: 'env-probe-sampler',
    minFilter: 'linear',
    magFilter: 'linear',
    mipmapFilter: 'linear',
  })
  const paramsBuffer = device.createBuffer({
    label: 'env-probe-params',
    size: ENV_PROBE_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })

  const paramsRaw = new ArrayBuffer(ENV_PROBE_PARAMS_BYTES)
  const paramsF32 = new Float32Array(paramsRaw)
  const paramsU32 = new Uint32Array(paramsRaw)

  // Distinct constant uniform buffer + bind group for each destination mip (1..mips-1).
  // Binding single-mip cube view `m - 1` (sampled) and single-mip 2d-array view `m` (storage) uses
  // disjoint subresources of `cubeTexture`, so all mips run in ONE compute pass with zero copies (#1182).
  const mipBuffers: GPUBuffer[] = []
  const mipGroups: GPUBindGroup[] = []
  const mipSizes: number[] = []
  for (let m = 1; m < mips; m++) {
    const dstSize = size >> m
    mipSizes.push(dstSize)
    const uBuf = device.createBuffer({
      label: `env-probe-pf-u-mip${m}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    })
    new Float32Array(uBuf.getMappedRange()).set([dstSize, 0, PREFILTER_SPREAD_BY_SIZE[dstSize] ?? 0.3, dstSize >= 32 ? 1 : 0])
    uBuf.unmap()
    mipBuffers.push(uBuf)
    const srcCubeMipView = cubeTexture.createView({
      label: `env-probe-src-mip${m - 1}`,
      dimension: 'cube',
      baseMipLevel: m - 1,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: ENV_PROBE_FACES,
    })
    const dstStorageMipView = cubeTexture.createView({
      label: `env-probe-dst-mip${m}`,
      dimension: '2d-array',
      baseMipLevel: m,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: ENV_PROBE_FACES,
    })
    mipGroups.push(device.createBindGroup({
      label: `env-probe-pf-bg-mip${m}`,
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: srcCubeMipView },
        { binding: 2, resource: sampler },
        { binding: 3, resource: dstStorageMipView },
        { binding: 4, resource: { buffer: paramsBuffer } },
      ],
    }))
  }

  const state = createEnvProbePlanState()
  let lastPrefilterFaceGroups = 0
  let destroyed = false

  return {
    size,
    mips,
    cubeTexture,
    cubeView,
    mip0StorageView,
    sampler,
    paramsBuffer,
    get ready() { return state.warmed && !destroyed },
    get stats(): EnvProbeStats {
      return {
        active: state.warmed && !destroyed,
        warmed: state.warmed,
        size,
        mips,
        cubemapBytes,
        scratchBytes,
        vramBytes: cubemapBytes + scratchBytes,
        warmups: state.warmups,
        faceUpdates: state.faceUpdates,
        lastTraceFaces: state.lastTraceFaces,
        lastPrefilterFaceGroups,
        nextFace: state.nextFace,
        facesPerFrame,
      }
    },
    plan(input) {
      return planEnvProbe(state, input, facesPerFrame)
    },
    writeParams(originAnchorRel, faceStart, faceCount, shadows, fogLvl, fogTint, t0 = ENV_PROBE_T0) {
      paramsF32[0] = originAnchorRel[0]
      paramsF32[1] = originAnchorRel[1]
      paramsF32[2] = originAnchorRel[2]
      paramsF32[3] = t0
      paramsU32[4] = faceStart >>> 0
      paramsU32[5] = faceCount >>> 0
      paramsU32[6] = shadows ? 1 : 0
      paramsU32[7] = size
      paramsF32[8] = fogLvl
      paramsF32[9] = fogTint[0]
      paramsF32[10] = fogTint[1]
      paramsF32[11] = fogTint[2]
      device.queue.writeBuffer(paramsBuffer, 0, paramsRaw)
    },
    prefilterMips(encoder, faceCount) {
      if (destroyed) return
      const activeFaces = faceCount ?? (state.lastTraceFaces > 0 ? state.lastTraceFaces : ENV_PROBE_FACES)
      let totalFaces = 0
      const pass = encoder.beginComputePass({ label: 'env-probe-prefilter' })
      pass.setPipeline(pipeline)
      for (let i = 0; i < mipGroups.length; i++) {
        const dstSize = mipSizes[i]!
        const wg = Math.max(1, (dstSize + 7) >> 3)
        const zFaces = envProbePrefilterFaces(dstSize, activeFaces)
        pass.setBindGroup(0, mipGroups[i]!)
        pass.dispatchWorkgroups(wg, wg, zFaces)
        totalFaces += zFaces
      }
      pass.end()
      lastPrefilterFaceGroups = totalFaces
    },
    invalidate() {
      state.warmed = false
      state.nextFace = 0
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      cubeTexture.destroy()
      paramsBuffer.destroy()
      for (const b of mipBuffers) b.destroy()
    },
  }
}

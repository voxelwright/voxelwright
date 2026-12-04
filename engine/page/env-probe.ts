// 64x64x6 HDR City Environment Reflection Cubemap + Seamless Mip Prefilter (#584).
//
// Raytraces the static 64-tree voxel world around the active hero vehicle (lifted +12 fine cells = +1.2 m)
// into mip 0 of a 64x64x6 rgba16float cubemap (5 mips: 64, 32, 16, 8, 4; 261,888 bytes cubemap + 65,280 bytes
// mip-prefilter scratch = 327,168 bytes total VRAM). Amortizes 1 face/frame during steady-state play and
// executes a synchronous 6-face warmup on first frame, cameraCut, probe movement > 30 fine cells, or
// sun/weather changes so frame-1 captures always see all 6 faces valid.
//
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).

import { shader } from '../probe/gpu.ts'

export const ENV_PROBE_SIZE = 64
export const ENV_PROBE_MIPS = 5
export const ENV_PROBE_FACES = 6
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
export const ENV_PROBE_SCRATCH_BYTES = mipChainBytes(ENV_PROBE_SIZE >> 1, ENV_PROBE_MIPS - 1, ENV_PROBE_FACES, 8)
export const ENV_PROBE_VRAM_BYTES = ENV_PROBE_CUBEMAP_BYTES + ENV_PROBE_SCRATCH_BYTES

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
  // x: dstSize, y: srcMip, z: angularSpread, w: pad
  info: vec4f,
}

@group(0) @binding(0) var<uniform> pf: PrefilterParams;
@group(0) @binding(1) var srcCube: texture_cube<f32>;
@group(0) @binding(2) var srcSampler: sampler;
@group(0) @binding(3) var dstMipOut: texture_storage_2d_array<rgba16float, write>;

${CUBE_FACE_DIR_WGSL}

@compute @workgroup_size(8, 8, 1)
fn cs_env_prefilter(@builtin(global_invocation_id) gid: vec3u) {
  let size = u32(pf.info.x + 0.5);
  let face = gid.z;
  if (gid.x >= size || gid.y >= size || face >= 6u) { return; }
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
  readonly nextFace: number
}

export interface EnvProbe {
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
  prefilterMips(encoder: GPUCommandEncoder): void
  invalidate(): void
  destroy(): void
}

export async function createEnvProbe(device: GPUDevice): Promise<EnvProbe> {
  const prefilterMod = await shader(device, 'env-probe-prefilter', PREFILTER_WGSL)
  const bgl = device.createBindGroupLayout({
    label: 'env-probe-prefilter-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: 'cube' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } },
    ],
  })
  const pipeline = await device.createComputePipelineAsync({
    label: 'env-probe-prefilter',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    compute: { module: prefilterMod, entryPoint: 'cs_env_prefilter' },
  })

  const cubeTexture = device.createTexture({
    label: 'env-probe-cubemap',
    size: [ENV_PROBE_SIZE, ENV_PROBE_SIZE, ENV_PROBE_FACES],
    mipLevelCount: ENV_PROBE_MIPS,
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
  })
  // Distinct scratch 2D-array texture (mips 1..4 -> 32, 16, 8, 4) so no compute pass binds cubeTexture
  // as both sampled and storage simultaneously (WebGPU resource usage rule).
  const scratchTexture = device.createTexture({
    label: 'env-probe-prefilter-scratch',
    size: [ENV_PROBE_SIZE >> 1, ENV_PROBE_SIZE >> 1, ENV_PROBE_FACES],
    mipLevelCount: ENV_PROBE_MIPS - 1,
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  })

  const cubeView = cubeTexture.createView({
    label: 'env-probe-cube-view',
    dimension: 'cube',
    baseMipLevel: 0,
    mipLevelCount: ENV_PROBE_MIPS,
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

  // Distinct constant uniform buffer + bind group for each destination mip (1..4).
  const mipSpreads = [0.045, 0.11, 0.24, 0.46] as const
  const mipBuffers: GPUBuffer[] = []
  const mipGroups: GPUBindGroup[] = []
  const mipSizes: number[] = []
  for (let m = 1; m < ENV_PROBE_MIPS; m++) {
    const dstSize = ENV_PROBE_SIZE >> m
    mipSizes.push(dstSize)
    const uBuf = device.createBuffer({
      label: `env-probe-pf-u-mip${m}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    })
    new Float32Array(uBuf.getMappedRange()).set([dstSize, m - 1, mipSpreads[m - 1] ?? 0.3, 0])
    uBuf.unmap()
    mipBuffers.push(uBuf)
    const scratchView = scratchTexture.createView({
      label: `env-probe-scratch-mip${m}`,
      dimension: '2d-array',
      baseMipLevel: m - 1,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: ENV_PROBE_FACES,
    })
    mipGroups.push(device.createBindGroup({
      label: `env-probe-pf-bg-mip${m}`,
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: cubeView },
        { binding: 2, resource: sampler },
        { binding: 3, resource: scratchView },
      ],
    }))
  }

  let warmed = false
  let nextFace = 0
  let warmups = 0
  let faceUpdates = 0
  let lastTraceFaces = 0
  let lastPos: [number, number, number] = [NaN, NaN, NaN]
  let lastSun: [number, number, number] = [NaN, NaN, NaN]
  let lastDay = NaN
  let lastFog = NaN
  let lastRain = NaN
  let lastCloud = NaN
  let destroyed = false

  return {
    cubeTexture,
    cubeView,
    mip0StorageView,
    sampler,
    paramsBuffer,
    get ready() { return warmed && !destroyed },
    get stats(): EnvProbeStats {
      return {
        active: warmed && !destroyed,
        warmed,
        size: ENV_PROBE_SIZE,
        mips: ENV_PROBE_MIPS,
        cubemapBytes: ENV_PROBE_CUBEMAP_BYTES,
        scratchBytes: ENV_PROBE_SCRATCH_BYTES,
        vramBytes: ENV_PROBE_VRAM_BYTES,
        warmups,
        faceUpdates,
        lastTraceFaces,
        nextFace,
      }
    },
    plan(input) {
      const wx = input.worldPos[0]
      const wy = input.worldPos[1]
      const wz = input.worldPos[2]
      const moved = !Number.isFinite(lastPos[0])
        || Math.hypot(wx - lastPos[0], wy - lastPos[1], wz - lastPos[2]) > ENV_PROBE_MOVE_THRESHOLD
      const sunChanged = !Number.isFinite(lastSun[0])
        || Math.hypot(input.sunDir[0] - lastSun[0], input.sunDir[1] - lastSun[1], input.sunDir[2] - lastSun[2]) > 0.04
        || Math.abs(input.day - lastDay) > 0.04
        || Math.abs(input.fog - lastFog) > 0.04
        || Math.abs(input.rain - lastRain) > 0.04
        || Math.abs(input.cloud - lastCloud) > 0.05
      const isWarmup = !warmed || input.cameraCut || moved || sunChanged
      const faceStart = isWarmup ? 0 : nextFace
      const faceCount = isWarmup ? ENV_PROBE_FACES : 1
      if (isWarmup) {
        warmed = true
        nextFace = 0
        warmups++
        lastPos = [wx, wy, wz]
        lastSun = [input.sunDir[0], input.sunDir[1], input.sunDir[2]]
        lastDay = input.day
        lastFog = input.fog
        lastRain = input.rain
        lastCloud = input.cloud
      } else {
        nextFace = (nextFace + 1) % ENV_PROBE_FACES
      }
      faceUpdates += faceCount
      lastTraceFaces = faceCount
      const s = input.fineScale
      const originAnchorRel: [number, number, number] = [
        wx * s - input.anchor[0],
        wy * s - input.anchor[1],
        wz * s - input.anchor[2],
      ]
      return { faceStart, faceCount, isWarmup, originAnchorRel }
    },
    writeParams(originAnchorRel, faceStart, faceCount, shadows, fogLvl, fogTint, t0 = ENV_PROBE_T0) {
      paramsF32[0] = originAnchorRel[0]
      paramsF32[1] = originAnchorRel[1]
      paramsF32[2] = originAnchorRel[2]
      paramsF32[3] = t0
      paramsU32[4] = faceStart >>> 0
      paramsU32[5] = faceCount >>> 0
      paramsU32[6] = shadows ? 1 : 0
      paramsU32[7] = 0
      paramsF32[8] = fogLvl
      paramsF32[9] = fogTint[0]
      paramsF32[10] = fogTint[1]
      paramsF32[11] = fogTint[2]
      device.queue.writeBuffer(paramsBuffer, 0, paramsRaw)
    },
    prefilterMips(encoder) {
      if (destroyed) return
      for (let i = 0; i < mipGroups.length; i++) {
        const dstMip = i + 1
        const dstSize = mipSizes[i]!
        const wg = Math.max(1, (dstSize + 7) >> 3)
        const pass = encoder.beginComputePass({ label: `env-probe-prefilter-mip${dstMip}` })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, mipGroups[i]!)
        pass.dispatchWorkgroups(wg, wg, ENV_PROBE_FACES)
        pass.end()
        encoder.copyTextureToTexture(
          { texture: scratchTexture, mipLevel: i },
          { texture: cubeTexture, mipLevel: dstMip },
          [dstSize, dstSize, ENV_PROBE_FACES],
        )
      }
    },
    invalidate() {
      warmed = false
      nextFace = 0
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      cubeTexture.destroy()
      scratchTexture.destroy()
      paramsBuffer.destroy()
      for (const b of mipBuffers) b.destroy()
    },
  }
}

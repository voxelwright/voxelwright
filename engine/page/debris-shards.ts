// Phase 4C (#1778): Cosmetic 3D Instanced Chipped GPU Debris Shards (~0.2–0.5 ms GPU budget).
//
// Pre-baked chipped 3D micro-meshes (6 archetypes, 20 triangles = 60 indices each) rendered in ONE
// `drawIndexedIndirect` call, inheriting 32-bit `SurfaceAttr` (RGB565 albedo, roughness, metallic,
// emissive, translucent) from struck voxels:
//   - Per-shard vertex lighting: samples `sunMap` (`texture_2d_array<f32>`) + L2 `skySh[0..8]`
//     spherical harmonics + GGX-style HDR specular sun glints & HDR emissive glow in the vertex stage.
//   - Compute physics (`@workgroup_size(64)`): gravity, 3D quaternion spin, collision against reversed-Z
//     `depthTex` + paged L0 occupancy,
//     material-specific bounce & friction, 5–10 s resting rubble lock before smooth fade/shrink,
//     6-plane frustum culling, and `< ~1 px` sub-pixel culling in compute.
//   - Continuous `taa-reactive` weight output (high for spinning/glinting shards, low for resting rubble).
//
// Baseline WebGPU only: <= 8 storage buffers per stage (7 compute, 4 render), deterministic WGSL.

import { FAR, NEAR, shader } from '../probe/gpu.ts'
import {
  buildShardMicroMeshes,
  packShardSurfaceAttr,
  SHARD_INDEX_COUNT,
  SHARD_MESH_CONCRETE,
  SHARD_MESH_COUNT,
  SHARD_MESH_EMBER,
  SHARD_MESH_GLASS,
  SHARD_MESH_MASONRY,
  SHARD_MESH_STEEL,
  SHARD_MESH_TRIS,
  SHARD_MESH_WOOD,
  surfaceAttrFromVoxel,
  type ShardMeshId,
} from './debris-shards-mesh.ts'
import {
  SHARD_COMPUTE_SUBGROUPS_WGSL,
  SHARD_COMPUTE_WGSL,
  SHARD_RENDER_REACTIVE_WGSL,
  SHARD_RENDER_WGSL,
} from './debris-shards-wgsl.ts'
import type { DebrisMaterial, GpuCamera, Vec3, VoxelCollisionWorld } from './gpu-particles.ts'
import { writeFrustumPlanesFromCamera } from './gpu-particles.ts'
import { LIGHTS_BYTES } from './lights.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
import { REACTIVE_FORMAT } from './taa.ts'

export {
  buildShardMicroMeshes,
  packShardSurfaceAttr,
  SHARD_COMPUTE_SUBGROUPS_WGSL,
  SHARD_COMPUTE_WGSL,
  SHARD_INDEX_COUNT,
  SHARD_MESH_CONCRETE,
  SHARD_MESH_COUNT,
  SHARD_MESH_EMBER,
  SHARD_MESH_GLASS,
  SHARD_MESH_MASONRY,
  SHARD_MESH_STEEL,
  SHARD_MESH_TRIS,
  SHARD_MESH_WOOD,
  SHARD_RENDER_REACTIVE_WGSL,
  SHARD_RENDER_WGSL,
  surfaceAttrFromVoxel,
}
export type { ShardMeshId }

// ── Public Constants & Types ────────────────────────────────────────────────

export const DEFAULT_SHARD_CAPACITY = 8192

const SHARD_STRIDE_WORDS = 16 // 64 bytes (1 cache line per shard)
const SHARD_STRIDE_BYTES = 64
const SHARD_UNIFORM_BYTES = 416 // 26 * vec4 (16-byte aligned; includes sunDrawn0/1 tile masks and the night fill)
const DRAW_INDEXED_INDIRECT_BYTES = 20 // 5 * u32: indexCount, instanceCount, firstIndex, baseVertex, firstInstance

export interface ShardSunLighting {
  /** Sun map texture array view (`march.sun.all`, `texture_2d_array<f32>`). */
  readonly sunMap: GPUTextureView
  /** Sun shadow map basis U axis (`march.sun.u`). */
  readonly sunU: Vec3
  /** Sun shadow map basis V axis (`march.sun.v`). */
  readonly sunV: Vec3
  /** Anchor offset along sun (`dot(anchor, sunDir)`). */
  readonly sunFar: number
  /** Wrapped tile origin `[baseU, baseV]` for `sunLayer` (`march.sun.tell(layer, anchor).base`). */
  readonly sunBase: readonly [number, number]
  /** Texel scale for `sunLayer` (`1 / (1 << sunLayer)`). */
  readonly sunScale: number
  /** Sun map side in texels (`512` or `1024`). */
  readonly sunSide: number
  /** Valid half-extent in texels around eye (`SUN_AROUND * SUN_TILE - 2`). */
  readonly sunAroundTexels: number
  /** Sun map array layer index (`0..levels-1`). */
  readonly sunLayer: number
  /** Linear HDR directional sun light color (default warm daylight `[2.6, 2.35, 1.95]`). */
  readonly sunColor?: Vec3
  /** Optional 256-bit (8 x u32) drawn-tile validity mask (`march.sun.tell(layer, anchor).drawn`); omitted treats all tiles as valid. */
  readonly drawn?: Uint32Array | null
}

export interface ShardBurstOptions {
  /** World-space impact/blast center in 10 cm cells. */
  readonly center: Vec3
  /** Impact/blast radius in 10 cm cells. */
  readonly radius: number
  /** Number of 3D chipped shards to emit. */
  readonly count: number
  /** Material archetype selector (default `'mixed'`). */
  readonly material?: DebrisMaterial | 'wood' | 'ember'
  /** Optional raw 32-bit `SurfaceAttr` inherited directly from the struck voxel (`paged/surface.rs` layout). */
  readonly surfaceAttr?: number
  /** Optional legacy 16-bit `Kind` of the struck voxel (used to derive `SurfaceAttr` + mesh archetype). */
  readonly struckKind?: number
  /** Optional linear RGB albedo override `[r, g, b]` inherited from the struck surface. */
  readonly color?: Vec3
  /** Optional outward surface normal bias. */
  readonly normal?: Vec3
  /** Base ejection speed in cells/s. */
  readonly speed?: number
  /** Optional explicit mesh archetype override (`0..5`). */
  readonly meshId?: ShardMeshId
  /** Minimum resting lifetime in seconds (default `5.0`, clamped `5..10` unless overridden). */
  readonly minLife?: number
  /** Maximum resting lifetime in seconds (default `10.0`). */
  readonly maxLife?: number
  /** Optional linear scale multiplier for shard radii in cells (default `1.0`). */
  readonly sizeScale?: number
}

export interface DebrisShardsStepOptions {
  readonly dt: number
  readonly camera: GpuCamera
  readonly viewport: readonly [number, number]
  readonly near?: number
  readonly far?: number
  readonly gravity?: number
  readonly groundY?: number
  readonly groundBounce?: boolean
  readonly collisionDepth?: GPUTextureView
  readonly screenBounce?: boolean
  readonly voxelWorld?: VoxelCollisionWorld | null
  readonly anchor?: Vec3
  readonly sun?: Vec3
  readonly day?: number
  readonly sunLighting?: ShardSunLighting | null
  /** The march's night fill, linear (`overlayAmbient`); nothing without it. */
  readonly nightFill?: readonly number[] | null
  readonly frustumCull?: boolean
  /** Minimum projected pixel diameter before compute sub-pixel culling (default `1.0` px). */
  readonly minPixelSize?: number
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface DebrisShardsDrawOptions {
  /** Scene reversed-Z `depth32float` texture view (`TEXTURE_BINDING`). */
  readonly depth: GPUTextureView
  /** True when the active render pass includes the `r8unorm` `taa-reactive` second attachment. */
  readonly withReactive?: boolean
  /** Optional `sunMap` (`texture_2d_array<f32>`) sampled in the vertex stage. */
  readonly sunMap?: GPUTextureView | null
  /** Optional L2 `skySh` (`array<vec4f, 9>` storage buffer) evaluated in the vertex stage. */
  readonly skySh?: GPUBuffer | null
  /** The march's lamps (`march.localLights.buffer`); without them no lamp reaches a shard. */
  readonly localLights?: GPUBuffer | null
}

// ── Runtime Controller ──────────────────────────────────────────────────────

export interface DebrisShardsSystem {
  readonly capacity: number
  readonly maxSpawnsPerFrame: number
  readonly shardBuffer: GPUBuffer
  readonly visibleShardsBuffer: GPUBuffer
  readonly indirectBuffer: GPUBuffer
  readonly meshBuffer: GPUBuffer
  readonly indexBuffer: GPUBuffer
  readonly active: boolean
  readonly dispatches: number
  setAnchor(anchor: Vec3): void
  emitShardRaw(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    life: number,
    scale: number,
    surfaceAttr: number,
    meshId: ShardMeshId,
    ox: number, oy: number, oz: number,
    seed: number,
    fadeSeconds?: number,
  ): boolean
  emitShardBurst(opts: ShardBurstOptions): number
  step(encoder: GPUCommandEncoder, opts: DebrisShardsStepOptions): void
  draw(renderPass: GPURenderPassEncoder, opts: DebrisShardsDrawOptions): void
  /** Exercises spawn, step, reactive, and plain render pipelines on hidden warmup targets and clears all GPU state (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly reactiveView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly width: number
      readonly height: number
    },
  ): boolean
  clear(encoder: GPUCommandEncoder): void
  destroy(): void
}

function nextPow2(n: number, minVal: number, maxVal: number): number {
  const clamped = Math.max(minVal, Math.min(maxVal, Math.floor(n)))
  let p = 1
  while (p < clamped) p <<= 1
  return p
}

export async function createDebrisShards(
  device: GPUDevice,
  options: {
    capacity?: number
    maxSpawnsPerFrame?: number
    colorFormat?: GPUTextureFormat
    depthAttachmentFormat?: GPUTextureFormat
    reactiveTarget?: boolean
    useSubgroups?: boolean
  } = {},
): Promise<DebrisShardsSystem> {
  const capacity = nextPow2(options.capacity ?? DEFAULT_SHARD_CAPACITY, 64, 65536)
  const capacityMask = capacity - 1
  const maxSpawnsPerFrame = Math.max(64, Math.min(capacity, Math.floor(options.maxSpawnsPerFrame ?? Math.min(capacity, 4096))))
  const colorFormat = options.colorFormat ?? 'rgba16float'
  const depthFormat = options.depthAttachmentFormat
  const useSubgroups = Boolean(options.useSubgroups)

  const uniformBuffer = device.createBuffer({
    label: 'debris-shards-uniforms',
    size: SHARD_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shardBuffer = device.createBuffer({
    label: 'debris-shards-storage',
    size: capacity * SHARD_STRIDE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const spawnBuffer = device.createBuffer({
    label: 'debris-shards-spawns',
    size: maxSpawnsPerFrame * SHARD_STRIDE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const simStateBuffer = device.createBuffer({
    label: 'debris-shards-sim-state',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const visibleShardsBuffer = device.createBuffer({
    label: 'debris-shards-visible-indices',
    size: capacity * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  const indirectBuffer = device.createBuffer({
    label: 'debris-shards-indirect-args',
    size: DRAW_INDEXED_INDIRECT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  // Only instanceCount changes. Reset that word in the command stream, preserving indexCount.
  const indirectReset = new Uint32Array([SHARD_INDEX_COUNT, 0, 0, 0, 0])
  device.queue.writeBuffer(indirectBuffer, 0, indirectReset)

  // Upload pre-baked chipped 3D micro-meshes (6 archetypes x 20 triangles) once.
  const built = buildShardMicroMeshes()
  const meshBuffer = device.createBuffer({
    label: 'debris-shards-micro-meshes',
    size: built.vertices.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(meshBuffer, 0, built.vertices)

  const indexBuffer = device.createBuffer({
    label: 'debris-shards-indices',
    size: built.indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(indexBuffer, 0, built.indices)

  // Fallbacks so callers without a full Marcher / voxel world / sunMap / skySh still bind cleanly.
  const dummyDepthTex = device.createTexture({
    label: 'debris-shards-dummy-depth',
    size: [1, 1],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const dummyDepthView = dummyDepthTex.createView()

  const dummyVoxelPool = device.createBuffer({
    label: 'debris-shards-dummy-vpool',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })
  const dummyVoxelTop = device.createBuffer({
    label: 'debris-shards-dummy-vtop',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })

  // Fallback 1x1x1 r32float sunMap (depth = -1e9 => always sunlit).
  const dummySunTex = device.createTexture({
    label: 'debris-shards-dummy-sunmap',
    size: [1, 1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummySunTex },
    new Float32Array([-1e9]),
    { bytesPerRow: 4 },
    [1, 1, 1],
  )
  const dummySunView = dummySunTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 1 })

  // Fallback L2 Sky SH irradiance (bright open daylight sky dome).
  const dummySkySh = device.createBuffer({
    label: 'debris-shards-dummy-skysh',
    size: 9 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const defaultSh = new Float32Array(9 * 4)
  defaultSh[0] = 1.15; defaultSh[1] = 1.35; defaultSh[2] = 1.72 // L00 ambient sky
  defaultSh[4] = 0.28; defaultSh[5] = 0.36; defaultSh[6] = 0.52 // L1-1 (+Y zenith bias)
  device.queue.writeBuffer(dummySkySh, 0, defaultSh)

  const dummyLights = device.createBuffer({
    label: 'debris-shards-dummy-lights',
    size: LIGHTS_BYTES,
    usage: GPUBufferUsage.UNIFORM,
  })

  const computeBGL = device.createBindGroupLayout({
    label: 'debris-shards-compute-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })
  const renderBGL = device.createBindGroupLayout({
    label: 'debris-shards-render-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 6, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ],
  })

  const computeLayout = device.createPipelineLayout({ label: 'debris-shards-compute-pl', bindGroupLayouts: [computeBGL] })
  const renderLayout = device.createPipelineLayout({ label: 'debris-shards-render-pl', bindGroupLayouts: [renderBGL] })

  const [computeMod, renderMod, reactiveMod] = await Promise.all([
    shader(device, useSubgroups ? 'debris-shards-compute-sg' : 'debris-shards-compute-wg', useSubgroups ? SHARD_COMPUTE_SUBGROUPS_WGSL : SHARD_COMPUTE_WGSL),
    shader(device, 'debris-shards-render', SHARD_RENDER_WGSL),
    options.reactiveTarget ? shader(device, 'debris-shards-render-reactive', SHARD_RENDER_REACTIVE_WGSL) : Promise.resolve(null),
  ])

  const blend: GPUBlendState = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const reactiveBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
  }
  const depthStencil = depthFormat ? { format: depthFormat, depthWriteEnabled: false, depthCompare: 'always' as const } : undefined

  const [spawnPipe, stepPipe, renderPipe, renderReactivePipe] = await Promise.all([
    createComputePipelineAsync(device, { label: 'debris-shards-spawn', layout: computeLayout, compute: { module: computeMod, entryPoint: 'cs_shard_spawn' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'debris-shards-step', layout: computeLayout, compute: { module: computeMod, entryPoint: 'cs_shard_step' } }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'debris-shards-render',
      layout: renderLayout,
      vertex: { module: renderMod, entryPoint: 'vs_shard' },
      fragment: { module: renderMod, entryPoint: 'fs_shard', targets: [{ format: colorFormat, blend }] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      ...(depthStencil ? { depthStencil } : {}),
    }, { warmPhase: 'first5m' }),
    reactiveMod
      ? createRenderPipelineAsync(device, {
          label: 'debris-shards-render-reactive',
          layout: renderLayout,
          vertex: { module: reactiveMod, entryPoint: 'vs_shard' },
          fragment: {
            module: reactiveMod,
            entryPoint: 'fs_shard',
            targets: [
              { format: colorFormat, blend },
              { format: REACTIVE_FORMAT, blend: reactiveBlend },
            ],
          },
          primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          ...(depthStencil ? { depthStencil } : {}),
        }, { warmPhase: 'first5m' })
      : Promise.resolve(null),
  ])

  const uniformAb = new ArrayBuffer(SHARD_UNIFORM_BYTES)
  const uniformF32 = new Float32Array(uniformAb)
  const uniformU32 = new Uint32Array(uniformAb)
  const uniformI32 = new Int32Array(uniformAb)

  const spawnAb = new ArrayBuffer(maxSpawnsPerFrame * SHARD_STRIDE_BYTES)
  const spawnF32 = new Float32Array(spawnAb)
  const spawnU32 = new Uint32Array(spawnAb)

  // Float16 packer for `meta.y = pack2x16float(scale, restAge)` on CPU spawn.
  const f32Tmp = new Float32Array(1)
  const u32Tmp = new Uint32Array(f32Tmp.buffer)
  function floatToF16Bits(val: number): number {
    f32Tmp[0] = val
    const x = u32Tmp[0]
    const sign = (x >>> 16) & 0x8000
    let exp = ((x >>> 23) & 0xff) - 112
    const mant = x & 0x7fffff
    if (exp <= 0) return sign
    if (exp >= 31) return sign | 0x7c00
    return sign | (exp << 10) | (mant >>> 13)
  }
  function packSnorm8(v: number): number {
    const q = Math.max(-127, Math.min(127, Math.round(Math.max(-1, Math.min(1, v)) * 127)))
    return q & 0xff
  }

  let destroyed = false
  let pendingSpawns = 0
  let simTime = 0
  let liveUntil = -1
  let dispatches = 0
  let seedState = 0x4c177829
  let anchorX = 0, anchorY = 0, anchorZ = 0
  let prevAnchorX = 0, prevAnchorY = 0, prevAnchorZ = 0

  let cachedComputeDepth: GPUTextureView | null = null
  let cachedVoxelPool: GPUBuffer | null = null
  let cachedVoxelTop: GPUBuffer | null = null
  let cachedComputeBG: GPUBindGroup | null = null
  let cachedRenderDepth: GPUTextureView | null = null
  let cachedSunView: GPUTextureView | null = null
  let cachedSkySh: GPUBuffer | null = null
  let cachedLights: GPUBuffer | null = null
  let cachedRenderBG: GPUBindGroup | null = null

  const relCamScratch = {
    eye: [0, 0, 0] as [number, number, number],
    forward: [0, 0, -1] as Vec3,
    right: [1, 0, 0] as Vec3,
    up: [0, 1, 0] as Vec3,
    tanHalf: 1,
  }

  function getComputeBG(depthView: GPUTextureView, vPool: GPUBuffer, vTop: GPUBuffer): GPUBindGroup {
    if (cachedComputeBG && cachedComputeDepth === depthView && cachedVoxelPool === vPool && cachedVoxelTop === vTop) {
      return cachedComputeBG
    }
    cachedComputeDepth = depthView
    cachedVoxelPool = vPool
    cachedVoxelTop = vTop
    cachedComputeBG = device.createBindGroup({
      label: 'debris-shards-compute-bg',
      layout: computeBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: spawnBuffer } },
        { binding: 3, resource: { buffer: simStateBuffer } },
        { binding: 4, resource: { buffer: visibleShardsBuffer } },
        { binding: 5, resource: { buffer: indirectBuffer } },
        { binding: 6, resource: depthView },
        { binding: 7, resource: { buffer: vPool } },
        { binding: 8, resource: { buffer: vTop } },
      ],
    })
    return cachedComputeBG
  }

  function getRenderBG(depthView: GPUTextureView, sunView: GPUTextureView, skyShBuf: GPUBuffer, lights: GPUBuffer): GPUBindGroup {
    if (cachedRenderBG && cachedRenderDepth === depthView && cachedSunView === sunView && cachedSkySh === skyShBuf && cachedLights === lights) {
      return cachedRenderBG
    }
    cachedRenderDepth = depthView
    cachedSunView = sunView
    cachedSkySh = skyShBuf
    cachedLights = lights
    cachedRenderBG = device.createBindGroup({
      label: 'debris-shards-render-bg',
      layout: renderBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: visibleShardsBuffer } },
        { binding: 3, resource: { buffer: meshBuffer } },
        { binding: 4, resource: { buffer: skyShBuf } },
        { binding: 5, resource: depthView },
        { binding: 6, resource: sunView },
        { binding: 7, resource: { buffer: lights } },
      ],
    })
    return cachedRenderBG
  }

  function setAnchor(anchor: Vec3): void {
    if (destroyed) return
    const dx = anchorX - anchor[0]
    const dy = anchorY - anchor[1]
    const dz = anchorZ - anchor[2]
    if (pendingSpawns > 0 && (dx !== 0 || dy !== 0 || dz !== 0)) {
      for (let i = 0; i < pendingSpawns; i++) {
        const o = i * SHARD_STRIDE_WORDS
        spawnF32[o + 0] += dx
        spawnF32[o + 1] += dy
        spawnF32[o + 2] += dz
      }
    }
    anchorX = anchor[0]; anchorY = anchor[1]; anchorZ = anchor[2]
  }

  function emitShardRaw(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    life: number,
    scale: number,
    surfaceAttr: number,
    meshId: ShardMeshId,
    ox: number, oy: number, oz: number,
    seed: number,
    fadeSeconds = 1.2,
  ): boolean {
    if (destroyed || pendingSpawns >= maxSpawnsPerFrame || life <= 0) return false
    const o = pendingSpawns * SHARD_STRIDE_WORDS
    // Deterministic initial unit quaternion from seed.
    const a1 = ((seed & 63) / 63) * Math.PI * 2
    const a2 = (((seed >>> 6) & 63) / 63) * Math.PI
    const a3 = (((seed >>> 12) & 63) / 63) * Math.PI * 2
    const c1 = Math.cos(a1 * 0.5), s1 = Math.sin(a1 * 0.5)
    const c2 = Math.cos(a2 * 0.5), s2 = Math.sin(a2 * 0.5)
    const c3 = Math.cos(a3 * 0.5), s3 = Math.sin(a3 * 0.5)
    const qx = s1 * c2 * c3 - c1 * s2 * s3
    const qy = c1 * s2 * c3 + s1 * c2 * s3
    const qz = c1 * c2 * s3 - s1 * s2 * c3
    const qw = c1 * c2 * c3 + s1 * s2 * s3
    const qInv = 1 / (Math.hypot(qx, qy, qz, qw) || 1)

    spawnF32[o + 0] = px - anchorX
    spawnF32[o + 1] = py - anchorY
    spawnF32[o + 2] = pz - anchorZ
    spawnF32[o + 3] = -1 // fresh marker
    spawnF32[o + 4] = vx
    spawnF32[o + 5] = vy
    spawnF32[o + 6] = vz
    spawnF32[o + 7] = life
    spawnF32[o + 8] = qx * qInv
    spawnF32[o + 9] = qy * qInv
    spawnF32[o + 10] = qz * qInv
    spawnF32[o + 11] = qw * qInv
    spawnU32[o + 12] = surfaceAttr >>> 0
    spawnU32[o + 13] = (floatToF16Bits(Math.max(0.08, scale)) | (floatToF16Bits(0.0) << 16)) >>> 0
    spawnU32[o + 14] = (
      packSnorm8(ox * 0.05)
      | (packSnorm8(oy * 0.05) << 8)
      | (packSnorm8(oz * 0.05) << 16)
    ) >>> 0
    const fadeTenths = Math.max(4, Math.min(40, Math.round(fadeSeconds * 10)))
    spawnU32[o + 15] = ((meshId & 7) | ((seed & 255) << 8) | (fadeTenths << 20)) >>> 0
    pendingSpawns++
    if (simTime + life > liveUntil) liveUntil = simTime + life
    return true
  }

  function emitShardBurst(opts: ShardBurstOptions): number {
    if (destroyed) return 0
    const count = Math.max(0, Math.min(opts.count | 0, maxSpawnsPerFrame - pendingSpawns))
    if (count <= 0) return 0
    const rad = Math.max(1.5, opts.radius)
    const baseSpeed = opts.speed ?? (44 + Math.min(rad * 3.8, 155))
    const mat = opts.material ?? 'mixed'
    const minLife = Math.max(0.5, opts.minLife ?? 5.0)
    const maxLife = Math.max(minLife, opts.maxLife ?? 10.0)
    const sizeMul = Math.max(0.25, opts.sizeScale ?? 1.0)
    const hasNormal = Boolean(opts.normal)
    const nx = opts.normal ? opts.normal[0] : 0
    const ny = opts.normal ? opts.normal[1] : 0.45
    const nz = opts.normal ? opts.normal[2] : 0
    const baseFromKind = opts.struckKind !== undefined ? surfaceAttrFromVoxel(opts.struckKind, opts.color) : null

    let emitted = 0
    for (let i = 0; i < count; i++) {
      seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0
      const u0 = (seedState & 0xffff) / 65535
      const u1 = ((seedState >>> 16) & 0xffff) / 65535
      seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0
      const u2 = (seedState & 0xffff) / 65535
      const u3 = ((seedState >>> 16) & 0xffff) / 65535

      const theta = u0 * Math.PI * 2
      const zSphere = u1 * 2 - 1
      const rPlane = Math.sqrt(Math.max(0, 1 - zSphere * zSphere))
      let dx = Math.cos(theta) * rPlane
      let dy = zSphere
      let dz = Math.sin(theta) * rPlane
      if (hasNormal) {
        dx = dx * 0.65 + nx * 0.95
        dy = dy * 0.65 + ny * 0.95
        dz = dz * 0.65 + nz * 0.95
      } else {
        dy = dy * 0.72 + 0.50
      }
      const dLen = Math.hypot(dx, dy, dz) || 1
      dx /= dLen; dy /= dLen; dz /= dLen

      const spawnR = rad * (0.12 + 0.65 * Math.cbrt(u2))
      const px = opts.center[0] + dx * spawnR
      const py = opts.center[1] + dy * spawnR
      const pz = opts.center[2] + dz * spawnR

      let meshId: ShardMeshId = opts.meshId ?? SHARD_MESH_CONCRETE
      let attr: number
      let scaleBase = 0.85

      if (opts.surfaceAttr !== undefined) {
        attr = opts.surfaceAttr >>> 0
        if (opts.meshId === undefined) {
          const mClass = (attr >>> 16) & 15
          meshId = mClass === 11 ? SHARD_MESH_GLASS
            : mClass === 12 ? SHARD_MESH_STEEL
            : mClass === 10 ? SHARD_MESH_WOOD
            : mClass === 8 || mClass === 9 ? SHARD_MESH_MASONRY
            : mClass === 15 ? SHARD_MESH_EMBER
            : SHARD_MESH_CONCRETE
        }
        scaleBase = meshId === SHARD_MESH_WOOD ? 0.95 : 0.85
      } else if (baseFromKind && mat === 'mixed' && u3 >= 0.25) {
        attr = baseFromKind.attr
        meshId = opts.meshId ?? baseFromKind.meshId
        scaleBase = 0.88
      } else {
        let pick = mat
        if (mat === 'mixed') {
          if (u3 < 0.26) pick = 'brick'
          else if (u3 < 0.50) pick = 'concrete'
          else if (u3 < 0.70) pick = 'glass'
          else if (u3 < 0.84) pick = 'metal'
          else if (u3 < 0.94) pick = 'wood'
          else pick = 'ember'
        }
        const shade = 0.82 + 0.30 * u0
        if (pick === 'glass') {
          meshId = opts.meshId ?? SHARD_MESH_GLASS
          attr = packShardSurfaceAttr(0.72 * shade, 0.86 * shade, 0.94 * shade, 11, 0.06, 0.14, 0.0, true, true)
        } else if (pick === 'metal') {
          meshId = opts.meshId ?? SHARD_MESH_STEEL
          scaleBase = 0.82
          attr = packShardSurfaceAttr(0.66 * shade, 0.70 * shade, 0.75 * shade, 12, 0.24, 0.92, 0.0, true, false)
        } else if (pick === 'wood') {
          meshId = opts.meshId ?? SHARD_MESH_WOOD
          scaleBase = 0.96
          attr = packShardSurfaceAttr(0.56 * shade, 0.38 * shade, 0.22 * shade, 10, 0.72, 0.0, 0.0, true, false)
        } else if (pick === 'brick') {
          meshId = opts.meshId ?? SHARD_MESH_MASONRY
          scaleBase = 0.86
          attr = packShardSurfaceAttr(0.72 * shade, 0.34 * shade, 0.23 * shade, 8, 0.88, 0.0, 0.0, true, false)
        } else if (pick === 'ember' || pick === 'spark') {
          meshId = opts.meshId ?? SHARD_MESH_EMBER
          scaleBase = 0.54
          attr = packShardSurfaceAttr(1.0, 0.68, 0.24, 15, 0.22, 0.15, 3.6, true, false)
        } else {
          meshId = opts.meshId ?? SHARD_MESH_CONCRETE
          scaleBase = 0.90
          attr = packShardSurfaceAttr(0.56 * shade, 0.54 * shade, 0.51 * shade, 7, 0.84, 0.0, 0.0, true, false)
        }
      }

      const spd = baseSpeed * (0.42 + 1.05 * u2)
      const life = minLife + (maxLife - minLife) * u1
      // Glass breaks small: 3 to 11 cm across. As large as a brick's pieces, a car's window came apart in pale plates (#2591).
      const scale = (meshId === SHARD_MESH_GLASS ? 0.16 + 0.4 * u2 * u2 : scaleBase + 0.65 * u2) * sizeMul
      const ox = (u0 - 0.5) * 26.0
      const oy = (u1 - 0.5) * 26.0
      const oz = (u2 - 0.5) * 26.0
      if (emitShardRaw(px, py, pz, dx * spd, dy * spd + 12, dz * spd, life, scale, attr, meshId, ox, oy, oz, seedState, 1.2)) {
        emitted++
      }
    }
    return emitted
  }

  function step(encoder: GPUCommandEncoder, opts: DebrisShardsStepOptions): void {
    if (destroyed) return
    const dt = Math.max(0, opts.dt)
    simTime += dt

    // setAnchor moves staged spawns. Only existing GPU slots need the
    // shift from the last step (initially the implicit zero origin).
    if (opts.anchor) setAnchor(opts.anchor)
    const shiftX = prevAnchorX - anchorX
    const shiftY = prevAnchorY - anchorY
    const shiftZ = prevAnchorZ - anchorZ
    prevAnchorX = anchorX; prevAnchorY = anchorY; prevAnchorZ = anchorZ

    const spawnCount = pendingSpawns
    if (spawnCount > 0) {
      device.queue.writeBuffer(spawnBuffer, 0, spawnU32, 0, spawnCount * SHARD_STRIDE_WORDS)
      pendingSpawns = 0
    }

    const vw = Math.max(1, opts.viewport[0])
    const vh = Math.max(1, opts.viewport[1])
    const aspect = vw / vh
    const near = opts.near ?? NEAR
    const far = opts.far ?? FAR
    const cam = opts.camera
    const sun = opts.sun ?? [0.5088, 0.7632, 0.3976]
    const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1
    const vox = opts.voxelWorld ?? null
    const minPx = opts.minPixelSize ?? 1.0
    const flags =
      (opts.groundBounce !== false ? 1 : 0)
      | (opts.screenBounce && opts.collisionDepth ? 2 : 0)
      | (opts.frustumCull !== false ? 4 : 0)
      | (vox ? 8 : 0)
      | (minPx > 0 ? 32 : 0)

    const relEyeX = cam.eye[0] - anchorX
    const relEyeY = cam.eye[1] - anchorY
    const relEyeZ = cam.eye[2] - anchorZ

    const sl = opts.sunLighting ?? null
    const sunCol = sl?.sunColor ?? [2.6, 2.35, 1.95]

    // Pack ShardUniforms.
    uniformF32[0] = relEyeX; uniformF32[1] = relEyeY; uniformF32[2] = relEyeZ; uniformF32[3] = dt
    uniformF32[4] = cam.right[0]; uniformF32[5] = cam.right[1]; uniformF32[6] = cam.right[2]; uniformF32[7] = aspect
    uniformF32[8] = cam.up[0]; uniformF32[9] = cam.up[1]; uniformF32[10] = cam.up[2]; uniformF32[11] = cam.tanHalf
    uniformF32[12] = cam.forward[0]; uniformF32[13] = cam.forward[1]; uniformF32[14] = cam.forward[2]; uniformF32[15] = near
    uniformF32[16] = sun[0] / sunLen; uniformF32[17] = sun[1] / sunLen; uniformF32[18] = sun[2] / sunLen; uniformF32[19] = opts.day ?? 1
    uniformF32[20] = sl ? sl.sunU[0] : 1; uniformF32[21] = sl ? sl.sunU[1] : 0; uniformF32[22] = sl ? sl.sunU[2] : 0; uniformF32[23] = sl ? sl.sunFar : 0
    uniformF32[24] = sl ? sl.sunV[0] : 0; uniformF32[25] = sl ? sl.sunV[1] : 0; uniformF32[26] = sl ? sl.sunV[2] : 1; uniformF32[27] = sl ? sl.sunScale : 1
    uniformF32[28] = sl ? sl.sunBase[0] : 0; uniformF32[29] = sl ? sl.sunBase[1] : 0; uniformF32[30] = sl ? sl.sunSide : 1; uniformF32[31] = sl ? sl.sunAroundTexels : 1e6
    uniformF32[32] = sunCol[0]; uniformF32[33] = sunCol[1]; uniformF32[34] = sunCol[2]; uniformF32[35] = sl ? (sl.sunLayer & 255) + 256 : 0
    uniformF32[36] = opts.gravity ?? -98
    uniformF32[37] = (opts.groundY ?? 0) - anchorY
    uniformF32[38] = 12.0 // resting speed threshold (cells/s = 1.2 m/s)
    uniformF32[39] = simTime
    uniformF32[40] = vw; uniformF32[41] = vh; uniformF32[42] = far; uniformF32[43] = minPx
    uniformU32[44] = capacity; uniformU32[45] = capacityMask; uniformU32[46] = spawnCount; uniformU32[47] = flags

    relCamScratch.eye[0] = relEyeX; relCamScratch.eye[1] = relEyeY; relCamScratch.eye[2] = relEyeZ
    relCamScratch.forward = cam.forward; relCamScratch.right = cam.right; relCamScratch.up = cam.up; relCamScratch.tanHalf = cam.tanHalf
    writeFrustumPlanesFromCamera(uniformF32, 48, relCamScratch, aspect, near, far)

    uniformF32[72] = shiftX; uniformF32[73] = shiftY; uniformF32[74] = shiftZ; uniformF32[75] = 0
    if (vox) {
      uniformI32[76] = Math.round(vox.origin[0] - anchorX)
      uniformI32[77] = Math.round(vox.origin[1] - anchorY)
      uniformI32[78] = Math.round(vox.origin[2] - anchorZ)
      uniformI32[79] = vox.slots
      uniformU32[80] = vox.grid[0] * 64; uniformU32[81] = vox.grid[1] * 64; uniformU32[82] = vox.grid[2] * 64; uniformU32[83] = 0
      uniformU32[84] = vox.wrap[0]; uniformU32[85] = vox.wrap[1]; uniformU32[86] = vox.wrap[2]; uniformU32[87] = 0
      uniformU32[88] = vox.grid[0]; uniformU32[89] = vox.grid[1]; uniformU32[90] = vox.grid[2]; uniformU32[91] = 0
    } else {
      for (let i = 76; i < 92; i++) uniformU32[i] = 0
    }
    const drawn = sl?.drawn
    if (drawn && drawn.length >= 8) {
      for (let i = 0; i < 8; i++) uniformU32[92 + i] = drawn[i] >>> 0
    } else {
      for (let i = 0; i < 8; i++) uniformU32[92 + i] = 0xffffffff
    }

    for (let i = 0; i < 3; i++) uniformF32[100 + i] = opts.nightFill?.[i] ?? 0
    uniformF32[103] = 0

    device.queue.writeBuffer(uniformBuffer, 0, uniformU32)
    encoder.clearBuffer(indirectBuffer, 4, 4)

    const bg = getComputeBG(opts.collisionDepth ?? dummyDepthView, vox?.poolBuffer ?? dummyVoxelPool, vox?.topBuffer ?? dummyVoxelTop)
    const pass = encoder.beginComputePass({
      label: 'debris-shards-compute',
      ...(opts.timestampWrites ? { timestampWrites: opts.timestampWrites } : {}),
    })
    pass.setBindGroup(0, bg)
    if (spawnCount > 0) {
      pass.setPipeline(spawnPipe)
      pass.dispatchWorkgroups(Math.ceil(spawnCount / 64))
    }
    pass.setPipeline(stepPipe)
    pass.dispatchWorkgroups(Math.ceil(capacity / 64))
    pass.end()
    dispatches++
  }

  function draw(renderPass: GPURenderPassEncoder, opts: DebrisShardsDrawOptions): void {
    if (destroyed) return
    const pipe = opts.withReactive && renderReactivePipe ? renderReactivePipe : renderPipe
    renderPass.setPipeline(pipe)
    renderPass.setBindGroup(0, getRenderBG(opts.depth, opts.sunMap ?? dummySunView, opts.skySh ?? dummySkySh, opts.localLights ?? dummyLights))
    renderPass.setIndexBuffer(indexBuffer, 'uint32')
    renderPass.drawIndexedIndirect(indirectBuffer, 0)
  }

  function clear(encoder: GPUCommandEncoder): void {
    if (destroyed) return
    pendingSpawns = 0
    liveUntil = -1
    encoder.clearBuffer(shardBuffer)
    encoder.clearBuffer(simStateBuffer)
    encoder.clearBuffer(indirectBuffer, 4, 4)
  }

  function warmDraw(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly reactiveView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly width: number
      readonly height: number
    },
  ): boolean {
    if (destroyed) return false
    const prevPending = pendingSpawns
    const prevLiveUntil = liveUntil
    uniformF32.fill(0)
    uniformF32[0] = 0; uniformF32[1] = 0; uniformF32[2] = 0; uniformF32[3] = 1
    uniformF32[4] = 1; uniformF32[5] = 0; uniformF32[6] = 0; uniformF32[7] = ctx.width / Math.max(1, ctx.height)
    uniformF32[8] = 0; uniformF32[9] = 1; uniformF32[10] = 0; uniformF32[11] = 0.016
    uniformF32[12] = 0; uniformF32[13] = 0; uniformF32[14] = -1; uniformF32[15] = NEAR
    uniformF32[16] = 0; uniformF32[17] = 1; uniformF32[18] = 0; uniformF32[19] = 1
    uniformF32[36] = -98
    uniformF32[38] = 12.0
    uniformF32[40] = ctx.width; uniformF32[41] = ctx.height; uniformF32[42] = FAR; uniformF32[43] = 1
    uniformU32[44] = capacity; uniformU32[45] = capacityMask; uniformU32[46] = 1; uniformU32[47] = 0
    device.queue.writeBuffer(uniformBuffer, 0, uniformU32)
    encoder.clearBuffer(indirectBuffer, 4, 4)

    // One-off bind groups so the temporary warmup depthView is never cached past destruction.
    const tmpComputeBG = device.createBindGroup({
      label: 'warmup-debris-shards-compute-bg',
      layout: computeBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: spawnBuffer } },
        { binding: 3, resource: { buffer: simStateBuffer } },
        { binding: 4, resource: { buffer: visibleShardsBuffer } },
        { binding: 5, resource: { buffer: indirectBuffer } },
        { binding: 6, resource: ctx.depthView },
        { binding: 7, resource: { buffer: dummyVoxelPool } },
        { binding: 8, resource: { buffer: dummyVoxelTop } },
      ],
    })
    const tmpRenderBG = device.createBindGroup({
      label: 'warmup-debris-shards-render-bg',
      layout: renderBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: visibleShardsBuffer } },
        { binding: 3, resource: { buffer: meshBuffer } },
        { binding: 4, resource: { buffer: dummySkySh } },
        { binding: 5, resource: ctx.depthView },
        { binding: 6, resource: dummySunView },
        { binding: 7, resource: { buffer: dummyLights } },
      ],
    })
    const cpass = encoder.beginComputePass({ label: 'warmup-debris-shards-compute' })
    cpass.setBindGroup(0, tmpComputeBG)
    cpass.setPipeline(spawnPipe)
    cpass.dispatchWorkgroups(1)
    cpass.setPipeline(stepPipe)
    cpass.dispatchWorkgroups(1)
    cpass.end()

    const depthAttach = depthFormat
      ? { depthStencilAttachment: { view: ctx.depthView, depthReadOnly: true as const } }
      : {}
    if (renderReactivePipe) {
      const rpass = encoder.beginRenderPass({
        label: 'warmup-debris-shards-reactive',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.reactiveView, loadOp: 'load', storeOp: 'store' },
        ],
        ...depthAttach,
      })
      rpass.setPipeline(renderReactivePipe)
      rpass.setBindGroup(0, tmpRenderBG)
      rpass.setIndexBuffer(indexBuffer, 'uint32')
      rpass.drawIndexedIndirect(indirectBuffer, 0)
      rpass.end()
    }
    const cpassRender = encoder.beginRenderPass({
      label: 'warmup-debris-shards-render',
      colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
      ...depthAttach,
    })
    cpassRender.setPipeline(renderPipe)
    cpassRender.setBindGroup(0, tmpRenderBG)
    cpassRender.setIndexBuffer(indexBuffer, 'uint32')
    cpassRender.drawIndexedIndirect(indirectBuffer, 0)
    cpassRender.end()

    // Clear GPU buffers immediately on the same command encoder and restore CPU state untouched.
    clear(encoder)
    pendingSpawns = prevPending
    liveUntil = prevLiveUntil
    return true
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    uniformBuffer.destroy()
    shardBuffer.destroy()
    spawnBuffer.destroy()
    simStateBuffer.destroy()
    visibleShardsBuffer.destroy()
    indirectBuffer.destroy()
    meshBuffer.destroy()
    indexBuffer.destroy()
    dummyDepthTex.destroy()
    dummyVoxelPool.destroy()
    dummyVoxelTop.destroy()
    dummySunTex.destroy()
    dummySkySh.destroy()
    dummyLights.destroy()
  }

  return {
    capacity,
    maxSpawnsPerFrame,
    shardBuffer,
    visibleShardsBuffer,
    indirectBuffer,
    meshBuffer,
    indexBuffer,
    get active() { return !destroyed && (pendingSpawns > 0 || simTime < liveUntil + 0.1) },
    get dispatches() { return dispatches },
    setAnchor,
    emitShardRaw,
    emitShardBurst,
    step,
    draw,
    warmDraw,
    clear,
    destroy,
  }
}

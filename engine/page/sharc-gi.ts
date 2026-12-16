// Phase 6 (#1768): 32-bit WebGPU SHaRC (Spatial Hash Radiance Cache) + Split Radiance Cascades.
//
// Real-time multi-bounce dynamic GI over 1-2 cascades of the 4^3 paged brick hierarchy + optional
// 6-axis NAADF acceleration, with optional wavefront-sorted ray consumption (`cs_sharc_update_sorted`),
// tombstone-safe 4-slot linear probing, overflow-safe 256-sample atomic accumulation, world-locked
// edit-region invalidation, and grow-only dynamic viewport resizing.
import { FAR, NEAR } from '../probe/gpu.ts'
import { createComputePipeline } from './pipeline-registry.ts'
import { dtBlendAlpha } from './taa-config.ts'
import { fittedAllocationSize } from './target-fit.ts'
import {
  SHARC_ENTRY_BYTES,
  SHARC_MAX_EDIT_BOXES,
  SHARC_RESOLVE_WGSL,
  SHARC_TRACE_WGSL,
} from './sharc-gi-wgsl.ts'

export { SHARC_ENTRY_BYTES, SHARC_MAX_EDIT_BOXES } from './sharc-gi-wgsl.ts'

export interface SharcEditRegion {
  /** Center in world cells (anchor subtracted in f64 during dispatch, Rendering Rule 3). */
  readonly centerWorld: readonly [number, number, number]
  /** Radius in cells around the breach/edit to evict from SHaRC immediately. */
  readonly radiusCells: number
}

export interface SharcCamera {
  /** World-space camera eye in 10 cm cells (anchor subtracted in f64 before GPU upload). */
  readonly eyeWorld: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly tanHalf: number
  readonly aspect: number
  readonly near?: number
  readonly far?: number
}

export interface SharcDispatchInput {
  readonly depth: GPUTextureView
  readonly normal: GPUTextureView
  readonly albedo: GPUTextureView
  readonly brickOccBuffer: GPUBuffer
  readonly brickColorBuffer: GPUBuffer
  readonly naadfBuffer: GPUBuffer
  readonly renderSize: readonly [number, number]
  readonly camera: SharcCamera
  /** Anchor in integer cells (snapped to multiple of 64; defaults to `floor(eye / 64) * 64`). */
  readonly anchorCells?: readonly [number, number, number]
  /** World-space origin of Cascade 0 (L0, 4-cell bricks) in cells. */
  readonly gridOriginWorld: readonly [number, number, number]
  readonly brickCells?: number
  /** Optional world-space origin of Cascade 1 (L2, 16-cell bricks on ultra) in cells. */
  readonly gridOriginC1World?: readonly [number, number, number]
  readonly brickCellsC1?: number
  /** Optional wavefront-sorted secondary rays + indirect dispatch args from `WavefrontSecondaryRays.sortOnly()`. */
  readonly sortedRays?: {
    readonly raysBuffer: GPUBuffer
    readonly dispatchArgsBuffer: GPUBuffer
  }
  /** Optional pixel jitter offset `(jx, jy)`: full-res pixels when `fullRes` is set, else render-res pixels. */
  readonly jitter?: readonly [number, number]
  /** Optional full-resolution viewport `[w, h]` for exact odd-dimension UV matching with `gbuffer.ts`. */
  readonly fullRes?: readonly [number, number]
  readonly sunDir: readonly [number, number, number]
  readonly sunIrradiance: readonly [number, number, number]
  readonly skyZenith: readonly [number, number, number]
  readonly skyHorizon: readonly [number, number, number]
  readonly bounceFeedback?: number
  readonly maxRadiance?: number
  readonly rSplitCells?: number
  readonly spp?: 1 | 2
  readonly maxSteps?: number
  readonly baseCellCells?: number
  readonly maxSamples?: number
  readonly maxStaleFrames?: number
  readonly useNaadf?: boolean
  readonly normalUnorm?: boolean
  readonly enableSplitCascades?: boolean
  readonly frameIndex?: number
  /** Seconds since last frame (normalizes temporal EMA alpha; defaults to 1/60 s). */
  readonly dt?: number
  /** Active world-edit / destruction breach regions to evict from the radiance cache this frame. */
  readonly editRegions?: readonly SharcEditRegion[]
  readonly reset?: boolean
}

export interface SharcTiming {
  readonly update?: GPUComputePassTimestampWrites
  readonly resolve?: GPUComputePassTimestampWrites
  readonly query?: GPUComputePassTimestampWrites
}

export interface SharcGiOptions {
  /** Power-of-two hash table entries (e.g. 65536 on high = 2 MiB, 131072 on ultra = 4 MiB). */
  readonly capacity?: number
  readonly maxSize?: readonly [number, number]
}

export interface SharcGiStats {
  readonly capacity: number
  readonly tableBytes: number
  readonly maxSize: readonly [number, number]
  readonly frames: number
  readonly sortedUpdateFrames: number
  readonly resets: number
  readonly editEvictions: number
  readonly destroyed: boolean
}

/** Exact CPU mirror of `sharcMakeKey` hash stability for unit verification (including SF 516k/664k). */
export function sharcHashWorldCell(
  wx: number,
  wy: number,
  wz: number,
  face: number,
  lvl: number,
  tableMask: number,
): { readonly slot0: number; readonly sig: number } {
  const ux = wx >>> 0
  const uy = wy >>> 0
  const uz = wz >>> 0
  const f = face >>> 0
  const l = lvl >>> 0
  let hA = (Math.imul(ux, 73856093) ^ Math.imul(uy, 19349663) ^ Math.imul(uz, 83492791) ^ Math.imul(f, 2654435761) ^ Math.imul(l, 374761393)) >>> 0
  hA = Math.imul((hA ^ (hA >>> 16)) >>> 0, 0x45d9f3b) >>> 0
  hA = (hA ^ (hA >>> 16)) >>> 0

  let hB = (Math.imul(ux, 2246822519) ^ Math.imul(uy, 3266489917) ^ Math.imul(uz, 668265263) ^ Math.imul(f, 1597334677) ^ Math.imul(l, 2869860233)) >>> 0
  hB = Math.imul((hB ^ (hB >>> 15)) >>> 0, 0x2c1b3c6d) >>> 0
  hB = Math.imul((hB ^ (hB >>> 12)) >>> 0, 0x297a2d39) >>> 0
  const sig = ((hB ^ (hB >>> 15)) | 1) >>> 0
  return { slot0: (hA & tableMask) >>> 0, sig }
}

const SHARC_PARAMS_FLOATS = 76 // 19 x vec4 = 304 bytes
const SHARC_ALPHA_60HZ = 0.24

function nextPow2(n: number): number {
  let p = 1024
  while (p < n && p < 262_144) p <<= 1
  return p
}

export class SharcRadianceCache {
  private readonly device: GPUDevice
  readonly capacity: number
  private capW: number
  private capH: number
  readonly tableBuffer: GPUBuffer
  private outTex: GPUTexture
  private outView: GPUTextureView

  private readonly paramsBuf: GPUBuffer
  private readonly dummyRaysBuf: GPUBuffer
  private readonly dummyArgsBuf: GPUBuffer
  private readonly paramsRaw = new ArrayBuffer(SHARC_PARAMS_FLOATS * 4)
  private readonly paramsF32 = new Float32Array(this.paramsRaw)
  private readonly paramsU32 = new Uint32Array(this.paramsRaw)
  private readonly paramsI32 = new Int32Array(this.paramsRaw)

  private readonly traceLayout0: GPUBindGroupLayout
  private readonly traceLayout1: GPUBindGroupLayout
  private readonly resolveLayout: GPUBindGroupLayout
  private readonly updatePipe: GPUComputePipeline
  private readonly updateSortedPipe: GPUComputePipeline
  private readonly resolvePipe: GPUComputePipeline
  private readonly queryPipe: GPUComputePipeline
  private readonly resolveBg: GPUBindGroup

  private frameCounter = 0
  private sortedUpdateFrames = 0
  private resets = 0
  private editEvictions = 0
  private pendingReset = true
  private destroyed = false

  get maxSize(): readonly [number, number] { return [this.capW, this.capH] }
  get outputTexture(): GPUTexture { return this.outTex }
  get outputView(): GPUTextureView { return this.outView }

  constructor(device: GPUDevice, options?: SharcGiOptions) {
    this.device = device
    this.capacity = nextPow2(Math.max(1024, Math.round(options?.capacity ?? 65_536)))
    this.capW = Math.max(16, Math.round(options?.maxSize?.[0] ?? 960))
    this.capH = Math.max(16, Math.round(options?.maxSize?.[1] ?? 540))

    this.tableBuffer = device.createBuffer({
      label: 'phase6-sharc-table',
      size: this.capacity * SHARC_ENTRY_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    })
    this.outTex = device.createTexture({
      label: 'phase6-sharc-gi-out',
      size: [this.capW, this.capH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    this.outView = this.outTex.createView()

    this.paramsBuf = device.createBuffer({
      label: 'phase6-sharc-params',
      size: SHARC_PARAMS_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.dummyRaysBuf = device.createBuffer({
      label: 'phase6-sharc-dummy-rays',
      size: 32,
      usage: GPUBufferUsage.STORAGE,
    })
    this.dummyArgsBuf = device.createBuffer({
      label: 'phase6-sharc-dummy-args',
      size: 16,
      usage: GPUBufferUsage.STORAGE,
    })

    this.traceLayout0 = device.createBindGroupLayout({
      label: 'phase6-sharc-trace0-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    this.traceLayout1 = device.createBindGroupLayout({
      label: 'phase6-sharc-trace1-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    })
    this.resolveLayout = device.createBindGroupLayout({
      label: 'phase6-sharc-resolve-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })

    const traceMod = device.createShaderModule({ label: 'phase6-sharc-trace', code: SHARC_TRACE_WGSL })
    const resolveMod = device.createShaderModule({ label: 'phase6-sharc-resolve', code: SHARC_RESOLVE_WGSL })

    const tracePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.traceLayout0, this.traceLayout1] })
    const resolvePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.resolveLayout] })

    this.updatePipe = createComputePipeline(device, {
      label: 'phase6-sharc-update',
      layout: tracePipeLayout,
      compute: { module: traceMod, entryPoint: 'cs_sharc_update' },
    }, { warmPhase: 'lazy' })
    this.updateSortedPipe = createComputePipeline(device, {
      label: 'phase6-sharc-update-sorted',
      layout: tracePipeLayout,
      compute: { module: traceMod, entryPoint: 'cs_sharc_update_sorted' },
    }, { warmPhase: 'lazy' })
    this.queryPipe = createComputePipeline(device, {
      label: 'phase6-sharc-query',
      layout: tracePipeLayout,
      compute: { module: traceMod, entryPoint: 'cs_sharc_query' },
    }, { warmPhase: 'lazy' })
    this.resolvePipe = createComputePipeline(device, {
      label: 'phase6-sharc-resolve',
      layout: resolvePipeLayout,
      compute: { module: resolveMod, entryPoint: 'cs_sharc_resolve' },
    }, { warmPhase: 'lazy' })

    this.resolveBg = device.createBindGroup({
      label: 'phase6-sharc-resolve-bg',
      layout: this.resolveLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.tableBuffer } },
      ],
    })
  }

  /** Resize output texture (grow-only in same orientation; re-fits exact on aspect flip, #1733, #1768). */
  ensureSize(reqW: number, reqH: number): void {
    if (this.destroyed) return
    const maxDim = Math.min(4095, this.device.limits?.maxTextureDimension2D ?? 4095)
    const clampedW = Math.max(1, Math.min(maxDim, Math.round(reqW)))
    const clampedH = Math.max(1, Math.min(maxDim, Math.round(reqH)))
    if (clampedW <= this.capW && clampedH <= this.capH) return
    const { size } = fittedAllocationSize([this.capW, this.capH], [clampedW, clampedH])
    this.capW = size[0]
    this.capH = size[1]
    this.outTex.destroy()
    this.outTex = this.device.createTexture({
      label: 'phase6-sharc-gi-out',
      size: [this.capW, this.capH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    this.outView = this.outTex.createView()
  }

  /** Schedules a full 32-bit hash table clear on the next dispatch (camera cut, teleport, hour jump). */
  reset(): void {
    this.pendingReset = true
  }

  /**
   * Executes one frame of 32-bit WebGPU SHaRC + Split Radiance Cascades:
   *   (optional reset) -> Pass 1 `cs_sharc_update` (or `cs_sharc_update_sorted`) -> Pass 2 `cs_sharc_resolve` -> Pass 3 `cs_sharc_query`.
   */
  dispatch(encoder: GPUCommandEncoder, input: SharcDispatchInput, timing?: SharcTiming): GPUTextureView {
    if (this.destroyed) return this.outView
    this.ensureSize(input.renderSize[0], input.renderSize[1])
    const w = Math.max(1, Math.min(this.capW, Math.round(input.renderSize[0])))
    const h = Math.max(1, Math.min(this.capH, Math.round(input.renderSize[1])))
    const doReset = Boolean(input.reset || this.pendingReset)
    if (doReset) {
      this.pendingReset = false
      this.resets++
    }

    // Snap anchor to multiple of 64 in f64 (Rendering Rule 3: exact integer cell shift at SF 516k/664k).
    const eyeW = input.camera.eyeWorld
    const ax = input.anchorCells ? Math.floor(input.anchorCells[0] / 64) * 64 : Math.floor(eyeW[0] / 64) * 64
    const ay = input.anchorCells ? Math.floor(input.anchorCells[1] / 64) * 64 : Math.floor(eyeW[1] / 64) * 64
    const az = input.anchorCells ? Math.floor(input.anchorCells[2] / 64) * 64 : Math.floor(eyeW[2] / 64) * 64

    const f = this.paramsF32
    const u = this.paramsU32
    const i = this.paramsI32
    const cam = input.camera

    f[0] = w; f[1] = h; f[2] = 1 / w; f[3] = 1 / h
    f[4] = eyeW[0] - ax; f[5] = eyeW[1] - ay; f[6] = eyeW[2] - az; f[7] = cam.near ?? NEAR
    f[8] = cam.forward[0]; f[9] = cam.forward[1]; f[10] = cam.forward[2]; f[11] = cam.far ?? FAR
    f[12] = cam.right[0]; f[13] = cam.right[1]; f[14] = cam.right[2]; f[15] = cam.tanHalf
    f[16] = cam.up[0]; f[17] = cam.up[1]; f[18] = cam.up[2]; f[19] = cam.aspect
    f[20] = input.gridOriginWorld[0] - ax
    f[21] = input.gridOriginWorld[1] - ay
    f[22] = input.gridOriginWorld[2] - az
    f[23] = input.brickCells ?? 4

    if (input.gridOriginC1World && (input.brickCellsC1 ?? 16) > 0) {
      f[24] = input.gridOriginC1World[0] - ax
      f[25] = input.gridOriginC1World[1] - ay
      f[26] = input.gridOriginC1World[2] - az
      f[27] = input.brickCellsC1 ?? 16
    } else {
      f[24] = 0; f[25] = 0; f[26] = 0; f[27] = 0
    }

    i[28] = ax | 0
    i[29] = ay | 0
    i[30] = az | 0
    i[31] = (this.capacity - 1) | 0

    f[32] = input.sunDir[0]; f[33] = input.sunDir[1]; f[34] = input.sunDir[2]
    f[35] = input.rSplitCells ?? 32.0
    f[36] = input.sunIrradiance[0]; f[37] = input.sunIrradiance[1]; f[38] = input.sunIrradiance[2]
    f[39] = Math.max(0, Math.min(0.85, input.bounceFeedback ?? 0.72))
    f[40] = input.skyZenith[0]; f[41] = input.skyZenith[1]; f[42] = input.skyZenith[2]
    f[43] = input.maxRadiance ?? 64.0
    f[44] = input.skyHorizon[0]; f[45] = input.skyHorizon[1]; f[46] = input.skyHorizon[2]
    f[47] = dtBlendAlpha(SHARC_ALPHA_60HZ, input.dt ?? 0)
    f[48] = input.jitter?.[0] ?? 0
    f[49] = input.jitter?.[1] ?? 0
    f[50] = input.fullRes ? Math.max(1, Math.round(input.fullRes[0])) : 0
    f[51] = input.fullRes ? Math.max(1, Math.round(input.fullRes[1])) : 0

    const frameIdx = (input.frameIndex ?? this.frameCounter) >>> 0
    this.frameCounter++
    const baseFlags =
      (input.useNaadf !== false ? 1 : 0)
      | (input.normalUnorm ? 2 : 0)
      | (input.enableSplitCascades !== false ? 4 : 0)
    u[52] = frameIdx
    u[53] = Math.max(1, Math.min(31, Math.round(input.maxSamples ?? 16)))
    u[54] = Math.max(1, Math.min(63, Math.round(input.maxStaleFrames ?? 24)))
    u[55] = baseFlags >>> 0

    const edits = input.editRegions ?? []
    const editCount = Math.min(SHARC_MAX_EDIT_BOXES, edits.length)
    if (editCount > 0) this.editEvictions += editCount
    u[56] = editCount
    u[57] = Math.max(1, Math.min(2, Math.round(input.spp ?? 1)))
    u[58] = Math.max(16, Math.min(192, Math.round(input.maxSteps ?? 96)))
    u[59] = Math.max(1, Math.min(16, Math.round(input.baseCellCells ?? 4)))

    for (let e = 0; e < SHARC_MAX_EDIT_BOXES; e++) {
      const off = 60 + e * 4
      if (e < editCount) {
        const er = edits[e]
        f[off] = er.centerWorld[0] - ax
        f[off + 1] = er.centerWorld[1] - ay
        f[off + 2] = er.centerWorld[2] - az
        f[off + 3] = Math.max(1.0, er.radiusCells)
      } else {
        f[off] = 0; f[off + 1] = 0; f[off + 2] = 0; f[off + 3] = 0
      }
    }

    const traceBg0 = this.device.createBindGroup({
      label: 'phase6-sharc-trace0-bg',
      layout: this.traceLayout0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: input.depth },
        { binding: 2, resource: input.normal },
        { binding: 3, resource: input.albedo },
        { binding: 4, resource: { buffer: input.brickOccBuffer } },
        { binding: 5, resource: { buffer: input.brickColorBuffer } },
        { binding: 6, resource: { buffer: input.naadfBuffer } },
        { binding: 7, resource: { buffer: this.tableBuffer } },
      ],
    })
    const traceBg1 = this.device.createBindGroup({
      label: 'phase6-sharc-trace1-bg',
      layout: this.traceLayout1,
      entries: [
        { binding: 0, resource: this.outView },
        { binding: 1, resource: { buffer: input.sortedRays?.raysBuffer ?? this.dummyRaysBuf } },
        { binding: 2, resource: { buffer: input.sortedRays?.dispatchArgsBuffer ?? this.dummyArgsBuf } },
      ],
    })

    if (doReset) {
      encoder.clearBuffer(this.tableBuffer, 0, this.capacity * SHARC_ENTRY_BYTES)
    }

    this.device.queue.writeBuffer(this.paramsBuf, 0, this.paramsRaw)

    // Pass 1: Update 32-bit SHaRC cache (wavefront-sorted indirect when provided, else 2D direct).
    const pUpd = encoder.beginComputePass({
      label: input.sortedRays ? 'phase6-sharc-update-sorted' : 'phase6-sharc-update',
      ...(timing?.update ? { timestampWrites: timing.update } : {}),
    })
    if (input.sortedRays) {
      pUpd.setPipeline(this.updateSortedPipe)
      pUpd.setBindGroup(0, traceBg0)
      pUpd.setBindGroup(1, traceBg1)
      pUpd.dispatchWorkgroupsIndirect(input.sortedRays.dispatchArgsBuffer, 0)
      this.sortedUpdateFrames++
    } else {
      pUpd.setPipeline(this.updatePipe)
      pUpd.setBindGroup(0, traceBg0)
      pUpd.setBindGroup(1, traceBg1)
      pUpd.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
    }
    pUpd.end()

    // Pass 2: Resolve atomic accumulators + world-locked edit eviction & tombstone cleanup.
    const pRes = encoder.beginComputePass({
      label: 'phase6-sharc-resolve',
      ...(timing?.resolve ? { timestampWrites: timing.resolve } : {}),
    })
    pRes.setPipeline(this.resolvePipe)
    pRes.setBindGroup(0, this.resolveBg)
    pRes.dispatchWorkgroups(Math.ceil(this.capacity / 64), 1, 1)
    pRes.end()

    // Pass 3: Split Radiance Cascades + SHaRC multi-bounce screen-space GI query.
    const pQry = encoder.beginComputePass({
      label: 'phase6-sharc-query',
      ...(timing?.query ? { timestampWrites: timing.query } : {}),
    })
    pQry.setPipeline(this.queryPipe)
    pQry.setBindGroup(0, traceBg0)
    pQry.setBindGroup(1, traceBg1)
    pQry.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
    pQry.end()

    return this.outView
  }

  stats(): SharcGiStats {
    return {
      capacity: this.capacity,
      tableBytes: this.capacity * SHARC_ENTRY_BYTES,
      maxSize: [this.capW, this.capH],
      frames: this.frameCounter,
      sortedUpdateFrames: this.sortedUpdateFrames,
      resets: this.resets,
      editEvictions: this.editEvictions,
      destroyed: this.destroyed,
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.tableBuffer.destroy()
    this.outTex.destroy()
    this.paramsBuf.destroy()
    this.dummyRaysBuf.destroy()
    this.dummyArgsBuf.destroy()
  }
}

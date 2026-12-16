// Phase 6 (#1768): Wavefront Secondary-Ray Compaction, Direction+Tile Sorting, and Indirect Trace.
//
// Compacts active screen pixels, sorts secondary rays (diffuse GI, GGX specular, or short-range AO)
// into 256 coherent (64 octahedral direction x 4 coarse screen quadrant) buckets via 32-bit atomic
// counting sort + single-workgroup Blelloch prefix sum, and traces via `dispatchWorkgroupsIndirect`
// against the 4^3 paged brick occupancy grid with optional 6-axis NAADF empty-space acceleration.
import { FAR, NEAR } from '../probe/gpu.ts'
import { createComputePipeline } from './pipeline-registry.ts'
import { fittedAllocationSize } from './target-fit.ts'
import {
  RAY_KIND_AO,
  RAY_KIND_DIFFUSE,
  RAY_KIND_SPECULAR,
  RAY_RECORD_BYTES,
  RAY_SORT_BINS,
  SECONDARY_RAYS_WGSL,
  SECONDARY_RAY_SCAN_WGSL,
  SECONDARY_RAY_SCATTER_WGSL,
  SECONDARY_RAY_TRACE_WGSL,
} from './secondary-rays-wgsl.ts'

export {
  RAY_KIND_AO,
  RAY_KIND_DIFFUSE,
  RAY_KIND_SPECULAR,
  RAY_RECORD_BYTES,
  RAY_SORT_BINS,
  SECONDARY_RAY_COMMON_WGSL,
} from './secondary-rays-wgsl.ts'

export type SecondaryRayKind =
  | typeof RAY_KIND_DIFFUSE
  | typeof RAY_KIND_SPECULAR
  | typeof RAY_KIND_AO

export interface SecondaryRayCamera {
  /** Anchor-relative eye in 10 cm cells (anchor subtracted in f64 before upload, Rendering Rule 3). */
  readonly eyeRel: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly tanHalf: number
  readonly aspect: number
  readonly near?: number
  readonly far?: number
}

export interface SecondaryRayDispatchInput {
  readonly depth: GPUTextureView
  readonly normal: GPUTextureView
  readonly material: GPUTextureView
  readonly brickOccBuffer: GPUBuffer
  readonly naadfBuffer: GPUBuffer
  readonly renderSize: readonly [number, number]
  readonly camera: SecondaryRayCamera
  /** Anchor-relative origin (in cells) of the NAADF / brick cascade-0 grid. */
  readonly gridOriginCells: readonly [number, number, number]
  readonly brickCells?: number
  readonly rayKind?: SecondaryRayKind
  readonly frameIndex?: number
  readonly maxSteps?: number
  readonly useNaadf?: boolean
  readonly normalUnorm?: boolean
  readonly maxDistDiffuse?: number
  readonly maxDistSpecular?: number
  readonly maxDistAo?: number
  readonly normalBiasCells?: number
  readonly sunDir?: readonly [number, number, number]
  /** Optional pixel jitter offset `(jx, jy)`: full-res pixels when `fullRes` is set, else render-res pixels. */
  readonly jitter?: readonly [number, number]
  /** Optional full-resolution viewport `[w, h]` for exact odd-dimension UV matching with `gbuffer.ts`. */
  readonly fullRes?: readonly [number, number]
  /** When false, runs the unsorted baseline 2D compute shader for honest A/B benchmarking. */
  readonly sorted?: boolean
}

export interface SecondaryRayTiming {
  readonly sort?: GPUComputePassTimestampWrites
  readonly trace?: GPUComputePassTimestampWrites
}

export interface WavefrontSecondaryRaysOptions {
  readonly maxSize?: readonly [number, number]
}

export interface WavefrontSecondaryRaysStats {
  readonly maxSize: readonly [number, number]
  readonly capacityRays: number
  readonly sortDispatches: number
  readonly unsortedDispatches: number
  readonly vramBytes: number
  readonly destroyed: boolean
}

/** Exact CPU mirror of `rayOctBin64` for unit testing octahedral direction quantization. */
export function octBin64Cpu(dx: number, dy: number, dz: number): number {
  const l1 = Math.abs(dx) + Math.abs(dy) + Math.abs(dz)
  let px = dx / Math.max(l1, 1e-6)
  let py = dy / Math.max(l1, 1e-6)
  if (dz < 0) {
    const sx = px >= 0 ? 1 : -1
    const sy = py >= 0 ? 1 : -1
    const nx = (1 - Math.abs(py)) * sx
    const ny = (1 - Math.abs(px)) * sy
    px = nx
    py = ny
  }
  const u = Math.max(0, Math.min(0.9999, px * 0.5 + 0.5))
  const v = Math.max(0, Math.min(0.9999, py * 0.5 + 0.5))
  const qx = Math.min(7, Math.floor(u * 8))
  const qy = Math.min(7, Math.floor(v * 8))
  return qy * 8 + qx
}

const PARAMS_FLOATS = 40 // 10 x vec4 = 160 bytes
const MAX_COORD_DIM = 4095
const DEFAULT_MAX_STORAGE_BYTES = 128 * 1024 * 1024

function clampPortableSize(device: GPUDevice, wIn: number, hIn: number): [number, number, number] {
  const maxDim = Math.min(MAX_COORD_DIM, device.limits?.maxTextureDimension2D ?? MAX_COORD_DIM)
  const w = Math.max(16, Math.min(maxDim, Math.round(wIn)))
  const h = Math.max(16, Math.min(maxDim, Math.round(hIn)))
  const maxBinding = Math.min(
    device.limits?.maxStorageBufferBindingSize ?? DEFAULT_MAX_STORAGE_BYTES,
    device.limits?.maxBufferSize ?? DEFAULT_MAX_STORAGE_BYTES,
  )
  const maxRaysByBuf = Math.max(256, Math.floor(maxBinding / RAY_RECORD_BYTES))
  const cap = Math.min(w * h, maxRaysByBuf)
  return [w, h, cap]
}

export class WavefrontSecondaryRays {
  private readonly device: GPUDevice
  private capW: number
  private capH: number
  private capRays: number
  private outTex: GPUTexture
  private outView: GPUTextureView
  private sortedRaysBuf: GPUBuffer
  readonly dispatchArgsBuffer: GPUBuffer
  readonly traceStatsBuffer: GPUBuffer

  private unsortedRaysBuf: GPUBuffer
  private rayBinsBuf: GPUBuffer
  private readonly binCountsBuf: GPUBuffer
  private readonly binOffsetsBuf: GPUBuffer
  private readonly binCursorsBuf: GPUBuffer
  private readonly zeroCountsBuf: GPUBuffer
  private readonly zeroArgsBuf: GPUBuffer
  private readonly zeroStatsBuf: GPUBuffer
  private readonly paramsBuf: GPUBuffer
  private readonly paramsRaw = new ArrayBuffer(PARAMS_FLOATS * 4)
  private readonly paramsF32 = new Float32Array(this.paramsRaw)
  private readonly paramsU32 = new Uint32Array(this.paramsRaw)

  private readonly genLayout: GPUBindGroupLayout
  private readonly scanLayout: GPUBindGroupLayout
  private readonly scatterLayout: GPUBindGroupLayout
  private readonly traceLayout0: GPUBindGroupLayout
  private readonly traceLayout1: GPUBindGroupLayout

  private readonly genPipe: GPUComputePipeline
  private readonly scanPipe: GPUComputePipeline
  private readonly scatterPipe: GPUComputePipeline
  private readonly traceSortedPipe: GPUComputePipeline
  private readonly traceUnsortedPipe: GPUComputePipeline

  private readonly scanBindGroup: GPUBindGroup
  private scatterBindGroup: GPUBindGroup
  private sortDispatches = 0
  private unsortedDispatches = 0
  private destroyed = false

  get maxSize(): readonly [number, number] { return [this.capW, this.capH] }
  get capacityRays(): number { return this.capRays }
  get outputTexture(): GPUTexture { return this.outTex }
  get outputView(): GPUTextureView { return this.outView }
  get sortedRaysBuffer(): GPUBuffer { return this.sortedRaysBuf }

  constructor(device: GPUDevice, options?: WavefrontSecondaryRaysOptions) {
    this.device = device
    const [maxW, maxH, cap] = clampPortableSize(device, options?.maxSize?.[0] ?? 960, options?.maxSize?.[1] ?? 540)
    this.capW = maxW
    this.capH = maxH
    this.capRays = cap

    const raysBytes = this.capRays * RAY_RECORD_BYTES
    const binsBytes = this.capRays * 4
    const histBytes = RAY_SORT_BINS * 4

    this.outTex = device.createTexture({
      label: 'phase6-secondary-ray-out',
      size: [maxW, maxH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    this.outView = this.outTex.createView()

    this.unsortedRaysBuf = device.createBuffer({
      label: 'phase6-rays-unsorted',
      size: raysBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.sortedRaysBuf = device.createBuffer({
      label: 'phase6-rays-sorted',
      size: raysBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.rayBinsBuf = device.createBuffer({
      label: 'phase6-ray-bins',
      size: binsBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.binCountsBuf = device.createBuffer({
      label: 'phase6-ray-bin-counts',
      size: histBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    this.binOffsetsBuf = device.createBuffer({
      label: 'phase6-ray-bin-offsets',
      size: histBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.binCursorsBuf = device.createBuffer({
      label: 'phase6-ray-bin-cursors',
      size: histBytes,
      usage: GPUBufferUsage.STORAGE,
    })
    this.dispatchArgsBuffer = device.createBuffer({
      label: 'phase6-ray-dispatch-args',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    this.traceStatsBuffer = device.createBuffer({
      label: 'phase6-ray-trace-stats',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })

    // Zero-reset staging buffers for zero-GC encoder-side resets.
    this.zeroCountsBuf = device.createBuffer({
      label: 'phase6-ray-zero-counts',
      size: histBytes,
      usage: GPUBufferUsage.COPY_SRC,
    })
    this.zeroArgsBuf = device.createBuffer({
      label: 'phase6-ray-zero-args',
      size: 16,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(this.zeroArgsBuf, 0, new Uint32Array([0, 1, 1, 0]))
    this.zeroStatsBuf = device.createBuffer({
      label: 'phase6-ray-zero-stats',
      size: 16,
      usage: GPUBufferUsage.COPY_SRC,
    })

    this.paramsBuf = device.createBuffer({
      label: 'phase6-ray-params',
      size: PARAMS_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })

    // Bind group layouts (strictly <= 6 storage buffers per stage).
    this.genLayout = device.createBindGroupLayout({
      label: 'phase6-ray-gen-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    this.scanLayout = device.createBindGroupLayout({
      label: 'phase6-ray-scan-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    this.scatterLayout = device.createBindGroupLayout({
      label: 'phase6-ray-scatter-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    })
    this.traceLayout0 = device.createBindGroupLayout({
      label: 'phase6-ray-trace0-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    this.traceLayout1 = device.createBindGroupLayout({
      label: 'phase6-ray-trace1-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      ],
    })

    const genMod = device.createShaderModule({ label: 'phase6-secondary-rays-gen', code: SECONDARY_RAYS_WGSL })
    const scanMod = device.createShaderModule({ label: 'phase6-secondary-rays-scan', code: SECONDARY_RAY_SCAN_WGSL })
    const scatterMod = device.createShaderModule({ label: 'phase6-secondary-rays-scatter', code: SECONDARY_RAY_SCATTER_WGSL })
    const traceMod = device.createShaderModule({ label: 'phase6-secondary-rays-trace', code: SECONDARY_RAY_TRACE_WGSL })

    this.genPipe = createComputePipeline(device, {
      label: 'phase6-ray-gen-hist',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.genLayout] }),
      compute: { module: genMod, entryPoint: 'cs_ray_gen_and_hist' },
    }, { warmPhase: 'lazy' })
    this.scanPipe = createComputePipeline(device, {
      label: 'phase6-ray-prefix-sum',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.scanLayout] }),
      compute: { module: scanMod, entryPoint: 'cs_ray_prefix_sum' },
    }, { warmPhase: 'lazy' })
    this.scatterPipe = createComputePipeline(device, {
      label: 'phase6-ray-scatter',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.scatterLayout] }),
      compute: { module: scatterMod, entryPoint: 'cs_ray_scatter' },
    }, { warmPhase: 'lazy' })
    this.traceSortedPipe = createComputePipeline(device, {
      label: 'phase6-ray-trace-sorted',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.traceLayout0] }),
      compute: { module: traceMod, entryPoint: 'cs_ray_trace_sorted' },
    }, { warmPhase: 'lazy' })
    this.traceUnsortedPipe = createComputePipeline(device, {
      label: 'phase6-ray-trace-unsorted',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.traceLayout0, this.traceLayout1] }),
      compute: { module: traceMod, entryPoint: 'cs_ray_trace_unsorted' },
    }, { warmPhase: 'lazy' })

    this.scanBindGroup = device.createBindGroup({
      label: 'phase6-ray-scan-bg',
      layout: this.scanLayout,
      entries: [
        { binding: 0, resource: { buffer: this.binCountsBuf } },
        { binding: 1, resource: { buffer: this.binOffsetsBuf } },
        { binding: 2, resource: { buffer: this.binCursorsBuf } },
        { binding: 3, resource: { buffer: this.dispatchArgsBuffer } },
      ],
    })
    this.scatterBindGroup = this.makeScatterBindGroup()
  }

  private makeScatterBindGroup(): GPUBindGroup {
    return this.device.createBindGroup({
      label: 'phase6-ray-scatter-bg',
      layout: this.scatterLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.unsortedRaysBuf } },
        { binding: 2, resource: { buffer: this.rayBinsBuf } },
        { binding: 3, resource: { buffer: this.binOffsetsBuf } },
        { binding: 4, resource: { buffer: this.binCursorsBuf } },
        { binding: 5, resource: { buffer: this.sortedRaysBuf } },
        { binding: 6, resource: { buffer: this.dispatchArgsBuffer } },
      ],
    })
  }

  /** Resize output texture and ray buffers (grow-only in same orientation; re-fits exact on aspect flip, #1733, #1768). */
  ensureSize(reqW: number, reqH: number): void {
    if (this.destroyed) return
    const [clampedW, clampedH] = clampPortableSize(this.device, reqW, reqH)
    if (clampedW <= this.capW && clampedH <= this.capH) return
    const { size } = fittedAllocationSize([this.capW, this.capH], [clampedW, clampedH])
    const [nextW, nextH, nextCap] = clampPortableSize(this.device, size[0], size[1])
    this.capW = nextW
    this.capH = nextH
    this.capRays = nextCap
    this.outTex.destroy()
    this.unsortedRaysBuf.destroy()
    this.sortedRaysBuf.destroy()
    this.rayBinsBuf.destroy()
    this.outTex = this.device.createTexture({
      label: 'phase6-secondary-ray-out',
      size: [this.capW, this.capH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    this.outView = this.outTex.createView()
    this.unsortedRaysBuf = this.device.createBuffer({
      label: 'phase6-rays-unsorted',
      size: this.capRays * RAY_RECORD_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.sortedRaysBuf = this.device.createBuffer({
      label: 'phase6-rays-sorted',
      size: this.capRays * RAY_RECORD_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.rayBinsBuf = this.device.createBuffer({
      label: 'phase6-ray-bins',
      size: this.capRays * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.scatterBindGroup = this.makeScatterBindGroup()
  }

  private writeParams(input: SecondaryRayDispatchInput): [number, number] {
    this.ensureSize(input.renderSize[0], input.renderSize[1])
    const w = Math.max(1, Math.min(this.capW, Math.round(input.renderSize[0])))
    const h = Math.max(1, Math.min(this.capH, Math.round(input.renderSize[1])))
    const f = this.paramsF32
    const u = this.paramsU32
    const cam = input.camera

    f[0] = w; f[1] = h; f[2] = 1 / w; f[3] = 1 / h
    f[4] = cam.eyeRel[0]; f[5] = cam.eyeRel[1]; f[6] = cam.eyeRel[2]; f[7] = cam.near ?? NEAR
    f[8] = cam.forward[0]; f[9] = cam.forward[1]; f[10] = cam.forward[2]; f[11] = cam.far ?? FAR
    f[12] = cam.right[0]; f[13] = cam.right[1]; f[14] = cam.right[2]; f[15] = cam.tanHalf
    f[16] = cam.up[0]; f[17] = cam.up[1]; f[18] = cam.up[2]; f[19] = cam.aspect
    f[20] = input.gridOriginCells[0]
    f[21] = input.gridOriginCells[1]
    f[22] = input.gridOriginCells[2]
    f[23] = input.brickCells ?? 4

    u[24] = (input.rayKind ?? RAY_KIND_DIFFUSE) >>> 0
    u[25] = (input.frameIndex ?? 0) >>> 0
    u[26] = Math.max(8, Math.min(192, Math.round(input.maxSteps ?? 96))) >>> 0
    u[27] = ((input.useNaadf ? 1 : 0) | (input.normalUnorm ? 2 : 0)) >>> 0

    f[28] = input.maxDistDiffuse ?? 160
    f[29] = input.maxDistSpecular ?? 220
    f[30] = input.maxDistAo ?? 18
    f[31] = input.normalBiasCells ?? 0.45

    const sun = input.sunDir ?? [0.4, 0.85, 0.34]
    f[32] = sun[0]; f[33] = sun[1]; f[34] = sun[2]; f[35] = this.capRays
    f[36] = input.jitter?.[0] ?? 0
    f[37] = input.jitter?.[1] ?? 0
    f[38] = input.fullRes ? Math.max(1, Math.round(input.fullRes[0])) : 0
    f[39] = input.fullRes ? Math.max(1, Math.round(input.fullRes[1])) : 0

    this.device.queue.writeBuffer(this.paramsBuf, 0, this.paramsRaw)
    return [w, h]
  }

  /**
   * Runs only the 3-pass compaction + 256-bin direction/tile counting sort (`gen+hist` -> `prefix_sum` -> `scatter`),
   * populating `sortedRaysBuffer` and `dispatchArgsBuffer` for downstream wavefront consumers like `SharcRadianceCache`.
   */
  sortOnly(encoder: GPUCommandEncoder, input: SecondaryRayDispatchInput, timing?: GPUComputePassTimestampWrites): void {
    if (this.destroyed) return
    const [w, h] = this.writeParams(input)

    encoder.copyBufferToBuffer(this.zeroCountsBuf, 0, this.binCountsBuf, 0, RAY_SORT_BINS * 4)
    encoder.copyBufferToBuffer(this.zeroArgsBuf, 0, this.dispatchArgsBuffer, 0, 16)

    const genBg = this.device.createBindGroup({
      label: 'phase6-ray-gen-bg',
      layout: this.genLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: input.depth },
        { binding: 2, resource: input.normal },
        { binding: 3, resource: input.material },
        { binding: 4, resource: { buffer: this.unsortedRaysBuf } },
        { binding: 5, resource: { buffer: this.rayBinsBuf } },
        { binding: 6, resource: { buffer: this.binCountsBuf } },
        { binding: 7, resource: { buffer: this.dispatchArgsBuffer } },
        { binding: 8, resource: this.outView },
      ],
    })

    const pGen = encoder.beginComputePass({
      label: 'phase6-ray-gen-hist',
      ...(timing?.beginningOfPassWriteIndex !== undefined
        ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } }
        : {}),
    })
    pGen.setPipeline(this.genPipe)
    pGen.setBindGroup(0, genBg)
    pGen.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
    pGen.end()

    const pScan = encoder.beginComputePass({ label: 'phase6-ray-prefix-sum' })
    pScan.setPipeline(this.scanPipe)
    pScan.setBindGroup(0, this.scanBindGroup)
    pScan.dispatchWorkgroups(1, 1, 1)
    pScan.end()

    const pScatter = encoder.beginComputePass({
      label: 'phase6-ray-scatter',
      ...(timing?.endOfPassWriteIndex !== undefined
        ? { timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex } }
        : {}),
    })
    pScatter.setPipeline(this.scatterPipe)
    pScatter.setBindGroup(0, this.scatterBindGroup)
    pScatter.dispatchWorkgroupsIndirect(this.dispatchArgsBuffer, 0)
    pScatter.end()

    this.sortDispatches++
  }

  /**
   * Dispatches secondary-ray tracing either via wavefront compaction + 256-bin direction/tile sorting
   * (`sorted !== false`) or unsorted 2D baseline (`sorted === false`).
   */
  dispatch(encoder: GPUCommandEncoder, input: SecondaryRayDispatchInput, timing?: SecondaryRayTiming): GPUTextureView {
    if (this.destroyed) return this.outputView
    if (input.sorted === false) {
      const [w, h] = this.writeParams(input)
      encoder.copyBufferToBuffer(this.zeroStatsBuf, 0, this.traceStatsBuffer, 0, 16)
      const traceBg0 = this.device.createBindGroup({
        label: 'phase6-ray-trace0-bg',
        layout: this.traceLayout0,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuf } },
          { binding: 1, resource: { buffer: this.sortedRaysBuf } },
          { binding: 2, resource: { buffer: this.dispatchArgsBuffer } },
          { binding: 3, resource: { buffer: input.brickOccBuffer } },
          { binding: 4, resource: { buffer: input.naadfBuffer } },
          { binding: 5, resource: this.outView },
          { binding: 6, resource: { buffer: this.traceStatsBuffer } },
        ],
      })
      const traceBg1 = this.device.createBindGroup({
        label: 'phase6-ray-trace1-bg',
        layout: this.traceLayout1,
        entries: [
          { binding: 0, resource: input.depth },
          { binding: 1, resource: input.normal },
          { binding: 2, resource: input.material },
        ],
      })
      const pass = encoder.beginComputePass({
        label: 'phase6-ray-trace-unsorted',
        ...(timing?.trace ? { timestampWrites: timing.trace } : {}),
      })
      pass.setPipeline(this.traceUnsortedPipe)
      pass.setBindGroup(0, traceBg0)
      pass.setBindGroup(1, traceBg1)
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
      pass.end()
      this.unsortedDispatches++
      return this.outView
    }

    // Passes 1-3: Compact + 256-bin direction/tile sort.
    this.sortOnly(encoder, input, timing?.sort)
    encoder.copyBufferToBuffer(this.zeroStatsBuf, 0, this.traceStatsBuffer, 0, 16)

    const traceBg0 = this.device.createBindGroup({
      label: 'phase6-ray-trace0-bg',
      layout: this.traceLayout0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.sortedRaysBuf } },
        { binding: 2, resource: { buffer: this.dispatchArgsBuffer } },
        { binding: 3, resource: { buffer: input.brickOccBuffer } },
        { binding: 4, resource: { buffer: input.naadfBuffer } },
        { binding: 5, resource: this.outView },
        { binding: 6, resource: { buffer: this.traceStatsBuffer } },
      ],
    })

    // Pass 4: Indirect wavefront trace of coherent direction-sorted rays.
    const pTrace = encoder.beginComputePass({
      label: 'phase6-ray-trace-sorted',
      ...(timing?.trace ? { timestampWrites: timing.trace } : {}),
    })
    pTrace.setPipeline(this.traceSortedPipe)
    pTrace.setBindGroup(0, traceBg0)
    pTrace.dispatchWorkgroupsIndirect(this.dispatchArgsBuffer, 0)
    pTrace.end()

    return this.outView
  }

  stats(): WavefrontSecondaryRaysStats {
    const raysBytes = this.capacityRays * RAY_RECORD_BYTES
    const binsBytes = this.capacityRays * 4
    const texBytes = this.maxSize[0] * this.maxSize[1] * 8
    return {
      maxSize: this.maxSize,
      capacityRays: this.capacityRays,
      sortDispatches: this.sortDispatches,
      unsortedDispatches: this.unsortedDispatches,
      vramBytes: raysBytes * 2 + binsBytes + RAY_SORT_BINS * 16 + texBytes,
      destroyed: this.destroyed,
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.outTex.destroy()
    this.unsortedRaysBuf.destroy()
    this.sortedRaysBuf.destroy()
    this.rayBinsBuf.destroy()
    this.binCountsBuf.destroy()
    this.binOffsetsBuf.destroy()
    this.binCursorsBuf.destroy()
    this.zeroCountsBuf.destroy()
    this.zeroArgsBuf.destroy()
    this.zeroStatsBuf.destroy()
    this.dispatchArgsBuffer.destroy()
    this.traceStatsBuffer.destroy()
    this.paramsBuf.destroy()
  }
}

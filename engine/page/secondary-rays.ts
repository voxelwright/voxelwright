// Phase 6 (#1768): Wavefront Secondary-Ray Compaction, Direction+Tile Sorting, and Indirect Trace.
//
// Compacts active screen pixels, sorts secondary rays (diffuse GI, GGX specular, or short-range AO)
// into 256 coherent (64 octahedral direction x 4 coarse screen quadrant) buckets via 32-bit atomic
// counting sort + single-workgroup Blelloch prefix sum, and traces via `dispatchWorkgroupsIndirect`
// against the 4^3 paged brick occupancy grid with optional 6-axis NAADF empty-space acceleration.
import { FAR, NEAR } from '../probe/gpu.ts'
import { createComputePipeline } from './pipeline-registry.ts'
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

const PARAMS_FLOATS = 36 // 9 x vec4 = 144 bytes

export class WavefrontSecondaryRays {
  private readonly device: GPUDevice
  readonly maxSize: readonly [number, number]
  readonly capacityRays: number
  readonly outputTexture: GPUTexture
  readonly outputView: GPUTextureView
  readonly sortedRaysBuffer: GPUBuffer
  readonly dispatchArgsBuffer: GPUBuffer
  readonly traceStatsBuffer: GPUBuffer

  private readonly unsortedRaysBuf: GPUBuffer
  private readonly rayBinsBuf: GPUBuffer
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
  private readonly scatterBindGroup: GPUBindGroup
  private sortDispatches = 0
  private unsortedDispatches = 0
  private destroyed = false

  constructor(device: GPUDevice, options?: WavefrontSecondaryRaysOptions) {
    this.device = device
    const maxW = Math.max(16, Math.round(options?.maxSize?.[0] ?? 960))
    const maxH = Math.max(16, Math.round(options?.maxSize?.[1] ?? 540))
    this.maxSize = [maxW, maxH]
    this.capacityRays = maxW * maxH

    const raysBytes = this.capacityRays * RAY_RECORD_BYTES
    const binsBytes = this.capacityRays * 4
    const histBytes = RAY_SORT_BINS * 4

    this.outputTexture = device.createTexture({
      label: 'phase6-secondary-ray-out',
      size: [maxW, maxH],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    this.outputView = this.outputTexture.createView()

    this.unsortedRaysBuf = device.createBuffer({
      label: 'phase6-rays-unsorted',
      size: raysBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    this.sortedRaysBuffer = device.createBuffer({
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
    this.scatterBindGroup = device.createBindGroup({
      label: 'phase6-ray-scatter-bg',
      layout: this.scatterLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.unsortedRaysBuf } },
        { binding: 2, resource: { buffer: this.rayBinsBuf } },
        { binding: 3, resource: { buffer: this.binOffsetsBuf } },
        { binding: 4, resource: { buffer: this.binCursorsBuf } },
        { binding: 5, resource: { buffer: this.sortedRaysBuffer } },
        { binding: 6, resource: { buffer: this.dispatchArgsBuffer } },
      ],
    })
  }

  private writeParams(input: SecondaryRayDispatchInput): [number, number] {
    const w = Math.max(1, Math.min(this.maxSize[0], Math.round(input.renderSize[0])))
    const h = Math.max(1, Math.min(this.maxSize[1], Math.round(input.renderSize[1])))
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
    f[31] = input.normalBiasCells ?? 0.55

    const sun = input.sunDir ?? [0.4, 0.85, 0.34]
    f[32] = sun[0]; f[33] = sun[1]; f[34] = sun[2]; f[35] = this.capacityRays

    this.device.queue.writeBuffer(this.paramsBuf, 0, this.paramsRaw)
    return [w, h]
  }

  /**
   * Dispatches secondary-ray tracing either via wavefront compaction + 256-bin direction/tile sorting
   * (`sorted !== false`) or unsorted 2D baseline (`sorted === false`).
   */
  dispatch(encoder: GPUCommandEncoder, input: SecondaryRayDispatchInput, timing?: SecondaryRayTiming): GPUTextureView {
    if (this.destroyed) return this.outputView
    const [w, h] = this.writeParams(input)

    encoder.copyBufferToBuffer(this.zeroStatsBuf, 0, this.traceStatsBuffer, 0, 16)

    const traceBg0 = this.device.createBindGroup({
      label: 'phase6-ray-trace0-bg',
      layout: this.traceLayout0,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf } },
        { binding: 1, resource: { buffer: this.sortedRaysBuffer } },
        { binding: 2, resource: { buffer: this.dispatchArgsBuffer } },
        { binding: 3, resource: { buffer: input.brickOccBuffer } },
        { binding: 4, resource: { buffer: input.naadfBuffer } },
        { binding: 5, resource: this.outputView },
        { binding: 6, resource: { buffer: this.traceStatsBuffer } },
      ],
    })

    if (input.sorted === false) {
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
      return this.outputView
    }

    // Reset histogram and indirect counters on GPU (0 CPU sync).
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
        { binding: 8, resource: this.outputView },
      ],
    })

    // Pass 1: Compact + generate rays + histogram.
    const pGen = encoder.beginComputePass({
      label: 'phase6-ray-gen-hist',
      ...(timing?.sort?.beginningOfPassWriteIndex !== undefined
        ? { timestampWrites: { querySet: timing.sort.querySet, beginningOfPassWriteIndex: timing.sort.beginningOfPassWriteIndex } }
        : {}),
    })
    pGen.setPipeline(this.genPipe)
    pGen.setBindGroup(0, genBg)
    pGen.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
    pGen.end()

    // Pass 2: 256-bin exclusive prefix sum + indirect dispatch setup.
    const pScan = encoder.beginComputePass({ label: 'phase6-ray-prefix-sum' })
    pScan.setPipeline(this.scanPipe)
    pScan.setBindGroup(0, this.scanBindGroup)
    pScan.dispatchWorkgroups(1, 1, 1)
    pScan.end()

    // Pass 3: Indirect scatter into direction+tile sorted buffer.
    const pScatter = encoder.beginComputePass({
      label: 'phase6-ray-scatter',
      ...(timing?.sort?.endOfPassWriteIndex !== undefined
        ? { timestampWrites: { querySet: timing.sort.querySet, endOfPassWriteIndex: timing.sort.endOfPassWriteIndex } }
        : {}),
    })
    pScatter.setPipeline(this.scatterPipe)
    pScatter.setBindGroup(0, this.scatterBindGroup)
    pScatter.dispatchWorkgroupsIndirect(this.dispatchArgsBuffer, 0)
    pScatter.end()

    // Pass 4: Indirect wavefront trace of coherent direction-sorted rays.
    const pTrace = encoder.beginComputePass({
      label: 'phase6-ray-trace-sorted',
      ...(timing?.trace ? { timestampWrites: timing.trace } : {}),
    })
    pTrace.setPipeline(this.traceSortedPipe)
    pTrace.setBindGroup(0, traceBg0)
    pTrace.dispatchWorkgroupsIndirect(this.dispatchArgsBuffer, 0)
    pTrace.end()

    this.sortDispatches++
    return this.outputView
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
    this.outputTexture.destroy()
    this.unsortedRaysBuf.destroy()
    this.sortedRaysBuffer.destroy()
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

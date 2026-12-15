// Phase 6 (#1768): GPU 6-Axis NAADF Coarse Secondary-Ray Acceleration (Plane 3 Ephemeral Cache).
// Builds conservative 6-axis empty AABBs over the 4^3 paged brick occupancy grid in 3 separable
// compute sweeps (X -> Y -> Z). Strictly zero-GC after boot, baseline-WebGPU safe (<= 5 storage
// bindings, 8 KiB workgroup shared memory), and cleanly tear-downable via `destroy()`.
import { createComputePipeline } from './pipeline-registry.ts'
import {
  NAADF_BRICKS_PER_CASCADE,
  NAADF_BUILD_WGSL,
  NAADF_DIM_X,
  NAADF_DIM_Y,
  NAADF_DIM_Z,
  NAADF_OCC_BIT,
  NAADF_VALID_BIT,
} from './secondary-accel-wgsl.ts'

export {
  NAADF_BRICKS_PER_CASCADE,
  NAADF_COMMON_WGSL,
  NAADF_DIM_X,
  NAADF_DIM_Y,
  NAADF_DIM_Z,
  NAADF_OCC_BIT,
  NAADF_VALID_BIT,
} from './secondary-accel-wgsl.ts'

export interface NaadfAccelOptions {
  /** Number of cascades (1 = L0 25.6 m, 2 = L0 + L1 102.4 m; clamped 1..2). */
  readonly cascades?: number
}

export interface NaadfAccelStats {
  readonly cascades: number
  readonly bricksPerCascade: number
  readonly naadfBytes: number
  readonly builds: number
  readonly invalidations: number
  readonly destroyed: boolean
}

export interface NaadfBuildTiming {
  readonly sweepX?: GPUComputePassTimestampWrites
  readonly sweepY?: GPUComputePassTimestampWrites
  readonly sweepZ?: GPUComputePassTimestampWrites
}

/** Pure CPU mirror of `naadfPack` for deterministic unit verification. */
export function packNaadfWord(
  nx: number,
  px: number,
  ny: number,
  py: number,
  nz: number,
  pz: number,
  occupied: boolean,
  valid: boolean,
): number {
  return (
    (Math.min(31, Math.max(0, nx | 0)))
    | (Math.min(31, Math.max(0, px | 0)) << 5)
    | (Math.min(31, Math.max(0, ny | 0)) << 10)
    | (Math.min(31, Math.max(0, py | 0)) << 15)
    | (Math.min(31, Math.max(0, nz | 0)) << 20)
    | (Math.min(31, Math.max(0, pz | 0)) << 25)
    | (occupied ? NAADF_OCC_BIT : 0)
    | (valid ? NAADF_VALID_BIT : 0)
  ) >>> 0
}

/** Pure CPU mirror of `naadfUnpack` for deterministic unit verification. */
export function unpackNaadfWord(word: number) {
  const w = word >>> 0
  return {
    nx: w & 31,
    px: (w >>> 5) & 31,
    ny: (w >>> 10) & 31,
    py: (w >>> 15) & 31,
    nz: (w >>> 20) & 31,
    pz: (w >>> 25) & 31,
    occupied: (w & NAADF_OCC_BIT) !== 0,
    valid: (w & NAADF_VALID_BIT) !== 0,
  }
}

export class NaadfBrickAccel {
  private readonly device: GPUDevice
  readonly cascades: number
  readonly naadfBuffer: GPUBuffer
  private readonly scratchABuf: GPUBuffer
  private readonly scratchBBuf: GPUBuffer
  private readonly paramsBufs: GPUBuffer[]
  private readonly paramsScratch = new Int32Array(new ArrayBuffer(32))
  private readonly layout: GPUBindGroupLayout
  private readonly sweepXPipe: GPUComputePipeline
  private readonly sweepYPipe: GPUComputePipeline
  private readonly sweepZPipe: GPUComputePipeline
  private readonly invalPipe: GPUComputePipeline
  private cachedOccBuf: GPUBuffer | null = null
  private cachedBindGroups: (GPUBindGroup | null)[] = []
  private builds = 0
  private invalidations = 0
  private destroyed = false

  constructor(device: GPUDevice, options?: NaadfAccelOptions) {
    this.device = device
    this.cascades = Math.max(1, Math.min(2, Math.round(options?.cascades ?? 1)))
    const totalWords = this.cascades * NAADF_BRICKS_PER_CASCADE
    const bytes = totalWords * 4

    this.naadfBuffer = device.createBuffer({
      label: 'phase6-naadf-buffer',
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    })
    this.scratchABuf = device.createBuffer({
      label: 'phase6-naadf-scratch-a',
      size: bytes,
      usage: GPUBufferUsage.STORAGE,
    })
    this.scratchBBuf = device.createBuffer({
      label: 'phase6-naadf-scratch-b',
      size: bytes,
      usage: GPUBufferUsage.STORAGE,
    })
    this.paramsBufs = Array.from({ length: this.cascades }, (_, ci) =>
      device.createBuffer({
        label: `phase6-naadf-params-c${ci}`,
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    )
    this.cachedBindGroups = new Array(this.cascades).fill(null)

    this.layout = device.createBindGroupLayout({
      label: 'phase6-naadf-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] })
    const mod = device.createShaderModule({ label: 'phase6-naadf-build', code: NAADF_BUILD_WGSL })

    this.sweepXPipe = createComputePipeline(device, {
      label: 'phase6-naadf-sweep-x',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_naadf_sweep_x' },
    }, { warmPhase: 'lazy' })
    this.sweepYPipe = createComputePipeline(device, {
      label: 'phase6-naadf-sweep-y',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_naadf_sweep_y' },
    }, { warmPhase: 'lazy' })
    this.sweepZPipe = createComputePipeline(device, {
      label: 'phase6-naadf-sweep-z',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_naadf_sweep_z' },
    }, { warmPhase: 'lazy' })
    this.invalPipe = createComputePipeline(device, {
      label: 'phase6-naadf-invalidate',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_naadf_invalidate_box' },
    }, { warmPhase: 'lazy' })
  }

  private bindFor(brickOccBuf: GPUBuffer, cascadeIdx: number): GPUBindGroup {
    if (this.cachedOccBuf !== brickOccBuf) {
      this.cachedOccBuf = brickOccBuf
      this.cachedBindGroups.fill(null)
    }
    const existing = this.cachedBindGroups[cascadeIdx]
    if (existing) return existing
    const bg = this.device.createBindGroup({
      label: `phase6-naadf-bg-c${cascadeIdx}`,
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBufs[cascadeIdx] } },
        { binding: 1, resource: { buffer: brickOccBuf } },
        { binding: 2, resource: { buffer: this.scratchABuf } },
        { binding: 3, resource: { buffer: this.scratchBBuf } },
        { binding: 4, resource: { buffer: this.naadfBuffer } },
      ],
    })
    this.cachedBindGroups[cascadeIdx] = bg
    return bg
  }

  /**
   * Builds (or fully rebuilds after geometry mutation) the 6-axis NAADF for `cascadeIdx`
   * from a dense `64x32x64` array of 64-bit (`vec2u` = `[occLo, occHi]`) paged brick masks.
   */
  build(
    encoder: GPUCommandEncoder,
    brickOccBuf: GPUBuffer,
    cascadeIdx = 0,
    timing?: NaadfBuildTiming,
  ): void {
    if (this.destroyed) return
    const c = Math.max(0, Math.min(this.cascades - 1, cascadeIdx | 0))
    this.paramsScratch[0] = c
    this.paramsScratch[1] = 0
    this.paramsScratch[2] = 0
    this.paramsScratch[3] = NAADF_DIM_X - 1
    this.paramsScratch[4] = 0
    this.paramsScratch[5] = NAADF_DIM_Y - 1
    this.paramsScratch[6] = 0
    this.paramsScratch[7] = NAADF_DIM_Z - 1
    this.device.queue.writeBuffer(this.paramsBufs[c], 0, this.paramsScratch)

    const bg = this.bindFor(brickOccBuf, c)

    const passX = encoder.beginComputePass({
      label: 'phase6-naadf-sweep-x',
      ...(timing?.sweepX ? { timestampWrites: timing.sweepX } : {}),
    })
    passX.setPipeline(this.sweepXPipe)
    passX.setBindGroup(0, bg)
    passX.dispatchWorkgroups(1, Math.ceil(NAADF_DIM_Y / 8), Math.ceil(NAADF_DIM_Z / 8))
    passX.end()

    const passY = encoder.beginComputePass({
      label: 'phase6-naadf-sweep-y',
      ...(timing?.sweepY ? { timestampWrites: timing.sweepY } : {}),
    })
    passY.setPipeline(this.sweepYPipe)
    passY.setBindGroup(0, bg)
    passY.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 8), 1, Math.ceil(NAADF_DIM_Z / 8))
    passY.end()

    const passZ = encoder.beginComputePass({
      label: 'phase6-naadf-sweep-z',
      ...(timing?.sweepZ ? { timestampWrites: timing.sweepZ } : {}),
    })
    passZ.setPipeline(this.sweepZPipe)
    passZ.setBindGroup(0, bg)
    passZ.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 4), Math.ceil(NAADF_DIM_Y / 8), 1)
    passZ.end()

    this.builds++
  }

  /**
   * Fail-safe invalidation of an edited brick AABB `[minBrick, maxBrick]` (inclusive) so any
   * secondary ray traversing the region falls back to exact 1-brick DDA until `build()` runs.
   */
  invalidateBox(
    encoder: GPUCommandEncoder,
    brickOccBuf: GPUBuffer,
    minBrick: readonly [number, number, number],
    maxBrick: readonly [number, number, number],
    cascadeIdx = 0,
  ): void {
    if (this.destroyed) return
    const c = Math.max(0, Math.min(this.cascades - 1, cascadeIdx | 0))
    this.paramsScratch[0] = c
    this.paramsScratch[1] = 1
    this.paramsScratch[2] = Math.max(0, Math.min(NAADF_DIM_X - 1, Math.floor(minBrick[0])))
    this.paramsScratch[3] = Math.max(0, Math.min(NAADF_DIM_X - 1, Math.ceil(maxBrick[0])))
    this.paramsScratch[4] = Math.max(0, Math.min(NAADF_DIM_Y - 1, Math.floor(minBrick[1])))
    this.paramsScratch[5] = Math.max(0, Math.min(NAADF_DIM_Y - 1, Math.ceil(maxBrick[1])))
    this.paramsScratch[6] = Math.max(0, Math.min(NAADF_DIM_Z - 1, Math.floor(minBrick[2])))
    this.paramsScratch[7] = Math.max(0, Math.min(NAADF_DIM_Z - 1, Math.ceil(maxBrick[2])))
    this.device.queue.writeBuffer(this.paramsBufs[c], 0, this.paramsScratch)

    const bg = this.bindFor(brickOccBuf, c)
    const p = encoder.beginComputePass({ label: 'phase6-naadf-invalidate' })
    p.setPipeline(this.invalPipe)
    p.setBindGroup(0, bg)
    p.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 4), Math.ceil(NAADF_DIM_Y / 4), Math.ceil(NAADF_DIM_Z / 4))
    p.end()
    this.invalidations++
  }

  stats(): NaadfAccelStats {
    return {
      cascades: this.cascades,
      bricksPerCascade: NAADF_BRICKS_PER_CASCADE,
      naadfBytes: this.cascades * NAADF_BRICKS_PER_CASCADE * 4,
      builds: this.builds,
      invalidations: this.invalidations,
      destroyed: this.destroyed,
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.cachedBindGroups.fill(null)
    this.cachedOccBuf = null
    this.naadfBuffer.destroy()
    this.scratchABuf.destroy()
    this.scratchBBuf.destroy()
    for (const pb of this.paramsBufs) pb.destroy()
  }
}

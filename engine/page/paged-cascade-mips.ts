// Plane 3 GPU-downsampled 6-face anisotropic + SGGX + emissive-preserving cascade mips (#1767).
// Strictly erasable TypeScript with zero DOM globals required so both Node parity tests
// and the WebGPU renderer run the exact same layout, hash, and SGGX math.

import { PAGED_CASCADE_MIPS_WGSL } from './paged-cascade-mips-wgsl.ts'
import { createComputePipeline } from './pipeline-registry.ts'
import { type Level, READY } from './world-slots.ts'

export const DIR_MIP_STRIDE_WORDS = 8
export const DIR_MIP_VALID_BIT = 0x80000000
export const MAX_MIP_JOBS_PER_FRAME = 16
const JOB_WORDS = 12
const PARAMS_STRIDE_BYTES = 256
const PALETTE_WORDS = (65536 / 4) + 8192
const UNREADY = 0x80000000

/**
 * Reserves a bounded power-of-two Plane 3 Directional Cascade Mip slot table inside `world.poolBuffer`
 * (between Rust's confirmed arena and the GPU prediction scratch tail), using 0 extra bindings.
 */
export function cascadeMipSlotCount(availableWords: number): number {
  const usable = availableWords - PALETTE_WORDS
  if (usable < 32_768) return 0
  if (usable < 4_000_000) return 1024
  if (usable < 26_000_000) return 8192
  if (usable < 52_000_000) return 16384
  return 32768
}

export function cascadeMipWords(availableWords: number): number {
  return cascadeMipSlotCount(availableWords) * DIR_MIP_STRIDE_WORDS
}

/** Exact CPU mirror of `dirMipSlot` in `paged-cascade-mips-wgsl.ts`. */
export function directionalMipSlot(brickAddr: number, level: number, slotMask: number): number {
  let h = (Math.imul(brickAddr >>> 0, 2654435761) ^ Math.imul(level >>> 0, 0x9e3779b9)) >>> 0
  h = Math.imul((h ^ (h >>> 16)) >>> 0, 0x45d9f3b) >>> 0
  h = (h ^ (h >>> 16)) >>> 0
  return (h & slotMask) >>> 0
}

/** Exact CPU mirror of `dirMipTag` in `paged-cascade-mips-wgsl.ts`. */
export function directionalMipTag(brickAddr: number, level: number): number {
  return (DIR_MIP_VALID_BIT | (((level >>> 0) & 7) << 28) | ((brickAddr >>> 0) & 0x0fffffff)) >>> 0
}

/** Exact CPU mirror of `sggxBroadenRoughness` in `paged-cascade-mips-wgsl.ts`. */
export function sggxBroadenRoughness(baseRough: number, normalConc: number): number {
  const r = Math.max(0.045, Math.min(1.0, baseRough))
  const r4 = r * r * r * r
  const conc = Math.max(0.0, Math.min(1.0, normalConc))
  const variance = Math.max(0.0, 1.0 - conc * conc)
  const min4 = 0.045 ** 4
  const eff4 = Math.max(min4, Math.min(1.0, r4 + 0.35 * variance))
  return Math.max(0.045, Math.min(1.0, eff4 ** 0.25))
}

export interface DirtyCascadeSector {
  readonly level: number
  readonly sx: number
  readonly sy: number
  readonly sz: number
  readonly root: number
}

export interface CascadeMipStats {
  dispatches: number
  sectorsBuilt: number
  pending: number
  slotCount: number
  mipBase: number
  mipBytes: number
}

/**
 * Budgeted GPU compute dispatcher maintaining the Plane 3 Directional Cascade Mip cache inside
 * `world.poolBuffer[mipBase .. mipBase + slotCount * 8)`.
 */
export class GpuCascadeMips {
  private readonly device: GPUDevice
  private readonly pipeline: GPUComputePipeline
  private readonly layout: GPUBindGroupLayout
  private readonly paramsBuf: GPUBuffer
  private readonly jobsBuf: GPUBuffer
  private readonly paramsScratch = new Uint32Array((5 * PARAMS_STRIDE_BYTES) / 4)
  private readonly jobsScratch = new Uint32Array(MAX_MIP_JOBS_PER_FRAME * JOB_WORDS)
  private readonly pending = new Map<string, DirtyCascadeSector>()
  private bindGroup?: GPUBindGroup
  private boundPool?: GPUBuffer
  private destroyed = false
  readonly mipBase: number
  readonly slotCount: number
  readonly slotMask: number
  readonly stats: CascadeMipStats

  constructor(device: GPUDevice, mipBase: number, slotCount: number) {
    this.device = device
    this.mipBase = mipBase
    this.slotCount = slotCount
    this.slotMask = slotCount > 0 ? (slotCount - 1) >>> 0 : 0
    this.stats = {
      dispatches: 0,
      sectorsBuilt: 0,
      pending: 0,
      slotCount,
      mipBase,
      mipBytes: slotCount * DIR_MIP_STRIDE_WORDS * 4,
    }
    this.layout = device.createBindGroupLayout({
      label: 'paged-cascade-mips-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    })
    const module = device.createShaderModule({ label: 'paged-cascade-mips', code: PAGED_CASCADE_MIPS_WGSL })
    this.pipeline = createComputePipeline(device, {
      label: 'paged-cascade-mips-build',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: { module, entryPoint: 'cs_build_directional_mips' },
    }, { warmPhase: 'boot', allowSync: true })
    this.paramsBuf = device.createBuffer({
      label: 'paged-cascade-mips-params',
      size: 5 * PARAMS_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.jobsBuf = device.createBuffer({
      label: 'paged-cascade-mips-jobs',
      size: MAX_MIP_JOBS_PER_FRAME * JOB_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
  }

  /** Enqueues a newly published or modified coarse sector (L1..L5) for GPU directional mip filtering. */
  markSector(level: number, sx: number, sy: number, sz: number, root: number) {
    if (this.destroyed || this.slotMask === 0 || level < 1 || level > 5) return
    const r = root >>> 0
    if (r === 0 || r === UNREADY || (r & UNREADY) !== 0) return
    const key = `${level}:${sx},${sy},${sz}`
    this.pending.set(key, { level, sx, sy, sz, root: r })
    this.stats.pending = this.pending.size
  }

  clear() {
    this.pending.clear()
    this.stats.pending = 0
  }

  /**
   * Dispatches up to `budget` dirty coarse sectors in strict ascending cascade order (`L1 -> L2 -> L3 -> L4 -> L5`)
   * so parent cascades consume freshly built child directional mips in the same command buffer.
   */
  dispatch(levels: readonly Level[], poolBuffer: GPUBuffer, budget = MAX_MIP_JOBS_PER_FRAME): number {
    if (this.destroyed || this.slotMask === 0 || this.pending.size === 0) return 0
    const cap = Math.max(1, Math.min(budget, MAX_MIP_JOBS_PER_FRAME))

    // Bucket up to `cap` pending jobs by level (L1..L5) so lower cascades always run before parents.
    const byLevel: DirtyCascadeSector[][] = [[], [], [], [], []]
    let picked = 0
    for (let lv = 1; lv <= 5 && picked < cap; lv++) {
      for (const [k, item] of this.pending) {
        if (item.level !== lv) continue
        this.pending.delete(k)
        // Skip stale sectors evicted before dispatch.
        const lvl = levels[lv]
        if (!lvl || !lvl.holds(item.sx, item.sy, item.sz)) continue
        const slot = lvl.slot(item.sx, item.sy, item.sz)
        const liveRoot = lvl.top[slot] >>> 0
        if (lvl.state[slot] < READY || liveRoot === 0 || liveRoot === UNREADY || (liveRoot & UNREADY) !== 0) continue
        byLevel[lv - 1]!.push({ ...item, root: liveRoot })
        picked++
        if (picked >= cap) break
      }
    }
    this.stats.pending = this.pending.size
    if (picked === 0) return 0

    let jobCursor = 0
    const levelRanges: { lvIdx: number; offset: number; count: number }[] = []
    for (let lvIdx = 0; lvIdx < 5; lvIdx++) {
      const list = byLevel[lvIdx]!
      if (list.length === 0) continue
      const start = jobCursor
      const childLevel = levels[lvIdx]
      for (const item of list) {
        const w = jobCursor * JOB_WORDS
        this.jobsScratch[w + 0] = item.root >>> 0
        this.jobsScratch[w + 1] = item.level >>> 0
        this.jobsScratch[w + 2] = 0
        this.jobsScratch[w + 3] = 0
        for (let o = 0; o < 8; o++) {
          const cx = (item.sx << 1) + (o & 1)
          const cz = (item.sz << 1) + ((o >> 1) & 1)
          const cy = (item.sy << 1) + ((o >> 2) & 1)
          let cRoot = 0
          if (childLevel && childLevel.holds(cx, cy, cz)) {
            const cSlot = childLevel.slot(cx, cy, cz)
            if (childLevel.state[cSlot] >= READY && !childLevel.provisional[cSlot]) {
              const raw = childLevel.top[cSlot] >>> 0
              if (raw !== 0 && raw !== UNREADY && (raw & UNREADY) === 0) cRoot = raw
            }
          }
          this.jobsScratch[w + 4 + o] = cRoot >>> 0
        }
        jobCursor++
      }
      levelRanges.push({ lvIdx, offset: start, count: list.length })
    }
    if (jobCursor === 0) return 0

    if (!this.bindGroup || this.boundPool !== poolBuffer) {
      this.boundPool = poolBuffer
      this.bindGroup = this.device.createBindGroup({
        label: 'paged-cascade-mips-bg',
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuf, size: 16 } },
          { binding: 1, resource: { buffer: poolBuffer } },
          { binding: 2, resource: { buffer: this.jobsBuf } },
        ],
      })
    }

    for (let i = 0; i < levelRanges.length; i++) {
      const r = levelRanges[i]!
      const pOff = (i * PARAMS_STRIDE_BYTES) / 4
      this.paramsScratch[pOff + 0] = r.count >>> 0
      this.paramsScratch[pOff + 1] = this.mipBase >>> 0
      this.paramsScratch[pOff + 2] = this.slotMask >>> 0
      this.paramsScratch[pOff + 3] = r.offset >>> 0
    }
    this.device.queue.writeBuffer(this.jobsBuf, 0, this.jobsScratch, 0, jobCursor * JOB_WORDS)
    this.device.queue.writeBuffer(this.paramsBuf, 0, this.paramsScratch, 0, levelRanges.length * (PARAMS_STRIDE_BYTES / 4))

    const enc = this.device.createCommandEncoder({ label: 'paged-cascade-mips-enc' })
    for (let i = 0; i < levelRanges.length; i++) {
      const r = levelRanges[i]!
      // Separate compute passes per cascade level guarantee storage barrier coherence for L1 -> L2 -> ... -> L5.
      const pass = enc.beginComputePass({ label: `paged-cascade-mips-L${r.lvIdx + 1}` })
      pass.setPipeline(this.pipeline)
      pass.setBindGroup(0, this.bindGroup, [i * PARAMS_STRIDE_BYTES])
      pass.dispatchWorkgroups(r.count, 64, 1)
      pass.end()
    }
    this.device.queue.submit([enc.finish()])
    this.stats.dispatches++
    this.stats.sectorsBuilt += jobCursor
    return jobCursor
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.pending.clear()
    this.stats.pending = 0
    this.bindGroup = undefined
    this.boundPool = undefined
    this.paramsBuf.destroy()
    this.jobsBuf.destroy()
  }
}

// Plane 3 GPU-downsampled 6-face anisotropic + SGGX + emissive-preserving cascade mips (#1767).
// Strictly erasable TypeScript with zero DOM globals required so both Node parity tests
// and the WebGPU renderer run the exact same layout, hash, and SGGX math.

import { PAGED_CASCADE_MIPS_WGSL } from './paged-cascade-mips-wgsl.ts'
import { createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'
import { type Level, READY } from './world-slots.ts'

export const DIR_MIP_STRIDE_WORDS = 12
export const DIR_MIP_VALID_BIT = 0x80000000
export const MAX_MIP_JOBS_PER_FRAME = 16
export const MAX_MIP_INVAL_PER_FRAME = 64
const MIP_RING_SLOTS = 4
const JOB_WORDS = 16
const INVAL_WORDS = 4
const PARAMS_STRIDE_BYTES = 256
const PALETTE_WORDS = (65536 / 4) + 8192
const UNREADY = 0x80000000

/**
 * Reserves a bounded power-of-two Plane 3 Directional Cascade Mip slot table inside `world.poolBuffer`
 * (between Rust's confirmed arena and the GPU prediction scratch tail), using 0 extra bindings.
 * Partitioned into 5 disjoint power-of-two level slices (L1: 50%, L2: 25%, L3: 12.5%, L4: 6.25%, L5: 6.25%).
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

export function directionalMipLevelBase(slotCount: number, level: number): number {
  switch (level) {
    case 1: return 0
    case 2: return slotCount >>> 1
    case 3: return (slotCount * 3) >>> 2
    case 4: return (slotCount * 7) >>> 3
    default: return (slotCount * 15) >>> 4
  }
}

export function directionalMipLevelCount(slotCount: number, level: number): number {
  switch (level) {
    case 1: return slotCount >>> 1
    case 2: return slotCount >>> 2
    case 3: return slotCount >>> 3
    default: return slotCount >>> 4
  }
}

/** Exact CPU mirror of `dirMipSlot` in `paged-cascade-mips-wgsl.ts`. */
export function directionalMipSlot(
  sx: number,
  sy: number,
  sz: number,
  brickId: number,
  level: number,
  slotCount: number,
): number {
  let h = (
    Math.imul(sx | 0, 73856093)
    ^ Math.imul(sy | 0, 19349663)
    ^ Math.imul(sz | 0, 83492791)
    ^ Math.imul(brickId >>> 0, 2654435761)
  ) >>> 0
  h = Math.imul((h ^ (h >>> 16)) >>> 0, 0x45d9f3b) >>> 0
  h = (h ^ (h >>> 16)) >>> 0
  const base = directionalMipLevelBase(slotCount, level)
  const mask = (directionalMipLevelCount(slotCount, level) - 1) >>> 0
  return (base + (h & mask)) >>> 0
}

/** Supported signed sector coordinate bounds for 2-word logical mip tags (`sx/sz`: s18, `sy`: s10). */
export function inDirectionalMipCoordRange(sx: number, sy: number, sz: number): boolean {
  return sx >= -131072 && sx <= 131071 && sy >= -512 && sy <= 511 && sz >= -131072 && sz <= 131071
}

/** Exact CPU mirrors of `dirMipTag0` and `dirMipTag1` in `paged-cascade-mips-wgsl.ts`. */
export function directionalMipTag0(sx: number, sy: number, level: number): number {
  return (
    DIR_MIP_VALID_BIT
    | (((level >>> 0) & 7) << 28)
    | (((sy | 0) & 0x3ff) << 18)
    | ((sx | 0) & 0x3ffff)
  ) >>> 0
}

export function directionalMipTag1(sz: number, brickId: number, stageEpoch: number): number {
  return (
    (((stageEpoch >>> 0) & 3) << 30)
    | (((brickId >>> 0) & 4095) << 18)
    | ((sz | 0) & 0x3ffff)
  ) >>> 0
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

export interface InvalCascadeSector {
  readonly level: number
  readonly sx: number
  readonly sy: number
  readonly sz: number
}

export interface CascadeMipStats {
  dispatches: number
  sectorsBuilt: number
  sectorsInvalidated: number
  pending: number
  pendingInvalidations: number
  slotCount: number
  mipBase: number
  mipBytes: number
  stageEpoch: number
}

const stageEpochByDevice = new WeakMap<GPUDevice, number>()

function nextDeviceStageEpoch(device: GPUDevice): number {
  const epoch = (stageEpochByDevice.get(device) ?? 1) >>> 0
  stageEpochByDevice.set(device, (epoch + 1) >>> 0)
  return epoch
}

/**
 * Budgeted, zero-race GPU compute dispatcher maintaining the Plane 3 Directional Cascade Mip cache
 * inside `world.poolBuffer[mipBase .. mipBase + slotCount * 12)`.
 */
export class GpuCascadeMips {
  private readonly device: GPUDevice
  private invalPipeline: GPUComputePipeline | null = null
  private claimPipeline: GPUComputePipeline | null = null
  private writePipeline: GPUComputePipeline | null = null
  private readonly warmPromise: Promise<void>
  private readonly layout: GPUBindGroupLayout
  private readonly paramsBuf: GPUBuffer
  private readonly jobsBuf: GPUBuffer
  private readonly invalBuf: GPUBuffer
  private readonly claimsBuf: GPUBuffer
  private readonly paramsScratch = new Uint32Array((5 * PARAMS_STRIDE_BYTES) / 4)
  private readonly jobsScratch = new Uint32Array(MAX_MIP_JOBS_PER_FRAME * JOB_WORDS)
  private readonly invalScratch = new Uint32Array(MAX_MIP_INVAL_PER_FRAME * INVAL_WORDS)
  private readonly pending = new Map<string, DirtyCascadeSector>()
  private readonly pendingInval = new Map<string, InvalCascadeSector>()
  /** Keys of sectors currently present in the GPU mip table since last `clear()`, so fresh streams skip full-table invalidation passes (#1797). */
  private readonly builtSectors = new Set<string>()
  private readonly buildByLevelScratch: DirtyCascadeSector[][] = [[], [], [], [], []]
  private readonly invalByLevelScratch: InvalCascadeSector[][] = [[], [], [], [], []]
  private readonly builtKeysScratch = new Set<string>()
  private readonly levelRangesScratch: {
    lvIdx: number
    buildOffset: number
    buildCount: number
    invalOffset: number
    invalCount: number
  }[] = []
  private readonly dynOffScratch: [number] = [0]
  private bindGroup?: GPUBindGroup
  private boundPool?: GPUBuffer
  private lastEncoder?: GPUCommandEncoder
  private ringCursor = 0
  /** Where the next frame's search for a cascade with work begins (0: L1). */
  private nextLevel = 0
  private enabled = true
  private needsPoolClear = true
  private destroyed = false
  private failed = false
  readonly mipBase: number
  readonly slotCount: number
  readonly slotMask: number
  readonly stageEpoch: number
  readonly stats: CascadeMipStats

  constructor(device: GPUDevice, mipBase: number, slotCount: number, options?: { readonly async?: boolean }) {
    this.device = device
    this.mipBase = mipBase
    this.slotCount = slotCount
    this.slotMask = slotCount > 0 ? (slotCount - 1) >>> 0 : 0
    this.stageEpoch = nextDeviceStageEpoch(device)
    this.stats = {
      dispatches: 0,
      sectorsBuilt: 0,
      sectorsInvalidated: 0,
      pending: 0,
      pendingInvalidations: 0,
      slotCount,
      mipBase,
      mipBytes: slotCount * DIR_MIP_STRIDE_WORDS * 4,
      stageEpoch: this.stageEpoch,
    }
    this.layout = device.createBindGroupLayout({
      label: 'paged-cascade-mips-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const module = device.createShaderModule({ label: 'paged-cascade-mips', code: PAGED_CASCADE_MIPS_WGSL })
    const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] })
    const invalDesc: GPUComputePipelineDescriptor = {
      label: 'paged-cascade-mips-inval',
      layout: pipeLayout,
      compute: { module, entryPoint: 'cs_invalidate_mip_slots' },
    }
    const claimDesc: GPUComputePipelineDescriptor = {
      label: 'paged-cascade-mips-claim',
      layout: pipeLayout,
      compute: { module, entryPoint: 'cs_claim_mip_slots' },
    }
    const writeDesc: GPUComputePipelineDescriptor = {
      label: 'paged-cascade-mips-write',
      layout: pipeLayout,
      compute: { module, entryPoint: 'cs_write_mip_slots' },
    }
    if (options?.async && typeof device.createComputePipelineAsync === 'function') {
      this.warmPromise = Promise.all([
        createComputePipelineAsync(device, invalDesc, { warmPhase: 'boot' }),
        createComputePipelineAsync(device, claimDesc, { warmPhase: 'boot' }),
        createComputePipelineAsync(device, writeDesc, { warmPhase: 'boot' }),
      ]).then(([inval, claim, write]) => {
        if (this.destroyed) return
        this.invalPipeline = inval
        this.claimPipeline = claim
        this.writePipeline = write
      }, (err: unknown) => {
        console.warn('paged-cascade-mips async pipeline init failed:', err)
        this.failed = true
        this.pending.clear()
        this.pendingInval.clear()
        this.builtSectors.clear()
        this.needsPoolClear = false
        this.stats.pending = 0
        this.stats.pendingInvalidations = 0
      })
    } else {
      this.invalPipeline = createComputePipeline(device, invalDesc, { warmPhase: 'boot', allowSync: true })
      this.claimPipeline = createComputePipeline(device, claimDesc, { warmPhase: 'boot', allowSync: true })
      this.writePipeline = createComputePipeline(device, writeDesc, { warmPhase: 'boot', allowSync: true })
      this.warmPromise = Promise.resolve()
    }
    this.paramsBuf = device.createBuffer({
      label: 'paged-cascade-mips-params',
      size: MIP_RING_SLOTS * 5 * PARAMS_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.jobsBuf = device.createBuffer({
      label: 'paged-cascade-mips-jobs',
      size: MIP_RING_SLOTS * MAX_MIP_JOBS_PER_FRAME * JOB_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.invalBuf = device.createBuffer({
      label: 'paged-cascade-mips-inval',
      size: MIP_RING_SLOTS * MAX_MIP_INVAL_PER_FRAME * INVAL_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.claimsBuf = device.createBuffer({
      label: 'paged-cascade-mips-claims',
      size: Math.max(16, slotCount) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
  }

  get ready(): boolean {
    return !this.destroyed && !this.failed && this.invalPipeline !== null && this.claimPipeline !== null && this.writePipeline !== null
  }

  get isFailed(): boolean {
    return this.failed
  }

  whenWarm(): Promise<void> {
    return this.warmPromise
  }

  /**
   * Enables or disables GPU directional cascade mip tracking and dispatch (#1797).
   * When disabled (e.g. `min` / `FAST_SHADE` where `mipMode === 0`), sector marks and dispatches are O(1) no-ops
   * with zero allocations or GPU work. Re-enabling marks all currently resident coarse sectors cleanly.
   */
  setEnabled(on: boolean, levels?: readonly Level[]) {
    if (this.destroyed || this.failed || this.enabled === on) return
    this.enabled = on
    this.pending.clear()
    this.pendingInval.clear()
    this.builtSectors.clear()
    this.needsPoolClear = true
    if (on && levels) {
      for (let lv = 1; lv <= 5 && lv < levels.length; lv++) {
        const lvl = levels[lv]
        if (!lvl) continue
        const state = lvl.state
        const top = lvl.top
        const key = lvl.key
        for (let slot = 0; slot < state.length; slot++) {
          if (state[slot] < READY) continue
          const root = top[slot] >>> 0
          if (root === 0 || root === UNREADY || (root & UNREADY) !== 0) continue
          const sx = key[slot * 3 + 0] | 0
          const sy = key[slot * 3 + 1] | 0
          const sz = key[slot * 3 + 2] | 0
          this.markSector(lv, sx, sy, sz, root)
        }
      }
    }
    this.stats.pending = this.pending.size
    this.stats.pendingInvalidations = this.pendingInval.size
  }

  /** Enqueues a newly published or modified coarse sector (L1..L5) for GPU directional mip filtering. */
  markSector(level: number, sx: number, sy: number, sz: number, root: number) {
    if (this.destroyed || this.failed || !this.enabled || this.slotCount < 16 || level < 1 || level > 5 || !inDirectionalMipCoordRange(sx, sy, sz)) return
    const key = `${level}:${sx},${sy},${sz}`
    const r = root >>> 0
    if (r === 0 || (r & UNREADY) !== 0) {
      this.invalidateSector(level, sx, sy, sz)
      return
    }
    // Keep the current filter until this mixed sector wins a build slot.
    // An explicit eviction already queued for the key still runs immediately.
    this.pending.set(key, { level, sx, sy, sz, root: r })
    this.stats.pending = this.pending.size
  }

  /** Marks an evicted, cleared, or uniform-collapsed sector for slot invalidation. */
  invalidateSector(level: number, sx: number, sy: number, sz: number) {
    if (this.destroyed || this.failed || !this.enabled || this.slotCount < 16 || level < 1 || level > 5 || !inDirectionalMipCoordRange(sx, sy, sz)) return
    const key = `${level}:${sx},${sy},${sz}`
    this.pending.delete(key)
    if (this.builtSectors.has(key)) {
      this.pendingInval.set(key, { level, sx, sy, sz })
    }
    this.stats.pending = this.pending.size
    this.stats.pendingInvalidations = this.pendingInval.size
  }

  /**
   * Propagates a change or eviction at `(level, sx, sy, sz)` (including L0, air, uniform, or eviction)
   * through every resident ancestor cascade `max(1, level + 1) .. 5`.
   */
  markAncestors(levels: readonly Level[], level: number, sx: number, sy: number, sz: number) {
    if (this.destroyed || this.failed || !this.enabled || this.slotCount < 16) return
    const firstParent = Math.max(1, level + 1)
    for (let pL = firstParent; pL <= 5; pL++) {
      const shift = pL - level
      const px = sx >> shift
      const py = sy >> shift
      const pz = sz >> shift
      const parent = levels[pL]
      if (!parent || !parent.holds(px, py, pz)) continue
      const pSlot = parent.slot(px, py, pz)
      if (parent.state[pSlot] < READY) continue
      const pRoot = parent.top[pSlot] >>> 0
      this.markSector(pL, px, py, pz, pRoot)
    }
  }

  clear() {
    this.pending.clear()
    this.pendingInval.clear()
    this.builtSectors.clear()
    this.needsPoolClear = !this.failed
    this.stats.pending = 0
    this.stats.pendingInvalidations = 0
  }

  /**
   * Dispatches up to `budget` dirty coarse sectors in strict ascending cascade order (`L1 -> L2 -> L3 -> L4 -> L5`).
   * Each active level resets claims (via DMA `clearBuffer` when no invalidations are needed, or `cs_invalidate_mip_slots`
   * when stale slots must be cleared), then runs atomic claim -> sole-winner write.
   * When `encoder` is supplied (the live frame path), passes encode directly onto the caller's command encoder with
   * zero extra `queue.submit()` overhead (#1797). There one cascade is built a frame, each in its turn from the finest to the
   * coarsest: a cascade's write takes 0.85 ms for one sector as for four, the next one waits for it, and a car driving into new
   * streets had frames with all five, 4.6 ms of them (#2590). A sector shows the filter it had until its turn comes.
   */
  dispatch(
    levels: readonly Level[],
    poolBuffer: GPUBuffer,
    budget = MAX_MIP_JOBS_PER_FRAME,
    encoder?: GPUCommandEncoder,
  ): number {
    if (this.destroyed || this.failed || !this.enabled || this.slotCount < 16 || !this.invalPipeline || !this.claimPipeline || !this.writePipeline) return 0
    if (encoder !== undefined && encoder === this.lastEncoder) return 0
    if (!this.needsPoolClear && this.pending.size === 0 && this.pendingInval.size === 0) return 0

    const cap = Math.max(1, Math.min(budget, MAX_MIP_JOBS_PER_FRAME))

    // Bucket up to `cap` build jobs strictly bottom-up (L1..L5) and up to MAX_MIP_INVAL_PER_FRAME invalidations.
    const buildByLevel = this.buildByLevelScratch
    const invalByLevel = this.invalByLevelScratch
    for (let i = 0; i < 5; i++) {
      buildByLevel[i]!.length = 0
      invalByLevel[i]!.length = 0
    }
    const builtKeys = this.builtKeysScratch
    builtKeys.clear()
    let pickedBuilds = 0
    let pickedInvals = 0

    const inTurn = encoder !== undefined, first = inTurn ? this.nextLevel : 0
    for (let i = 0; i < 5 && pickedBuilds < cap; i++) {
      const lv = (first + i) % 5 + 1
      if (inTurn && pickedBuilds > 0) break
      this.nextLevel = lv % 5
      for (const [k, item] of this.pending) {
        if (item.level !== lv) continue
        this.pending.delete(k)
        const lvl = levels[lv]
        if (!lvl || !lvl.holds(item.sx, item.sy, item.sz)) {
          // Sector was evicted before dispatch; make sure its slots get invalidated if previously built.
          if (this.builtSectors.has(k)) {
            this.pendingInval.set(k, { level: lv, sx: item.sx, sy: item.sy, sz: item.sz })
          }
          continue
        }
        const slot = lvl.slot(item.sx, item.sy, item.sz)
        const liveRoot = lvl.top[slot] >>> 0
        if (lvl.state[slot] < READY || liveRoot === 0 || liveRoot === UNREADY || (liveRoot & UNREADY) !== 0) {
          if (this.builtSectors.has(k)) {
            this.pendingInval.set(k, { level: lv, sx: item.sx, sy: item.sy, sz: item.sz })
          }
          continue
        }
        buildByLevel[lv - 1]!.push({ level: item.level, sx: item.sx, sy: item.sy, sz: item.sz, root: liveRoot })
        builtKeys.add(k)
        // Builds run first and their cap is smaller than the invalidation cap.
        if (this.builtSectors.has(k)) {
          this.pendingInval.delete(k)
          invalByLevel[lv - 1]!.push({ level: lv, sx: item.sx, sy: item.sy, sz: item.sz })
          pickedInvals++
        }
        this.builtSectors.add(k)
        pickedBuilds++
        if (pickedBuilds >= cap) break
      }
    }

    // Drain remaining standalone invalidations (evicted / air / uniform sectors).
    for (let lv = 1; lv <= 5 && pickedInvals < MAX_MIP_INVAL_PER_FRAME; lv++) {
      for (const [k, inv] of this.pendingInval) {
        if (inv.level !== lv) continue
        this.pendingInval.delete(k)
        this.builtSectors.delete(k)
        invalByLevel[lv - 1]!.push(inv)
        pickedInvals++
        if (pickedInvals >= MAX_MIP_INVAL_PER_FRAME) break
      }
    }

    // Budget-limited convergence: if a sector at L < 5 was built or invalidated this frame and its
    // resident parent at L+1 was NOT built in this same dispatch, mark the parent for the next frame.
    for (let lvIdx = 0; lvIdx < 4; lvIdx++) {
      const parentLevel = lvIdx + 2
      const parent = levels[parentLevel]
      if (!parent) continue
      const builds = buildByLevel[lvIdx]!
      const invals = invalByLevel[lvIdx]!
      for (let pass = 0; pass < 2; pass++) {
        const list = pass === 0 ? builds : invals
        for (let i = 0; i < list.length; i++) {
          const item = list[i]!
          const px = item.sx >> 1
          const py = item.sy >> 1
          const pz = item.sz >> 1
          const pKey = `${parentLevel}:${px},${py},${pz}`
          if (builtKeys.has(pKey) || !parent.holds(px, py, pz)) continue
          const pSlot = parent.slot(px, py, pz)
          if (parent.state[pSlot] < READY) continue
          this.markSector(parentLevel, px, py, pz, parent.top[pSlot] >>> 0)
        }
      }
    }

    this.stats.pending = this.pending.size
    this.stats.pendingInvalidations = this.pendingInval.size

    if (!this.needsPoolClear && pickedBuilds === 0 && pickedInvals === 0) return 0

    let jobCursor = 0
    let invalCursor = 0
    const levelRanges = this.levelRangesScratch
    levelRanges.length = 0

    for (let lvIdx = 0; lvIdx < 5; lvIdx++) {
      const builds = buildByLevel[lvIdx]!
      const invals = invalByLevel[lvIdx]!
      if (builds.length === 0 && invals.length === 0) continue
      const buildOffset = jobCursor
      const invalOffset = invalCursor
      const childLevel = levels[lvIdx]

      for (let bi = 0; bi < builds.length; bi++) {
        const item = builds[bi]!
        const w = jobCursor * JOB_WORDS
        this.jobsScratch[w + 0] = item.root >>> 0
        this.jobsScratch[w + 1] = item.level >>> 0
        this.jobsScratch[w + 2] = item.sx | 0
        this.jobsScratch[w + 3] = item.sy | 0
        this.jobsScratch[w + 4] = item.sz | 0
        this.jobsScratch[w + 5] = 0
        this.jobsScratch[w + 6] = 0
        this.jobsScratch[w + 7] = 0
        for (let o = 0; o < 8; o++) {
          const cx = (item.sx << 1) + (o & 1)
          const cz = (item.sz << 1) + ((o >> 1) & 1)
          const cy = (item.sy << 1) + ((o >> 2) & 1)
          let cRoot = 0
          if (childLevel && childLevel.holds(cx, cy, cz)) {
            const cSlot = childLevel.slot(cx, cy, cz)
            if (childLevel.state[cSlot] >= READY && !childLevel.provisional[cSlot]) {
              const raw = childLevel.top[cSlot] >>> 0
              if (raw !== 0 && raw !== UNREADY) cRoot = raw
            }
          }
          this.jobsScratch[w + 8 + o] = cRoot >>> 0
        }
        jobCursor++
      }

      for (let ii = 0; ii < invals.length; ii++) {
        const inv = invals[ii]!
        const w = invalCursor * INVAL_WORDS
        this.invalScratch[w + 0] = inv.sx | 0
        this.invalScratch[w + 1] = inv.sy | 0
        this.invalScratch[w + 2] = inv.sz | 0
        this.invalScratch[w + 3] = inv.level >>> 0
        invalCursor++
      }

      levelRanges.push({
        lvIdx,
        buildOffset,
        buildCount: builds.length,
        invalOffset,
        invalCount: invals.length,
      })
    }

    if (!this.bindGroup || this.boundPool !== poolBuffer) {
      this.boundPool = poolBuffer
      this.bindGroup = this.device.createBindGroup({
        label: 'paged-cascade-mips-bg',
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.paramsBuf, size: 32 } },
          { binding: 1, resource: { buffer: poolBuffer } },
          { binding: 2, resource: { buffer: this.jobsBuf } },
          { binding: 3, resource: { buffer: this.invalBuf } },
          { binding: 4, resource: { buffer: this.claimsBuf } },
        ],
      })
    }

    // Allocate a disjoint ring slot in paramsBuf/jobsBuf/invalBuf so multiple outstanding unsubmitted
    // caller encoders never overwrite one another's staged dispatch descriptors (#1797).
    const ringSlot = (this.ringCursor++) & (MIP_RING_SLOTS - 1)
    const jobBase = ringSlot * MAX_MIP_JOBS_PER_FRAME
    const invalBase = ringSlot * MAX_MIP_INVAL_PER_FRAME
    const paramBaseBytes = ringSlot * 5 * PARAMS_STRIDE_BYTES

    for (let i = 0; i < levelRanges.length; i++) {
      const r = levelRanges[i]!
      const pOff = (i * PARAMS_STRIDE_BYTES) / 4
      this.paramsScratch[pOff + 0] = r.buildCount >>> 0
      this.paramsScratch[pOff + 1] = this.mipBase >>> 0
      this.paramsScratch[pOff + 2] = this.slotCount >>> 0
      this.paramsScratch[pOff + 3] = (jobBase + r.buildOffset) >>> 0
      this.paramsScratch[pOff + 4] = (r.lvIdx + 1) >>> 0
      this.paramsScratch[pOff + 5] = this.stageEpoch >>> 0
      this.paramsScratch[pOff + 6] = (invalBase + r.invalOffset) >>> 0
      this.paramsScratch[pOff + 7] = r.invalCount >>> 0
    }
    if (jobCursor > 0) {
      this.device.queue.writeBuffer(this.jobsBuf, jobBase * JOB_WORDS * 4, this.jobsScratch, 0, jobCursor * JOB_WORDS)
    }
    if (invalCursor > 0) {
      this.device.queue.writeBuffer(this.invalBuf, invalBase * INVAL_WORDS * 4, this.invalScratch, 0, invalCursor * INVAL_WORDS)
    }
    if (levelRanges.length > 0) {
      this.device.queue.writeBuffer(this.paramsBuf, paramBaseBytes, this.paramsScratch, 0, levelRanges.length * (PARAMS_STRIDE_BYTES / 4))
    }

    const ownedEncoder = encoder === undefined
    const enc = encoder ?? this.device.createCommandEncoder({ label: 'paged-cascade-mips-enc' })
    this.lastEncoder = encoder
    if (this.needsPoolClear) {
      enc.clearBuffer(poolBuffer, this.mipBase * 4, this.slotCount * DIR_MIP_STRIDE_WORDS * 4)
      this.needsPoolClear = false
    }
    const dynOff = this.dynOffScratch
    for (let i = 0; i < levelRanges.length; i++) {
      const r = levelRanges[i]!
      const lv = r.lvIdx + 1
      dynOff[0] = paramBaseBytes + i * PARAMS_STRIDE_BYTES
      const lvSlots = directionalMipLevelCount(this.slotCount, lv)

      if (r.invalCount > 0) {
        // Pass A: invalidate stale slots for evicted/air/uniform/rebuilt sectors & reset atomic claims.
        const passInval = enc.beginComputePass({ label: `paged-cascade-mips-inval-L${lv}` })
        passInval.setPipeline(this.invalPipeline!)
        passInval.setBindGroup(0, this.bindGroup, dynOff)
        passInval.dispatchWorkgroups(Math.ceil(lvSlots / 64), 1, 1)
        passInval.end()
      } else if (r.buildCount > 0) {
        // Zero-invalidation fast path: clear atomic claims directly via DMA instead of a full-table compute pass (#1797).
        const lvBase = directionalMipLevelBase(this.slotCount, lv)
        enc.clearBuffer(this.claimsBuf, lvBase * 4, lvSlots * 4)
      }

      if (r.buildCount > 0) {
        // Pass B: deterministic atomic slot claim (zero write race on hash collisions).
        const passClaim = enc.beginComputePass({ label: `paged-cascade-mips-claim-L${lv}` })
        passClaim.setPipeline(this.claimPipeline!)
        passClaim.setBindGroup(0, this.bindGroup, dynOff)
        passClaim.dispatchWorkgroups(r.buildCount, 64, 1)
        passClaim.end()

        // Pass C: sole winning invocation writes all 12 words, reading immutable L-1 slice.
        // 8 threads per coarse brick (1 per child octant) cooperate via workgroup shared memory (#2855).
        const passWrite = enc.beginComputePass({ label: `paged-cascade-mips-write-L${lv}` })
        passWrite.setPipeline(this.writePipeline!)
        passWrite.setBindGroup(0, this.bindGroup, dynOff)
        passWrite.dispatchWorkgroups(r.buildCount * 8, 64, 1)
        passWrite.end()
      }
    }
    if (ownedEncoder) {
      this.device.queue.submit([enc.finish()])
    }
    this.stats.dispatches++
    this.stats.sectorsBuilt += jobCursor
    this.stats.sectorsInvalidated += invalCursor
    return jobCursor
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.pending.clear()
    this.pendingInval.clear()
    this.builtSectors.clear()
    this.stats.pending = 0
    this.stats.pendingInvalidations = 0
    this.bindGroup = undefined
    this.boundPool = undefined
    this.lastEncoder = undefined
    this.paramsBuf.destroy()
    this.jobsBuf.destroy()
    this.invalBuf.destroy()
    this.claimsBuf.destroy()
  }
}

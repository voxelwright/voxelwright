// #1765: Resident-L0 subtractive GPU blast prediction, confirmed-brick snapshot overlay,
// monotonic world_rev reconciliation, and intent-count bounded replay ring.
//
// Strictly erasable TypeScript with zero DOM globals required so both Node stress tests
// and the WebGPU renderer run the exact same state machine and brick-relative i32 math.

import { BLAST_CRUMBLES, BLAST_GIVES, BLAST_I32_MAX_RADIUS, BLAST_MAX_GIVE } from './blast-rules.ts'
import { PAGED_PREDICT_WGSL } from './paged-predict-wgsl.ts'
import { warmupBuffer, warmupGroup, type HiddenWarmupFrameContext, createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'
import { type Level, READY } from './world-slots.ts'

export { BLAST_I32_MAX_RADIUS }
export const PREDICT_RING_CAP = 32
export const MAX_PREDICT_L0_SECTORS = 64
export const MAX_PREDICT_L1_SECTORS = 64
export const MAX_PREDICT_L2_SECTORS = 64
export const MAX_PREDICT_TOTAL_SECTORS = MAX_PREDICT_L0_SECTORS + MAX_PREDICT_L1_SECTORS + MAX_PREDICT_L2_SECTORS
export const MAX_OVERLAY_BRICKS = 8192

const UNREADY = 0x80000000
const I32_MIN = -2147483648
const I32_MAX = 2147483647
const PARAMS_STRIDE_BYTES = 256
const MAX_PASS_SLICES = PREDICT_RING_CAP + 4
const SECTOR_WORK_HEADER_WORDS = 20
const SECTOR_WORK_DIRTY_WORDS = 128
const SECTOR_WORK_WORDS = SECTOR_WORK_HEADER_WORDS + SECTOR_WORK_DIRTY_WORDS
const OVERLAY_HEADER_WORDS = 4
const OVERLAY_ENTRY_WORDS = 8
const PALETTE_WORDS = (65536 / 4) + 8192

const clampI32 = (v: number): number => (v < I32_MIN ? I32_MIN : v > I32_MAX ? I32_MAX : v)

function estimateBlastBricks(r: number, sectorCount: number): number {
  const reach = blastMaxReachI32(r)
  const br = Math.ceil(reach / 4) + 1
  return Math.min(sectorCount * 4096, Math.ceil((4 / 3) * Math.PI * br * br * br))
}

/**
 * Reserves a bounded, 4-word-aligned prediction scratch tail inside `world.poolBuffer` so GPU
 * prediction never mutates Rust's confirmed arena `[0, poolWords - scratchWords)` and adds zero bindings.
 */
export function predictScratchWords(poolWords: number): number {
  const avail = poolWords - PALETTE_WORDS
  if (avail < 24_576) return 0
  return Math.min(262_144, Math.floor(avail / 8) & ~63)
}

/** Exact 32-bit integer mirror of `engine/core/src/hash.rs::hash`. */
export function blastHash(x: number, z: number, seed: number): number {
  let h = (Math.imul(x | 0, 73856093) ^ Math.imul(z | 0, 83492791) ^ Math.imul(seed >>> 0, 2654435761)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0
  return (h ^ (h >>> 15)) >>> 0
}

/** Exact 32-bit integer mirror of `engine/core/src/hash.rs::hash3`. */
export function blastHash3(x: number, y: number, z: number, seed: number): number {
  const yu = y >>> 0
  const ymul = Math.imul(yu, 19349663) | 0
  const yrot = ((yu << 13) | (yu >>> 19)) >>> 0
  return blastHash((x | 0) ^ ymul, z | 0, ((seed >>> 0) ^ yrot) >>> 0)
}

/** Exact 32-bit integer mirror of `engine/core/src/scratch.rs::lumps`. */
export function blastLumps(cx: number, cy: number, cz: number): number {
  return blastHash(cx | 0, cz | 0, cy >>> 0)
}

export function blastGives(mat: number): number {
  return BLAST_GIVES[mat & 15]
}

export function blastCrumbles(mat: number): number {
  return BLAST_CRUMBLES[mat & 15]
}

/** Exact mirror of `engine/core/src/scratch.rs::blast_max_reach_i32`. */
export function blastMaxReachI32(r: number): number {
  const ri = r | 0
  return ri > 0 ? ((Math.imul(ri, BLAST_MAX_GIVE) / 16) | 0) + 1 : 0
}

/** Exact brick-relative i32 mirror of `engine/core/src/scratch.rs::blast_hits_i32`. */
export function blastHitsI32(
  bx: number, by: number, bz: number,
  lx: number, ly: number, lz: number,
  mat: number,
  rx: number, ry: number, rz: number,
  r: number,
  seed: number,
): boolean {
  const ri = r | 0
  if (ri <= 0 || ri > BLAST_I32_MAX_RADIUS) return false
  const g = blastGives(mat)
  if (g <= 0) return false
  const dx = (rx + lx) | 0
  const dy = (ry + ly) | 0
  const dz = (rz + lz) | 0
  const maxReach = blastMaxReachI32(ri)
  if (dx < -maxReach || dx > maxReach || dy < -maxReach || dy > maxReach || dz < -maxReach || dz > maxReach) return false
  const d2 = (Math.imul(dx, dx) + Math.imul(dy, dy) + Math.imul(dz, dz)) | 0
  const hx = ((bx >> 1) + (lx >> 1)) | 0
  const hy = ((by >> 1) + (ly >> 1)) | 0
  const hz = ((bz >> 1) + (lz >> 1)) | 0
  const lump = ((blastHash3(hx, hy, hz, seed) & 15) - 8) | 0
  const factor = (g * 8 + Math.imul(blastCrumbles(mat), lump)) | 0
  if (factor <= 0) return false
  const outR = Math.imul(ri, factor) >> 7
  return outR > 0 && d2 <= Math.imul(outR, outR)
}

/** Exact single-cell mirror of `engine/core/src/scratch.rs::blast_cell_hits_i32`. */
export function blastCellHitsI32(
  x: number, y: number, z: number,
  mat: number,
  cx: number, cy: number, cz: number,
  r: number,
  seed: number,
): boolean {
  const ri = r | 0
  if (ri <= 0 || ri > BLAST_I32_MAX_RADIUS) return false
  const bx = (x | 0) & ~3, by = (y | 0) & ~3, bz = (z | 0) & ~3
  const lx = (x | 0) & 3, ly = (y | 0) & 3, lz = (z | 0) & 3
  const rx = bx - (cx | 0), ry = by - (cy | 0), rz = bz - (cz | 0)
  const maxReach = blastMaxReachI32(ri)
  const limit = maxReach + 3
  if (rx < -limit || rx > maxReach || ry < -limit || ry > maxReach || rz < -limit || rz > maxReach) return false
  return blastHitsI32(bx, by, bz, lx, ly, lz, mat, rx, ry, rz, ri, seed)
}

/** Exact 4³ brick mask mirror of `engine/core/src/scratch.rs::blast_brick_mask_i32`. */
export function blastBrickMaskI32(
  bx: number, by: number, bz: number,
  occLo: number, occHi: number,
  materials: ArrayLike<number>,
  cx: number, cy: number, cz: number,
  r: number,
  seed: number,
): [number, number] {
  const ri = r | 0
  if (((occLo | occHi) >>> 0) === 0 || ri <= 0 || ri > BLAST_I32_MAX_RADIUS) return [0, 0]
  const rx = (bx | 0) - (cx | 0), ry = (by | 0) - (cy | 0), rz = (bz | 0) - (cz | 0)
  const maxReach = blastMaxReachI32(ri)
  const limit = maxReach + 3
  if (rx < -limit || rx > maxReach || ry < -limit || ry > maxReach || rz < -limit || rz > maxReach) return [0, 0]
  let cLo = 0, cHi = 0
  for (let bit = 0; bit < 64; bit++) {
    const word = bit < 32 ? occLo : occHi
    if (((word >>> (bit & 31)) & 1) === 0) continue
    const lx = bit & 3, ly = (bit >> 4) & 3, lz = (bit >> 2) & 3
    if (blastHitsI32(bx | 0, by | 0, bz | 0, lx, ly, lz, materials[bit], rx, ry, rz, ri, seed)) {
      if (bit < 32) cLo = (cLo | (1 << bit)) >>> 0
      else cHi = (cHi | (1 << (bit - 32))) >>> 0
    }
  }
  return [cLo, cHi]
}

export interface PredictedIntent {
  readonly seq: number
  readonly centre: readonly [number, number, number]
  readonly radius: number
  readonly seed: number
  readonly lo: readonly [number, number, number]
  readonly hi: readonly [number, number, number]
  readonly hasNonResidentTarget: boolean
}

export interface PredictionStats {
  submitted: number
  predicted: number
  replayed: number
  acked: number
  rejected: number
  staleDeltas: number
  resyncs: number
  overflows: number
  nonResidentSkips: number
  evictions: number
  gpuDispatches: number
  activeIntents: number
  pinnedSectors: number
  overflowed: boolean
  resyncPending: boolean
}

export type SubmitBlastOutcome =
  | { status: 'predicted'; intent: PredictedIntent }
  | { status: 'non_resident' }
  | { status: 'overflow'; rolledBackAll: boolean }
  | { status: 'paused' }
  | { status: 'invalid' }

export type ReconcileOutcome =
  | { status: 'stale' }
  | { status: 'resync' }
  | { status: 'converged'; dropped: number }
  | { status: 'replay'; intents: readonly PredictedIntent[]; dropped: number }

const secKey = (level: number, sx: number, sy: number, sz: number) => `${level}:${sx},${sy},${sz}`

const boxesOverlapInclusive = (
  aLo: readonly [number, number, number],
  aHi: readonly [number, number, number],
  bLo: readonly [number, number, number],
  bHi: readonly [number, number, number],
) => aLo[0] <= bHi[0] && aHi[0] >= bLo[0] && aLo[1] <= bHi[1] && aHi[1] >= bLo[1] && aLo[2] <= bHi[2] && aHi[2] >= bLo[2]

/**
 * Pure deterministic prediction & reconciliation state machine (#1765).
 * Enforces monotonic `world_rev` and `acked_intent_id`, bounds pending intents to `PREDICT_RING_CAP`,
 * tracks pinned resident L0 sectors against LRU eviction, and fails closed cleanly on overflow,
 * resync gaps, eviction, or non-resident targets.
 */
export class PredictionState {
  confirmedRev = 0
  lastAckedIntent = 0
  lastSubmittedIntent = 0
  readonly ring: PredictedIntent[] = []
  resyncPending = false
  overflowed = false
  pausedUntilIntent = 0
  dirty = false
  gpuApplied = false
  readonly pinned = new Set<string>()
  readonly stats: PredictionStats = {
    submitted: 0,
    predicted: 0,
    replayed: 0,
    acked: 0,
    rejected: 0,
    staleDeltas: 0,
    resyncs: 0,
    overflows: 0,
    nonResidentSkips: 0,
    evictions: 0,
    gpuDispatches: 0,
    activeIntents: 0,
    pinnedSectors: 0,
    overflowed: false,
    resyncPending: false,
  }

  private syncStats() {
    this.stats.activeIntents = this.ring.length
    this.stats.pinnedSectors = this.pinned.size
    this.stats.overflowed = this.overflowed
    this.stats.resyncPending = this.resyncPending
  }

  private rebuildPins(isResidentL0?: (sx: number, sy: number, sz: number) => boolean) {
    this.pinned.clear()
    if (this.overflowed || this.resyncPending || this.pausedUntilIntent > this.lastAckedIntent) {
      this.syncStats()
      return
    }
    for (const intent of this.ring) {
      const x0 = Math.floor(intent.lo[0] / 64), x1 = Math.floor(intent.hi[0] / 64)
      const y0 = Math.floor(intent.lo[1] / 64), y1 = Math.floor(intent.hi[1] / 64)
      const z0 = Math.floor(intent.lo[2] / 64), z1 = Math.floor(intent.hi[2] / 64)
      for (let sy = y0; sy <= y1; sy++) {
        for (let sz = z0; sz <= z1; sz++) {
          for (let sx = x0; sx <= x1; sx++) {
            if (!isResidentL0 || isResidentL0(sx, sy, sz)) {
              this.pinned.add(secKey(0, sx, sy, sz))
            }
          }
        }
      }
    }
    this.syncStats()
  }

  /** Fail closed immediately (e.g. GPU scratch/overlay overflow or failed dispatch). */
  failClosedOverflow(): boolean {
    const had = this.ring.length > 0 || this.gpuApplied
    this.overflowed = true
    this.ring.length = 0
    this.pinned.clear()
    this.dirty = true
    this.stats.overflows++
    this.syncStats()
    return had
  }

  hasActivePrediction(): boolean {
    return this.ring.length > 0 && !this.overflowed && !this.resyncPending && this.pausedUntilIntent <= this.lastAckedIntent
  }

  isPinned(level: number, sx: number, sy: number, sz: number): boolean {
    return level === 0 && this.pinned.has(secKey(0, sx, sy, sz))
  }

  /**
   * Submits a single subtractive blast intent `(intentSeq, centre, radius)` for resident-L0 prediction.
   * `isResidentL0(sx, sy, sz)` returns true iff the L0 sector is confirmed resident on GPU (not MISSING/FLYING/provisional).
   * Declines partial residency (`nonResident > 0`) and preflights scratch/overlay/sector bounds in O(1)
   * so GPU and collision always agree on the exact same 100% resident footprint.
   */
  submitBlast(
    intentSeq: number,
    centre: readonly [number, number, number],
    radius: number,
    isResidentL0: (sx: number, sy: number, sz: number) => boolean,
    scratchWords?: number,
  ): SubmitBlastOutcome {
    const cx = centre[0] | 0, cy = centre[1] | 0, cz = centre[2] | 0, r = radius | 0
    if (intentSeq <= this.lastSubmittedIntent || r <= 0 || r > BLAST_I32_MAX_RADIUS) {
      return { status: 'invalid' }
    }
    this.lastSubmittedIntent = intentSeq
    this.stats.submitted++

    if (this.resyncPending || this.overflowed || this.pausedUntilIntent > this.lastAckedIntent) {
      this.syncStats()
      return { status: 'paused' }
    }

    if (this.ring.length >= PREDICT_RING_CAP) {
      return { status: 'overflow', rolledBackAll: this.failClosedOverflow() }
    }

    const reach = blastMaxReachI32(r)
    const lo: [number, number, number] = [clampI32(cx - reach), clampI32(cy - reach), clampI32(cz - reach)]
    const hi: [number, number, number] = [clampI32(cx + reach), clampI32(cy + reach), clampI32(cz + reach)]
    const x0 = Math.floor(lo[0] / 64), x1 = Math.floor(hi[0] / 64)
    const y0 = Math.floor(lo[1] / 64), y1 = Math.floor(hi[1] / 64)
    const z0 = Math.floor(lo[2] / 64), z1 = Math.floor(hi[2] / 64)

    // O(1) pre-enumeration sector bound (prevents 700M-cell loops at r=8192 and enforces MAX_PREDICT_L0_SECTORS).
    const spanX = x1 - x0 + 1
    const spanY = y1 - y0 + 1
    const spanZ = z1 - z0 + 1
    if (spanX <= 0 || spanY <= 0 || spanZ <= 0
      || spanX > MAX_PREDICT_L0_SECTORS || spanY > MAX_PREDICT_L0_SECTORS || spanZ > MAX_PREDICT_L0_SECTORS
      || spanX * spanY * spanZ > MAX_PREDICT_L0_SECTORS) {
      return { status: 'overflow', rolledBackAll: this.failClosedOverflow() }
    }

    const touchedKeys: string[] = []
    for (let sy = y0; sy <= y1; sy++) {
      for (let sz = z0; sz <= z1; sz++) {
        for (let sx = x0; sx <= x1; sx++) {
          // Decline partial residency: every L0 sector overlapping the blast must be confirmed resident
          // so GPU prediction and collision never diverge across a resident/non-resident sector seam.
          if (!isResidentL0(sx, sy, sz)) {
            this.stats.nonResidentSkips++
            this.syncStats()
            return { status: 'non_resident' }
          }
          touchedKeys.push(secKey(0, sx, sy, sz))
        }
      }
    }

    // Union sector cap across the active replay ring.
    let unionSectors = this.pinned.size
    for (let i = 0; i < touchedKeys.length; i++) {
      if (!this.pinned.has(touchedKeys[i])) unionSectors++
    }
    if (unionSectors > MAX_PREDICT_L0_SECTORS) {
      return { status: 'overflow', rolledBackAll: this.failClosedOverflow() }
    }

    // Preflight GPU scratch & overlay capacity before admitting prediction or opening collision.
    if (scratchWords !== undefined) {
      let estBricks = estimateBlastBricks(r, touchedKeys.length)
      for (let i = 0; i < this.ring.length; i++) {
        const prev = this.ring[i]
        const px = Math.floor(prev.hi[0] / 64) - Math.floor(prev.lo[0] / 64) + 1
        const py = Math.floor(prev.hi[1] / 64) - Math.floor(prev.lo[1] / 64) + 1
        const pz = Math.floor(prev.hi[2] / 64) - Math.floor(prev.lo[2] / 64) + 1
        estBricks += estimateBlastBricks(prev.radius, Math.max(1, px * py * pz))
      }
      const totalIntents = this.ring.length + 1
      const estMids = Math.min(unionSectors * 64, estBricks)
      // Strict upper bound across all replayed intents: repeated L0 dirs + L1/L2 dirs + uniform setup + repeated mid tables + aligned bricks.
      const estWords = unionSectors * (324 * (totalIntents + 2) + 3 * 144)
        + Math.min(unionSectors * 64 * totalIntents, estBricks * 64)
        + estMids * 64 * 2
        + estBricks * 16
      if (scratchWords < 4096 || estBricks > MAX_OVERLAY_BRICKS || estWords > scratchWords) {
        return { status: 'overflow', rolledBackAll: this.failClosedOverflow() }
      }
    }

    const intent: PredictedIntent = {
      seq: intentSeq,
      centre: [cx, cy, cz],
      radius: r,
      seed: blastLumps(cx, cy, cz),
      lo,
      hi,
      hasNonResidentTarget: false,
    }
    this.ring.push(intent)
    for (let i = 0; i < touchedKeys.length; i++) this.pinned.add(touchedKeys[i])
    this.dirty = true
    this.stats.predicted++
    this.syncStats()
    return { status: 'predicted', intent }
  }

  /**
   * Records a non-blast edit (e.g. room stamp, rubble deposit, paint). If it overlaps any active
   * speculative blast AABB, fail closed cleanly (pause prediction until this edit commits).
   */
  submitNonBlast(intentSeq: number, box: readonly [number, number, number, number, number, number]): boolean {
    if (intentSeq > this.lastSubmittedIntent) this.lastSubmittedIntent = intentSeq
    if (!this.ring.length) return false
    const lo: [number, number, number] = [box[0] | 0, box[1] | 0, box[2] | 0]
    const hi: [number, number, number] = [(box[3] - 1) | 0, (box[4] - 1) | 0, (box[5] - 1) | 0]
    if (!this.ring.some(b => boxesOverlapInclusive(b.lo, b.hi, lo, hi))) return false
    this.pausedUntilIntent = Math.max(this.pausedUntilIntent, intentSeq)
    this.ring.length = 0
    this.pinned.clear()
    this.dirty = true
    this.syncStats()
    return true
  }

  /**
   * Reconciles an authoritative worker delta / revision advance.
   * Rejects stale or out-of-order packets (`worldRev <= confirmedRev` or `ackedIntentId < lastAckedIntent`),
   * flags a revision gap (`worldRev > confirmedRev + 1` unless `expectedRevStep` accounts for batched
   * seeds/writes in one ordered worker turn) for resync, and otherwise commits confirmed state and
   * returns the exact remaining unacked intents (`intent.seq > ackedIntentId`) to replay in order.
   */
  reconcileDelta(
    worldRev: number,
    ackedIntentId: number,
    opts?: { committed?: readonly { intent: number }[]; refused?: boolean; expectedRev?: number; isResidentL0?: (sx: number, sy: number, sz: number) => boolean },
  ): ReconcileOutcome {
    if (worldRev <= this.confirmedRev || ackedIntentId < this.lastAckedIntent) {
      this.stats.staleDeltas++
      this.syncStats()
      return { status: 'stale' }
    }
    const maxAllowedRev = opts?.expectedRev ?? (this.confirmedRev + 1)
    if (worldRev > maxAllowedRev) {
      this.resyncPending = true
      this.ring.length = 0
      this.pinned.clear()
      this.dirty = true
      this.stats.resyncs++
      this.syncStats()
      return { status: 'resync' }
    }

    this.confirmedRev = worldRev
    if (ackedIntentId > this.lastAckedIntent) {
      this.stats.acked += ackedIntentId - this.lastAckedIntent
      this.lastAckedIntent = ackedIntentId
    }
    if (opts?.refused) this.stats.rejected++

    let dropped = 0
    while (this.ring.length > 0 && (this.ring[0].seq <= this.lastAckedIntent ||
      opts?.committed?.some(r => r.intent === this.ring[0].seq))) {
      this.ring.shift()
      dropped++
    }

    // Resume once all pending intents that triggered overflow or non-blast pause have drained.
    if (this.overflowed && this.lastAckedIntent >= this.lastSubmittedIntent) {
      this.overflowed = false
    }
    if (this.pausedUntilIntent > 0 && this.lastAckedIntent >= this.pausedUntilIntent) {
      this.pausedUntilIntent = 0
    }

    this.rebuildPins(opts?.isResidentL0)
    this.dirty = true

    if (!this.hasActivePrediction()) {
      return { status: 'converged', dropped }
    }
    this.stats.replayed += this.ring.length
    this.syncStats()
    return { status: 'replay', intents: this.ring.slice(), dropped }
  }

  /** Completes a pending authoritative resync snapshot and resumes clean prediction. */
  onResyncCommitted(
    worldRev: number,
    ackedIntentId: number,
    isResidentL0?: (sx: number, sy: number, sz: number) => boolean,
  ): ReconcileOutcome {
    if (worldRev < this.confirmedRev || ackedIntentId < this.lastAckedIntent) {
      this.stats.staleDeltas++
      this.syncStats()
      return { status: 'stale' }
    }
    this.resyncPending = false
    this.overflowed = false
    this.pausedUntilIntent = 0
    this.confirmedRev = worldRev
    this.lastAckedIntent = ackedIntentId
    let dropped = 0
    while (this.ring.length > 0 && this.ring[0].seq <= this.lastAckedIntent) {
      this.ring.shift()
      dropped++
    }
    this.rebuildPins(isResidentL0)
    this.dirty = true
    if (!this.hasActivePrediction()) return { status: 'converged', dropped }
    this.stats.replayed += this.ring.length
    this.syncStats()
    return { status: 'replay', intents: this.ring.slice(), dropped }
  }

  /** Handles forced eviction (e.g. clipmap box shift) of a pinned L0 sector by failing closed cleanly. */
  onSectorEvicted(level: number, sx: number, sy: number, sz: number): boolean {
    if (level !== 0) return false
    const key = secKey(0, sx, sy, sz)
    if (!this.pinned.has(key)) return false
    this.ring.length = 0
    this.pinned.clear()
    this.stats.evictions++
    this.dirty = true
    this.syncStats()
    return true
  }

  /**
   * Returns true iff world cell `(x, y, z)` of `kind` lies inside an active unacked predicted
   * opening (evaluated with the exact brick-relative i32 rule). Used by `physics-bridge.ts`
   * to extend `invisibleHit` detection to predicted openings inside already-uploaded sectors.
   */
  isPredictedOpening(x: number, y: number, z: number, kind: number): boolean {
    if (!this.hasActivePrediction()) return false
    const mat = kind & 15
    if (mat === 0) return false
    const xi = x | 0, yi = y | 0, zi = z | 0
    for (let i = 0; i < this.ring.length; i++) {
      const b = this.ring[i]
      if (xi < b.lo[0] || xi > b.hi[0] || yi < b.lo[1] || yi > b.hi[1] || zi < b.lo[2] || zi > b.hi[2]) continue
      if (blastCellHitsI32(xi, yi, zi, mat, b.centre[0], b.centre[1], b.centre[2], b.radius, b.seed)) {
        return true
      }
    }
    return false
  }

  reset() {
    this.confirmedRev = 0
    this.lastAckedIntent = 0
    this.lastSubmittedIntent = 0
    this.ring.length = 0
    this.resyncPending = false
    this.overflowed = false
    this.pausedUntilIntent = 0
    this.dirty = false
    this.gpuApplied = false
    this.pinned.clear()
    this.syncStats()
  }
}

interface ResidentTarget {
  sx: number
  sy: number
  sz: number
  level: number
  slotWordOff: number
  supWordOff: number
  supBit: number
  confirmedRoot: number
  childIdx: [number, number, number, number, number, number, number, number]
}

function superMaskCoords(l: Level, slot: number, levelOffset: number): { supWordOff: number; supBit: number } {
  const gx = l.grid[0], gz = l.grid[2]
  const slots = gx * l.grid[1] * gz
  const wx = slot % gx
  const wz = Math.floor(slot / gx) % gz
  const wy = Math.floor(slot / (gx * gz))
  const supBase = levelOffset + slots + 2 * ((wx >> 2) + (gx >> 2) * ((wz >> 2) + (gz >> 2) * (wy >> 2)))
  const bit = (wx & 3) + 4 * (wz & 3) + 16 * (wy & 3)
  return { supWordOff: supBase + (bit >> 5), supBit: bit & 31 }
}

/**
 * WebGPU compute executor for resident-L0 subtractive blast prediction, confirmed-brick
 * snapshot recording, L0 -> L1 -> L2 dirty propagation, and atomic fail-closed topBuffer commit.
 */
export class GpuBrickPredictor {
  // BrickPages exposes the overlay, not its predictor. Use its identity only, never bind it for warmup.
  private static readonly owners = new WeakMap<GPUBuffer, GpuBrickPredictor>()

  static warmDraw(ctx: HiddenWarmupFrameContext, overlay?: GPUBuffer): boolean {
    const owner = overlay && this.owners.get(overlay)
    if (!owner?.ready || owner.device !== ctx.device) return false
    const storage = (size: number) => ({ buffer: warmupBuffer(ctx, size, GPUBufferUsage.STORAGE) })
    // Zero sectors, parents and commits. Even the pool, work, overlay and top are private to this pass.
    const group = warmupGroup(ctx, owner.bindLayout,
      { buffer: warmupBuffer(ctx, 64, GPUBufferUsage.UNIFORM) },
      storage(4), storage(SECTOR_WORK_WORDS * 4), storage((OVERLAY_HEADER_WORDS + OVERLAY_ENTRY_WORDS) * 4), storage(4))
    const pass = ctx.encoder.beginComputePass({ label: 'warmup-paged-predict' })
    pass.setBindGroup(0, group, [0])
    for (const pipe of [owner.blastPipe!, owner.cascadePipe!, owner.commitPipe!]) {
      pass.setPipeline(pipe)
      pass.dispatchWorkgroups(1)
    }
    pass.end()
    return true
  }

  private readonly device: GPUDevice
  private readonly bindLayout: GPUBindGroupLayout
  private blastPipe: GPUComputePipeline | null = null
  private cascadePipe: GPUComputePipeline | null = null
  private commitPipe: GPUComputePipeline | null = null
  private readonly warmPromise: Promise<void>
  private readonly paramsBuf: GPUBuffer
  private readonly workBuf: GPUBuffer
  readonly overlayBuf: GPUBuffer
  private readonly overflowReadBuf: GPUBuffer
  private overflowReadBusy = false
  private overflowReadPending = false
  private readonly paramsCpu = new Int32Array((MAX_PASS_SLICES * PARAMS_STRIDE_BYTES) / 4)
  private readonly workCpu = new Int32Array(MAX_PREDICT_TOTAL_SECTORS * SECTOR_WORK_WORDS)
  private readonly zeroHeader = new Uint32Array(OVERLAY_HEADER_WORDS)
  private bindGroup: GPUBindGroup | null = null
  private boundPool: GPUBuffer | null = null
  private boundTop: GPUBuffer | null = null
  private destroyed = false
  private failed = false
  onOverflow?: () => void

  constructor(device: GPUDevice, options?: { readonly async?: boolean }) {
    this.device = device
    const module = device.createShaderModule({ label: 'paged-predict-wgsl', code: PAGED_PREDICT_WGSL })
    this.bindLayout = device.createBindGroupLayout({
      label: 'paged-predict-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const layout = device.createPipelineLayout({ label: 'paged-predict-pl', bindGroupLayouts: [this.bindLayout] })
    const blastDesc: GPUComputePipelineDescriptor = { label: 'paged-predict-blast', layout, compute: { module, entryPoint: 'cs_predict_blast' } }
    const cascadeDesc: GPUComputePipelineDescriptor = { label: 'paged-predict-cascade', layout, compute: { module, entryPoint: 'cs_propagate_cascade' } }
    const commitDesc: GPUComputePipelineDescriptor = { label: 'paged-predict-commit', layout, compute: { module, entryPoint: 'cs_commit_top' } }
    if (options?.async && typeof device.createComputePipelineAsync === 'function') {
      const asyncMeta = { warmPhase: 'first5m' as const, shaderId: 'paged-predict' }
      this.warmPromise = Promise.all([
        createComputePipelineAsync(device, blastDesc, asyncMeta),
        createComputePipelineAsync(device, cascadeDesc, asyncMeta),
        createComputePipelineAsync(device, commitDesc, asyncMeta),
      ]).then(([b, c, m]) => {
        if (this.destroyed) return
        this.blastPipe = b
        this.cascadePipe = c
        this.commitPipe = m
      }, (err: unknown) => {
        this.failed = true
        console.warn('paged-predict async pipeline init failed:', err)
      })
    } else {
      const meta = { warmPhase: 'first5m' as const, shaderId: 'paged-predict', allowSync: true }
      this.blastPipe = createComputePipeline(device, blastDesc, meta)
      this.cascadePipe = createComputePipeline(device, cascadeDesc, meta)
      this.commitPipe = createComputePipeline(device, commitDesc, meta)
      this.warmPromise = Promise.resolve()
    }

    this.paramsBuf = device.createBuffer({
      label: 'paged-predict-params',
      size: MAX_PASS_SLICES * PARAMS_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.workBuf = device.createBuffer({
      label: 'paged-predict-work',
      size: MAX_PREDICT_TOTAL_SECTORS * SECTOR_WORK_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.overlayBuf = device.createBuffer({
      label: 'paged-predict-overlay',
      size: (OVERLAY_HEADER_WORDS + MAX_OVERLAY_BRICKS * OVERLAY_ENTRY_WORDS) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    GpuBrickPredictor.owners.set(this.overlayBuf, this)
    this.overflowReadBuf = device.createBuffer({
      label: 'paged-predict-overflow-read',
      size: OVERLAY_HEADER_WORDS * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    })
  }

  get ready(): boolean {
    return !this.destroyed && !this.failed && this.blastPipe !== null && this.cascadePipe !== null && this.commitPipe !== null
  }

  get isFailed(): boolean {
    return this.failed
  }

  whenWarm(): Promise<void> {
    return this.warmPromise
  }

  private ensureBindGroup(poolBuffer: GPUBuffer, topBuffer: GPUBuffer): GPUBindGroup {
    if (this.bindGroup && this.boundPool === poolBuffer && this.boundTop === topBuffer) return this.bindGroup
    this.boundPool = poolBuffer
    this.boundTop = topBuffer
    this.bindGroup = this.device.createBindGroup({
      label: 'paged-predict-bg',
      layout: this.bindLayout,
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuf, offset: 0, size: 64 } },
        { binding: 1, resource: { buffer: poolBuffer } },
        { binding: 2, resource: { buffer: this.workBuf } },
        { binding: 3, resource: { buffer: this.overlayBuf } },
        { binding: 4, resource: { buffer: topBuffer } },
      ],
    })
    return this.bindGroup
  }

  /**
   * Replays all active unacked intents in submission order onto resident L0 bricks, propagates
   * conservative dirty occupancy through resident L1 and L2 sectors, and atomically publishes
   * predicted roots to `topBuffer` (failing closed cleanly on scratch/overlay overflow).
   * A supplied frame encoder must be submitted synchronously before yielding to the event loop.
   */
  dispatch(
    levels: readonly Level[],
    levelOffsets: readonly number[],
    poolBuffer: GPUBuffer,
    topBuffer: GPUBuffer,
    scratchBase: number,
    scratchWords: number,
    intents: readonly PredictedIntent[],
    confirmedRev: number,
    encoder?: GPUCommandEncoder,
  ): 'dispatched' | 'noop' | 'overflow' {
    if (this.destroyed || !intents.length || !levels.length || !this.blastPipe || !this.cascadePipe || !this.commitPipe) return 'noop'
    if (scratchWords < 4096) return 'overflow'
    const l0 = levels[0]
    if (!l0) return 'noop'

    const alignedScratchBase = (scratchBase + 3) & ~3
    const alignedScratchWords = Math.max(0, (scratchWords - (alignedScratchBase - scratchBase)) & ~3)
    if (alignedScratchWords < 4096) return 'overflow'

    const targets: ResidentTarget[] = []
    const l0Map = new Map<string, number>()

    for (let i = 0; i < intents.length; i++) {
      const b = intents[i]
      const x0 = Math.floor(b.lo[0] / 64), x1 = Math.floor(b.hi[0] / 64)
      const y0 = Math.floor(b.lo[1] / 64), y1 = Math.floor(b.hi[1] / 64)
      const z0 = Math.floor(b.lo[2] / 64), z1 = Math.floor(b.hi[2] / 64)
      for (let sy = y0; sy <= y1; sy++) {
        for (let sz = z0; sz <= z1; sz++) {
          for (let sx = x0; sx <= x1; sx++) {
            if (!l0.holds(sx, sy, sz)) return 'overflow'
            const slot = l0.slot(sx, sy, sz)
            if (l0.state[slot] < READY || l0.provisional[slot]) return 'overflow'
            const root = l0.top[slot] >>> 0
            if (root === UNREADY) return 'overflow'
            if (root === 0) continue
            const key = secKey(0, sx, sy, sz)
            if (l0Map.has(key)) continue
            if (targets.length >= MAX_PREDICT_L0_SECTORS) return 'overflow'
            const { supWordOff, supBit } = superMaskCoords(l0, slot, levelOffsets[0])
            l0Map.set(key, targets.length)
            targets.push({
              sx, sy, sz, level: 0,
              slotWordOff: levelOffsets[0] + slot,
              supWordOff, supBit,
              confirmedRoot: root,
              childIdx: [-1, -1, -1, -1, -1, -1, -1, -1],
            })
          }
        }
      }
    }

    const l0Count = targets.length
    if (l0Count === 0) return 'noop'

    // Collect resident L1 parents of touched L0 sectors.
    const l1Offset = targets.length
    const l1Map = new Map<string, number>()
    const l1 = levels[1]
    if (l1) {
      for (let i = 0; i < l0Count; i++) {
        const c = targets[i]
        const px = c.sx >> 1, py = c.sy >> 1, pz = c.sz >> 1
        if (!l1.holds(px, py, pz)) continue
        const slot = l1.slot(px, py, pz)
        if (l1.state[slot] < READY || l1.provisional[slot]) continue
        const root = l1.top[slot] >>> 0
        if (root === 0 || root === UNREADY) continue
        const key = secKey(1, px, py, pz)
        let idx = l1Map.get(key)
        if (idx === undefined) {
          if (targets.length - l1Offset >= MAX_PREDICT_L1_SECTORS) break
          const { supWordOff, supBit } = superMaskCoords(l1, slot, levelOffsets[1])
          idx = targets.length
          l1Map.set(key, idx)
          targets.push({
            sx: px, sy: py, sz: pz, level: 1,
            slotWordOff: levelOffsets[1] + slot,
            supWordOff, supBit,
            confirmedRoot: root,
            childIdx: [-1, -1, -1, -1, -1, -1, -1, -1],
          })
        }
        const octant = (c.sx & 1) + 2 * (c.sz & 1) + 4 * (c.sy & 1)
        targets[idx].childIdx[octant] = i
      }
    }
    const l1Count = targets.length - l1Offset

    // Collect resident L2 parents of touched L1 sectors.
    const l2Offset = targets.length
    const l2Map = new Map<string, number>()
    const l2 = levels[2]
    if (l2 && l1Count > 0) {
      for (let i = l1Offset; i < l1Offset + l1Count; i++) {
        const c = targets[i]
        const px = c.sx >> 1, py = c.sy >> 1, pz = c.sz >> 1
        if (!l2.holds(px, py, pz)) continue
        const slot = l2.slot(px, py, pz)
        if (l2.state[slot] < READY || l2.provisional[slot]) continue
        const root = l2.top[slot] >>> 0
        if (root === 0 || root === UNREADY) continue
        const key = secKey(2, px, py, pz)
        let idx = l2Map.get(key)
        if (idx === undefined) {
          if (targets.length - l2Offset >= MAX_PREDICT_L2_SECTORS) break
          const { supWordOff, supBit } = superMaskCoords(l2, slot, levelOffsets[2])
          idx = targets.length
          l2Map.set(key, idx)
          targets.push({
            sx: px, sy: py, sz: pz, level: 2,
            slotWordOff: levelOffsets[2] + slot,
            supWordOff, supBit,
            confirmedRoot: root,
            childIdx: [-1, -1, -1, -1, -1, -1, -1, -1],
          })
        }
        const octant = (c.sx & 1) + 2 * (c.sz & 1) + 4 * (c.sy & 1)
        targets[idx].childIdx[octant] = i
      }
    }
    const l2Count = targets.length - l2Offset
    const totalCount = targets.length

    // Pack SectorWork records.
    const w = this.workCpu
    for (let i = 0; i < totalCount; i++) {
      const t = targets[i]
      const off = i * SECTOR_WORK_WORDS
      w[off + 0] = t.sx
      w[off + 1] = t.sy
      w[off + 2] = t.sz
      w[off + 3] = t.level
      w[off + 4] = t.slotWordOff
      w[off + 5] = t.supWordOff
      w[off + 6] = t.supBit
      w[off + 7] = t.confirmedRoot | 0
      w[off + 8] = t.confirmedRoot | 0
      w[off + 9] = 0 // changed
      w[off + 10] = 0
      w[off + 11] = 0
      for (let o = 0; o < 8; o++) w[off + 12 + o] = t.childIdx[o]
      w.fill(0, off + SECTOR_WORK_HEADER_WORDS, off + SECTOR_WORK_WORDS)
    }
    this.device.queue.writeBuffer(this.workBuf, 0, w, 0, totalCount * SECTOR_WORK_WORDS)
    this.device.queue.writeBuffer(this.overlayBuf, 0, this.zeroHeader, 0, OVERLAY_HEADER_WORDS)

    // Pack per-pass uniform slices (256-byte aligned).
    const p = this.paramsCpu
    let slice = 0
    const writeSlice = (
      cx: number, cy: number, cz: number, radius: number, seed: number, intentSeq: number,
      sectorCount: number, workOffset: number, parentCount: number, totalCommitCount: number,
    ) => {
      const idx = slice++
      const base = (idx * PARAMS_STRIDE_BYTES) / 4
      p[base + 0] = cx
      p[base + 1] = cy
      p[base + 2] = cz
      p[base + 3] = radius
      p[base + 4] = seed | 0
      p[base + 5] = intentSeq | 0
      p[base + 6] = confirmedRev | 0
      p[base + 7] = sectorCount
      p[base + 8] = alignedScratchBase
      p[base + 9] = alignedScratchWords
      p[base + 10] = MAX_OVERLAY_BRICKS
      p[base + 11] = workOffset
      p[base + 12] = parentCount
      p[base + 13] = totalCommitCount
      p[base + 14] = 0
      p[base + 15] = 0
      return idx * PARAMS_STRIDE_BYTES
    }

    const blastOffsets: number[] = []
    for (let i = 0; i < intents.length; i++) {
      const b = intents[i]
      blastOffsets.push(writeSlice(b.centre[0], b.centre[1], b.centre[2], b.radius, b.seed, b.seq, l0Count, 0, 0, totalCount))
    }
    const l1ParamOff = l1Count > 0 ? writeSlice(0, 0, 0, 0, 0, 0, l0Count, l1Offset, l1Count, totalCount) : -1
    const l2ParamOff = l2Count > 0 ? writeSlice(0, 0, 0, 0, 0, 0, l1Count, l2Offset, l2Count, totalCount) : -1
    const commitParamOff = writeSlice(0, 0, 0, 0, 0, 0, l0Count, 0, 0, totalCount)

    this.device.queue.writeBuffer(this.paramsBuf, 0, p, 0, (slice * PARAMS_STRIDE_BYTES) / 4)

    const bg = this.ensureBindGroup(poolBuffer, topBuffer)
    const enc = encoder ?? this.device.createCommandEncoder({ label: 'paged-predict' })

    for (let i = 0; i < blastOffsets.length; i++) {
      const pass = enc.beginComputePass({ label: 'paged-predict-blast' })
      pass.setPipeline(this.blastPipe!)
      pass.setBindGroup(0, bg, [blastOffsets[i]])
      pass.dispatchWorkgroups(l0Count, 1, 1)
      pass.end()
    }
    if (l1ParamOff >= 0) {
      const pass = enc.beginComputePass({ label: 'paged-predict-l1' })
      pass.setPipeline(this.cascadePipe!)
      pass.setBindGroup(0, bg, [l1ParamOff])
      pass.dispatchWorkgroups(l1Count, 1, 1)
      pass.end()
    }
    if (l2ParamOff >= 0) {
      const pass = enc.beginComputePass({ label: 'paged-predict-l2' })
      pass.setPipeline(this.cascadePipe!)
      pass.setBindGroup(0, bg, [l2ParamOff])
      pass.dispatchWorkgroups(l2Count, 1, 1)
      pass.end()
    }
    {
      const pass = enc.beginComputePass({ label: 'paged-predict-commit' })
      pass.setPipeline(this.commitPipe!)
      pass.setBindGroup(0, bg, [commitParamOff])
      pass.dispatchWorkgroups(Math.ceil(totalCount / 64), 1, 1)
      pass.end()
    }

    const canProbe = !!this.onOverflow && typeof GPUMapMode !== 'undefined'
    const startProbe = canProbe && !this.overflowReadBusy
    if (startProbe) {
      this.overflowReadBusy = true
      this.overflowReadPending = false
      enc.copyBufferToBuffer(this.overlayBuf, 0, this.overflowReadBuf, 0, OVERLAY_HEADER_WORDS * 4)
    } else if (canProbe) {
      this.overflowReadPending = true
    }
    if (!encoder) this.device.queue.submit([enc.finish()])
    if (startProbe) {
      // Mapping before frame submission would invalidate the encoded copy.
      if (encoder) queueMicrotask(() => { if (!this.destroyed) this.finishOverflowProbe() })
      else this.finishOverflowProbe()
    }
    return 'dispatched'
  }

  private finishOverflowProbe() {
    this.overflowReadBuf.mapAsync(GPUMapMode.READ).then(() => {
      if (this.destroyed) { this.overflowReadBusy = false; return }
      const overflow = new Uint32Array(this.overflowReadBuf.getMappedRange())[2]
      this.overflowReadBuf.unmap()
      if (overflow !== 0) {
        this.overflowReadBusy = false
        this.overflowReadPending = false
        this.onOverflow?.()
        return
      }
      if (this.overflowReadPending && this.onOverflow) {
        this.overflowReadPending = false
        const enc = this.device.createCommandEncoder({ label: 'paged-predict-overflow-recheck' })
        enc.copyBufferToBuffer(this.overlayBuf, 0, this.overflowReadBuf, 0, OVERLAY_HEADER_WORDS * 4)
        this.device.queue.submit([enc.finish()])
        this.finishOverflowProbe()
      } else {
        this.overflowReadBusy = false
      }
    }, () => {
      this.overflowReadBusy = false
      this.overflowReadPending = false
    })
  }

  destroy() {
    if (this.destroyed) return
    GpuBrickPredictor.owners.delete(this.overlayBuf)
    this.destroyed = true
    this.overflowReadPending = false
    this.onOverflow = undefined
    this.bindGroup = null
    this.boundPool = null
    this.boundTop = null
    try { this.paramsBuf.destroy() } catch { /* ignore */ }
    try { this.workBuf.destroy() } catch { /* ignore */ }
    try { this.overlayBuf.destroy() } catch { /* ignore */ }
    try { this.overflowReadBuf.destroy() } catch { /* ignore */ }
  }
}

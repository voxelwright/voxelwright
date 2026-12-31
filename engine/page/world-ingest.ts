// Sector ingestion (`take`), paged-arena reclamation, lacking-tile retry, and maker-worker recycling for `World` (#140, #544, #1883).
import { mark, POOL_EVICT, TILE_SWAP } from './pace-probe.ts'
import type { BrickPages } from './paged-bricks.ts'
import type { StreamHint } from './road-stream.ts'
import type { SectorUploadRing } from './sector-upload.ts'
import type { Answer, DrainedPillarEvents } from './worker.ts'
import { SLOT, type Level } from './world-slots.ts'
import {
  UNIFORM,
  WORLD_SIDE,
  column,
  columnKey,
  isRim,
  type AgainEntry,
  type ColumnAsk,
  type Maker,
  type WorldStats,
} from './world-types.ts'

const { MISSING, FLYING, READY, STALE, STALE_FLYING } = SLOT

export interface WorldIngestHost {
  readonly levels: readonly Level[]
  readonly stats: WorldStats
  readonly paged?: BrickPages
  readonly poolBuffer: GPUBuffer
  readonly uploadRing: SectorUploadRing
  readonly arrivals: Float64Array
  readonly fineScale: number
  readonly streamHint: StreamHint | null
  readonly reach: readonly Set<number>[]
  readonly again: AgainEntry[]
  readonly tries: Map<number, number>
  readonly failTries: Map<number, number>
  readonly holdOff: Map<number, number>
  readonly lackingCols: Map<number, { level: number; sx: number; sz: number }>
  readonly poolFullKeys: Set<number>
  readonly evictedKeys: Set<number>
  readonly asks: readonly ColumnAsk[]
  readonly workers: readonly Maker[]
  readonly maxWorkerWasmBytes: number
  readonly workerGrowthHeadroomBytes: number
  readonly recycleCooldownMs: number
  readonly isDrivingFast: boolean
  lastRecycleAt: number
  coreFails: number
  errorLosses: number
  fadeUntil: number
  uploadBytes: number
  frameUploadBytes: number
  pagedReclaims: number
  tookWords: number
  tookEvicts: number
  tookFlushes: number
  plan: boolean
  onPillarEvents: ((events: DrainedPillarEvents) => void) | null
  onSectorReady: ((sx: number, sy: number, sz: number, editBox: readonly [number, number, number, number, number, number] | null) => void) | null
  onCoarseSectorReady: ((level: number, sx: number, sy: number, sz: number) => void) | null
  protectedColumn(level: number, sx: number, sz: number): boolean
  release(level: Level, slot: number): void
  dropTree(level: Level, slot: number): void
  recycle(slot: Maker): void
}

/** Wakes any lacking columns whose world footprint overlaps a newly arrived Bay tile `[x0..x1, z0..z1]` (world cells). */
export function wakeLackingOp(host: WorldIngestHost, x0: number, z0: number, x1: number, z1: number): void {
  const f = host.fineScale, pad = 96
  const bx0 = x0 - pad, bz0 = z0 - pad, bx1 = x1 + pad, bz1 = z1 + pad
  let woke = false
  for (let i = 0; i < host.again.length; i++) {
    const a = host.again[i]
    const size = WORLD_SIDE << a.level
    const cx0 = (a.sx * size) / f, cx1 = ((a.sx + 1) * size) / f
    const cz0 = (a.sz * size) / f, cz1 = ((a.sz + 1) * size) / f
    if (cx1 > bx0 && cx0 < bx1 && cz1 > bz0 && cz0 < bz1) { a.due = 0; woke = true }
  }
  if (host.lackingCols.size) {
    for (const [k, c] of host.lackingCols) {
      const size = WORLD_SIDE << c.level
      const cx0 = (c.sx * size) / f, cx1 = ((c.sx + 1) * size) / f
      const cz0 = (c.sz * size) / f, cz1 = ((c.sz + 1) * size) / f
      if (cx1 > bx0 && cx0 < bx1 && cz1 > bz0 && cz0 < bz1) {
        host.lackingCols.delete(k)
        host.holdOff.delete(k)
        host.tries.delete(k)
        woke = true
      }
    }
  }
  if (woke) host.plan = true
}

/** Checks whether `slot` crossed its effective Wasm ceiling and recycles it once drained (#544, #1595, #1617). */
export function maybeRecycleOp(host: WorldIngestHost, slot: Maker): void {
  if (!Number.isFinite(host.maxWorkerWasmBytes)) return
  const effectiveMax = slot.baseWasmBytes > 0
    ? Math.max(host.maxWorkerWasmBytes, slot.baseWasmBytes + host.workerGrowthHeadroomBytes)
    : host.maxWorkerWasmBytes
  const recycleNow = performance.now()
  if (slot.wasmBytes > 0 && slot.wasmBytes <= effectiveMax) {
    slot.consecutiveHardRecycles = 0
    slot.softDeferStartAt = NaN
  } else if (!slot.retiring && slot.wasmBytes > effectiveMax) {
    const anyRetiring = host.workers.some((w) => w.retiring)
    const emergencyOver = !anyRetiring && slot.wasmBytes > effectiveMax * 1.35
    const hardOver = emergencyOver || (!anyRetiring && slot.wasmBytes > effectiveMax * 1.15 && slot.consecutiveHardRecycles < 2)
    if (!hardOver && host.isDrivingFast && host.asks.length > 0 && slot.baseWasmBytes > 0) {
      if (!Number.isFinite(slot.softDeferStartAt)) slot.softDeferStartAt = recycleNow
      if (recycleNow - slot.lastTrimAt >= 2000) {
        slot.lastTrimAt = recycleNow
        slot.worker.postMessage({ trim: true })
      }
      if (recycleNow - slot.softDeferStartAt < 8000) return
    }
    const cooldown = hardOver ? 0 : host.recycleCooldownMs
    if (recycleNow - host.lastRecycleAt >= cooldown) {
      slot.retiring = true
      slot.softDeferStartAt = NaN
      host.lastRecycleAt = recycleNow
      slot.consecutiveHardRecycles = hardOver ? slot.consecutiveHardRecycles + 1 : 0
    }
  }
  if (slot.retiring && slot.busy === 0 && slot.pillarIds.size === 0) {
    host.recycle(slot)
  }
}

/** Reclaims at most one cold rim slot for a closer sector or pending edit; bounds retries per frame. */
export function reclaimPagedOp(host: WorldIngestHost, incoming?: Level, slot = 0): boolean | 'defer' {
  if (host.pagedReclaims >= 4) return 'defer'
  host.pagedReclaims++
  const last = host.levels.length - 1
  const k = slot * 3, x = incoming?.key[k] ?? 0, z = incoming?.key[k + 2] ?? 0
  const urgent = !incoming || incoming.state[slot] === STALE_FLYING || (last > 0 && incoming.index === last)
  const first = urgent ? 0 : incoming.index
  for (let i = Math.max(0, last - 1); i >= first; i--) {
    const l = host.levels[i]
    if (!urgent && l === incoming && isRim(l, x, l.key[k + 1], z)) break
    for (let s = 0; s < l.state.length; s++) {
      if (l.state[s] !== READY || l.at[s] < 0 || l.previousCore?.[s]) continue
      const j = s * 3, sx = l.key[j], sz = l.key[j + 2]
      if (!isRim(l, sx, l.key[j + 1], sz) || host.protectedColumn(i, sx, sz)) continue
      if (host.paged?.isPinned(i, sx, l.key[j + 1], sz)) continue
      if (l === incoming && sx === x && sz === z) continue
      if (host.reach[i]?.has(column(sx, sz))) continue
      host.release(l, s)
      const key = columnKey(i, sx, sz)
      host.poolFullKeys.delete(key)
      host.evictedKeys.add(key)
      host.holdOff.set(key, performance.now() + 2000)
      host.tookEvicts++
      mark(POOL_EVICT)
      return true
    }
  }
  return false
}

/** Retries columns made without a tile they needed whose backoff has elapsed (#450). */
export function retryAgainOp(host: WorldIngestHost): void {
  const now = performance.now()
  let keep = 0
  let anyDue = false
  for (let i = 0; i < host.again.length; i++) {
    const a = host.again[i]
    if (a.due > now) {
      host.again[keep++] = a
      continue
    }
    anyDue = true
    const level = host.levels[a.level]
    let pending = false
    for (let sy = a.y0; sy <= a.y1; sy++) {
      if (!level.holds(a.sx, sy, a.sz)) continue
      const slot = level.slot(a.sx, sy, a.sz)
      if (host.paged && level.awaits(slot, a.id)) pending = true
      if (level.state[slot] === READY && level.asked[slot] === a.id && level.invalidate(slot)) {
        level.statsDirty = true
        host.plan = true
      }
    }
    if (pending) host.again[keep++] = a
  }
  if (anyDue) host.again.length = keep
}

const EMPTY_WORDS = new Uint32Array(0)

/** Applies a worker column answer to its box level, seeding paged storage or mock staging ring. Returns true when `answer.words.buffer` ownership transferred to `host.paged`. */
export function takeAnswerOp(host: WorldIngestHost, answer: Answer): boolean {
  mark(TILE_SWAP)
  host.tookWords = 0; host.tookEvicts = 0; host.tookFlushes = 0
  const level = host.levels[answer.level]
  const colKey = columnKey(answer.level, answer.sx, answer.sz)
  host.coreFails = 0
  host.errorLosses = 0
  if (!host.paged && host.failTries.size) host.failTries.delete(colKey)
  if (host.holdOff.size) {
    host.holdOff.delete(colKey)
    host.lackingCols.delete(colKey)
    host.poolFullKeys.delete(colKey)
    host.evictedKeys.delete(colKey)
  }
  let at = 0
  host.stats.makeMs += answer.ms
  host.stats.refused += answer.refused
  host.stats.boxes[answer.level].ms += answer.ms
  host.stats.boxes[answer.level].made += answer.sizes.length
  if (answer.pillarEvents && host.onPillarEvents) host.onPillarEvents(answer.pillarEvents)
  if (answer.lacking && answer.level < host.levels.length - 1) {
    host.stats.lacking++
    const n = (host.tries.get(colKey) ?? 0) + 1
    host.tries.set(colKey, n)
    const due = performance.now() + Math.min(30_000, 400 * 2 ** Math.min(n - 1, 6))
    for (let i = 0; i < answer.sizes.length; i++) {
      const sy = answer.y0 + i
      if (!level.holds(answer.sx, sy, answer.sz)) continue
      const slot = level.slot(answer.sx, sy, answer.sz)
      if (level.awaits(slot, answer.id)) level.abandon(slot)
    }
    level.statsDirty = true
    host.lackingCols.set(colKey, { level: answer.level, sx: answer.sx, sz: answer.sz })
    host.holdOff.set(colKey, due)
    return false
  }
  let shareWords = false
  if (host.paged && answer.words.length > 0) {
    let wantedWords = 0
    for (let i = 0; i < answer.sizes.length; i++) {
      const n = answer.sizes[i]
      if (n <= 0) continue
      const sy = answer.y0 + i
      if (!level.holds(answer.sx, sy, answer.sz)) continue
      if (level.awaits(level.slot(answer.sx, sy, answer.sz), answer.id)) wantedWords += n
    }
    // Share the transferred column buffer via zero-copy `subarray` views when at least half of its words are kept
    // (avoiding per-sector `Uint32Array.slice` copies and GC pressure without retaining stale buffers on partial hits).
    shareWords = wantedWords > 0 && wantedWords * 2 >= answer.words.length
  }
  let wordsTransferred = false
  for (let i = 0; i < answer.sizes.length; i++) {
    const n = answer.sizes[i], sy = answer.y0 + i, from = at
    at += n
    host.stats.made++
    if (!level.holds(answer.sx, sy, answer.sz)) continue
    const slot = level.slot(answer.sx, sy, answer.sz)
    if (!level.awaits(slot, answer.id)) continue
    const state = level.state[slot]
    if (host.streamHint && level.index === 0 && state === FLYING && n > 0) {
      host.fadeUntil = performance.now() + 200
      host.arrivals[level.slot(answer.sx, 0, answer.sz)] = host.fadeUntil
    }
    const provisional = answer.lacking ? 2 : 0
    if (host.paged) {
      const data = n === 0
        ? EMPTY_WORDS
        : shareWords
          ? answer.words.subarray(from, from + n)
          : answer.words.slice(from, from + n)
      if (shareWords && n > 0) wordsTransferred = true
      host.paged.seed(level, answer.sx, sy, answer.sz, answer.id, data, provisional)
      continue
    }
    if (n <= 1) {
      host.dropTree(level, slot)
      const kind = n === 1 ? answer.words[from] & 0xffff : 0
      level.publish(slot, kind ? (UNIFORM | answer.words[from]) >>> 0 : 0, kind ? WORLD_SIDE : 0, provisional)
    } else {
      const uploaded = host.uploadRing.stage(host.poolBuffer, 0, answer.words, from, n)
      host.uploadBytes += uploaded
      host.frameUploadBytes += uploaded
      host.tookWords += n
      level.at[slot] = 0
      level.size[slot] = n
      level.publish(slot, 0, (((answer.words[from + 2] >>> 24) & 15) + 1) * 4, provisional)
    }
    if (level.index === 0 && n > 0) host.onSectorReady?.(answer.sx, sy, answer.sz, null)
    else if (level.index > 0 && level.index <= 2 && n > 0) host.onCoarseSectorReady?.(level.index, answer.sx, sy, answer.sz)
  }
  level.dirty = true
  level.statsDirty = true
  if (answer.lacking) {
    host.stats.lacking++
    const n = (host.tries.get(colKey) ?? 0) + 1
    host.tries.set(colKey, n)
    host.again.push({
      level: answer.level,
      sx: answer.sx,
      sz: answer.sz,
      y0: answer.y0,
      y1: answer.y0 + answer.sizes.length - 1,
      id: answer.id,
      due: performance.now() + Math.min(30_000, 400 * 2 ** Math.min(n - 1, 6)),
    })
  } else if (host.tries.size) host.tries.delete(colKey)
  if (!host.plan) {
    const st = level.state
    const needMissing = host.asks.length === 0
    for (let i = 0; i < st.length; i++) {
      const s = st[i]
      if (s === STALE || (needMissing && s === MISSING)) { host.plan = true; break }
    }
  }
  return wordsTransferred
}

// Column ask dispatch (`sendTo`, `postColumn`, `failDispatch`) and GPU top/pool flush for `World` (#140, #1617, #1685, #1883).
import { ON as BAY_ON } from './bay.ts'
import type { BrickPages, PageHooks } from './paged-bricks.ts'
import type { SectorUploadRing } from './sector-upload.ts'
import { noteBusy } from './stall-blame.ts'
import { streamAsk } from './stream-probe.ts'
import type { Ask } from './worker.ts'
import { beginJob, settleJob, type JobLedger } from './world-jobs.ts'
import { SLOT, type Level } from './world-slots.ts'
import {
  UNREADY,
  WORLD_SIDE,
  column,
  type ColumnAsk,
  type Maker,
  type WorldOptions,
  type WorldStats,
} from './world-types.ts'

const { FLYING, READY, STALE, STALE_FLYING } = SLOT

export interface WorldDispatchHost {
  readonly device: GPUDevice
  readonly levels: readonly Level[]
  readonly levelOffsets: readonly number[]
  readonly fadeOffset: number
  readonly arrivals: Float64Array
  readonly fade: Uint32Array<ArrayBuffer>
  readonly poolBuffer: GPUBuffer
  readonly topBuffer: GPUBuffer
  readonly uploadRing: SectorUploadRing
  readonly uploadBudgetBytes: number
  readonly flushedLevelsScratch: boolean[]
  readonly options: WorldOptions
  readonly stats: WorldStats
  readonly paged?: BrickPages
  readonly pageHooks: PageHooks
  readonly jobs: JobLedger
  readonly asks: ColumnAsk[]
  readonly reach: readonly Set<number>[]
  readonly fineScale: number
  readonly farFrom: number
  readonly compactL0Enabled: boolean
  readonly road: Map<number, number>
  readonly takeBudgetMs: number
  readonly maxPendingTakes: number
  readonly pendingTakeCount: number
  readonly farCovered: ((x0: number, z0: number, x1: number, z1: number) => boolean) | null
  readonly unseen: ((x0: number, z0: number, x1: number, z1: number) => boolean) | null
  inFarGuard(level: number, x0: number, z0: number, x1: number, z1: number): boolean
  fadeUntil: number
  uploadBytes: number
  frameUploadBytes: number
  plan: boolean
  askBayTile(level: number, sx: number, sz: number): readonly [number, string]
  dropTree(level: Level, slot: number): void
  holdColumn(c: { level: number; sx: number; sz: number }): void
  roofs(level: Level, full?: boolean): void
  grow(level: Level): void
}

/** Dispatches up to `maxPerCall` queued column asks to maker `w` with Bay tile-affinity routing (#1659). */
export function sendToOp(host: WorldDispatchHost, w: Maker, maxPerCall: number): number {
  if (w.retiring) return 0
  if (host.takeBudgetMs > 0 && host.pendingTakeCount >= host.maxPendingTakes) return 0
  let dispatched = 0
  while (w.busy < 2 && dispatched < maxPerCall && host.asks.length) {
    let pickIdx = host.asks.length - 1
    const topAsk = host.asks[pickIdx]
    // A second peripheral column cannot be recalled on a turn. Leave
    // the next slot open for a newly visible strip of road.
    if (host.road.size && w.busy && topAsk.rank >= -1) break
    const affinityMinRank = host.compactL0Enabled ? 1.5 : 2.0
    if (BAY_ON && topAsk.rank >= affinityMinRank && pickIdx > 0) {
      const [topBayLvl, topTile] = host.askBayTile(topAsk.level, topAsk.sx, topAsk.sz)
      const heldTile = w.lastTiles[topBayLvl]
      if (heldTile && heldTile !== topTile) {
        const minScan = Math.max(0, pickIdx - 16)
        const maxRank = topAsk.rank + 2.5
        for (let j = pickIdx - 1; j >= minScan; j--) {
          const cand = host.asks[j]
          if (cand.rank > maxRank) break
          if (cand.level !== topAsk.level) continue
          const [, candTile] = host.askBayTile(cand.level, cand.sx, cand.sz)
          if (candTile === heldTile) { pickIdx = j; break }
        }
      }
    }
    const ask = pickIdx === host.asks.length - 1 ? host.asks.pop()! : host.asks.splice(pickIdx, 1)[0]
    if (BAY_ON) {
      const [bLvl, bTile] = host.askBayTile(ask.level, ask.sx, ask.sz)
      w.lastTiles[bLvl] = bTile
    }
    const level = host.levels[ask.level]
    const id = host.jobs.nextId
    let any = false
    for (let sy = ask.y0; sy <= ask.y1; sy++) if (level.dispatch(level.slot(ask.sx, sy, ask.sz), id)) any = true
    if (!any) continue
    level.statsDirty = true
    try {
      if (postColumnOp(host, w, ask, level, id)) dispatched++
    } catch (err) {
      failDispatchOp(host, w, ask, level, id, err)
      return dispatched
    }
  }
  return dispatched
}

export function postColumnOp(host: WorldDispatchHost, w: Maker, ask: ColumnAsk, level: Level, id: number): boolean {
  const size = WORLD_SIDE << ask.level, f = host.fineScale
  const colX0 = Math.floor((ask.sx * size) / f), colX1 = Math.ceil(((ask.sx + 1) * size) / f)
  const colZ0 = Math.floor((ask.sz * size) / f), colZ1 = Math.ceil(((ask.sz + 1) * size) / f)
  const protectedColumn = host.reach[ask.level]?.has(column(ask.sx, ask.sz)) ?? false
  const farGuarded = ask.level >= host.farFrom && host.inFarGuard(ask.level, colX0, colZ0, colX1, colZ1)
  if (!protectedColumn && ((ask.level >= host.farFrom && !farGuarded && host.farCovered?.(colX0, colZ0, colX1, colZ1)) || host.unseen?.(colX0, colZ0, colX1, colZ1))) {
    for (let sy = ask.y0; sy <= ask.y1; sy++) {
      const slot = level.slot(ask.sx, sy, ask.sz)
      if (!level.awaits(slot, id)) continue
      host.dropTree(level, slot)
      level.publish(slot, 0, 0, 1)
      host.stats.made++
      host.stats.boxes[ask.level].made++
    }
    level.dirty = true
    return false
  }
  const edits = new Int32Array(0)
  const heights = new Int32Array(0)
  const askId = host.jobs.issue()
  beginJob(w, askId, { level: ask.level, sx: ask.sx, sz: ask.sz }, performance.now())
  streamAsk()
  w.worker.postMessage({
    id: askId, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, y1: ask.y1,
    edits, heights, fine: host.options.fine, bricks: host.options.bricks, houseQuarters: host.options.houseQuarters, paged: true,
  } satisfies Ask, [edits.buffer, heights.buffer])
  return true
}

function failDispatchOp(host: WorldDispatchHost, w: Maker, ask: ColumnAsk, level: Level, id: number, err: unknown): void {
  for (let sy = ask.y0; sy <= ask.y1; sy++) level.undispatch(level.slot(ask.sx, sy, ask.sz), id)
  level.statsDirty = true
  settleJob(w, id)
  host.holdColumn(ask)
  const message = err instanceof Error ? err.message : String(err)
  host.stats.lastFailure = { cause: 'failed', message: `dispatch: ${message.slice(0, 380)}`, level: ask.level, sx: ask.sx, sz: ask.sz }
  host.plan = true
}

function unreadyLevelOp(level: Level): void {
  const state = level.state, top = level.top, slots = state.length
  for (let slot = 0; slot < slots; slot++) {
    if (state[slot] >= READY || top[slot] === UNREADY) continue
    level.show(slot, UNREADY, 0)
  }
}

/** Writes each changed box to the GPU, submits coalesced pool copies, and updates level whole bounds and stats. */
export function flushWorldOp(host: WorldDispatchHost, deferPagedSend = false): void {
  const replyStart = host.paged?.hasReactions ? performance.now() : undefined
  if (host.paged) {
    const bytes = host.paged.flush(host.uploadRing, host.poolBuffer, Math.floor(host.uploadBudgetBytes / 4), host.pageHooks, deferPagedSend)
    host.uploadBytes += bytes
    host.frameUploadBytes += bytes
  }
  host.uploadRing.flush(host.poolBuffer)
  if (host.fadeUntil) {
    const now = performance.now()
    for (let i = 0; i < host.fade.length; i++) host.fade[i] = Math.ceil(Math.max(0, host.arrivals[i] - now) * 16 / 200)
    host.device.queue.writeBuffer(host.topBuffer, host.fadeOffset * 4, host.fade)
    host.uploadBytes += host.fade.byteLength
    if (now >= host.fadeUntil) host.fadeUntil = 0
  }
  let ready = 0, wanted = 0, flying = 0, stale = 0, wholeLevels = 0
  const flushedLevels = host.flushedLevelsScratch
  flushedLevels.length = host.levels.length
  for (let i = 0; i < host.levels.length; i++) flushedLevels[i] = false
  for (const level of host.levels) {
    if (level.statsDirty || level.dirty) {
      level.statsDirty = false
      let r = 0, wa = 0, fl = 0, st = 0, words = 0
      const state = level.state, size = level.size
      for (let i = 0; i < state.length; i++) {
        const s = state[i]
        if (s >= READY) r++; else wa++
        if (s === FLYING || s === STALE_FLYING) fl++
        if (s >= STALE) st++
        words += size[i]
      }
      level.ready = r; level.wanted = wa; level.flying = fl; level.stale = st; level.words = words
      host.stats.boxes[level.index].words = words
    }
    if (level.dirty) {
      unreadyLevelOp(level)
      level.dirty = false
      const prev = level.topOrigin, o = level.origin
      const full = !prev || prev[0] !== o[0] || prev[1] !== o[1] || prev[2] !== o[2] || level.topHigh[0] < 0
      host.roofs(level, full)
      const base = host.levelOffsets[level.index]
      if (full || (level.index < 3 && host.paged?.prediction.gpuApplied)) {
        host.device.queue.writeBuffer(host.topBuffer, base * 4, level.top)
        host.uploadBytes += level.top.byteLength
      } else {
        for (let i = 3; i >= 0; i--) {
          const from = level.topLow[i], count = level.topHigh[i] - from + 1
          host.device.queue.writeBuffer(host.topBuffer, (base + from) * 4, level.top, from, count)
          host.uploadBytes += count * 4
        }
      }
      level.topLow.fill(0x7fffffff)
      level.topHigh.fill(-1)
      level.dirtyColumns.fill(0)
      flushedLevels[level.index] = true
      host.grow(level)
      const w = level.whole, g = level.grid
      level.isWhole = w.high[0] - w.low[0] === g[0] && w.high[1] - w.low[1] === g[1] && w.high[2] - w.low[2] === g[2]
    }
    if (level.previousCore && !level.previousCore.includes(1)) level.previousCore = null
    ready += level.ready; wanted += level.wanted; flying += level.flying; stale += level.stale
    if (level.isWhole) wholeLevels++
  }
  host.paged?.syncPrediction(host.device, host.levels, host.levelOffsets, host.poolBuffer, host.topBuffer, flushedLevels)
  host.stats.ready = ready
  host.stats.wanted = wanted
  host.stats.stale = stale
  host.stats.flying = flying
  host.stats.poolUsed = host.paged?.words ?? 0
  host.stats.wholeLevels = wholeLevels
  if (replyStart !== undefined) noteBusy('edit', 'worker reply', replyStart, performance.now())
}

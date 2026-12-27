// Maker worker handlers, watchdog, teardown, podium switch, Studio release, and far refresh for `World` (#140, #392, #630, #1367, #1883).
import { end, silent } from './bay.ts'
import type { BrickPages } from './paged-bricks.ts'
import type { SectorUploadRing } from './sector-upload.ts'
import type { BreadcrumbTrail, ClipmapCenterBias } from './stream-traversal.ts'
import { streamOn } from './stream-probe.ts'
import { releaseBuffer } from './wasm.ts'
import type { Answer, DrainedPillarEvents, PillarAnswer, WorkerAnswer } from './worker.ts'
import { rehireDelay } from './worker-recovery.ts'
import { settleJob, type JobLedger } from './world-jobs.ts'
import { SLOT, type Level } from './world-slots.ts'
import {
  WORLD_SIDE,
  type AgainEntry,
  type ColumnAsk,
  type Maker,
  type MakerFailure,
  type WorldStats,
} from './world-types.ts'

const { READY } = SLOT

export interface WorldLifecycleHost {
  readonly levels: readonly Level[]
  readonly stats: WorldStats
  readonly jobs: JobLedger
  readonly arrivals: Float64Array
  readonly breadcrumbs: BreadcrumbTrail<number>
  readonly centerBias: ClipmapCenterBias
  readonly uploadRing: SectorUploadRing
  readonly poolBuffer: GPUBuffer
  readonly topBuffer: GPUBuffer
  readonly fineScale: number
  readonly farFrom: number
  readonly patience: number
  readonly takeBudgetMs: number
  readonly maxPendingTakes: number
  readonly pendingTakeCount: number
  readonly pendingTakes: Answer[]
  readonly asks: ColumnAsk[]
  readonly again: AgainEntry[]
  readonly tries: Map<number, number>
  readonly failTries: Map<number, number>
  readonly holdOff: Map<number, number>
  readonly lackingCols: Map<number, { level: number; sx: number; sz: number }>
  readonly poolFullKeys: Set<number>
  readonly evictedKeys: Set<number>
  readonly rehires: number[]
  readonly pillarPending: Map<number, { resolve: (reply: PillarAnswer) => void; reject: (err: Error) => void }>
  workers: Maker[]
  paged?: BrickPages
  core: string | null
  coreModule: WebAssembly.Module | null
  rejectedCore?: string
  coreFails: number
  coreReverted: boolean
  errorLosses: number
  fadeUntil: number
  answerSendsThisFrame: number
  askOnAnswer: boolean
  resting: boolean
  wholeSince: number
  podium: boolean
  furnitureAsCells: boolean
  plan: boolean
  onFurniture?: (tiles: NonNullable<Answer['furniture']>) => void
  onCoreReverted?: (info: { url: string; failures: number; message: string }) => void
  onPillarEvents: ((events: DrainedPillarEvents) => void) | null
  hire(consecutiveHardRecycles?: number): Maker
  holdColumn(c: { level: number; sx: number; sz: number }): void
  dropPendingTakes(): void
  applyAnswer(msg: Answer, began: number): void
  maybeRecycle(slot: Maker): void
  send(): void
  sendTo(w: Maker, maxPerCall: number): number
  release(level: Level, slot: number): void
  openPages(replayPodium?: boolean): BrickPages
  closePages(): void
  flush(): void
  resizePoolBuffer(words: number): void
}

function isPillarAnswer(msg: WorkerAnswer): msg is PillarAnswer {
  return 'kind' in msg && msg.kind === 'pillars'
}

/** Wires `onmessage`, `onerror`, and `slot.lose` onto a freshly created maker worker (#392, #544, #704). */
export function attachMakerHandlersOp(host: WorldLifecycleHost, worker: Worker, slot: Maker): void {
  const lose = (slot.lose = (failure?: MakerFailure, wait = 0) => {
    if (!host.workers.includes(slot)) return
    worker.terminate()
    if (slot.pillarIds.size) {
      const msg = failure ? `worker lost (${failure.cause}): ${failure.message}` : 'worker terminated'
      for (const pid of slot.pillarIds) {
        const pending = host.pillarPending.get(pid)
        if (pending) {
          host.pillarPending.delete(pid)
          pending.reject(new Error(msg))
        }
      }
      slot.pillarIds.clear()
    }
    if (failure) {
      host.stats.crashed++
      host.stats.lastFailure = failure
    }
    const lost = slot.asked
    const at = host.workers.indexOf(slot)
    if (wait > 0) { host.workers.splice(at, 1); host.rehires.push(performance.now() + wait) }
    else host.workers[at] = host.hire()
    abandonAsksOp(host, lost)
  })

  worker.onmessage = (e: MessageEvent<WorkerAnswer>) => {
    if (!host.workers.includes(slot)) return
    const began = streamOn() ? performance.now() : 0
    if (isPillarAnswer(e.data)) {
      const reply = e.data
      slot.pillarIds.delete(reply.id)
      if (typeof reply.wasmBytes === 'number') slot.wasmBytes = reply.wasmBytes
      if (typeof reply.baseWasmBytes === 'number' && reply.baseWasmBytes > 0) slot.baseWasmBytes = reply.baseWasmBytes
      const pending = host.pillarPending.get(reply.id)
      if (pending) {
        host.pillarPending.delete(reply.id)
        if (reply.failed) pending.reject(new Error(reply.failed))
        else {
          if (host.onPillarEvents) host.onPillarEvents(reply.events)
          pending.resolve(reply)
        }
      }
      host.maybeRecycle(slot)
      return
    }
    const msg = e.data
    const staleCore = host.jobs.ofOldBuild(msg.id)
    if (msg.furniture) host.onFurniture?.(msg.furniture)
    if (msg.failed) {
      if (staleCore) { lose(); return }
      host.holdColumn(msg)
      if (host.core && ++host.coreFails >= 3) {
        const droppedUrl = host.core
        host.rejectedCore = droppedUrl
        host.core = null
        host.coreModule = null
        host.coreReverted = true
        host.dropPendingTakes()
        host.arrivals.fill(0)
        host.fadeUntil = 1
        host.jobs.newBuild()
        invalidateCoreSectorsOp(host)
        for (const peer of [...host.workers]) if (peer !== slot) peer.lose()
        host.onCoreReverted?.({ url: droppedUrl, failures: host.coreFails, message: String(msg.failed) })
      }
      lose({
        cause: 'failed',
        message: String(msg.failed).slice(0, 400),
        ...(msg.stack ? { stack: String(msg.stack).slice(0, 2048) } : {}),
        level: msg.level,
        sx: msg.sx,
        sz: msg.sz,
      })
      return
    }
    if (typeof msg.wasmBytes === 'number') slot.wasmBytes = msg.wasmBytes
    if (typeof msg.baseWasmBytes === 'number' && msg.baseWasmBytes > 0) slot.baseWasmBytes = msg.baseWasmBytes
    if (!settleJob(slot, msg.id)) {
      releaseBuffer(msg.words?.buffer)
      releaseBuffer(msg.sizes?.buffer)
      return
    }
    if (staleCore) {
      releaseBuffer(msg.words?.buffer)
      releaseBuffer(msg.sizes?.buffer)
    } else if (host.takeBudgetMs > 0) {
      host.pendingTakes.push(msg)
    } else {
      host.applyAnswer(msg, began)
    }
    host.maybeRecycle(slot)
    if (!host.workers.includes(slot)) return
    const allowRefill = host.takeBudgetMs <= 0
      || (host.pendingTakeCount < host.maxPendingTakes && host.answerSendsThisFrame < Math.max(4, host.workers.length * 4))
    if (!slot.retiring && host.askOnAnswer && allowRefill && host.asks.length && !host.resting) {
      const sent = host.takeBudgetMs > 0 ? host.sendTo(slot, 1) : (host.send(), 1)
      host.answerSendsThisFrame += sent
    }
  }

  worker.onerror = (e) => {
    e.preventDefault()
    if (!host.workers.includes(slot)) return
    for (const [id, info] of slot.askedInfo) if (!host.jobs.ofOldBuild(id)) host.holdColumn(info)
    const firstInfo = slot.askedInfo.values().next().value
    lose({
      cause: 'error',
      message: (e.message || 'worker error').slice(0, 400),
      ...(firstInfo ?? {}),
    }, rehireDelay(++host.errorLosses))
  }
}

/** Replaces makers that stopped responding or whose in-flight ask crossed the stall watchdog (#392). */
export function checkMakerWatchdogOp(host: WorldLifecycleHost, now: number): void {
  const askLimit = Math.max(host.patience, 18_000)
  for (const w of host.workers) {
    let stalledId: number | null = null
    let stalledMs = 0
    for (const [id, sent] of w.askedAt) if (now - sent > askLimit) { stalledId = id; stalledMs = Math.round(now - sent); break }
    const silentMs = silent(w.worker)
    if (silentMs > host.patience || stalledId !== null) {
      const info = stalledId !== null ? w.askedInfo.get(stalledId) : w.askedInfo.values().next().value
      for (const [id, sent] of w.askedAt) {
        const held = w.askedInfo.get(id)
        if (held && !host.jobs.ofOldBuild(id) && (stalledId === null || now - sent > askLimit)) host.holdColumn(held)
      }
      w.lose({
        cause: stalledId !== null ? 'stalled' : 'silent',
        message: stalledId !== null ? `column ask stalled ${stalledMs} ms` : `worker silent ${silentMs} ms`,
        ...(info ?? {}),
      })
    }
  }
}

export function abandonAsksOp(host: WorldLifecycleHost, ids: ReadonlySet<number>): void {
  if (ids.size) for (const level of host.levels) {
    let changed = false
    for (let slot = 0; slot < level.state.length; slot++) {
      if (ids.has(level.asked[slot]) && level.abandon(slot)) changed = true
    }
    if (changed) level.statsDirty = true
  }
  host.plan = true
}

export function dismissMakersOp(host: WorldLifecycleHost, reason: string): void {
  for (const w of host.workers) {
    for (const pid of w.pillarIds) {
      const pending = host.pillarPending.get(pid)
      if (pending) {
        host.pillarPending.delete(pid)
        pending.reject(new Error(reason))
      }
    }
    w.pillarIds.clear()
    abandonAsksOp(host, w.asked)
    w.asked.clear(); w.askedAt.clear(); w.askedInfo.clear(); w.busy = 0
    try { end(w.worker) } catch { /* its port is already closed */ }
    try { w.worker.terminate() } catch { /* already gone */ }
  }
  host.workers = []
}

export function invalidateCoreSectorsOp(host: WorldLifecycleHost): void {
  if (host.furnitureAsCells) host.paged?.showFurniture()
  for (const level of host.levels) {
    let changed = false
    const old = level.state.map(state => state >= READY ? 1 : 0)
    level.previousCore = old.includes(1) ? old : null
    for (let slot = 0; slot < level.state.length; slot++) if (level.invalidate(slot)) changed = true
    if (changed) level.statsDirty = true
  }
  host.plan = true
}

/** Re-queue coarse columns past `farFrom` overlapping `[x0..x1, z0..z1]` when far-model ground falls back to cells. */
export function refreshFarOp(host: WorldLifecycleHost, x0: number, z0: number, x1: number, z1: number): void {
  const f = host.fineScale
  x0 *= f; z0 *= f; x1 *= f; z1 *= f
  for (const level of host.levels) {
    if (level.index < host.farFrom) continue
    const size = WORLD_SIDE << level.index, g = level.grid, o = level.origin
    const sx0 = Math.max(o[0], Math.floor(x0 / size)), sx1 = Math.min(o[0] + g[0] - 1, Math.floor((x1 - 1) / size))
    const sz0 = Math.max(o[2], Math.floor(z0 / size)), sz1 = Math.min(o[2] + g[2] - 1, Math.floor((z1 - 1) / size))
    for (let sz = sz0; sz <= sz1; sz++) for (let sx = sx0; sx <= sx1; sx++) {
      for (let sy = o[1]; sy < o[1] + g[1]; sy++) {
        const slot = level.slot(sx, sy, sz)
        if (level.state[slot] === READY) { level.invalidate(slot); level.provisional[slot] = 0; level.statsDirty = true; host.plan = true }
      }
    }
  }
}

function clearQueuesAndTimers(host: WorldLifecycleHost): void {
  host.arrivals.fill(0)
  host.fadeUntil = 1
  host.breadcrumbs.clear()
  host.centerBias.reset()
  host.uploadRing.clear()
  host.failTries.clear()
  host.holdOff.clear()
  host.lackingCols.clear()
  host.poolFullKeys.clear()
  host.evictedKeys.clear()
  host.again.length = 0
  host.tries.clear()
  host.asks.length = 0
}

function clearAllLevels(host: WorldLifecycleHost): void {
  for (const level of host.levels) {
    for (let slot = 0; slot < level.state.length; slot++) host.release(level, slot)
    level.forgetAsks()
    level.origin = [NaN, NaN, NaN]
    level.roofEyeSx = NaN
    level.roofEyeSy = NaN
    level.roofEyeSz = NaN
    level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
    level.isWhole = false
    level.dirty = true
    level.statsDirty = true
  }
}

/** Switches all sector-making workers into or out of pure Studio Podium mode (#630). */
export function setPodiumOp(host: WorldLifecycleHost, on: boolean): void {
  const want = !!on
  if (host.podium === want) return
  host.podium = want
  host.closePages()
  host.dropPendingTakes()
  clearQueuesAndTimers(host)
  for (const w of host.workers) w.worker.postMessage({ podium: want })
  clearAllLevels(host)
  if (host.paged) host.paged = host.openPages()
  host.flush()
  host.plan = true
}

/** Releases SF city sector GPU buffers, resident paged brick pool memory, and maker Web Workers for Studio (#1367). */
export function releaseForStudioOp(host: WorldLifecycleHost): void {
  host.closePages()
  host.dropPendingTakes()
  clearQueuesAndTimers(host)
  host.rehires.length = 0
  clearAllLevels(host)
  host.flush()
  dismissMakersOp(host, 'world released for Studio')
  host.resting = true
  host.wholeSince = 0
  host.paged = undefined
  host.resizePoolBuffer(0)
}

/** Terminates all maker workers and destroys GPU brick/box buffers on teardown or `device.lost` (#1495). */
export function destroyWorldOp(host: WorldLifecycleHost): void {
  host.dropPendingTakes()
  host.breadcrumbs.clear()
  host.centerBias.reset()
  host.uploadRing.destroy()
  host.closePages()
  host.paged = undefined
  host.failTries.clear()
  host.holdOff.clear()
  host.lackingCols.clear()
  host.poolFullKeys.clear()
  host.evictedKeys.clear()
  host.again.length = 0
  host.tries.clear()
  host.asks.length = 0
  host.rehires.length = 0
  dismissMakersOp(host, 'world destroyed')
  if (host.pillarPending.size) {
    for (const pending of host.pillarPending.values()) {
      pending.reject(new Error('world destroyed'))
    }
    host.pillarPending.clear()
  }
  host.resting = true
  try { host.poolBuffer.destroy() } catch { /* ignore */ }
  try { host.topBuffer.destroy() } catch { /* ignore */ }
}

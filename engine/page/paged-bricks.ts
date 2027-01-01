// Only slot ownership and one transferable upload batch live on the page.
// No WebAssembly.Instance or replica of the paged arena is held here.
import { BAY, share, TIER, TIER_CODE } from './bay.ts'
import type { CoreSubset } from './core-abi.d.ts'
import type { Edit } from './edits.ts'
import type { QualityTier } from './perf-mode.ts'
import type { SectorUploadRing } from './sector-upload.ts'
import type { FloorImage, Reaction, ReactionRequest, SmokeRegion } from './paged-effects.ts'
import { bulk } from './paged-schedule.ts'
import type { Command, Result, Seed, Turn } from './paged-runtime.ts'
import { GpuBrickPredictor, PredictionState, predictScratchWords } from './paged-predict.ts'
import { GpuCascadeMips, cascadeMipSlotCount, cascadeMipWords } from './paged-cascade-mips.ts'
import { releaseBuffer } from './wasm.ts'
import { Level, READY } from './world-slots.ts'

const MiB = 1 << 20
// Phone min/med share the compact [8,8,8] 8-level brickmap grid (38–44 MiB committed peak on live phone drives),
// so 64 MiB leaves >35% headroom while saving 32 MiB combined GPU + pagedWasm vs 80 MiB (#2509, #2641).
// Constrained high/ultra use 80 MiB; explicit pool requests still obey the 112 MiB constrained adapter ceiling.
export const PHONE_MIN_POOL_MIB = 64
export const PHONE_DEFAULT_POOL_MIB = 80
const tierMiB = { min: 96, med: 192, high: 384, ultra: 768 }

// openGpu requests the adapter's two buffer limits. Keep the smaller device
// limit on every open (including device loss) and use one existing binding.
export function pagedBudget(limits: Pick<GPUSupportedLimits, 'maxBufferSize' | 'maxStorageBufferBindingSize' | 'maxStorageBuffersPerShaderStage'>,
  tier: QualityTier, constrained: boolean, requested?: number): number {
  if (limits.maxStorageBuffersPerShaderStage < 8) throw new Error('The SF renderer requires eight storage bindings')
  const cap = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize, (constrained ? 112 : 1024) * MiB)
  const constrainedDefault = tier === 'min' || tier === 'med' ? PHONE_MIN_POOL_MIB : PHONE_DEFAULT_POOL_MIB
  const wanted = requested ?? (constrained ? constrainedDefault : tierMiB[tier])
  const mb = Math.floor(Math.min(wanted, cap / MiB))
  if (mb < 1 || !Number.isFinite(mb)) throw new Error('Insufficient paged storage')
  return mb
}

/**
 * In how many of the finest boxes a generated building's cells may hold quarters, in a pool of `mib` (#2844).
 * With them in both boxes the opening view takes 183 MiB and a street downtown 110. In the second they are 5 cm parts of
 * a front over 50 m away, and frames with and without them look alike. The first box's do not fit a phone's pool or Min's
 * either, and a full pool makes the same columns over and over and is never whole.
 */
export const houseQuartersFor = (mib: number): number => mib >= 160 ? 1 : 0

/** The page's ordinary query core holds only sparse confirmed L0 values.
 * Damage accompanies a delta separately so the BMD2 wire stays unchanged. */
export function confirmPatch(core: CoreSubset<never, 'paged_room' | 'paged_confirm'>, patch: Uint32Array | null, damage?: Uint32Array) {
  const length = (patch?.length ?? 0) + (damage?.length ?? 0)
  const ptr = core.paged_room!(length) >>> 0
  if (patch) {
    if (!ptr || !damage?.length) return -1
    const data = new Uint32Array(core.memory.buffer, ptr, length)
    data.set(patch)
    data.set(damage, patch.length)
  }
  return core.paged_confirm!(damage?.length ?? 0)
}

export interface EditHooks {
  request: ReactionRequest
  receive(reply: Reaction): void
  cancel?(): void
  onPredicted?(intent: number, predicted: boolean, rolledBackAll: boolean): void
  /** A local moment (the player's own rocket): if the world must be opened
   * again before it is answered, it is cancelled rather than landed late. */
  fleeting?: boolean
  /** Already carried once out of a failed world: a second fault cancels it,
   * so one write that faults every worker cannot drive the world to a halt. */
  carried?: boolean
}

/** An unanswered write handed to whoever opens the world again after a fault. */
export interface Unanswered { edit: Edit; hooks: EditHooks }

export interface PageHooks {
  confirm(patch: Uint32Array, damage?: Uint32Array): void
  commit(edit: Edit, reply: Reaction, breach: boolean): void
  made(l: Level, slot: number, x: number, y: number, z: number, changed: boolean): void
  rejected(l: Level, slot: number, seed: Result['rejected'][number]): void
  reclaim(): boolean | 'defer'
  resync?(): void
  /** The world ended on a fault. `carried` holds its unanswered writes that
   * already happened elsewhere (server echoes, the mover's solver,
   * retirements), in order; `answered` is false when it never answered a turn. */
  failed(reason: string, after?: { carried: Unanswered[]; answered: boolean; dropped: number }): void
  /** A write has gone unanswered for `BrickPages.stallMs` of visible time (once per stall). */
  stalled?(health: PagedHealth): void
  /** A rubble floor as it is after the writes of one turn. */
  floor?(tile: FloorImage): void
}

/** What the paged world holds and waits on, for a report (`diagnostics.paged`, #1658/#1924). */
export interface PagedHealth {
  busy: boolean
  /** Visible time the outstanding turn has taken, ms (a hidden page's time is not counted). */
  busyMs: number
  /** The wall time the last answered turn took, ms. */
  lastTurnMs: number
  turns: number
  needsReclaim: boolean
  /** Commands on the page not yet sent, by kind, and the seed bytes among them. */
  queuedCommands: number
  queuedByType: Record<string, number>
  queuedBytes: number
  /** Commands the worker still holds after its last turn. */
  remaining: number
  stagedEdits: number
  /** Age of the oldest unanswered write, ms, and the visible time with none answered. */
  oldestEditMs: number
  stallMs: number
  impactsWallMs: number
  blockedCount: number
  fault: string | null
  stopped: boolean
  workerBytes: number
}

export class BrickPages {
  /** A turn the worker has not answered in this much visible time (ms) has lost it: the world is opened again. */
  static watchdogMs = 20_000
  /** The opening turn instantiates a core and waits for the page's packs. */
  static openWatchdogMs = 60_000
  /** The longest gap between two flushes that counts (ms): a hidden page draws no frames. */
  static flushGapMs = 250
  /** A write unanswered this long (visible ms) is reported once (`stalled`). */
  static stallMs = 5_000
  private readonly worker: Worker
  private commands: Command[] = []
  private receivers = new Map<number, { edit: Edit; hooks: EditHooks; queued: number; stamp?: true }>()
  private samples: ((mask: Uint8Array<ArrayBuffer>) => void)[] = []
  private reply?: Result
  private fault?: string
  private resyncGap?: { worldRev: number; ackedIntent: number; expectedRev: number }
  private lastBudget = 0
  private readonly impacts = { count: 0, masks: 0, prepare: 0, mutation: 0, effects: 0, wall: 0 }
  private stopped = false
  private busy = false
  /** When the outstanding turn was posted, and its visible age (#1658/#1924 watchdog). */
  private sentAt = 0
  private busyMs = 0
  private lastFlushAt = 0
  private lastTurnMs = 0
  private turns = 0
  private blockedCount = 0
  private stallMs = 0
  private stallReported = false
  private openingTurn = false
  private remaining = 0
  private needsReclaim = false
  private needsAdvance = false
  private nextIntent = 0
  // Submission IDs route callbacks and predictions. The worker may interleave
  // the two queues, and debris in one sector with debris elsewhere. Edits stay
  // FIFO. Rust numbers actual commits.
  private readonly edits = new Set<number>()
  private readonly debris = new Set<number>()
  road?: Map<number, number>
  eyeY = 0
  eyeXZ?: readonly [number, number]
  private stagedEdits = 0
  private status = Array<number>(22).fill(0)
  private bytes = 0
  private uploaded = 0
  private deltaBytes = 0
  private lastDelta = 0
  private deltas = 0
  private queuedBytes = 0
  private opening?: Turn['open']
  private held: Uint8Array[]
  private readonly scratchBase: number
  private readonly scratchWords: number
  private readonly mipBase: number
  private readonly mipWords: number
  readonly prediction = new PredictionState()
  private readonly predictor?: GpuBrickPredictor
  private readonly cascadeMips?: GpuCascadeMips
  private frameEncoder?: GPUCommandEncoder
  private cascadeMipsEnabled = false
  private cascadeMipsBudget = 0
  private lastSync?: { device: GPUDevice; levels: readonly Level[]; levelOffsets: readonly number[]; topBuffer: GPUBuffer }
  readonly rooms = new Set<string>()
  farSeeded = false
  wake?: () => void
  onPredictionRollback?: (intent: number) => void

  private readonly levels: readonly Level[]

  constructor(module: WebAssembly.Module, words: number, levels: readonly Level[],
    options: { furniture: boolean; podium: boolean; fine: boolean; houseQuarters?: number; treeMesh?: boolean; fittings?: boolean; device?: GPUDevice }) {
    this.levels = levels
    this.scratchWords = predictScratchWords(words)
    this.scratchBase = (words - this.scratchWords) & ~3
    this.scratchWords = (words - this.scratchBase) & ~3
    const mipSlots = cascadeMipSlotCount(this.scratchBase)
    this.mipWords = cascadeMipWords(this.scratchBase)
    this.mipBase = (this.scratchBase - this.mipWords) & ~3
    const dev = options.device as Partial<GPUDevice> | undefined
    const canCompute = Boolean(
      dev
      && typeof dev.createShaderModule === 'function'
      && typeof dev.createBindGroupLayout === 'function'
      && (typeof dev.createComputePipeline === 'function' || typeof dev.createComputePipelineAsync === 'function'),
    )
    const asyncCompute = typeof dev?.createComputePipelineAsync === 'function'
    if (canCompute && this.scratchWords >= 4096) {
      this.predictor = new GpuBrickPredictor(options.device!, { async: asyncCompute })
      this.predictor.onOverflow = () => this.failClosedPrediction()
    }
    if (canCompute && mipSlots > 0) {
      this.cascadeMips = new GpuCascadeMips(options.device!, this.mipBase, mipSlots, { async: asyncCompute })
    }
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    const tierQuery = tier ? `&tier=${tier}` : ''
    this.opening = { words: this.mipBase, levels: levels.length, furniture: options.furniture, podium: options.podium, fine: options.fine, houseQuarters: options.houseQuarters, treeMesh: options.treeMesh, fittings: options.fittings, tier: TIER_CODE, module: options.podium ? module : undefined }
    this.held = levels.map(l => new Uint8Array(l.state.length))
    const worker = new Worker(new URL(`./paged-worker.ts${options.podium ? '' : `${BAY}${tierQuery}`}`, import.meta.url), { type: 'module' })
    this.worker = options.podium ? worker : share(worker, false, { url: null, module })
    const releaseResult = (r: Result) => {
      releaseBuffer(r.data?.buffer)
      releaseBuffer(r.ranges?.buffer)
      releaseBuffer(r.roots?.buffer)
    }
    this.worker.onmessage = (event: MessageEvent<Result | { error: string }>) => {
      if (this.stopped) {
        if (!('error' in event.data)) releaseResult(event.data)
        return
      }
      if ('error' in event.data) this.fault = event.data.error
      else if (!this.busy || this.reply) {
        releaseResult(event.data)
        this.fault = 'Out-of-order paged world reply'
      } else {
        const check = this.ordered(event.data)
        if (check === 'fault') {
          releaseResult(event.data)
          this.fault = 'Out-of-order paged world reply'
        } else if (check === 'resync') {
          let seeds = 0
          for (let i = 7; i < event.data.roots.length; i += 9) if (event.data.roots[i] !== -1) seeds++
          this.resyncGap = {
            worldRev: event.data.stats[4],
            ackedIntent: event.data.stats[5],
            expectedRev: this.status[4] + seeds + event.data.reactions.length,
          }
          releaseResult(event.data)
          this.busy = false
          this.wake?.()
        } else {
          this.reply = event.data
          // A completed impact (or the batch now blocking one, including an impact held in the
          // worker's queue behind a pending survey) warrants its own ordered upload. Waiting for
          // another RAF here adds a whole GPU frame of input and sound latency (#2855).
          let workerHoldingImpact = false
          if (event.data.remaining > 0 && this.receivers.size > 0) {
            for (const entry of this.receivers.values()) {
              if (entry.hooks.request.impact) { workerHoldingImpact = true; break }
            }
          }
          if (event.data.samples.length || event.data.reactions.some(r => r.impact)
            || workerHoldingImpact || this.commands.some(c => c.type === 'edit' && c.request?.impact)) this.wake?.()
        }
      }
    }
    this.worker.onerror = e => { this.fault = e.message || 'Paged world worker stopped' }
    this.worker.onmessageerror = () => { this.fault = 'Unreadable paged world reply' }
  }

  // A seed consumes one revision. Every write consumes one revision and
  // one intent, including refusals and no-ops. Derived roots consume neither.
  // Check the whole turn before any address, top or callback is published.
  private ordered(r: Result): 'ok' | 'resync' | 'fault' {
    let revision = this.status[4], intent = this.status[5]
    if (r.samples.length > this.samples.length || r.roots.length % 9 || r.stats[5] > this.nextIntent || r.stats[5] < intent) return 'fault'
    for (let i = 7; i < r.roots.length; i += 9) if (r.roots[i] !== -1) revision++
    const expectedRev = revision + r.reactions.length
    if (r.stats[4] < expectedRev) return 'fault'
    const isGap = r.stats[4] > expectedRev
    revision = this.status[4]
    for (const { intent: id, patch, damage } of r.reactions) {
      // The worker folds debris that shares a sector, past debris elsewhere.
      if (!this.debris.delete(id)) {
        if (this.edits.values().next().value !== id) return 'fault'
        this.edits.delete(id)
      }
      intent++
      if (patch) {
        if (!damage?.length || patch[3] !== intent || patch[2] <= revision || patch[2] > r.stats[4]) return 'fault'
        revision = patch[2]
      } else revision++
    }
    if (intent !== r.stats[5] || revision > r.stats[4]) return 'fault'
    return isGap ? 'resync' : 'ok'
  }

  get stats() {
    const a = this.status
    return {
      committedBytes: a[0] * 4, slotBytes: a[1] * 4, hits: a[2],
      pending: a[3] + this.remaining + this.commands.length + Number(this.busy || !!this.opening),
      revision: a[4], lastAckIntent: a[5], intents: this.nextIntent, sectors: a[6],
      derived: a.slice(7, 12),
      directoryBytes: (a[12] + a[16]) * 4, brickBytes: a[13] * 4,
      attrBytes: a[14] * 4, sideBytes: (a[15] + a[17]) * 4,
      changedBricks: a[19], writes: a[21],
      deltaBytes: this.deltaBytes, deltas: this.deltas, lastDelta: this.lastDelta,
      impacts: { ...this.impacts },
      prediction: { ...this.prediction.stats },
      cascadeMips: this.cascadeMips ? { ...this.cascadeMips.stats } : { dispatches: 0, sectorsBuilt: 0, pending: 0, slotCount: 0, mipBase: 0, mipBytes: 0 },
      uploaded: this.uploaded, shadowWasmBytes: 0, workerWasmBytes: this.bytes, fault: this.fault,
    }
  }

  get cascadeMipLayout(): { readonly mipBase: number; readonly slotMask: number; readonly slotCount: number; readonly stageEpoch: number } {
    return this.cascadeMips
      ? {
          mipBase: this.cascadeMips.mipBase,
          slotMask: this.cascadeMips.slotMask,
          slotCount: this.cascadeMips.slotCount,
          stageEpoch: this.cascadeMips.stageEpoch,
        }
      : { mipBase: 0, slotMask: 0, slotCount: 0, stageEpoch: 0 }
  }

  private readonly isResidentL0 = (sx: number, sy: number, sz: number): boolean => {
    const l0 = this.levels[0]
    if (!l0 || !l0.holds(sx, sy, sz)) return false
    const slot = l0.slot(sx, sy, sz)
    return l0.state[slot] >= READY && !l0.provisional[slot] && (l0.top[slot] >>> 0) !== 0x80000000
  }

  isPinned(level: number, sx: number, sy: number, sz: number): boolean {
    return this.prediction.isPinned(level, sx, sy, sz)
  }

  isPredictedOpening(x: number, y: number, z: number, kind: number): boolean {
    return this.prediction.isPredictedOpening(x, y, z, kind)
  }

  get predictionOverlayBuffer(): GPUBuffer | undefined {
    return this.predictor?.overlayBuf
  }

  private restoreConfirmedTop(flushedLevels?: readonly boolean[]) {
    if (!this.lastSync) return
    const { device, levels, levelOffsets, topBuffer } = this.lastSync
    const maxCascade = Math.min(3, levels.length)
    for (let i = 0; i < maxCascade; i++) {
      if (!flushedLevels?.[i]) {
        device.queue.writeBuffer(topBuffer, levelOffsets[i] * 4, levels[i].top)
      }
    }
  }

  private failClosedPrediction() {
    const had = this.prediction.failClosedOverflow()
    if (this.prediction.gpuApplied) {
      this.restoreConfirmedTop()
      this.prediction.gpuApplied = false
    }
    this.prediction.dirty = false
    if (had) this.onPredictionRollback?.(0)
  }

  /** Cancels all active speculative predictions and restores confirmed GPU roots + collision (#1765). */
  cancelPredictions() {
    const had = this.prediction.ring.length > 0 || this.prediction.gpuApplied
    if (this.prediction.gpuApplied) {
      this.restoreConfirmedTop()
      this.prediction.gpuApplied = false
    }
    this.prediction.ring.length = 0
    this.prediction.pinned.clear()
    this.prediction.dirty = false
    if (had) this.onPredictionRollback?.(0)
  }

  get hasReactions() { return !!this.reply?.reactions.length || !!this.reply?.samples.length || !!this.resyncGap }
  get words() { return this.status[0] }
  get waitingBytes() { return this.queuedBytes }
  get unconfirmed() { return this.stagedEdits }
  get pendingEdits() { return this.nextIntent !== this.status[5] }
  get closed() { return this.stopped }

  async whenWarm(): Promise<void> {
    await Promise.all([
      this.predictor?.whenWarm() ?? Promise.resolve(),
      this.cascadeMips?.whenWarm() ?? Promise.resolve(),
    ])
  }

  seed(l: Level, x: number, y: number, z: number, ask: number, data: Uint32Array<ArrayBuffer>, provisional: number) {
    this.held[l.index][l.slot(x, y, z)] = 1
    const cmd: Seed = { type: 'seed', level: l.index, x, y, z, ask, data, provisional }
    this.commands.push(cmd)
    this.queuedBytes += data.byteLength
  }

  drop(l: Level, slot: number) {
    if (this.stopped || !this.held[l.index][slot]) return
    this.held[l.index][slot] = 0
    const p = slot * 3
    const x = l.key[p], y = l.key[p + 1], z = l.key[p + 2]
    if (this.prediction.onSectorEvicted(l.index, x, y, z)) {
      l.dirty = true
      this.onPredictionRollback?.(0)
    }
    if (this.cascadeMips) {
      if (l.index >= 1 && l.index <= 5) {
        this.cascadeMips.invalidateSector(l.index, x, y, z)
      }
      this.cascadeMips.markAncestors(this.levels, l.index, x, y, z)
    }
    this.commands.push({ type: 'drop', level: l.index, x, y, z })
  }

  edit(edit: Edit, hooks?: EditHooks) {
    if (this.stopped) {
      // As with a worker refusal, let the caller register its matching
      // mover release first. Cancelling inline would let that release pass.
      queueMicrotask(() => hooks?.cancel?.())
      return
    }
    const intent = ++this.nextIntent
    if (hooks) {
      this.receivers.set(intent, { edit, hooks, queued: performance.now() })
      if (!hooks.request.retire) this.stagedEdits++
    }
    const isSingleBlast = !hooks?.request.retire && edit.words.length === 6 && edit.words[0] === 0 && edit.words[5] === 0
    if (isSingleBlast) {
      const outcome = this.prediction.submitBlast(
        intent,
        [edit.words[1], edit.words[2], edit.words[3]],
        edit.words[4],
        this.isResidentL0,
        this.predictor ? this.scratchWords : undefined,
      )
      if (outcome.status === 'overflow' && outcome.rolledBackAll) {
        if (this.prediction.gpuApplied) {
          this.restoreConfirmedTop()
          this.prediction.gpuApplied = false
        }
        this.onPredictionRollback?.(0)
      }
      hooks?.onPredicted?.(intent, outcome.status === 'predicted', outcome.status === 'overflow' && outcome.rolledBackAll)
    } else {
      const paused = this.prediction.submitNonBlast(intent, edit.box)
      if (paused) {
        if (this.prediction.gpuApplied) {
          this.restoreConfirmedTop()
          this.prediction.gpuApplied = false
        }
        this.onPredictionRollback?.(0)
        hooks?.onPredicted?.(intent, false, true)
      }
    }
    // Only the group number crosses to Rust. Display windows, mover
    // serials and the original save/recovery words stay on the page.
    const group = edit.walkInGroup ?? edit.transient?.id ?? 0
    this.commands.push({ type: 'edit', intent, group, edit: { words: edit.words.slice(), box: edit.box }, request: hooks?.request })
    // Start a local impact during the current frame when the worker is free,
    // or wake immediately if an earlier turn's reply is waiting for the next RAF (#2443).
    if (hooks?.request.impact && !this.opening) {
      if (this.reply) queueMicrotask(() => { if (this.reply && !this.stopped) this.wake?.() })
      else this.send(this.lastBudget)
    }
  }

  /** Phase 4C (#1778): Atomically batch-stamps settled Dynamic SBV rubble runs (`[1, n, ...]`) through
   * `paged_stamp_rubble`, advancing `world_rev` and `acked_intent_id` in strict order with regular edits,
   * committing into the recovery log, and notifying `hooks` on confirm/refusal/cancel. */
  stampRubble(words: Int32Array<ArrayBuffer>, box: Edit['box'], hooks?: { receive(reply: Reaction): void; cancel?(): void }) {
    if (this.stopped || words.length <= 2) {
      if (hooks?.cancel) queueMicrotask(() => hooks.cancel!())
      return
    }
    const intent = ++this.nextIntent
    const editCopy: Edit = { words: words.slice(), box }
    if (hooks) {
      this.receivers.set(intent, {
        edit: editCopy,
        hooks: { request: {}, receive: hooks.receive, cancel: hooks.cancel },
        queued: performance.now(),
        stamp: true,
      })
      this.stagedEdits++
    }
    const paused = this.prediction.submitNonBlast(intent, box)
    if (paused) {
      if (this.prediction.gpuApplied) {
        this.restoreConfirmedTop()
        this.prediction.gpuApplied = false
      }
      this.onPredictionRollback?.(0)
    }
    this.commands.push({ type: 'rubbleStamp', intent, box, words: words.slice() })
  }

  // Solver bursts have already sent their cuts. A read behind those
  // writes needs neither a duplicate crater nor a new intent number.
  smoke(region: SmokeRegion, receive: (mask: Uint8Array<ArrayBuffer>) => void) {
    if (this.stopped) return
    this.commands.push({ type: 'smoke', region })
    this.samples.push(receive)
  }

  showFurniture() { this.commands.push({ type: 'furniture' }) }

  reloadRules(bytes: Uint8Array) {
    if (this.stopped) return
    this.commands.push({ type: 'rules', bytes: bytes.slice() })
    if (!this.opening) this.send(this.lastBudget)
  }

  resetRooms() {
    this.rooms.clear()
    this.commands.push({ type: 'resetRooms' })
  }

  /** Ends the world on a fault. A local moment (`fleeting`, the player's
   * rocket) is cancelled: landing it seconds late is worse than not at all.
   * A rubble stamp is cancelled too; the mover is told it was refused. Every
   * other unanswered write already happened elsewhere, so it is carried to
   * whoever opens the world again, without its impact (no late smoke) and
   * without its distant-tile request (the new worker is not seeded yet). */
  private fail(reason: string, hooks: PageHooks) {
    const carried: Unanswered[] = []
    let dropped = 0
    for (const [intent, entry] of this.receivers) {
      if (entry.stamp || entry.hooks.fleeting) continue
      // Carried once already and the world failed again: cancel it (close()).
      if (entry.hooks.carried) { dropped++; continue }
      // The new worker's distant-tile exclusions are seeded by the next
      // ordinary write; an index from this one would overwrite another.
      const { impact: _late, farSize: _size, farSeed: _seed, ...request } = entry.hooks.request
      carried.push({ edit: entry.edit, hooks: { ...entry.hooks, request, carried: true } })
      this.receivers.delete(intent)
    }
    const answered = this.turns > 0
    this.close()
    hooks.failed(reason, { carried, answered, dropped })
  }

  close() {
    if (this.stopped) return
    this.stopped = true
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null
    this.worker.terminate()
    if (this.prediction.gpuApplied) {
      this.restoreConfirmedTop()
      this.prediction.gpuApplied = false
    }
    this.lastSync = undefined
    this.resyncGap = undefined
    this.predictor?.destroy()
    this.cascadeMips?.destroy()
    this.prediction.reset()
    this.onPredictionRollback?.(0)
    this.onPredictionRollback = undefined
    this.wake = undefined
    for (const entry of this.receivers.values()) entry.hooks.cancel?.()
    this.receivers.clear()
    this.edits.clear()
    this.debris.clear()
    this.samples.length = 0
    this.stagedEdits = 0
    for (const cmd of this.commands) {
      if (cmd.type === 'seed' && cmd.data.length) releaseBuffer(cmd.data.buffer)
      else if (cmd.type === 'edit') releaseBuffer(cmd.edit.words.buffer)
      else if (cmd.type === 'rubbleStamp') releaseBuffer(cmd.words.buffer)
      else if (cmd.type === 'rules' && cmd.bytes.byteLength) releaseBuffer(cmd.bytes.buffer)
    }
    this.commands = []
    this.rooms.clear()
    if (this.reply) {
      releaseBuffer(this.reply.data?.buffer)
      releaseBuffer(this.reply.ranges?.buffer)
      releaseBuffer(this.reply.roots?.buffer)
    }
    this.reply = this.opening = undefined
    this.busy = false
    this.bytes = this.queuedBytes = this.remaining = 0
    this.status.fill(0)
  }

  private send(budget: number) {
    if (this.busy || this.stopped || this.needsReclaim || (!this.opening && !this.commands.length && !this.remaining && !this.needsAdvance)) return
    const commands = this.commands
    this.commands = []
    this.queuedBytes = 0
    const transfer: Transferable[] = []
    let seenSeedBufs: Set<ArrayBuffer> | undefined
    let lastSeedBuf: ArrayBuffer | undefined
    for (const cmd of commands) {
      if (cmd.type === 'edit' || cmd.type === 'rubbleStamp') {
        const lane = bulk(cmd) ? this.debris : this.edits
        lane.add(cmd.intent)
      }
      if (cmd.type === 'seed' && cmd.data.length) {
        const buf = cmd.data.buffer
        if (buf !== lastSeedBuf) {
          if (seenSeedBufs) {
            if (!seenSeedBufs.has(buf)) { seenSeedBufs.add(buf); transfer.push(buf) }
          } else if (lastSeedBuf !== undefined) {
            seenSeedBufs = new Set([lastSeedBuf, buf])
            transfer.push(buf)
          } else {
            transfer.push(buf)
          }
          lastSeedBuf = buf
        }
      }
      if (cmd.type === 'edit') transfer.push(cmd.edit.words.buffer)
      if (cmd.type === 'rubbleStamp') transfer.push(cmd.words.buffer)
      if (cmd.type === 'rules' && cmd.bytes.byteLength) transfer.push(cmd.bytes.buffer)
    }
    try {
      this.worker.postMessage({ type: 'paged', commands, budget, open: this.opening, road: this.road?.size ? this.road : undefined, eyeY: this.eyeY, eye: this.eyeXZ } satisfies Turn, transfer)
    } catch (err) {
      // Never leave `busy` set on a turn that was never posted (#1658/#1924):
      // the world would wait for a reply that cannot come. Its writes are
      // gone with it, so the world is opened again from its committed log.
      this.fault = 'Paged world turn could not be sent: ' + String((err as Error)?.message ?? err)
      return
    }
    this.busy = true
    this.sentAt = performance.now()
    this.busyMs = 0
    this.openingTurn = !!this.opening
    this.opening = undefined
  }

  /** Counts visible time on the outstanding turn and on unanswered writes; a lost turn becomes a fault. */
  private watch(hooks: PageHooks) {
    const now = performance.now()
    const dt = this.lastFlushAt ? Math.max(0, Math.min(now - this.lastFlushAt, BrickPages.flushGapMs)) : 0
    this.lastFlushAt = now
    if (this.busy && !this.reply) {
      this.busyMs += dt
      const limit = this.openingTurn ? BrickPages.openWatchdogMs : BrickPages.watchdogMs
      if (this.busyMs >= limit && !this.fault) {
        this.fault = `Paged world worker went silent: no answer in ${Math.round(this.busyMs)} ms of play`
      }
    }
    if (this.stagedEdits > 0) {
      this.stallMs += dt
      if (this.stallMs >= BrickPages.stallMs && !this.stallReported) {
        this.stallReported = true
        hooks.stalled?.(this.health)
      }
    } else {
      this.stallMs = 0
      this.stallReported = false
    }
  }

  get health(): PagedHealth {
    const byType: Record<string, number> = {}
    for (const c of this.commands) byType[c.type] = (byType[c.type] ?? 0) + 1
    let oldest = Infinity
    for (const entry of this.receivers.values()) oldest = Math.min(oldest, entry.queued)
    const now = performance.now()
    return {
      busy: this.busy, busyMs: Math.round(this.busyMs), lastTurnMs: Math.round(this.lastTurnMs), turns: this.turns,
      needsReclaim: this.needsReclaim,
      queuedCommands: this.commands.length, queuedByType: byType, queuedBytes: this.queuedBytes,
      remaining: this.remaining, stagedEdits: this.stagedEdits,
      oldestEditMs: oldest === Infinity ? 0 : Math.round(now - oldest), stallMs: Math.round(this.stallMs),
      impactsWallMs: Math.round(this.impacts.wall), blockedCount: this.blockedCount,
      fault: this.fault ?? null, stopped: this.stopped, workerBytes: this.bytes,
    }
  }

  // Consume only inside World.flush. All copies precede the matching
  // top-buffer write, including when an address has already been recycled.
  // When `deferSend` is true (during `World.update` right before `stepFight` on a
  // drawn frame), consume any ready reply without launching a new background worker
  // turn until combat has had a chance to post impacts immediately (#2855).
  flush(ring: SectorUploadRing, pool: GPUBuffer, budget: number, hooks: PageHooks, deferSend = false): number {
    if (this.stopped) return 0
    this.watch(hooks)
    if (this.fault) { this.fail(this.fault, hooks); return 0 }
    if (this.resyncGap) {
      const gap = this.resyncGap
      this.resyncGap = undefined
      if (this.prediction.gpuApplied) {
        this.restoreConfirmedTop()
        this.prediction.gpuApplied = false
      }
      this.prediction.reconcileDelta(gap.worldRev, gap.ackedIntent, {
        expectedRev: gap.expectedRev,
        isResidentL0: this.isResidentL0,
      })
      this.onPredictionRollback?.(0)
      if (hooks.resync) {
        hooks.resync()
      } else {
        this.fail('Paged world revision gap', hooks)
      }
      return 0
    }
    this.lastBudget = budget
    const r = this.reply
    let bytes = 0
    if (r) {
      this.reply = undefined
      this.busy = false
      this.lastTurnMs = performance.now() - this.sentAt
      this.busyMs = 0
      this.turns++
      if (r.blocked) this.blockedCount++
      if (r.reactions.length) { this.stallMs = 0; this.stallReported = false }
      this.remaining = r.remaining
      this.needsAdvance = !!r.stats[3] || r.floorsDue
      this.status = r.stats
      this.bytes = r.bytes
      this.deltaBytes = r.deltaBytes
      this.lastDelta = r.lastDelta
      this.deltas = r.deltas
      for (let i = 0, from = 0; i < r.ranges.length; i += 2) {
        const n = r.ranges[i + 1]
        bytes += ring.stage(pool, r.ranges[i], r.data, from, n)
        from += n
      }
      // `ring.stage` copies `r.data` synchronously into the staging ring (or `queue.writeBuffer`), so detach
      // the transferred worker buffers immediately instead of waiting for V8 GC (#2855).
      releaseBuffer(r.data.buffer)
      releaseBuffer(r.ranges.buffer)
      this.uploaded += bytes
      const a = r.roots
      for (let i = 0; i < a.length; i += 9) {
        const x = a[i], y = a[i + 1], z = a[i + 2], l = this.levels[a[i + 3]]
        if (!l.holds(x, y, z)) continue
        const slot = l.slot(x, y, z), ask = a[i + 7]
        if (!this.held[l.index][slot]) continue
        const publishes = ask !== -1 && l.awaits(slot, ask)
        // An older in-flight seed may replace an already displayed root.
        // Attach it without completing a newer ask. An empty, reassigned
        // slot has no old root and must await its own answer.
        if (!publishes && l.state[slot] < READY) continue
        const root = a[i + 4] >>> 0, high = a[i + 5], n = a[i + 6]
        l.at[slot] = n ? root : -1
        l.size[slot] = n
        if (publishes) l.publish(slot, root, high, a[i + 8])
        else l.show(slot, root, high)
        l.dirty = l.statsDirty = true
        if (this.cascadeMips) {
          // Mark or invalidate L1..L5 sectors even on air/uniform transitions (`n === 0`) so stale
          // directional mips are cleared immediately, and propagate through all resident ancestors L+1..5.
          if (l.index >= 1 && l.index <= 5) {
            this.cascadeMips.markSector(l.index, x, y, z, n > 0 ? root : 0)
          }
          if (l.index < 5 && a[i + 8] === 0) {
            this.cascadeMips.markAncestors(this.levels, l.index, x, y, z)
          }
        }
        hooks.made(l, slot, x, y, z, ask === -1)
      }
      releaseBuffer(a.buffer)
      for (const s of r.rejected) {
        const l = this.levels[s.level], slot = l.slot(s.x, s.y, s.z)
        if (l.holds(s.x, s.y, s.z) && l.awaits(slot, s.ask)) hooks.rejected(l, slot, s)
      }
      if (r.stats[4] > this.prediction.confirmedRev) {
        // Retire exactly the predicted blasts that committed. A stamp
        // still waiting on its survey keeps the contiguous watermark low.
        const ack = Math.min(this.edits.values().next().value ?? Infinity,
          this.debris.values().next().value ?? Infinity, r.stats[5] + 1) - 1
        const outcome = this.prediction.reconcileDelta(r.stats[4], ack, {
          committed: r.reactions,
          refused: r.reactions.some(rx => rx.refused),
          expectedRev: r.stats[4],
          isResidentL0: this.isResidentL0,
        })
        if (outcome.status === 'resync') this.onPredictionRollback?.(0)
      }
      for (const reaction of r.reactions) {
        if (reaction.patch) hooks.confirm(reaction.patch, reaction.damage)
        for (const room of reaction.rooms) this.rooms.add(room.key)
        const entry = this.receivers.get(reaction.intent)
        if (entry) {
          this.receivers.delete(reaction.intent)
          if (!entry.hooks.request.retire) {
            this.stagedEdits--
            hooks.commit(entry.edit, reaction, !!entry.hooks.request.breach)
          }
          if (reaction.work) {
            const m = this.impacts
            m.count++
            if (reaction.impact?.smoke) m.masks++
            for (const k of ['prepare', 'mutation', 'effects'] as const) m[k] = Math.max(m[k], reaction.work[k])
            m.wall = Math.max(m.wall, performance.now() - entry.queued)
          }
          entry.hooks.receive(reaction)
        }
      }
      for (const tile of r.floors) hooks.floor?.(tile)
      for (const mask of r.samples) this.samples.shift()!(mask)
      this.needsReclaim = r.blocked
    }
    if (this.needsReclaim) {
      // Keep the worker's head intent intact until World.update replenishes
      // the eviction budget. A drop queued by streaming also unblocks it.
      const result = this.commands.some(c => c.type === 'drop') || hooks.reclaim()
      if (result === 'defer') return bytes
      this.needsReclaim = false
      if (!result) {
        this.fault = 'Paged arena full while committing an edit'
        this.fail(this.fault, hooks)
      }
    }
    if (!deferSend || this.commands.some(c => c.type === 'edit' && c.request?.impact)) this.send(budget)
    return bytes
  }

  /** Sends any queued commands when a frame deferred background dispatch past `stepFight` (#2855). */
  pump(): void {
    if (!this.opening) this.send(this.lastBudget)
  }

  /**
   * Encodes Plane 3 directional cascade mip updates onto the active frame's command encoder (when `enabled` is true),
   * or disables mip tracking/dispatch entirely on `min` / `FAST_SHADE` where `mipMode === 0` (#1797).
   */
  syncCascadeMips(
    levels: readonly Level[],
    poolBuffer: GPUBuffer,
    enabled: boolean,
    budget: number,
    encoder?: GPUCommandEncoder,
  ): number {
    this.cascadeMipsEnabled = enabled
    this.cascadeMipsBudget = enabled ? Math.max(0, budget) : 0
    if (this.stopped || !this.cascadeMips) return 0
    this.cascadeMips.setEnabled(enabled, levels)
    if (!enabled) return 0
    return this.cascadeMips.dispatch(levels, poolBuffer, this.cascadeMipsBudget, encoder)
  }

  /** World.flush publishes the confirmed top table before calling syncPrediction.
   * Only the synchronous draw owns an encoder. Worker wakeups still flush independently. */
  flushFrame(world: { flush(): void }, encoder: GPUCommandEncoder): void {
    const previous = this.frameEncoder
    this.frameEncoder = encoder
    try {
      world.flush()
    } finally {
      this.frameEncoder = previous
    }
  }

  /**
   * Synchronizes GPU subtractive prediction onto `topBuffer` / `poolBuffer[scratchBase..]` right
   * after `World.flush` has committed confirmed staging uploads and dirty `level.top` tables.
   * Restores confirmed `level.top` cleanly before replaying unacked intents or clearing overlays.
   */
  syncPrediction(
    device: GPUDevice,
    levels: readonly Level[],
    levelOffsets: readonly number[],
    poolBuffer: GPUBuffer,
    topBuffer: GPUBuffer,
    flushedLevels: readonly boolean[],
  ): boolean {
    if (this.stopped) return false
    this.lastSync = { device, levels, levelOffsets, topBuffer }
    const hasActive = this.prediction.hasActivePrediction()
    const maxCascade = Math.min(3, levels.length)
    if (!hasActive) {
      if (this.prediction.gpuApplied) {
        this.restoreConfirmedTop(flushedLevels)
        this.prediction.gpuApplied = false
      }
      this.prediction.dirty = false
      return false
    }
    let topOverwritten = false
    for (let i = 0; i < maxCascade; i++) if (flushedLevels[i]) topOverwritten = true
    if (!this.prediction.dirty && !topOverwritten && this.prediction.gpuApplied) {
      return false
    }
    if (this.prediction.gpuApplied) this.restoreConfirmedTop(flushedLevels)
    if (!this.predictor || this.predictor.isFailed) {
      this.prediction.gpuApplied = false
      this.prediction.dirty = false
      return false
    }
    if (!this.predictor.ready) {
      this.prediction.gpuApplied = false
      this.prediction.dirty = true
      // A draw already schedules syncCascadeMips with the current tier and budget.
      if (!this.frameEncoder && this.cascadeMipsEnabled && this.cascadeMipsBudget > 0) {
        this.cascadeMips?.dispatch(levels, poolBuffer, this.cascadeMipsBudget)
      }
      return false
    }
    const status = this.predictor.dispatch(
      levels,
      levelOffsets,
      poolBuffer,
      topBuffer,
      this.scratchBase,
      this.scratchWords,
      this.prediction.ring,
      this.prediction.confirmedRev,
      this.frameEncoder,
    )
    if (status === 'dispatched') {
      this.prediction.gpuApplied = true
      this.prediction.stats.gpuDispatches++
      this.prediction.dirty = false
      return true
    }
    if (status === 'overflow') {
      this.failClosedPrediction()
      return false
    }
    this.prediction.gpuApplied = false
    this.prediction.dirty = false
    return false
  }
}

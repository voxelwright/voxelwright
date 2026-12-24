// Auto-detect settler sampling, hidden warmup frame controller, and debug `burst()` runner
// extracted from `frame-loop.ts` (#1883).
import type { AutoSettlerSample } from '../../../../../engine/page/auto-detect.ts'
import { SUN_TILES_A_FRAME, bounded } from '../../../../../engine/page/march.ts'
import type { QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { QueueSample } from '../../../../../engine/page/recorder/timing-probe.ts'
import { SUN_SHARE } from './frame-budget.ts'
import type { BurstResult, FrameLoopDeps, SeenTimestamps } from './frame-loop-contract.ts'
import type { createFrameScratch } from './frame-scratch.ts'
import type { SunRoomStats } from './local-ui.ts'

type SettlerSampleScratch = ReturnType<typeof createFrameScratch>['settlerSample']

/** Populates `settlerSample` in place and ticks the auto-detect performance settler (zero allocations). */
export function tickFrameSettler(
  settlerSample: SettlerSampleScratch,
  pacing: FrameLoopDeps['pacing'],
  choice: FrameLoopDeps['choice'],
  hasExplicitTier: boolean,
  hasSavedTier: boolean,
  fixed: boolean,
  query: Pick<URLSearchParams, 'get' | 'has'>,
  first: FrameLoopDeps['first'],
  hsm: { readonly opaqueCover: boolean; readonly simPaused: boolean },
  podiumActive: boolean,
  resetInProgress: boolean,
  resetWarmFrames: number,
  seen: SeenTimestamps,
  now: number,
  worldStale: number,
  lastColdShadeDrawAt: number,
  coldShadeGuardMs: number,
  gap: number,
  activeTier: QualityTier,
  gpuMs: number,
  fixedGpuMs: number,
  workCpuMs: number,
  autoDetectCtrl: FrameLoopDeps['autoDetectCtrl'],
): void {
  if (pacing.refreshKnown) autoDetectCtrl.onRefreshKnown(pacing.refreshHz)
  const g = pacing.governor
  const settlerBudget = pacing.interval > 0 ? pacing.interval : pacing.refreshMs
  settlerSample.dtMs = gap
  settlerSample.eligible = Boolean(
    choice.setup !== 'custom' && !hasExplicitTier && !hasSavedTier && !fixed && !query.has('quality')
    && !navigator.webdriver && !document.hidden
    && (!first || first.engaged) && !hsm.opaqueCover && !podiumActive
    && !hsm.simPaused && !resetInProgress && resetWarmFrames === 0
    // (Streaming frames count once past the opening 3 s arrival window or where the governor reads the frame's whole
    // GPU cost: in a chase sectors arrive ahead of the car continually, and gating phones on `stale === 0` wiped
    // `floorMs` to zero during active driving, #941. Menus, landing, cold shaders and resets still clear on phones.)
    && seen.near > 0 && (now - seen.near >= 3000 || worldStale === 0 || g.whole) && (now - lastColdShadeDrawAt > coldShadeGuardMs),
  )
  settlerSample.tier = activeTier
  settlerSample.driving = g.role === 'drive'
  settlerSample.scale = g.scale
  settlerSample.floor = g.floor
  settlerSample.shed = g.shed
  settlerSample.clocked = g.clocked
  // (The frame's whole cost where the governor has it, #941; else the frame clock's march and fixed passes.)
  settlerSample.totalGpuMs = g.whole ? g.fixedMs + g.costPerScale2 * g.scale * g.scale : gpuMs + fixedGpuMs
  settlerSample.budgetMs = settlerBudget
  settlerSample.lateShare = g.lateShare
  settlerSample.workCpuMs = workCpuMs
  settlerSample.given = g.given
  settlerSample.whole = g.whole
  settlerSample.canLock30 = pacing.tier !== 'xr' && pacing.rate > 30
  autoDetectCtrl.tickSettler(settlerSample as AutoSettlerSample)
}

export interface HiddenWarmupController {
  readonly pending: number
  run(count?: number): Promise<number>
  noteFrameDrawn(): void
  cancel(): void
}

/** Manages hidden full-scene warmup frames requested behind the loading cover before camera handoff (#1611). */
export function createHiddenWarmupController(deps: {
  readonly isStopped: () => boolean
  readonly canPumpHidden: () => boolean
  readonly runSingleFrame: () => void
}): HiddenWarmupController {
  let pending = 0
  let done = 0
  let resolveWaiter: ((ran: number) => void) | null = null

  const cancel = () => {
    pending = 0
    if (resolveWaiter) {
      const prev = resolveWaiter
      resolveWaiter = null
      prev(done)
    }
  }

  return {
    get pending() { return pending },
    run(count = 2): Promise<number> {
      const want = Math.max(0, Math.floor(count))
      if (want === 0 || deps.isStopped()) return Promise.resolve(0)
      if (resolveWaiter) {
        const prev = resolveWaiter
        resolveWaiter = null
        prev(done)
      }
      pending = want
      done = 0
      return new Promise<number>((resolve) => {
        let pumpTimer: ReturnType<typeof setTimeout> | null = null
        const finish = (ran: number) => {
          if (pumpTimer !== null) { clearTimeout(pumpTimer); pumpTimer = null }
          resolve(ran)
        }
        resolveWaiter = finish
        // Fallback pump when the tab is hidden or rAF is throttled so hidden warmup frames still execute cleanly.
        const fallbackPump = () => {
          if (pending <= 0 || deps.isStopped()) {
            if (resolveWaiter === finish) {
              resolveWaiter = null
              pending = 0
              finish(done)
            }
            return
          }
          if (deps.canPumpHidden()) deps.runSingleFrame()
          if (pending > 0) pumpTimer = setTimeout(fallbackPump, 50)
        }
        pumpTimer = setTimeout(fallbackPump, 120)
      })
    },
    noteFrameDrawn() {
      if (pending <= 0) return
      pending--
      done++
      if (pending === 0) {
        const resolve = resolveWaiter
        resolveWaiter = null
        resolve?.(done)
      }
    },
    cancel,
  }
}

/**
 * Debug-only burst frame runner (#704, scripts/frame-ledger.mjs): draws `n` frames back to back
 * in separate MessageChannel tasks without waiting for display vsync.
 */
export async function runFrameBurst(
  n: number,
  deps: {
    readonly device: GPUDevice
    readonly isLost: () => boolean
    readonly getLostWhy: () => string
    readonly setBursting: (on: boolean) => void
    readonly drawOne: (t: number) => void
  },
): Promise<BurstResult> {
  // A lost device draws nothing, and its frames return at once: say so instead of timing them as 0 ms (#704).
  if (deps.isLost()) return { frames: 0, ms: NaN, cpuMs: NaN, lost: deps.getLostWhy() || 'lost' }
  const turn = new MessageChannel()
  const nextTask = () => new Promise<void>((done) => { turn.port1.onmessage = () => done(); turn.port2.postMessage(0) })
  deps.setBursting(true)
  try {
    await deps.device.queue.onSubmittedWorkDone()
    const t0 = performance.now()
    let cpu = 0
    for (let i = 0; i < n; i++) {
      const t = performance.now()
      deps.drawOne(t)
      cpu += performance.now() - t
      await nextTask()
    }
    await deps.device.queue.onSubmittedWorkDone()
    const lostNow = deps.isLost()
    return { frames: n, ms: lostNow ? NaN : (performance.now() - t0) / n, cpuMs: cpu / n, lost: lostNow ? deps.getLostWhy() || 'lost' : null }
  } finally {
    deps.setBursting(false)
    turn.port1.close()
  }
}

// Moonlight contributes little direct light. While moving on Min, spend a quarter
// of the shadow budget on the 40 cm and coarser maps. At rest the fine maps refill.
export function moonShadowFloor(moving: boolean, fastShade: boolean, day: number, fixed: number | null): number {
  return moving && fastShade && day < 0.05 && fixed === null ? 2 : 0
}

export interface GpuQueueFence {
  readonly queue: QueueSample
  readonly inFlight: number
  readonly waitMs: number | null
  /** The graphics card's own time on the last frame it finished, ms: 0 until one has been. */
  readonly busyMs: number
  readonly sunRoom: SunRoomStats
  sunMost(budget: number, moving: boolean, fastShade?: boolean, shadowFloor?: number): number
  blocked(): boolean
  resetFence(): void
  noteSubmitted(): void
}

// Longer than an ordinary hitch. A missing callback must never stop rendering.
// Check on the next attempted draw so this needs no timers, even in a hidden tab.
const STALE_FENCE_MS = 1000

/** One fence after all submissions for a frame, independent of the optional timestamp readback. */
export function createGpuQueueFence(
  query: Pick<URLSearchParams, 'get' | 'has'>,
  off: ReadonlySet<string>,
  shedding: (name: 'sunTilesHalfShare') => boolean,
  device: GPUDevice,
  phone: boolean,
): GpuQueueFence {
  // `?gpuCap=2` or `3` caps the frames in flight anywhere, `0` lifts a phone's cap of 2 (3 is for benchmarking).
  const cap = query.get('gpuCap')
  const maxInFlight = cap === '3' ? 3 : (cap === '2' || (phone && cap !== '0')) ? 2 : 0
  let submitted = 0, completed = 0
  // Bound the history even with the cap off and the device silent. Report the oldest
  // known outstanding submission, never a wait starting at an already retired frame.
  const starts = new Float64Array(maxInFlight || 64)
  let lastDone: number | null = null
  let queueWaitMs: number | null = null
  let gpuBusyMs = 0
  const queue: QueueSample = { startMs: 0, endMs: null, depth: 0, gpuIntervalMs: null }
  const resetFence = () => {
    completed = submitted // Any outstanding callbacks now belong to a previous run.
    lastDone = queue.gpuIntervalMs = queueWaitMs = null
    queue.depth = 0
  }
  void device.lost?.then(resetFence, resetFence)
  const blocked = () => {
    if (submitted === completed) return false
    if (performance.now() - starts[submitted % starts.length] >= STALE_FENCE_MS) {
      // Keep the pending sample for the recorder until the next submission.
      completed = submitted
      lastDone = queue.gpuIntervalMs = null
      return false
    }
    return maxInFlight > 0 && submitted - completed >= maxInFlight
  }
  const oldestStart = () => starts[Math.max(completed + 1, submitted - starts.length + 1) % starts.length]
  const noteSubmitted = () => {
    if (typeof device.queue.onSubmittedWorkDone !== 'function') return
    const seq = ++submitted
    const start = starts[seq % starts.length] = performance.now()
    queue.startMs = oldestStart()
    queue.depth = seq - completed
    queue.endMs = null
    try {
      void device.queue.onSubmittedWorkDone().then(() => {
        // A later fence covers every earlier submission, even if its callback went missing.
        if (seq <= completed) return
        const end = performance.now()
        // (From when it was handed over, or from when the frame before it was done if that was later: the card's own time on it.)
        gpuBusyMs = end - (lastDone !== null && seq === completed + 1 ? Math.max(start, lastDone) : start)
        queue.gpuIntervalMs = lastDone !== null && seq === completed + 1 && end - lastDone < STALE_FENCE_MS
          ? end - lastDone : null
        completed = seq
        lastDone = end
        queueWaitMs = end - start
        if (seq === submitted) { queue.startMs = start; queue.endMs = end }
        else {
          queue.startMs = oldestStart()
          queue.depth = submitted - seq
        }
      }, () => { if (seq > completed) resetFence() })
    } catch { resetFence() }
  }

  const sunRoom: SunRoomStats = {
    tileMs: 1,
    share: 0,
    owed: 0,
    most: 0,
    drew: 0,
    moving: false,
    fixed: query.has('suntiles') ? bounded(query.get('suntiles'), 8, 0, 64, true) : null,
  }
  const sunMost = (budget: number, moving: boolean, fastShade = false, shadowFloor = 0): number => {
    if (sunRoom.fixed !== null) return sunRoom.fixed
    if (off.has('sun')) return 0
    // After a light change the first few expensive shadow tiles can consume the whole
    // frame margin on Min, even at rest. Keep filling the same maps across frames.
    const limit = fastShade ? 1 : SUN_TILES_A_FRAME
    if (!moving) { sunRoom.owed = 0; return submitted - completed >= 3 ? Math.min(2, limit) : limit }
    if (submitted - completed >= 2) return 0
    const share = sunRoom.share = SUN_SHARE * budget * (shedding('sunTilesHalfShare') ? 0.5 : 1) * (shadowFloor ? 0.25 : 1)
    sunRoom.owed = Math.min(sunRoom.owed + share, Math.max(share, sunRoom.tileMs))
    return Math.min(limit, Math.floor(sunRoom.owed / sunRoom.tileMs))
  }

  return {
    queue,
    get inFlight() { return submitted - completed },
    get waitMs() { return queueWaitMs },
    get busyMs() { return gpuBusyMs },
    sunRoom,
    sunMost,
    blocked,
    resetFence,
    noteSubmitted,
  }
}

/** Installs document visibilitychange + pageshow listeners for phone screen-target release and swapchain reconfiguration (#1733). */
export function installFrameVisibilityListeners(deps: {
  readonly isStopped: () => boolean
  readonly phone: boolean
  readonly canReleaseTargets: () => boolean
  readonly releaseScreenTargets: (() => void) | undefined
  readonly onResume: (now: number) => void
  readonly reconfigureSwapchain: () => void
}): (() => void) | null {
  if (typeof document === 'undefined') return null
  const onVisibility = () => {
    if (deps.isStopped()) return
    if (document.hidden) {
      if (deps.phone && deps.canReleaseTargets()) deps.releaseScreenTargets?.()
      return
    }
    deps.onResume(performance.now())
    deps.reconfigureSwapchain()
  }
  const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) onVisibility() }
  document.addEventListener('visibilitychange', onVisibility)
  globalThis.addEventListener?.('pageshow', onPageShow)
  return () => {
    document.removeEventListener('visibilitychange', onVisibility)
    globalThis.removeEventListener?.('pageshow', onPageShow)
  }
}

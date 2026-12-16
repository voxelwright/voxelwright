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

declare global { var VW_LANDING: boolean | undefined }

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
  interiorActive: boolean,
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
    && (!first || first.engaged) && !hsm.opaqueCover && !globalThis.VW_LANDING && !podiumActive
    && !interiorActive && !hsm.simPaused && !resetInProgress && resetWarmFrames === 0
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

export interface GpuQueueFence {
  readonly queue: QueueSample
  readonly inFlight: number
  readonly waitMs: number | null
  readonly sunRoom: SunRoomStats
  sunMost(budget: number, moving: boolean): number
  beginFence(now: number): void
  finishFence(): void
  resetFence(): void
  noteSubmitted(clock: { readonly busy: boolean } | null, timed: boolean, uiBegan: number, device: GPUDevice, frameMs: number, budget: number): void
}

/** Tracks GPU queue depth via timestamp readback or non-overlapping `onSubmittedWorkDone` fences plus sun-tile budget (#73). */
export function createGpuQueueFence(
  query: Pick<URLSearchParams, 'get' | 'has'>,
  off: ReadonlySet<string>,
  shedding: (name: 'sunTilesHalfShare') => boolean,
): GpuQueueFence {
  let gpuInFlight = 0
  let gpuFenceArmed = false
  let gpuSubmitSeq = 0
  let gpuFenceSeq = 0
  const queue: QueueSample = { startMs: 0, endMs: null, depth: 0 }
  let queueWaitMs: number | null = null
  const beginFence = (now: number) => {
    gpuFenceSeq = gpuSubmitSeq
    queue.startMs = now
    queue.endMs = null
    queue.depth = 1
  }
  const finishFence = () => {
    queue.endMs = performance.now()
    queue.depth = gpuSubmitSeq - gpuFenceSeq + 1
    queueWaitMs = queue.endMs - queue.startMs
  }
  const onGpuFenceDone = () => { finishFence(); gpuFenceArmed = false; gpuInFlight = gpuSubmitSeq - gpuFenceSeq }
  const resetFence = () => { queue.depth = 0; gpuFenceArmed = false; gpuInFlight = 0 }

  const sunRoom: SunRoomStats = {
    tileMs: 1,
    share: 0,
    owed: 0,
    most: 0,
    drew: 0,
    moving: false,
    fixed: query.has('suntiles') ? bounded(query.get('suntiles'), 8, 0, 64, true) : null,
  }
  const sunMost = (budget: number, moving: boolean): number => {
    if (sunRoom.fixed !== null) return sunRoom.fixed
    if (off.has('sun')) return 0
    if (!moving) { sunRoom.owed = 0; return gpuInFlight >= 3 ? Math.min(2, SUN_TILES_A_FRAME) : SUN_TILES_A_FRAME }
    if (gpuInFlight >= 2) return 0
    const share = sunRoom.share = SUN_SHARE * budget * (shedding('sunTilesHalfShare') ? 0.5 : 1)
    sunRoom.owed = Math.min(sunRoom.owed + share, Math.max(share, sunRoom.tileMs))
    return Math.min(SUN_TILES_A_FRAME, Math.floor(sunRoom.owed / sunRoom.tileMs))
  }

  return {
    queue,
    get inFlight() { return gpuInFlight },
    get waitMs() { return queueWaitMs },
    sunRoom,
    sunMost,
    beginFence,
    finishFence,
    resetFence,
    noteSubmitted(clock, timed, uiBegan, device, frameMs, budget) {
      const seq = ++gpuSubmitSeq
      if (clock) {
        if (timed) beginFence(uiBegan)
        else if (clock.busy) queue.depth++
        gpuInFlight = clock.busy ? Math.min(4, gpuInFlight + 1) : 1
      } else if (typeof device.queue.onSubmittedWorkDone === 'function') {
        if (!gpuFenceArmed && (frameMs > budget * 0.85 || (seq & 3) === 0)) {
          gpuFenceArmed = true
          beginFence(performance.now())
          void device.queue.onSubmittedWorkDone().then(onGpuFenceDone, resetFence)
        } else if (gpuFenceArmed) {
          queue.depth++
          gpuInFlight = Math.min(4, gpuInFlight + 1)
        }
      } else {
        gpuInFlight = 0
      }
    },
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

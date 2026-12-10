// Runtime coordinator for hardware/display/governor auto-detection (auto-detect.ts + gpu-probe.ts).
//
// Keeps `main.ts` thin and allows every boot, manual Settings re-probe, resize/refresh re-evaluation,
// and closed-loop settler path (including pause/resume fencing, `document.hidden` cache guards,
// `navigator.webdriver` QA determinism, and re-entrancy guards) to be unit-tested in Node.
import type { Gpu } from '../probe/gpu.ts'
import {
  clearAutoDetectCache,
  createAutoSettler,
  effectiveDisplayPixels,
  hardwareFingerprint,
  memoryTierOf,
  memoryTierToBudgetTier,
  priorRatesFor,
  readAutoDetectCache,
  selectQualityTier,
  shouldDefaultTo30Fps,
  TARGET_HEADROOM_SHARE,
  shouldReevalOnResize,
  writeAutoDetectCache,
  type AdapterHints,
  type AutoDetectDecision,
  type AutoQualityTier,
  type AutoSettler,
  type AutoSettlerConfig,
  type AutoSettlerSample,
  type DisplayHints,
  type GpuRates,
  type MemoryEnv,
  type MemoryTier,
  type StorageLike,
} from './auto-detect.ts'
import type { BudgetTier } from './perf-mode.ts'
import { BOOT_BATCHES, BOOT_BUDGET_MS, MANUAL_BATCHES, MANUAL_BUDGET_MS, type GpuProbeOptions, type GpuProbeResult } from './gpu-probe.ts'

export type ProbeFn = (gpu: Gpu, opts?: GpuProbeOptions) => Promise<GpuProbeResult | null>

export interface BootAutoDetectInput {
  readonly gpu: Gpu
  readonly adapterHints: AdapterHints
  readonly memoryEnv: Omit<MemoryEnv, 'qualityTier'>
  readonly display: DisplayHints
  readonly storage: StorageLike | null | undefined
  readonly query: { get(name: string): string | null }
  readonly isWebdriver: boolean
  readonly isHidden: boolean
  readonly isLost?: () => boolean
  readonly nowMs?: () => number
  readonly probe?: ProbeFn
}

export interface BootAutoDetectResult {
  readonly memoryTier: MemoryTier
  readonly budgetTier: BudgetTier
  readonly qualityTier: AutoQualityTier
  readonly rates: GpuRates
  readonly fingerprint: string
  readonly decision: AutoDetectDecision
  /** True when the live offscreen GPU probe actually executed during boot. */
  readonly probed: boolean
  /** Raw probe diagnostics when `probed` is true. */
  readonly probeResult: GpuProbeResult | null
}

/** Whether boot-time GPU probing should be skipped in favor of cached/prior rates. */
export function shouldSkipBootProbe(opts: {
  readonly query: { get(name: string): string | null }
  readonly isWebdriver: boolean
  readonly isHidden: boolean
  readonly adapterHints: AdapterHints
}): boolean {
  if (opts.adapterHints.isFallbackAdapter || opts.adapterHints.hasCompute === false) return true
  const bench = opts.query.get('bench')
  if (bench === '0') return true
  // Explicit tier or quality pins skip boot probing unless `?bench=1` opts in.
  const tier = opts.query.get('tier')
  if (tier && tier !== 'auto' && bench !== '1') return true
  if (opts.query.get('quality') && bench !== '1') return true
  // Background-tab throttled timings are unreliable and must not stall boot or poison the cache.
  if (opts.isHidden) return true
  // Keep automated Playwright GPU suites deterministic under multi-worktree contention unless `?bench=1`.
  if (opts.isWebdriver && bench !== '1') return true
  return false
}

/**
 * Resolves memory ceiling, budget tier, and initial quality tier before allocating GPU targets or passes:
 *   1. Computes resolution-independent hardware fingerprint & checks versioned 30-day local cache.
 *   2. On cache miss (and when not bypassed by fallback/headless/hidden/URL flags), runs the `<= 90 ms`
 *      offscreen GPU micro-probe and persists probe rates locally (never when hidden).
 *   3. Evaluates the analytical cost model against current backing display pixels & refresh target, then
 *      resolves `'large'` memory only when `qualityTier === 'ultra'` so iGPU multi-core desktops stay `'standard'`.
 */
export async function resolveBootAutoDetect(input: BootAutoDetectInput): Promise<BootAutoDetectResult> {
  const now = (input.nowMs ?? Date.now)()
  const fingerprint = hardwareFingerprint(input.adapterHints)
  const baseMemoryTier = memoryTierOf(input.memoryEnv)
  const forceBench = input.query.get('bench') === '1'

  let rates: GpuRates | null = forceBench ? null : readAutoDetectCache(input.storage, fingerprint, now)
  let probed = false
  let probeResult: GpuProbeResult | null = null

  if (!rates && !shouldSkipBootProbe(input) && input.probe) {
    probeResult = await input.probe(input.gpu, {
      budgetMs: BOOT_BUDGET_MS,
      batches: BOOT_BATCHES,
      isLost: input.isLost,
    })
    // Kept on the page for the repeat check (`engine/test/tier-repeat.mjs`) and for a bug report: what the probe read.
    if (probeResult) (globalThis as { __vwProbe?: unknown }).__vwProbe = probeResult
    if (probeResult && !input.isHidden) {
      rates = probeResult.rates
      probed = true
      // A reading the probe saw was noisy (a busy GPU, a clock still moving) tiers this visit but is not kept: the
      // next visit probes again, instead of one unlucky first boot fixing the tier for a month (#943).
      if (!probeResult.noisy) writeAutoDetectCache(input.storage, fingerprint, rates, (input.nowMs ?? Date.now)())
    } else if (probeResult) {
      rates = probeResult.rates
      probed = true
    }
  }

  if (!rates) {
    rates = priorRatesFor(input.adapterHints, baseMemoryTier)
  }

  const initialDecision = selectQualityTier(rates, input.display, baseMemoryTier, input.adapterHints)
  // Re-evaluate `memoryTier` with the resolved `qualityTier` so `'large'` only activates when `ultra` fits.
  const memoryTier = memoryTierOf({ ...input.memoryEnv, qualityTier: initialDecision.tier })
  const decision = memoryTier === baseMemoryTier
    ? initialDecision
    : selectQualityTier(rates, input.display, memoryTier, input.adapterHints)
  const budgetTier = memoryTierToBudgetTier(memoryTier, !!input.display.xr)
  ;(globalThis as { __vwBoot?: unknown }).__vwBoot = { display: input.display, tier: decision.tier, probed, breakdown: decision.breakdown.map((b) => `${b.tier} ${b.predictedMs}/${Math.round(b.targetMs * TARGET_HEADROOM_SHARE * 100) / 100}`) }

  return {
    memoryTier,
    budgetTier,
    qualityTier: decision.tier,
    rates,
    fingerprint,
    decision,
    probed,
    probeResult,
  }
}

export type ApplyTierOutcome = 'ok' | 'superseded' | 'failed'

export interface AutoDetectControllerDeps {
  readonly gpu: Gpu
  readonly adapterHints: AdapterHints
  readonly memoryTier: MemoryTier
  readonly fingerprint: string
  readonly initialRates: GpuRates
  readonly initialDisplay: DisplayHints
  readonly storage: StorageLike | null | undefined
  readonly probe: ProbeFn
  readonly getDisplay: () => DisplayHints
  readonly isAutoDetected: () => boolean
  readonly isHidden: () => boolean
  readonly isLost: () => boolean
  /** Pauses `frame()` so live Settings re-probing never races against active city draws on `device.queue`. */
  readonly setPaused: (paused: boolean) => void
  /**
   * Applies a newly detected or settled quality tier live while keeping `autoDetected = true`.
   * May return a Promise resolving to `'ok' | 'superseded' | 'failed'` (or `boolean`) when GPU compilation/work runs asynchronously (#941).
   */
  readonly applyAutoTier: (
    tier: AutoQualityTier,
    reason: 'manual-probe' | 'resize' | 'refresh' | 'settler',
  ) => void | Promise<ApplyTierOutcome | boolean | void>
  /** Session-only locked 30 fps fallback once `'min'` cannot hold 60 fps (#941). */
  readonly applyLock30?: () => void
  /** Reads the active session-only lowered frame rate (`30` or `null`) so async completion skips stale 30 fps notices. */
  readonly getSessionRate?: () => number | null
  /** Optional subtle player-facing notice when the runtime settler steps quality down. */
  readonly notify?: (message: string) => void
  /** Optional telemetry hook. */
  readonly telemetry?: (event: string, data: Record<string, unknown>) => void
  readonly settlerConfig?: Partial<AutoSettlerConfig>
  readonly nowMs?: () => number
}

export interface AutoDetectController {
  readonly testing: boolean
  readonly rates: GpuRates
  readonly settler: AutoSettler
  /**
   * Re-runs the offscreen GPU micro-probe (`200 ms` budget) with `frame()` paused and `device.queue` drained,
   * updates the local cache (unless hidden), resets the settler session budget, and applies the resolved tier live.
   * Re-entrant clicks while a probe is running share the in-flight promise.
   */
  runManualAutoDetect(): Promise<AutoQualityTier>
  /** Re-evaluates the cost model in `0 ms` from cached rates when window/monitor pixel count changes by >= 25%. */
  onViewportChanged(display: DisplayHints): AutoQualityTier | null
  /** Re-evaluates the cost model in `0 ms` from cached rates once `RefreshMeter.known` reports actual panel Hz. */
  onRefreshKnown(refreshHz: number): AutoQualityTier | null
  /** Feeds one frame's governor telemetry to the session-only runtime settler (zero allocations). */
  tickSettler(sample: AutoSettlerSample): AutoQualityTier | null
}

const TIER_LABEL: Readonly<Record<AutoQualityTier, string>> = {
  min: 'Min',
  med: 'Med',
  high: 'High',
  ultra: 'Ultra',
}

/**
 * The display a tier is judged on, the same at boot and at every later look. The page's `budgetMaxCanvasPixels` and
 * `budgetMaxRenderScale` come from the budget tier the *boot decision* chose (`min` -> `igpu`, a 720p canvas), so a
 * look after boot that kept them judged `med` at 720p, found it cheap, and raised the tier the boot had just refused
 * at the window's own size: which tier a machine ended on depended on whether its first reading fell on one side of an
 * edge or the other (#943). `constrained` memory keeps its own caps (`effectiveDisplayPixels`).
 */
export function tierDisplay(display: DisplayHints): DisplayHints {
  if (display.budgetMaxCanvasPixels === undefined && display.budgetMaxRenderScale === undefined) return display
  const { budgetMaxCanvasPixels: _px, budgetMaxRenderScale: _scale, ...rest } = display
  return rest
}

export function createAutoDetectController(deps: AutoDetectControllerDeps): AutoDetectController {
  let rates: GpuRates = deps.initialRates
  let lastPixels = effectiveDisplayPixels(tierDisplay(deps.initialDisplay), 'high', deps.memoryTier)
  let refreshEvaluated = false
  let inFlight: Promise<AutoQualityTier> | null = null
  let settlingApply = false
  const settler = createAutoSettler(deps.settlerConfig)

  const evaluate = (display: DisplayHints) =>
    selectQualityTier(rates, tierDisplay(display), deps.memoryTier, deps.adapterHints)
  let detectedTier: AutoQualityTier = evaluate(deps.initialDisplay).tier
  let defaultLock30: boolean = shouldDefaultTo30Fps(rates, tierDisplay(deps.initialDisplay), deps.memoryTier, detectedTier, deps.adapterHints)
  const syncDetected = (display: DisplayHints, tier: AutoQualityTier) => {
    detectedTier = tier
    defaultLock30 = shouldDefaultTo30Fps(rates, tierDisplay(display), deps.memoryTier, tier, deps.adapterHints)
  }

  return {
    get testing() { return inFlight !== null },
    get rates() { return rates },
    get settler() { return settler },
    runManualAutoDetect(): Promise<AutoQualityTier> {
      if (inFlight) return inFlight
      const task = (async (): Promise<AutoQualityTier> => {
        const display = tierDisplay(deps.getDisplay())
        lastPixels = effectiveDisplayPixels(display, 'high', deps.memoryTier)
        clearAutoDetectCache(deps.storage)
        settler.reset()

        if (deps.adapterHints.isFallbackAdapter || deps.adapterHints.hasCompute === false) {
          rates = priorRatesFor(deps.adapterHints, deps.memoryTier)
          deps.applyAutoTier('min', 'manual-probe')
          return 'min'
        }

        let probeResult: GpuProbeResult | null = null
        deps.setPaused(true)
        try {
          // Drain in-flight city draws before timing so `mapAsync` never waits behind a full world frame.
          if (!deps.isLost() && typeof deps.gpu.device.queue.onSubmittedWorkDone === 'function') {
            await Promise.race([
              deps.gpu.device.queue.onSubmittedWorkDone(),
              deps.gpu.device.lost.then(() => undefined),
            ]).catch(() => undefined)
          }
          if (!deps.isHidden() && !deps.isLost()) {
            probeResult = await deps.probe(deps.gpu, {
              budgetMs: MANUAL_BUDGET_MS,
              batches: MANUAL_BATCHES,
              isLost: deps.isLost,
            })
          }
        } finally {
          deps.setPaused(false)
        }

        if (probeResult) {
          rates = probeResult.rates
          if (!deps.isHidden() && !probeResult.noisy) {
            writeAutoDetectCache(deps.storage, deps.fingerprint, rates, (deps.nowMs ?? Date.now)())
          }
        } else {
          rates = priorRatesFor(deps.adapterHints, deps.memoryTier)
        }

        const displayNow = deps.getDisplay()
        const decision = evaluate(displayNow)
        syncDetected(displayNow, decision.tier)
        deps.applyAutoTier(decision.tier, 'manual-probe')
        deps.telemetry?.('auto_detect_probe', {
          tier: decision.tier,
          source: rates.source,
          marchMpMs: Math.round(rates.marchMpMs * 100) / 100,
          bwMpMs: Math.round(rates.bwMpMs * 100) / 100,
          wallMs: probeResult?.wallMs ?? 0,
        })
        return decision.tier
      })().finally(() => {
        inFlight = null
      })
      inFlight = task
      return task
    },

    onViewportChanged(display: DisplayHints): AutoQualityTier | null {
      const nextPixels = effectiveDisplayPixels(tierDisplay(display), 'high', deps.memoryTier)
      if (!shouldReevalOnResize(lastPixels, nextPixels)) return null
      lastPixels = nextPixels
      const decision = evaluate(display)
      syncDetected(display, decision.tier)
      if (!deps.isAutoDetected() || inFlight) return null
      deps.applyAutoTier(decision.tier, 'resize')
      return decision.tier
    },

    onRefreshKnown(refreshHz: number): AutoQualityTier | null {
      if (refreshEvaluated || !(refreshHz >= 30)) return null
      refreshEvaluated = true
      const display = { ...deps.getDisplay(), refreshHz }
      const decision = evaluate(display)
      syncDetected(display, decision.tier)
      if (!deps.isAutoDetected() || inFlight) return null
      deps.applyAutoTier(decision.tier, 'refresh')
      return decision.tier
    },

    tickSettler(sample: AutoSettlerSample): AutoQualityTier | null {
      if (inFlight || settlingApply) return null
      const wasLocked30 = settler.locked30
      const next = settler.update(sample, detectedTier, defaultLock30)
      const newlyLocked30 = !wasLocked30 && settler.locked30
      if (!next) {
        if (newlyLocked30) {
          deps.applyLock30?.()
          deps.notify?.('Locked to 30 fps for smoother play')
          deps.telemetry?.('auto_rate_locked', {
            tier: sample.tier,
            rate: 30,
            scale: Math.round(sample.scale * 100) / 100,
            shed: sample.shed,
            lateShare: Math.round(sample.lateShare * 100) / 100,
          })
        }
        return null
      }
      // Session-only downshift: NEVER overwrite the 30-day cached probe rates in `village.autodetect`.
      const reportDone = (outcome: ApplyTierOutcome | boolean | void) => {
        if (outcome === 'superseded') return
        if (outcome === 'failed' || outcome === false) {
          deps.notify?.(`Could not finish adjusting graphics to ${TIER_LABEL[next]}`)
          deps.telemetry?.('auto_tier_settle_failed', {
            from: sample.tier,
            to: next,
            downshifts: settler.downshifts,
          })
          return
        }
        const locked30Active = newlyLocked30 && (deps.getSessionRate ? deps.getSessionRate() === 30 : settler.locked30)
        deps.notify?.(
          locked30Active
            ? `Adjusted graphics to ${TIER_LABEL[next]} (30 fps) for smoother play`
            : `Adjusted graphics to ${TIER_LABEL[next]} for smoother play`,
        )
        deps.telemetry?.('auto_tier_settled', {
          from: sample.tier,
          to: next,
          scale: Math.round(sample.scale * 100) / 100,
          shed: sample.shed,
          lateShare: Math.round(sample.lateShare * 100) / 100,
          downshifts: settler.downshifts,
          ...(locked30Active ? { rate: 30 } : {}),
        })
      }
      let applied: void | Promise<ApplyTierOutcome | boolean | void>
      try {
        applied = deps.applyAutoTier(next, 'settler')
        if (newlyLocked30) {
          deps.applyLock30?.()
          deps.telemetry?.('auto_rate_locked', {
            tier: next,
            rate: 30,
            scale: Math.round(sample.scale * 100) / 100,
            shed: sample.shed,
            lateShare: Math.round(sample.lateShare * 100) / 100,
          })
        }
      } catch (err) {
        deps.notify?.(`Could not finish adjusting graphics to ${TIER_LABEL[next]}`)
        deps.telemetry?.('auto_tier_settle_failed', {
          from: sample.tier,
          to: next,
          downshifts: settler.downshifts,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
        })
        return next
      }
      if (applied && typeof (applied as PromiseLike<unknown>).then === 'function') {
        settlingApply = true
        void Promise.resolve(applied).then(
          (outcome) => { settlingApply = false; reportDone(outcome) },
          (err) => {
            settlingApply = false
            deps.notify?.(`Could not finish adjusting graphics to ${TIER_LABEL[next]}`)
            deps.telemetry?.('auto_tier_settle_failed', {
              from: sample.tier,
              to: next,
              downshifts: settler.downshifts,
              error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
            })
          },
        )
      } else {
        reportDone(undefined)
      }
      return next
    },
  }
}

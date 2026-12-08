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
import type { GpuProbeOptions, GpuProbeResult } from './gpu-probe.ts'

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
      budgetMs: 90,
      batches: 3,
      isLost: input.isLost,
    })
    if (probeResult && !input.isHidden) {
      rates = probeResult.rates
      probed = true
      writeAutoDetectCache(input.storage, fingerprint, rates, (input.nowMs ?? Date.now)())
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
  /** Applies a newly detected or settled quality tier live while keeping `autoDetected = true`. */
  readonly applyAutoTier: (tier: AutoQualityTier, reason: 'manual-probe' | 'resize' | 'refresh' | 'settler') => void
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

export function createAutoDetectController(deps: AutoDetectControllerDeps): AutoDetectController {
  let rates: GpuRates = deps.initialRates
  let lastPixels = effectiveDisplayPixels(deps.initialDisplay, 'high', deps.memoryTier)
  let refreshEvaluated = false
  let inFlight: Promise<AutoQualityTier> | null = null
  const settler = createAutoSettler(deps.settlerConfig)

  const evaluate = (display: DisplayHints) =>
    selectQualityTier(rates, display, deps.memoryTier, deps.adapterHints)

  return {
    get testing() { return inFlight !== null },
    get rates() { return rates },
    get settler() { return settler },
    runManualAutoDetect(): Promise<AutoQualityTier> {
      if (inFlight) return inFlight
      const task = (async (): Promise<AutoQualityTier> => {
        const display = deps.getDisplay()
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
              budgetMs: 200,
              batches: 5,
              isLost: deps.isLost,
            })
          }
        } finally {
          deps.setPaused(false)
        }

        if (probeResult) {
          rates = probeResult.rates
          if (!deps.isHidden()) {
            writeAutoDetectCache(deps.storage, deps.fingerprint, rates, (deps.nowMs ?? Date.now)())
          }
        } else {
          rates = priorRatesFor(deps.adapterHints, deps.memoryTier)
        }

        const decision = evaluate(deps.getDisplay())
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
      const nextPixels = effectiveDisplayPixels(display, 'high', deps.memoryTier)
      if (!shouldReevalOnResize(lastPixels, nextPixels)) return null
      lastPixels = nextPixels
      if (!deps.isAutoDetected() || inFlight) return null
      const decision = evaluate(display)
      deps.applyAutoTier(decision.tier, 'resize')
      return decision.tier
    },

    onRefreshKnown(refreshHz: number): AutoQualityTier | null {
      if (refreshEvaluated || !(refreshHz >= 30)) return null
      refreshEvaluated = true
      if (!deps.isAutoDetected() || inFlight) return null
      const display = { ...deps.getDisplay(), refreshHz }
      const decision = evaluate(display)
      deps.applyAutoTier(decision.tier, 'refresh')
      return decision.tier
    },

    tickSettler(sample: AutoSettlerSample): AutoQualityTier | null {
      if (inFlight) return null
      const next = settler.update(sample)
      if (!next) return null
      // Session-only downshift: NEVER overwrite the 30-day cached probe rates in `village.autodetect`.
      deps.applyAutoTier(next, 'settler')
      deps.notify?.(`Adjusted graphics to ${TIER_LABEL[next]} for smoother play`)
      deps.telemetry?.('auto_tier_settled', {
        from: sample.tier,
        to: next,
        scale: Math.round(sample.scale * 100) / 100,
        shed: sample.shed,
        lateShare: Math.round(sample.lateShare * 100) / 100,
        downshifts: settler.downshifts,
      })
      return next
    },
  }
}

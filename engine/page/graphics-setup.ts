// The Graphics preset (#704, #811 follow-up): unified quality tiers (`min`, `med`, `high`, `ultra`) and `custom`,
// plus `autoDetect` which runs before boot and can be re-triggered at any time from Settings.
//
// Each quality tier targets responsive frame pacing (`performance`, near 60 fps or display-matched, with dynamic
// resolution on) and applies its tuned `QUALITY_SPECS` / `QualityFeatures` live. `custom` starts from the currently
// active tier (its base tier, feature toggles, frame-rate limit, dynamic resolution, upscaler, and blur) so nothing
// jumps, and exposes individual controls in Settings. Any edit to a Custom control switches to `custom`.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/graphics-setup.mjs).
import { QUALITY_STEPS, type QualityStep } from './res-governor.ts'
import {
  QUALITY_SPECS,
  RESOLUTION_VERSION,
  parseMode,
  parseQualityTier,
  parseSetup,
  qualityFeaturesOf,
  type FpsLimit,
  type GraphicsSetup,
  type PerfMode,
  type QualityFeatures,
  type QualityTier,
  type ResolutionPrefs,
} from './perf-mode.ts'

/**
 * How many governor quality steps (`QUALITY_STEPS`, cheapest to lose first) a tier holds shed by default:
 *   - `min` sheds all 7 (`lightsBudget`, `sunTilesHalfShare`, and unused GI/fog steps)
 *   - `med` sheds `fogHalfRate` (and disables GI/ReSTIR via `QualityFeatures.gi`)
 *   - `high` / `ultra` shed none (`0`)
 */
export const LEVEL_SHED: Readonly<Record<QualityTier, number>> = {
  min: QUALITY_STEPS.length,
  med: 1,
  high: 0,
  ultra: 0,
}
export type GraphicsLevel = QualityTier
/** Whether a quality tier (or custom feature set) holds a governor quality step shed. */
export const levelSheds = (level: GraphicsLevel, step: QualityStep): boolean =>
  LEVEL_SHED[level] > QUALITY_STEPS.indexOf(step)

export const featuresShed = (features: QualityFeatures, _base: QualityTier, step: QualityStep): boolean => {
  if (features.fastShade) return true
  if (!features.gi) return step === 'fogHalfRate' || step === 'giHalfRate' || step === 'giFarLean' || step === 'restirOff' || step === 'giOff'
  return false
}

/** What the preset sets in the page: the pacing feature's lock and the picture's own values. */
export interface GraphicsSetupWiring {
  readonly pacing: {
    readonly rate: number
    readonly mode: PerfMode
    setMode(mode: PerfMode): void
    setRate(fps: number): void
    setLimit(fps: number): void
    setMotionBlur(strength: number, keep?: boolean): void
  }
  /** Hardware auto-detection (`detectQualityTier(budgetTier)`). Runs before boot and on Auto-detect click. */
  detect(): QualityTier
  /** Applies the active tier + feature toggles live to the engine (`march`, `main`, `flags`, `passes`). */
  applyTier(tier: QualityTier, features: QualityFeatures, keep: boolean): void
  /** Dynamic resolution on (the governor steers; a manual scale is let go). */
  dynamicResolution(): void
  /** Sets the tier's upscaler (`'off'` on `min`, `'tsr'` elsewhere, unless pinned by URL). */
  upscaler(mode: 'tsr' | 'off', keep: boolean): void
  /** What changed, for telemetry. */
  changed?(setup: GraphicsSetup, meta?: { autoDetect?: boolean }): void
}

export interface GraphicsSetupState {
  readonly setup: GraphicsSetup
  /** Active tier (`min | med | high | ultra`), or the tier `custom` started from. */
  readonly base: QualityTier
  /** True when the preset follows hardware auto-detection (on boot and when Auto-detect is clicked). */
  readonly autoDetected: boolean
  /** Current visual feature toggles. */
  readonly features: QualityFeatures
  /** Custom's frame-rate limit (the last one set, or the preset's lock Custom started from). */
  readonly limit: FpsLimit
}

export interface GraphicsSetupChoice extends GraphicsSetupState {
  /** Selects `min`, `med`, `high`, `ultra`, or `custom`. Choosing a tier clears `autoDetected` and restores its values. */
  choose(next: GraphicsSetup, keep?: boolean): void
  /** Re-runs hardware auto-detection, sets `autoDetected = true`, and applies the detected tier live. */
  autoDetect(keep?: boolean): QualityTier
  /** A control only Custom shows was used: switches to `custom` from the active tier without jumping. */
  custom(): void
  /** Updates one or more Custom feature toggles (switches to `custom`). */
  setFeatures(patch: Partial<QualityFeatures>, keep?: boolean): void
  /** Custom's frame-rate limit. */
  setLimit(limit: FpsLimit, keep?: boolean): void
  /** The engineer's frame rate (`engine.perf.rate`, frame-pace --fps): 30, 60, or 0 (every refresh). */
  setEngineerRate(fps: 0 | 30 | 60): void
  /** Restores saved preferences (`village.resolution`); when `autoDetect` is true or nothing is kept, runs `detect()`. */
  load(prefs: ResolutionPrefs | null): void
  /** Applies URL query overrides (`?quality=`, `?mode=`, `?fps=max`) for the current visit only. */
  address(query: { get(name: string): string | null }): void
  /** Serialized preference object merged into `village.resolution`. */
  kept(): {
    v: number
    setup: GraphicsSetup
    autoDetect: boolean
    base?: QualityTier
    features?: QualityFeatures
    limit?: FpsLimit
  }
}

export function createGraphicsSetup(
  wiring: GraphicsSetupWiring,
  keep: () => void,
  first: GraphicsSetup = 'high',
): GraphicsSetupChoice {
  const initialBase: QualityTier = first === 'custom' ? wiring.detect() : first
  let base: QualityTier = initialBase
  let setup: GraphicsSetup = first
  let autoDetected = first !== 'custom'
  let features: QualityFeatures = qualityFeaturesOf(initialBase)
  let limit: FpsLimit = first === 'custom' ? { fps: 0 } : { fps: wiring.pacing.rate, from: 'performance' }
  const { pacing } = wiring

  const applyPreset = (tier: QualityTier, saving: boolean, isAuto: boolean) => {
    const spec = QUALITY_SPECS[tier]
    base = tier
    setup = tier
    autoDetected = isAuto
    features = qualityFeaturesOf(tier)
    limit = { fps: 60, from: 'performance' }
    pacing.setMode('performance')
    wiring.applyTier(tier, features, saving)
    pacing.setMotionBlur(spec.motionBlur ? 1 : 0, saving)
    wiring.dynamicResolution()
    wiring.upscaler(spec.upscale, saving)
  }

  const enterCustom = () => {
    if (setup === 'custom') return
    limit = pacing.rate === 0 ? { fps: 0 } : { fps: pacing.rate, from: pacing.mode }
    setup = 'custom'
    autoDetected = false
  }

  const self: GraphicsSetupChoice = {
    get setup() { return setup },
    get base() { return base },
    get autoDetected() { return autoDetected },
    get features() { return features },
    get limit() { return limit },
    choose(next, saving = true) {
      if (!parseSetup(next)) return
      if (next === 'custom') {
        enterCustom()
      } else {
        applyPreset(next, saving, false)
      }
      wiring.changed?.(setup, { autoDetect: autoDetected })
      if (saving) keep()
    },
    autoDetect(saving = true) {
      const tier = wiring.detect()
      applyPreset(tier, saving, true)
      wiring.changed?.(tier, { autoDetect: true })
      if (saving) keep()
      return tier
    },
    custom() {
      if (setup !== 'custom') self.choose('custom')
    },
    setFeatures(patch, saving = true) {
      if (saving) enterCustom()
      else {
        setup = 'custom'
        autoDetected = false
      }
      features = { ...features, ...patch }
      wiring.applyTier(base, features, saving)
      if (saving) {
        wiring.changed?.(setup, { autoDetect: false })
        keep()
      }
    },
    setLimit(next, saving = true) {
      limit = next
      if (next.from) pacing.setMode(next.from)
      else pacing.setLimit(next.fps)
      if (saving) keep()
    },
    setEngineerRate(fps) {
      pacing.setRate(fps)
      if (fps === 0) {
        enterCustom()
        limit = { fps: 0 }
      }
    },
    load(prefs) {
      if (prefs?.setup === 'custom') {
        autoDetected = false
        base = prefs.base ?? wiring.detect()
        setup = 'custom'
        features = { ...qualityFeaturesOf(base), ...prefs.features }
        wiring.applyTier(base, features, false)
        if (prefs.limit) self.setLimit(prefs.limit, false)
        else pacing.setRate(60)
      } else if (prefs && prefs.autoDetect === false && parseQualityTier(prefs.setup)) {
        applyPreset(prefs.setup as QualityTier, false, false)
      } else {
        applyPreset(wiring.detect(), false, true)
      }
    },
    address(query) {
      const q = parseQualityTier(query.get('quality'))
      if (q) applyPreset(q, false, false)
      const mode = parseMode(query.get('mode'))
      if (mode) pacing.setMode(mode)
      if (query.get('fps') === 'max') {
        enterCustom()
        self.setLimit({ fps: 0 }, false)
      }
    },
    kept() {
      return {
        v: RESOLUTION_VERSION,
        setup,
        autoDetect: autoDetected,
        ...(setup === 'custom' ? { base, features: { ...features }, limit } : {}),
      }
    },
  }
  return self
}

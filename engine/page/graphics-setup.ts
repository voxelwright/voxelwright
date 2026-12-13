// The Graphics preset (#704, #811 follow-up): unified quality tiers (`min`, `med`, `high`, `ultra`) and `custom`,
// plus `autoDetect` which runs before boot and can be re-triggered at any time from Settings.
//
// Each quality tier applies its tuned `QUALITY_SPECS` / `QualityFeatures` live. `custom` starts from the currently
// active tier (its base tier and feature toggles) so nothing jumps, and exposes individual Graphics feature toggles in
// Settings. Screen settings (dynamic resolution, upscaler, sharpness, motion blur, FPS limit) are independent of the
// Graphics preset. Strictly erasable TypeScript, so Node tests it as it is (engine/test/graphics-setup.mjs).
import { QUALITY_STEPS, type QualityStep } from './res-governor.ts'
import {
  RESOLUTION_VERSION,
  parseMode,
  parseQualityTier,
  parseSetup,
  qualityFeaturesOf,
  qualitySpecFor,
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

/**
 * Bitmask of `QUALITY_STEPS` that are actually enabled on the active tier/features (and therefore save GPU time when
 * shed by the governor). Skips already-disabled steps (e.g. GI/froxel steps on `med` or phones) so Crisp Resolution
 * First (#1598) sheds real optional passes immediately instead of dwelling on no-ops.
 */
export const activeStepMask = (features: QualityFeatures, base: QualityTier, phone = false): number => {
  const spec = qualitySpecFor(base, phone)
  let mask = 0
  for (let i = 0; i < QUALITY_STEPS.length; i++) {
    const step = QUALITY_STEPS[i]
    if (featuresShed(features, base, step)) continue
    if ((!spec.froxelFog || !features.volumetrics) && step === 'fogHalfRate') continue
    if (phone && !spec.gi && (step === 'giHalfRate' || step === 'giFarLean' || step === 'giOff')) continue
    if (phone && !spec.restir && step === 'restirOff') continue
    if (!features.shadows && step === 'sunTilesHalfShare') continue
    mask |= 1 << i
  }
  return mask
}

/** What the preset sets in the page: the pacing feature's lock and the picture's own values. */
export interface GraphicsSetupWiring {
  readonly pacing: {
    readonly rate: number
    readonly mode: PerfMode
    setMode(mode: PerfMode): void
    setRate(fps: number, keepDriving?: boolean): void
    setLimit(fps: number): void
    setMotionBlur(strength: number, keep?: boolean): void
  }
  /** Hardware auto-detection (`detectQualityTier(budgetTier)`). Runs before boot and on Auto-detect click. */
  detect(): QualityTier
  /** Default auto-detected frame rate (60, or 30 when even `min` cannot fit 60 fps on boot, #941). */
  defaultRate?(): number
  /** Applies the active tier + feature toggles live to the engine (`march`, `main`, `flags`, `passes`). */
  applyTier(tier: QualityTier, features: QualityFeatures, keep: boolean): void
  /** Dynamic resolution on (optional legacy hook; Screen owns dynamic resolution independently). */
  dynamicResolution?(): void
  /** Sets the tier's upscaler (optional legacy hook; Screen owns upscaling independently). */
  upscaler?(mode: 'tsr' | 'off', keep: boolean): void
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
  /**
   * The tier the player chose where this session lowered it (`lower`, #941), else null. What is kept stays the
   * player's choice: the next visit starts from it and is lowered again only if it still does not hold the rate.
   */
  readonly chosen: QualityTier | null
  /** Session-only locked frame rate applied when `'min'` is exhausted (`lowerRate`, #941), else null. */
  readonly loweredRate: number | null
}

export interface GraphicsSetupChoice extends GraphicsSetupState {
  /** Selects `min`, `med`, `high`, `ultra`, or `custom`. Choosing a tier clears `autoDetected` and restores its values. */
  choose(next: GraphicsSetup, keep?: boolean): void
  /** Re-runs hardware auto-detection, sets `autoDetected = true`, and applies the detected tier live. */
  autoDetect(keep?: boolean): QualityTier
  /**
   * This session only: runs `tier` (lower than the chosen one) because the chosen tier does not hold the frame rate
   * (auto-detect.ts `createAutoSettler`, #941). A detected tier stays detected; a chosen one is still what is kept
   * (`chosen`). Choosing, auto-detecting or going Custom ends it.
   */
  lower(tier: QualityTier): void
  /**
   * This session only: locks the frame rate (e.g. 30 fps once `'min'` cannot hold 60, #941) without changing the
   * player's saved `limit`. Ignored in `custom`. Choosing, auto-detecting, setting a limit or going Custom ends it.
   */
  lowerRate(fps: number): void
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
  let chosen: QualityTier | null = null
  let loweredRate: number | null = null
  const { pacing } = wiring

  const applyLimitToPacer = (next: FpsLimit) => {
    if (next.from) pacing.setMode(next.from)
    else pacing.setLimit(next.fps)
  }

  const clearLoweredRate = () => {
    if (loweredRate === null) return
    loweredRate = null
    applyLimitToPacer(limit)
  }

  const applyPreset = (tier: QualityTier, saving: boolean, isAuto: boolean) => {
    chosen = null
    clearLoweredRate()
    base = tier
    setup = tier
    autoDetected = isAuto
    features = qualityFeaturesOf(tier)
    wiring.applyTier(tier, features, saving)
  }

  const enterCustom = () => {
    chosen = null
    clearLoweredRate()
    if (setup === 'custom') return
    setup = 'custom'
    autoDetected = false
  }

  const self: GraphicsSetupChoice = {
    get setup() { return setup },
    get base() { return base },
    get autoDetected() { return autoDetected },
    get features() { return features },
    get limit() { return limit },
    get chosen() { return chosen },
    get loweredRate() { return loweredRate },
    lower(tier) {
      if (setup === 'custom' || tier === base) return
      // The player's own choice, from before the first lowering (a detected tier has none: it stays detected).
      const from = autoDetected ? null : (chosen ?? base)
      applyPreset(tier, false, autoDetected)
      chosen = from
      wiring.changed?.(setup, { autoDetect: autoDetected })
    },
    lowerRate(fps) {
      if (setup === 'custom' || !(Number.isFinite(fps) && fps > 0)) return
      loweredRate = fps
      pacing.setRate(fps, true)
    },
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
      if (limit.from) {
        const rate = wiring.defaultRate?.() ?? 60
        if (rate !== 60) self.lowerRate(rate)
      }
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
        chosen = null
      }
      features = { ...features, ...patch }
      wiring.applyTier(base, features, saving)
      if (saving) {
        wiring.changed?.(setup, { autoDetect: false })
        keep()
      }
    },
    setLimit(next, saving = true) {
      loweredRate = null
      limit = next
      applyLimitToPacer(next)
      if (saving) keep()
    },
    setEngineerRate(fps) {
      loweredRate = null
      pacing.setRate(fps)
      if (fps === 0) {
        limit = { fps: 0 }
      }
    },
    load(prefs) {
      if (prefs?.limit) {
        limit = prefs.limit
      } else {
        limit = { fps: 60, from: 'performance' }
      }
      loweredRate = null
      applyLimitToPacer(limit)
      if (prefs?.setup === 'custom') {
        autoDetected = false
        chosen = null
        base = prefs.base ?? wiring.detect()
        setup = 'custom'
        features = { ...qualityFeaturesOf(base), ...prefs.features }
        wiring.applyTier(base, features, false)
      } else if (prefs && prefs.autoDetect === false && parseQualityTier(prefs.setup)) {
        applyPreset(prefs.setup as QualityTier, false, false)
      } else {
        applyPreset(wiring.detect(), false, true)
      }
      if (!prefs?.limit && autoDetected) {
        const rate = wiring.defaultRate?.() ?? 60
        if (rate !== 60) self.lowerRate(rate)
      }
    },
    address(query) {
      const q = parseQualityTier(query.get('quality'))
      if (q) applyPreset(q, false, false)
      const mode = parseMode(query.get('mode'))
      if (mode) pacing.setMode(mode)
      if (query.get('fps') === 'max') {
        self.setLimit({ fps: 0 }, false)
      }
    },
    kept() {
      return {
        v: RESOLUTION_VERSION,
        setup: chosen ?? setup,
        autoDetect: autoDetected,
        ...(setup === 'custom' ? { base, features: { ...features } } : {}),
        ...(!limit.from || setup === 'custom' ? { limit } : {}),
      }
    },
  }
  return self
}

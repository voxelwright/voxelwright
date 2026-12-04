// Quality and Performance modes in the running page (perf-mode.ts, #651/#659) as a feature (#661).
//
// The tier comes from bay.ts `budgetTierFor` (?tier= > saved tier > the adapter), the mode from `?mode=` or the saved
// choice (`readMode`). The profile (`perfProfile`) then sets three things:
//   - the frame pacer: `quality` locks drawing at its rate (30 fps on a desk or phone, 72 in a headset) with
//     `createFramePacer`; `performance` draws every display refresh, as the page always has;
//   - the fixed sim step: `createFixedStep` at the tier's sim rate (60/120/240 Hz) writes the frame's `steps`,
//     `stepDt` and `alpha` for features that run on it (`onStep`);
//   - the look's motion blur, calibrated to the mode's shutter (`motionBlur`, `motionBlurMaxPx`), held at zero when
//     the person asks for reduced motion.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/feature-registry.mjs).
import { createFixedStep, createFramePacer, parseMode, perfProfile, readMode, writeMode, type BudgetTier, type FixedStep, type FramePacer, type PerfMode, type PerfProfile } from '../perf-mode.ts'
import type { EngineFrame, EnginePerf, Feature } from '../feature-registry.ts'

export interface PacingInit {
  /** The resolved tier (bay.ts `budgetTierFor`). */
  readonly tier: BudgetTier
  /** `?mode=`: wins over the saved choice when it names a mode. */
  readonly asked?: string | null
  /** Sets the look's motion blur (march.ts `setMotionBlur`). */
  blur(strength: number, maxPx: number): void
  /** Whether the person asked for reduced motion: blur is then zero whatever the mode. */
  readonly reducedMotion?: () => boolean
  /** Where the choice is kept (`localStorage` by default); null keeps it for this visit only. */
  readonly storage?: { getItem(k: string): string | null; setItem(k: string, v: string): void } | null
}

export interface PacingFeature extends Feature<'pacing', PacingInit>, EnginePerf {
  /** Changes the mode, re-applies its pacing and blur, and keeps it unless `keep` is false. */
  setMode(mode: PerfMode, keep?: boolean): void
  /** Whether this display refresh should be drawn: always, except between the locked frames of `quality`. */
  due(nowMs: number): boolean
  /** Milliseconds between drawn frames at the lock, 0 when every refresh is drawn. */
  readonly interval: number
  /** Feeds a drawn frame's milliseconds into the fixed step and writes `steps`, `stepDt` and `alpha` into `frame`. */
  advance(frameMs: number, frame: EngineFrame): void
  /** Forgets the pacer's schedule and the step's remainder (a hidden tab, a jump, a mode change). */
  resetClock(): void
}

let tier: BudgetTier = 'desktop'
let mode: PerfMode = 'performance'
let profile: PerfProfile = perfProfile(tier, mode)
let pacer: FramePacer | null = null
let fixed: FixedStep = createFixedStep(profile.simHz)
let opts: PacingInit | null = null

const apply = () => {
  profile = perfProfile(tier, mode)
  pacer = profile.locked ? createFramePacer(profile.targetFps) : null
  fixed = createFixedStep(profile.simHz)
  if (!opts) return
  const reduced = opts.reducedMotion?.() ?? false
  opts.blur(reduced ? 0 : profile.look.motionBlur, profile.look.motionBlurMaxPx)
}

export const pacingFeature: PacingFeature = {
  id: 'pacing',
  get tier() { return tier },
  get mode() { return mode },
  get profile() { return profile },
  get interval() { return pacer?.interval ?? 0 },
  init(init: PacingInit) {
    opts = init
    tier = init.tier
    const storage = init.storage === undefined ? undefined : init.storage
    mode = parseMode(init.asked) ?? readMode(storage)
    apply()
  },
  setMode(next: PerfMode, keep = true) {
    if (!parseMode(next)) return
    if (keep) writeMode(next, opts?.storage === undefined ? undefined : opts.storage)
    if (next === mode) return
    mode = next
    apply()
  },
  due(nowMs: number) {
    return pacer ? pacer.due(nowMs) : true
  },
  advance(frameMs: number, frame: EngineFrame) {
    const r = fixed.advance(frameMs)
    frame.steps = r.steps
    frame.stepDt = r.dt
    frame.alpha = r.alpha
  },
  resetClock() {
    pacer?.reset()
    fixed.reset()
  },
  destroy() {
    opts = null
    pacer = null
  },
}

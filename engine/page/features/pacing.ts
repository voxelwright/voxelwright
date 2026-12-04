// The frame rate and motion blur in the running page (perf-mode.ts, #651/#659) as a feature (#661).
//
// The tier comes from bay.ts `budgetTierFor` (?tier= > saved tier > the adapter). The player's Frame rate (the
// Settings bank, main.ts `resolve`: 30, 60 or the screen's own, 0) sets:
//   - the frame pacer: a rate locks drawing at it with `createFramePacer` (a 120 Hz screen at 60 draws every other
//     refresh); 0 draws every display refresh, as the page always has;
//   - the mode: a rate at or under the tier's Quality rate (30 on a desk or phone) is `quality`, anything faster is
//     `performance`, and the mode's profile (`perfProfile`) gives the shutter: 180 degrees at 30, 90 above;
//   - the fixed sim step: `createFixedStep` at the tier's sim rate (60/120/240 Hz) writes the frame's `steps`,
//     `stepDt` and `alpha` for features that run on it (`onStep`).
// Motion blur is the player's own switch (on by default, kept as `vw.motionblur`): on, the look's blur is the mode's
// shutter (`motionBlur`, `motionBlurMaxPx`); off, or when the person asks for reduced motion, it is zero.
// `?mode=quality|performance` (main.ts) and `engine.perf.mode` set the rate through `setMode`: Quality's rate, or 0.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/feature-registry.mjs).
import { createFixedStep, createFramePacer, parseMode, perfProfile, type BudgetTier, type FixedStep, type FramePacer, type PerfMode, type PerfProfile } from '../perf-mode.ts'
import type { EngineFrame, EnginePerf, Feature } from '../feature-registry.ts'

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void }
const BLUR_KEY = 'vw.motionblur'

export interface PacingInit {
  /** The resolved tier (bay.ts `budgetTierFor`). */
  readonly tier: BudgetTier
  /** Frames a second drawing is locked at, 0 for every refresh (60 when not given). main.ts sets the kept one later. */
  readonly rate?: number
  /** Sets the look's motion blur (march.ts `setMotionBlur`). */
  blur(strength: number, maxPx: number): void
  /** Whether the person asked for reduced motion: blur is then zero whatever the switch says. */
  readonly reducedMotion?: () => boolean
  /** Where the Motion blur switch is kept (`localStorage` by default); null keeps it for this visit only. */
  readonly storage?: Store | null
}

export interface PacingFeature extends Feature<'pacing', PacingInit>, EnginePerf {
  /** Frames a second drawing is locked at, 0 for every refresh. */
  readonly rate: number
  /** Locks drawing at `fps` (0: every refresh) and re-applies the mode's blur. main.ts keeps it (`village.resolution`). */
  setRate(fps: number): void
  /** Quality locks at the tier's Quality rate; Performance draws every refresh. */
  setMode(mode: PerfMode): void
  /** The Motion blur switch: kept unless `keep` is false. */
  readonly motionBlur: boolean
  setMotionBlur(on: boolean, keep?: boolean): void
  /** Whether this display refresh should be drawn: always, except between the locked frames. */
  due(nowMs: number): boolean
  /** Milliseconds between drawn frames at the lock, 0 when every refresh is drawn. */
  readonly interval: number
  /** Feeds a drawn frame's milliseconds into the fixed step and writes `steps`, `stepDt` and `alpha` into `frame`. */
  advance(frameMs: number, frame: EngineFrame): void
  /** Forgets the pacer's schedule and the step's remainder (a hidden tab, a jump). */
  resetClock(): void
}

let tier: BudgetTier = 'desktop'
let rate = 60
let mode: PerfMode = 'performance'
let profile: PerfProfile = perfProfile(tier, mode)
let pacer: FramePacer | null = null
let fixed: FixedStep = createFixedStep(profile.simHz)
let blurOn = true
let opts: PacingInit | null = null

const store = (): Store | null | undefined => (opts?.storage === undefined ? (globalThis as { localStorage?: Store }).localStorage : opts.storage)

/** The mode a rate is: at or under the tier's Quality rate is Quality. */
const modeOf = (fps: number): PerfMode => (fps > 0 && fps <= perfProfile(tier, 'quality').targetFps ? 'quality' : 'performance')

const applyBlur = () => {
  if (!opts) return
  const reduced = opts.reducedMotion?.() ?? false
  opts.blur(blurOn && !reduced ? profile.look.motionBlur : 0, profile.look.motionBlurMaxPx)
}

const apply = () => {
  mode = modeOf(rate)
  const simHz = profile.simHz
  profile = perfProfile(tier, mode)
  pacer = rate > 0 ? createFramePacer(rate) : null
  if (profile.simHz !== simHz) fixed = createFixedStep(profile.simHz)
  applyBlur()
}

export const pacingFeature: PacingFeature = {
  id: 'pacing',
  get tier() { return tier },
  get mode() { return mode },
  get profile() { return profile },
  get rate() { return rate },
  get motionBlur() { return blurOn },
  get interval() { return pacer?.interval ?? 0 },
  init(init: PacingInit) {
    opts = init
    tier = init.tier
    rate = init.rate !== undefined && Number.isFinite(init.rate) && init.rate >= 0 ? init.rate : 60
    try { blurOn = store()?.getItem(BLUR_KEY) !== 'off' } catch { blurOn = true }
    profile = perfProfile(tier, modeOf(rate))
    fixed = createFixedStep(profile.simHz)
    apply()
  },
  setRate(fps: number) {
    if (!(Number.isFinite(fps) && fps >= 0) || fps === rate) return
    rate = fps
    apply()
  },
  setMode(next: PerfMode) {
    if (!parseMode(next)) return
    this.setRate(next === 'quality' ? perfProfile(tier, 'quality').targetFps : 0)
  },
  setMotionBlur(on: boolean, keep = true) {
    blurOn = !!on
    if (keep) try { store()?.setItem(BLUR_KEY, blurOn ? 'on' : 'off') } catch { /* this visit only */ }
    applyBlur()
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

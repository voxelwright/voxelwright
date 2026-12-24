// The frame rate and motion blur in the running page (perf-mode.ts, #651/#659) as a feature (#661).
//
// The tier comes from bay.ts `budgetTierFor` (?tier= > saved tier > the adapter). The player picks a mode, Quality
// or Performance (the Settings' Mode, main.ts `resolve`), never a frame rate; the mode's rate (30 or 60, or 0 for
// every refresh: the engineer's `?fps=max`, `engine.perf.rate`) sets:
//   - the frame pacer: a rate locks drawing near it with `createFramePacer`, at a whole fraction of the display's
//     refresh (#704): 30 is Quality's, at least 30 (33 on 165 Hz, 36 on 144), 60 Performance's, the nearest (55 on
//     165 Hz, 72 on 144), a tie going to the higher rate and never under 1.5 times Quality's; 0 draws every display
//     refresh. The refresh is measured from every rAF timestamp (one meter, kept across rate changes), whatever
//     display the window is spanning: the browser drives rAF from one of them and the cadence that arrives is the
//     one locked to, not screen metadata. It is measured again when the window moves (`watchDisplay`: the screen's
//     change event, a pixel-ratio change, fullscreen, and the poll in `due` as the fallback), keeping the lock it
//     has until the new refresh is agreed on (`lockedFps` says what it gives);
//   - the governor's lock (#941): where no picture holds the mode's rate, the governor asks for the next whole
//     fraction of the refresh that can be held (`governor.lockMs`: 30 under 60 on 60 Hz; 41.25 then 33 under 55 on
//     165 Hz; 40 then 30 under 60 on 120 Hz; never under Quality's lock, `slowestMs`), and `due` holds the same pacer
//     to it (`FramePacer.hold`), so frames come evenly at the lower rate, not at two rates mixed. `interval` and
//     `lockedFps` stay the mode's own (the governor's budget, the Settings' line); `heldFps` says what is drawn. The
//     hold is counted in refreshes of the display as it is measured now, never more than Quality's own, so a lock
//     carried to another display is right from its first frame there (33.3 ms from 60 Hz is Quality's 36 on 144 Hz,
//     not five refreshes); held at Quality's lock, the frame has Quality's shutter too. With Dynamic resolution off
//     or the scale pinned (`?scale=`) the governor is off and holds nothing: drawing is at the mode's rate as it comes;
//   - the climb over the lock (#2272, #2590): Performance draws more often than its lock where the frames fit (82, then
//     165, over 55 on 165 Hz: perf-mode.ts `createLockClimber`), told each frame's cost with `worked`. The governor's
//     budget stays the mode's own `interval`, so a climb never costs resolution; under the governor's lock, in Quality,
//     on a phone and under a limit there is none (`?climb=0` turns it off). `climbedFps` says what it draws at;
//   - the mode: a rate at or under the tier's Quality rate (30 on a desk or phone) is `quality`, anything faster is
//     `performance`, and the mode's profile (`perfProfile`) gives the shutter: 180 degrees at 30, 90 above;
//   - the fixed sim step: `createFixedStep` at the tier's sim rate (60/120/240 Hz) writes the frame's `steps`,
//     `stepDt` and `alpha` for features that run on it (`onStep`).
// Motion blur is the player's own strength (0..1, 1 by default, kept as `vw.motionblur`): the look's blur is the mode's
// shutter (`motionBlur`, `motionBlurMaxPx`) times that strength, so 1 is the film shutter for the frame rate and 0 is
// off; when the person asks for reduced motion it is zero whatever the strength says. (An old `off` is 0, `on` is 1.)
// `?mode=quality|performance` (main.ts) and `engine.perf.mode` set the rate through `setMode`: Quality's rate, or 60.
// The dynamic resolution governor (res-governor.ts, #704) is pacing's: the mode sets its role (Performance drives the
// scale between the tier's min and max to hold the rate; Quality is a safety net resting at its ceiling), Settings'
// Dynamic resolution switch and `?scale=` pin and unpin it (main.ts `resolve`), and main.ts feeds it each frame.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/feature-registry.mjs).
import { createFixedStep, createFramePacer, createLockClimber, createRefreshMeter, LIMIT_ROUNDING, LOCK_ROUNDING, parseMode, perfProfile, refreshesPerFrame, type BudgetTier, type FixedStep, type FramePacer, type PerfMode, type PerfProfile } from '../perf-mode.ts'
import type { EngineFrame, EnginePerf, Feature } from '../feature-registry.ts'
import { save } from '../save.ts'
import { createGovernor, createGovernorFeed, REFRESH_SLACK, type Governor, type GovernorFeed, type GovernorRange } from '../res-governor.ts'

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void }
const BLUR_KEY = 'vw.motionblur'

export interface PacingInit {
  /** The resolved tier (bay.ts `budgetTierFor`). */
  readonly tier: BudgetTier
  /** Frames a second drawing is locked at, 0 for every refresh (60 when not given). main.ts sets the kept one later. */
  readonly rate?: number
  /** Sets the look's motion blur (march.ts `setMotionBlur`). */
  blur(strength: number, maxPx: number): void
  /** What the page can see of its displays (the browser's by default; a check hands in its own, `watchDisplay`). */
  readonly display?: DisplayEnv
  /** Whether the person asked for reduced motion: blur is then zero whatever the strength says. */
  readonly reducedMotion?: () => boolean
  /** Where the Motion blur strength is kept (the save's `save.prefs` by default); null keeps it for this visit only. */
  readonly storage?: Store | null
  /** Whether Performance may draw more often than its lock where the frames fit (yes by default). */
  readonly climb?: boolean
  /** The tier's render-scale range for the governor (bay.ts `minRenderScale`, `maxRenderScale`, `qualityRenderScale`). */
  readonly scaleRange?: GovernorRange
}

export interface PacingFeature extends Feature<'pacing', PacingInit>, EnginePerf {
  /** Frames a second drawing is locked at, 0 for every refresh. */
  readonly rate: number
  /** Locks drawing at `fps` (0: every refresh) and re-applies the mode's blur. Pass `keepDriving = true` for a fallback 30 fps lock so the governor stays in `drive` role instead of jumping scale up to Quality's ceiling (#941). */
  setRate(fps: number, keepDriving?: boolean): void
  /** Quality locks near the tier's Quality rate (30); Performance near 60. */
  setMode(mode: PerfMode): void
  /** Custom's frame-rate limit: drawing is held to the whole fraction of the refresh at or under `fps` (0: every refresh). */
  setLimit(fps: number): void
  /** The Motion blur strength, 0 (off) to 1 (the mode's full shutter): kept unless `keep` is false. */
  readonly motionBlur: number
  setMotionBlur(strength: number, keep?: boolean): void
  /** Whether this display refresh should be drawn: always, except between the locked frames. */
  due(nowMs: number): boolean
  /** Milliseconds between drawn frames at the mode's lock (a whole number of refreshes), 0 when every refresh is drawn: the frame the mode aims at, whatever the governor holds drawing to. */
  readonly interval: number
  /** Frames a second the governor's lock holds drawing to on this display (30 under a 60 it cannot hold), 0 when it holds nothing. */
  readonly heldFps: number
  /** Whether the rate is a frame limit the player set, and not a mode's lock. */
  readonly limited: boolean
  /** Frames a second the climb draws at over the mode's lock (82 or 165 over 55 on 165 Hz), 0 when it does not. */
  readonly climbedFps: number
  /** What a drawn frame cost: the main thread's work and the graphics card's (0 while not known), ms, and the time since the frame before. */
  worked(nowMs: number, cpuMs: number, gpuMs: number, gapMs: number): void
  /** The longest frame the governor may ask the pacer to hold, ms: Quality's lock on this display (33.3 on 60 Hz, 30.3 on 165). */
  readonly slowestMs: number
  /** The display's refresh as measured from the rAF timestamps, Hz, and its period, ms. */
  readonly refreshHz: number
  readonly refreshMs: number
  /** True once `RefreshMeter` has measured the panel's real refresh rate (not the initial 60 Hz assumption). */
  readonly refreshKnown: boolean
  /** Frames a second the lock gives on this display (33 for 30 on 165 Hz); the refresh when every refresh is drawn. */
  readonly lockedFps: number
  /** Feeds a drawn frame's milliseconds into the fixed step and writes `steps`, `stepDt` and `alpha` into `frame`. */
  advance(frameMs: number, frame: EngineFrame): void
  /** A due refresh was not drawn (the GPU queue refused it): the next is due again. Only the pacer's schedule is forgotten (#1658). */
  retry(): void
  /** Forgets the pacer's schedule and the step's remainder (a hidden tab, a jump). */
  resetClock(): void
  /** The window may be on another display, or the display's refresh changed: measure the refresh again (the lock stays until it is agreed on). */
  remeasure(): void
  /** The dynamic resolution governor: its role follows the mode; main.ts pins it (manual resolution) and feeds it. */
  readonly governor: Governor
  /** What the governor was fed and answered, frame by frame, for a check to replay (`engine.governor.feed`): whoever calls its `sample` or `frame` notes the same here. */
  readonly feed: GovernorFeed
}

/** The pieces of the page that say a display changed: all optional, since a browser has some of them (`watchDisplay`). */
export interface DisplayEnv {
  /** `screen`: its `change` event (Chrome's, fired when the display's properties change). */
  readonly screen?: ListenTarget
  /** `document`: `fullscreenchange`, entering or leaving fullscreen (the window may land on another display, or the OS change the refresh). */
  readonly document?: ListenTarget
  /** `matchMedia`: `(resolution: Ndppx)` changes when the window moves to a display with another pixel ratio. */
  readonly matchMedia?: (query: string) => ListenTarget | null | undefined
  /** `devicePixelRatio`, read when the query above is made. */
  readonly pixelRatio?: () => number
  /** What the polling fallback compares: the screen's size, position and pixel ratio (`screenOf`) unless given. */
  readonly key?: () => string
}
interface ListenTarget { addEventListener(type: string, fn: () => void): void; removeEventListener(type: string, fn: () => void): void }

/**
 * Calls `moved` when the window may have changed display or the display its refresh, as soon as the browser says so:
 * `screen`'s change event, `document`'s fullscreenchange, and a `matchMedia` pixel-ratio change (armed again at the
 * new ratio each time). A browser without one of them just does not call for it; `due`'s poll is the fallback.
 * Returns what undoes it.
 */
export function watchDisplay(env: DisplayEnv, moved: () => void): () => void {
  const undo: Array<() => void> = []
  const listen = (target: ListenTarget | null | undefined, type: string, fn: () => void) => {
    try { target?.addEventListener(type, fn); if (target) undo.push(() => { try { target.removeEventListener(type, fn) } catch { /* gone */ } }) } catch { /* not supported */ }
  }
  listen(env.screen, 'change', moved)
  listen(env.document, 'fullscreenchange', moved)
  let stopRatio = () => {}
  const armRatio = () => {
    stopRatio()
    let mq: ListenTarget | null | undefined = null
    try { mq = env.matchMedia?.(`(resolution: ${env.pixelRatio?.() ?? 1}dppx)`) } catch { /* not supported */ }
    if (!mq) return
    const fn = () => { moved(); armRatio() }
    try { mq.addEventListener('change', fn); stopRatio = () => { try { mq?.removeEventListener('change', fn) } catch { /* gone */ } } } catch { /* not supported */ }
  }
  armRatio()
  return () => { stopRatio(); for (const u of undo) u(); undo.length = 0 }
}

const browserDisplay = (): DisplayEnv => {
  const g = globalThis as unknown as { screen?: ListenTarget; document?: ListenTarget; matchMedia?: (q: string) => ListenTarget; devicePixelRatio?: number }
  return { screen: g.screen, document: g.document, matchMedia: typeof g.matchMedia === 'function' ? g.matchMedia.bind(g) : undefined, pixelRatio: () => g.devicePixelRatio ?? 1 }
}

let tier: BudgetTier = 'desktop'
let rate = 60
/** How the lock rounds to whole refreshes: a preset's own (`LOCK_ROUNDING`) or a limit's, never over (`LIMIT_ROUNDING`). */
let limited = false
/** True when a lower rate (e.g. 30 fps fallback on `min`) keeps the governor actively driving scale instead of jumping up to Quality's guard ceiling (#941). */
let keepDrivingRole = false
let mode: PerfMode = 'performance'
let profile: PerfProfile = perfProfile(tier, mode)
const meter = createRefreshMeter()
let pacer: FramePacer = createFramePacer(0, LOCK_ROUNDING.performance, meter)
/** The screen the window was on when last looked (`moved`): a change is another display, whose refresh is measured again. */
let screenKey = ''
let calls = 0
let display: DisplayEnv = {}
let unwatch = () => {}
const screenOf = (): string => {
  const s = (globalThis as { screen?: { width: number; height: number; availLeft?: number; availTop?: number } }).screen
  return s ? `${s.width}x${s.height}@${s.availLeft ?? 0},${s.availTop ?? 0}*${(globalThis as { devicePixelRatio?: number }).devicePixelRatio ?? 1}` : ''
}
let fixed: FixedStep = createFixedStep(profile.simHz)
let blurStrength = 1
let opts: PacingInit | null = null
const DEFAULT_RANGE: GovernorRange = { min: 0.8, max: 1, quality: 0.8 }
let governor: Governor = createGovernor(DEFAULT_RANGE)
const feed = createGovernorFeed()
const climber = createLockClimber()
const workedFrame = { nowMs: 0, base: 1, periodMs: 0, cpuMs: 0, gpuMs: 0, gapMs: 0 }
/** Only Performance's own lock is climbed over: Quality's and a limit are what was asked for. Not on a phone: more frames there are heat and battery. */
const climbs = () => opts?.climb !== false && tier !== 'phone' && mode === 'performance' && !limited && rate > 0 && !keepDrivingRole && meter.known

const store = (): Store | null | undefined => (opts?.storage === undefined ? save.prefs : opts.storage)

/** A kept strength: a number 0..1, or the old switch's `off` (0) and `on` (1); anything else is 1. */
const parseBlur = (raw: string | null | undefined): number => {
  if (raw === 'off') return 0
  const n = raw === undefined || raw === null || raw === '' ? NaN : Number(raw)
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1
}

/** The mode a rate is: at or under the tier's Quality rate is Quality. */
const modeOf = (fps: number): PerfMode => (fps > 0 && fps <= perfProfile(tier, 'quality').targetFps ? 'quality' : 'performance')

/** Quality's lock on this display, in refreshes a frame: the most the governor may hold drawing to. */
const qualityRefreshes = () => refreshesPerFrame(pacer.refreshHz, perfProfile(tier, 'quality').targetFps, LOCK_ROUNDING.quality)
/** Whether the governor holds drawing at Quality's own lock (kept through its visits to the floor, which let the pacer go for a few frames). */
let heldAtQuality = false

const applyBlur = () => {
  if (!opts) return
  const reduced = opts.reducedMotion?.() ?? false
  // Held at Quality's lock, the frame is Quality's and so is its shutter: Performance's is half of it, and at the
  // same 30 frames a second read as sharp frames stepping.
  const look = heldAtQuality ? perfProfile(tier, 'quality').look : profile.look
  opts.blur(reduced ? 0 : look.motionBlur * blurStrength, look.motionBlurMaxPx)
}

const apply = () => {
  mode = modeOf(rate)
  const simHz = profile.simHz
  profile = perfProfile(tier, mode)
  pacer = limited ? createFramePacer(rate, LIMIT_ROUNDING, meter) : createFramePacer(rate, LOCK_ROUNDING[mode], meter, mode === 'performance' ? perfProfile(tier, 'quality').targetFps : 0)
  if (profile.simHz !== simHz) fixed = createFixedStep(profile.simHz)
  governor.setRole(mode === 'quality' && !keepDrivingRole ? 'guard' : 'drive', keepDrivingRole)
  heldAtQuality = false
  climber.reset()
  applyBlur()
}

export const pacingFeature: PacingFeature = {
  id: 'pacing',
  get tier() { return tier },
  get mode() { return mode },
  get profile() { return profile },
  get rate() { return rate },
  get motionBlur() { return blurStrength },
  get interval() { return pacer.interval },
  get refreshHz() { return pacer.refreshHz },
  get refreshMs() { return pacer.period },
  get refreshKnown() { return meter.known },
  get lockedFps() { return pacer.lockedFps },
  get heldFps() { return pacer.held > 0 ? Math.round(10 * pacer.refreshHz / pacer.held) / 10 : 0 },
  get limited() { return limited },
  get climbedFps() { return pacer.climbed > 0 ? Math.round(10 * pacer.refreshHz / pacer.climbed) / 10 : 0 },
  worked(nowMs: number, cpuMs: number, gpuMs: number, gapMs: number) {
    if (!climbs() || pacer.held > 0) { climber.reset(); return }
    workedFrame.nowMs = nowMs; workedFrame.cpuMs = cpuMs; workedFrame.gpuMs = gpuMs; workedFrame.gapMs = gapMs
    workedFrame.base = pacer.vsyncs; workedFrame.periodMs = pacer.period
    climber.frame(workedFrame)
  },
  get slowestMs() { return qualityRefreshes() * pacer.period },
  get governor() { return governor },
  get feed() { return feed },
  init(init: PacingInit) {
    unwatch()
    opts = init
    meter.reset()
    tier = init.tier
    governor = createGovernor(init.scaleRange ?? DEFAULT_RANGE)
    rate = init.rate !== undefined && Number.isFinite(init.rate) && init.rate >= 0 ? init.rate : 60
    limited = false
    keepDrivingRole = false
    try { blurStrength = parseBlur(store()?.getItem(BLUR_KEY)) } catch { blurStrength = 1 }
    profile = perfProfile(tier, modeOf(rate))
    fixed = createFixedStep(profile.simHz)
    apply()
    display = init.display ?? browserDisplay()
    screenKey = ''
    calls = 0
    unwatch = watchDisplay(display, () => { pacer.redetect(); climber.reset() })
  },
  setRate(fps: number, keepDriving = false) {
    if (!(Number.isFinite(fps) && fps >= 0) || (fps === rate && !limited && keepDriving === keepDrivingRole)) return
    rate = fps
    limited = false
    keepDrivingRole = keepDriving
    apply()
  },
  setLimit(fps: number) {
    if (!(Number.isFinite(fps) && fps >= 0) || (fps === rate && limited && !keepDrivingRole)) return
    rate = fps
    limited = true
    keepDrivingRole = false
    apply()
  },
  setMode(next: PerfMode) {
    if (!parseMode(next)) return
    this.setRate(next === 'quality' ? perfProfile(tier, 'quality').targetFps : 60)
  },
  setMotionBlur(strength: number, keep = true) {
    blurStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 1
    if (keep) try { store()?.setItem(BLUR_KEY, String(Math.round(blurStrength * 100) / 100)) } catch { /* this visit only */ }
    applyBlur()
  },
  due(nowMs: number) {
    // About once a second, whether the window is on another display now: its refresh is measured again.
    if (++calls >= 60) {
      calls = 0
      const key = display.key?.() ?? screenOf()
      if (screenKey && key !== screenKey) pacer.redetect()
      screenKey = key
    }
    // The governor's lock, in refreshes of the display as it is measured now (a pacer made since keeps it): the whole
    // number that makes the frame no shorter (`REFRESH_SLACK`), and never more than Quality's own. So a lock carried
    // to another display holds Quality's rate there or better from the first frame, before the governor has fitted
    // it to the new refresh (res-governor.ts does at its next frame).
    const lock = governor.lockMs, most = qualityRefreshes()
    const n = lock > 0 ? Math.min(Math.ceil(lock / pacer.period - REFRESH_SLACK), most) : 0
    pacer.hold(n)
    pacer.climb(climbs() ? climber.refreshes : 0)
    const atQuality = governor.given && (lock > 0 ? n >= most && pacer.held > 0 : heldAtQuality)
    if (atQuality !== heldAtQuality) { heldAtQuality = atQuality; applyBlur() }
    return pacer.due(nowMs)
  },
  remeasure() {
    pacer.redetect()
  },
  advance(frameMs: number, frame: EngineFrame) {
    const r = fixed.advance(frameMs)
    frame.steps = r.steps
    frame.stepDt = r.dt
    frame.alpha = r.alpha
  },
  retry() {
    pacer.reset()
  },
  resetClock() {
    pacer.reset()
    fixed.reset()
    climber.reset()
  },
  destroy() {
    unwatch()
    unwatch = () => {}
    opts = null
    pacer = createFramePacer(0, LOCK_ROUNDING.performance, meter)
  },
}

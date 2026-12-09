// The dynamic resolution governor (#704): how many pixels the march draws, and which quality steps are shed, so the
// frame rate the player chose holds. Owned by the pacing feature (features/pacing.ts `governor`); main.ts feeds it the
// GPU clock's readings and each frame's interval, and draws at its `scale` with its `shed` quality steps.
//
// Roles, from the frame rate's mode and the Dynamic resolution switch (features/pacing.ts):
//   drive  Performance mode with Dynamic resolution on: the scale follows the GPU's cost between the tier's floor
//          (`driveMin` when TSR upscales, else `min`) and `max`, aiming the frame's GPU time at `aimShare` of the frame.
//          At the floor and still over, it sheds quality
//          steps (`QUALITY_STEPS`, in order) and gives them back in reverse once their measured cost fits again.
//   guard  Quality mode (a locked 30): a safety net. The scale rests at the mode's ceiling and is lowered only while
//          the lock is being missed (late intervals) and the CPU is not the cause; it never moves while the lock holds.
//          With a clock it drops straight to the scale the cost model says fits (as Performance's panic drop does),
//          trusting the newest reading over the smoothed history, and without one it steps down 0.05 at a time.
//          It climbs back to the rest slowly, 0.05 after each 240 calm frames, and only when the model says it fits.
//   off    pinned: the Settings' manual resolution, `?scale=`, or a check. `scale` is whatever it was pinned to.
//
// The cost signal, by name (#941: the governor acts on what a frame costs the GPU, and only where acting buys the rate):
//   whole cost      `sample(scale, scaledMs, fixedMs, frameMs)` with `frameMs`: every pass of the frame timed and added up
//                   (gpu-frame-cost.ts), on a GPU that draws passes in order. `scaledMs` is the march's span (it grows
//                   with the pixels drawn). How much of the rest shrinks with them too is fitted from the readings
//                   just before and just after each change of scale (`grow`: what shrinks, over the march's span).
//                   Readings come two or three frames late, on two frames in three. Only this drives by a model
//                   (`driveWhole`); if the readings stop for `staleFrames` it steers on intervals until one comes.
//   partial clock   `sample(scale, scaledMs, fixedMs)`: the frame clock alone (main/frame-loop.ts `clock`), where passes
//                   cannot all be timed: a tile-based GPU (Apple's), whose pass times overlap. It read 60% of the frame
//                   on an AMD APU and a quarter of it on an M1 Pro, so it is never taken for the frame's cost: it only
//                   says when the cost has changed (`rearmShare`).
//   interval        the frame's rAF delta (`intervalMs`). With a partial clock or none (Safari, phones) the governor
//                   steers on late intervals (`drivePaced`), and only on those the GPU made: an interval the page's
//                   thread held (`heldMs`, its own work and any long task, over `heldShare` of the frame) teaches
//                   nothing, one it had a hand in (its own work, `workMs`, over `jointShare`) counts for half, and no frame teaches anything
//                   while the world is arriving (`arriving`). Its dwells are counted in frames of the mode's rate
//                   (an interval of two frames counts two), so they take as long at 30 a second as at 60.
//
// Where no picture holds the mode's frame (the floor with every step shed is still over), the picture was given up for
// nothing: the governor then gives the picture back (`given`), fits it to the frame the floor does give (`paceMs`, the
// next whole number of refreshes, never longer than Quality's lock, `slowestMs`) and asks the pacer to draw at that
// frame, evenly (`lockMs`, #941: features/pacing.ts holds the pacer to it). Frames of one and two refreshes mixed are
// judder on a display that cannot vary its refresh; the same frames all two refreshes long are not.
//   whole cost      read off the model (the floor with every step shed over the whole frame for `shedDwell`).
//   partial clock   the rate is not held where over one frame in ten is late by the GPU's doing alone (`missShare`: the
//                   play gate's own bound for even frames, on an average of about a second, `missWeight`; a late frame
//                   the thread had a hand in is not counted here, and counts for half in `lateShare`). That brings the
//                   scale down as a fast rise of late frames does (`lateShare`), and at the floor it is asked of the
//                   floor itself, by a visit: every step shed at once, frames drawn as they come, each counted
//                   against the mode's frame, ended at the late frame that settles it. A first visit takes the lock
//                   where one in ten of its `visitPacedFrames` (2 s) is late; a later one lets a lock go only where
//                   under one in forty of its `releaseFrames` (4 s) is (`releaseShare`): a floor at one in twenty
//                   late fails a first visit one time in a hundred and passes a later one one time in fifty. (Two
//                   seconds and one in twenty let the MacBook's lock go on a light stretch of the chase, 5 s before
//                   it was taken again.) Where the thread had a hand in most of the floor's late frames the frame
//                   stays the mode's, and no lock is taken.
// The lock is let go by a visit alone. The floor is asked again after 10 s, then 20, 40, 80 and every 160
// (`visitHolds`), and when the cost the clock sees drops a fifth, never sooner than 10 s after the last: so a lock is
// kept 10 s at least. A partial clock's visit lets the lock go while it lasts (only frames drawn as they come say
// whether the mode's rate can be had); a whole cost's keeps it (the passes read at the floor say it at any rate). A
// visit that finds the mode's frame keeps it, and on intervals keeps what it proved: every step shed, given back one
// at a time while the frames stay on time. A lock taken again sooner after a release than the next hold starts from
// that hold, so a floor that wavers changes the rate twice in 20 s, then twice in 40, to twice in 160 at most.
// Without any clock (phones) the floor is kept as before, steps shed one every `stepHold`, and no lock is taken.
//
// What keeps the scale from chasing noise or oscillating (each a field of `GovernorConfig`, so a check can turn it off):
//   smoothing (`history`), a lone outlier held back until confirmed (`outlierRatio`), a panic drop only after
//   `panicConfirm` over-budget readings in a row, `minChangeFrames` between changes, a band over the aim before any
//   drop (`dropBand`), a deadband and a dwell before any raise (`deadband`, `raiseDwell`), raises amortised
//   (`raiseShare`, `maxRaise`), the fitted split (`fitWeight`), quality steps shed and restored on long dwells with
//   their measured saving; on intervals, a single drop keeps the wait its failed probes earned (`dropHolds`); a lock
//   taken at one in ten late and let go only at one in forty, by visits whose holds double. Sources: .agents/skills/performance/references/dynamic-resolution.md.
// Strictly erasable TypeScript (Node strips the types): engine/test/res-governor.mjs imports it as it is.

export type GovernorRole = 'drive' | 'guard' | 'off'

/**
 * The quality steps shed at the minimum scale, in order of what each saves for what it changes on screen, the cheapest
 * to lose first; main.ts applies each (`shed >= i + 1`). The lighting steps' numbers are light-budget.ts's (`LEAN`);
 * guide/engine-page.md gives each step's measured saving.
 */
export const QUALITY_STEPS = [
  /** The froxel fog's volume is refreshed every other frame (its temporal blend carries the frame between). */
  'fogHalfRate',
  /** The GI cascades are re-traced at half the rate (amortised over 16 frames, not 8). */
  'giHalfRate',
  /** The medium and coarse GI cascades re-traced 4 times less often, with 4 gather rays and 2 a-trous passes. */
  'giFarLean',
  /** The sun's shadow tiles get half their share of a moving frame. */
  'sunTilesHalfShare',
  /** 48 local lights by importance to the picture (the road ahead first), 8 in the fog (no per-cluster truncation). */
  'lightsBudget',
  /** ReSTIR-DI off: the shading loops each cluster's (capped) lights itself. */
  'restirOff',
  /** The voxel GI off: the frame is lit as Graphics quality Medium lights it. The last step, and the dearest to lose. */
  'giOff',
] as const
export type QualityStep = (typeof QUALITY_STEPS)[number]

export interface GovernorRange {
  /** The lowest scale the governor drives to (per axis; 0.5 is a quarter of the pixels). */
  readonly min: number
  /**
   * Performance's (`drive`) floor when it is below `min` (#704): with a temporal upscaler the output-size passes cost
   * little, so the scale may go further down (0.35 is TSR Ultra Performance). Quality (`guard`) keeps `min`. Unset: `min`.
   */
  readonly driveMin?: number
  /** The highest: the tier's `maxRenderScale`, what the targets are allocated for. */
  readonly max: number
  /** Where Quality mode rests (capped at `max`). */
  readonly quality: number
}

export interface GovernorConfig {
  /** Share of the frame the GPU's work is aimed at (UE: 10% headroom; ours leaves 15% for the copies between passes and the browser's own drawing). */
  readonly aimShare: number
  /** Weight of a new GPU reading in the smoothed cost (1: no smoothing). */
  readonly history: number
  /** A reading this many times the smoothed cost is held back as an outlier until `outlierConfirm` in a row say the same. */
  readonly outlierRatio: number
  readonly outlierConfirm: number
  /** A reading over `aim * panicRatio` is over budget. */
  readonly panicRatio: number
  /** Over-budget readings in a row that drop the scale at once and reset the history (UE: 2). */
  readonly panicConfirm: number
  /** Frames between two changes of scale (UE `MinResolutionChangePeriod`: 8, for the TAA's jitter). */
  readonly minChangeFrames: number
  /** The smallest raise worth making (scale units). */
  readonly deadband: number
  /** Frames the wanted scale must stay over the deadband before a raise. */
  readonly raiseDwell: number
  /** A raise goes this share of the way to the wanted scale... */
  readonly raiseShare: number
  /** ...and at most this far (scale units). */
  readonly maxRaise: number
  /** Scales are multiples of this. */
  readonly quantum: number
  /** Frames at the minimum and still over before the next quality step is shed (and its saving measured). */
  readonly shedDwell: number
  /** Frames with room for a shed step's cost before it is given back. */
  readonly restoreDwell: number
  /** A step is given back only when its cost fits with the scale this far above the minimum. */
  readonly restoreMargin: number
  /** An interval this many times the frame is late. */
  readonly lateFactor: number
  /** Weight of one interval in the share of late ones. */
  readonly lateWeight: number
  /** A share of late intervals over this says the frame rate is being missed. */
  readonly lateShare: number
  /** The main thread's own work over this share of the frame is CPU-bound: fewer pixels would not help. */
  readonly cpuBoundShare: number
  /** Without a clock: frames on time before one probing raise, and the holds after each drop (escalating). */
  readonly probeDwell: number
  readonly dropHolds: readonly number[]
  /** Quality mode: a missed lock drops straight to the scale the cost model says fits, not 0.05 at a time (false: the old creep). */
  readonly guardJump: boolean
  /** Quality mode: a reading older than this many frames is not trusted over the smoothed cost. */
  readonly freshFrames: number
  /** An interval whose `heldMs` is over this share of the frame was the thread's: late, it teaches nothing (Infinity: every late frame counts). */
  readonly heldShare: number
  /** Steering on intervals: frames between two drops while it is coming down (the `dropHolds` are for a probe that failed). */
  readonly descendHold: number
  /** Whether the picture is given back where the floor cannot hold the mode's frame (`paceMs`). */
  readonly returnPicture: boolean
  /** Fitted to the floor's frame: the picture may add this share of late frames to what the floor itself had. */
  readonly paceTolerance: number
  /** Fitted to the floor's frame with a partial clock: the clock's cost at the floor under this share of what it was says the cost changed. */
  readonly rearmShare: number
  /** Whole cost: frames of a visit to the floor (every step shed), judged by the passes read there. */
  readonly visitFrames: number
  /** On intervals: frames (of the mode's rate) of a first visit, which takes a lock where `missShare` of them are late (`lateShare` where that is off). */
  readonly visitPacedFrames: number
  /** On intervals: frames of a later visit, which lets a lock go only where under `releaseShare` of them are late. */
  readonly releaseFrames: number
  readonly releaseShare: number
  /** With a partial clock: a share of frames late by the GPU alone over this, on an average of weight `missWeight` a frame, says the rate is not held (the play gate's bound for even frames). Infinity: only `lateShare` says so. */
  readonly missShare: number
  readonly missWeight: number
  /** Given back: frames before the floor is asked again, by how many visits in a row found it still late (the last one repeats). */
  readonly visitHolds: readonly number[]
  /** A late interval whose `heldMs` is over this share of the frame was partly the thread's: it counts for half, and where most of the floor's late frames are such the frame stays the mode's. */
  readonly jointShare: number
  /** Steering on intervals: frames between two quality steps, shed or given back (they change the lighting, and without a clock nothing says what one saves). */
  readonly stepHold: number
  /** Steering on intervals: a probing raise is undone when the share of late frames passes this in the ten seconds after it (a raise is kept only where the frames stay on time; `lateShare` is for a load that grew). */
  readonly probeShare: number
  /** Whole cost: the smoothed cost must be over the aim by this share before the scale drops (a raise has `deadband`). */
  readonly dropBand: number
  /** Whole cost: frames without a reading after which the model is let go and intervals steer, until one comes. */
  readonly staleFrames: number
  /** Whole cost: readings after a change of scale that, with the ones before it, give what shrinks with the pixels; the weight of one such pair; the least change of scale squared worth fitting. */
  readonly fitReadings: number
  readonly fitWeight: number
  readonly fitSpan: number
}

export const GOVERNOR_DEFAULTS: GovernorConfig = {
  aimShare: 0.85,
  history: 0.2,
  outlierRatio: 1.5,
  outlierConfirm: 2,
  panicRatio: 1.15,
  panicConfirm: 2,
  minChangeFrames: 8,
  deadband: 0.04,
  raiseDwell: 30,
  raiseShare: 0.5,
  maxRaise: 0.15,
  quantum: 0.025,
  shedDwell: 45,
  restoreDwell: 45,
  restoreMargin: 0.1,
  lateFactor: 1.25,
  lateWeight: 0.1,
  lateShare: 0.25,
  cpuBoundShare: 0.72,
  probeDwell: 240,
  dropHolds: [90, 180, 360],
  guardJump: true,
  freshFrames: 12,
  heldShare: 0.85,
  descendHold: 20,
  returnPicture: true,
  paceTolerance: 0.05,
  rearmShare: 0.8,
  visitFrames: 30,
  visitPacedFrames: 120,
  releaseFrames: 240,
  releaseShare: 0.025,
  missShare: 0.1,
  missWeight: 1 / 60,
  visitHolds: [600, 1200, 2400, 4800, 9600],
  jointShare: 0.5,
  stepHold: 150,
  probeShare: 0.1,
  dropBand: 0.05,
  staleFrames: 90,
  fitReadings: 3,
  fitWeight: 0.3,
  fitSpan: 0.05,
}

/** One frame's signals (see the header). */
export interface GovernorFrame {
  /** The frame the mode aims at, ms (16.7 at 60, 33.3 at 30, the screen's own at Max). */
  readonly budgetMs: number
  /** This frame's interval (rAF delta), ms. */
  readonly intervalMs: number
  /** The main thread's own work this frame, ms (excluding the wait on the swapchain). */
  readonly workCpuMs: number
  /** Resting (the first view left alone at 30 a second): intervals are long on purpose and say nothing. */
  readonly calm?: boolean
  /**
   * What the page's thread held of this interval, ms: the last frame's own work and how long after its refresh this
   * frame began (a long task). Over `heldShare` of the frame, a late interval is the thread's. Unset: none.
   */
  readonly heldMs?: number
  /**
   * The thread's own work in the frame before this one, ms, as it was (not smoothed). Over `jointShare` of the frame,
   * a late interval was partly the thread's. (Not `heldMs`: how long after its refresh a frame began is long under a
   * GPU that is behind too, and read as the thread's hand it gave an M1 Pro's late frames to the thread.) Unset: `heldMs`.
   */
  readonly workMs?: number
  /** The world is still arriving (loading, pipelines compiling, the first seconds): nothing is learned and nothing moves. */
  readonly arriving?: boolean
  /** The display's refresh, ms: a frame that does not fit takes a whole number of these. Unset: the budget. */
  readonly refreshMs?: number
  /** The longest frame the picture may be fitted to and the pacer asked to hold, ms (Quality's lock on this display). Unset: no bound. */
  readonly slowestMs?: number
}

export interface Governor {
  readonly role: GovernorRole
  /** The scale to draw this frame at. */
  readonly scale: number
  /** Quality steps shed (0 to `QUALITY_STEPS.length`): step `i` is shed while `shed > i`. */
  readonly shed: number
  /** Whether a GPU clock has been read (a sample has been given). */
  readonly clocked: boolean
  /** Whether the samples are the frame's whole GPU cost, so the cost model steers; else late intervals the GPU made do. */
  readonly whole: boolean
  /** The frame the picture is fitted to where the floor cannot hold the mode's, ms (a whole number of refreshes); 0: the mode's own. */
  readonly paceMs: number
  /**
   * The frame the pacer is asked to draw at, evenly, ms; 0: the mode's own. It is `paceMs`, except through a visit to
   * the floor: a partial clock's lets the lock go (its frames are drawn as they come), a whole cost's keeps it.
   */
  readonly lockMs: number
  /** Times `lockMs` changed since the page began (a lock taken, let go, or let go and taken again by a visit), and visits begun. */
  readonly lockChanges: number
  readonly visits: number
  /** Whether the picture was given back because the floor did not buy the mode's frame (it is asked again by timed visits). */
  readonly given: boolean
  /** Whole cost: what shrinks with the pixels over the march's own span, as fitted (1: the march alone). */
  readonly grow: number
  /** Changes of scale since the page began. */
  readonly changes: number
  /** The smoothed GPU cost per unit of scale squared, ms, and of the output-size passes, ms (0 before a sample). */
  readonly costPerScale2: number
  readonly fixedMs: number
  /** Active minimum render scale floor (`driveMin` in `drive` role when set, else `range.min`). */
  readonly floor: number
  /** Smoothed share (`0..1`) of recent frames late against the frame the picture is fitted to, those the thread held left out. */
  readonly lateShare: number
  readonly range: GovernorRange
  setRange(range: GovernorRange): void
  /** `drive` or `guard` (from the mode); `guard` lowers its resting scale to the mode's ceiling. Ignored while pinned. */
  setRole(role: 'drive' | 'guard'): void
  /** Pins the scale (manual resolution, `?scale=`): the role is `off` until `unpin`. */
  pin(scale: number): void
  unpin(): void
  readonly pinned: boolean
  /** A GPU clock reading of a frame drawn at `scale`; with `frameMs`, the frame's whole cost (see the header). Used on the next `frame`. */
  sample(scale: number, scaledMs: number, fixedMs: number, frameMs?: number): void
  /** Steps one frame; returns whether `scale` or `shed` changed. */
  frame(f: GovernorFrame): boolean
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function createGovernor(range: GovernorRange, config: Partial<GovernorConfig> = {}): Governor {
  const c: GovernorConfig = { ...GOVERNOR_DEFAULTS, ...config }
  const ALL = QUALITY_STEPS.length
  let r = range
  let role: GovernorRole = 'drive', wantRole: 'drive' | 'guard' = 'drive', pinned = false
  const ceiling = () => (wantRole === 'guard' ? Math.min(r.max, r.quality) : r.max)
  const floor = () => (wantRole === 'drive' ? Math.min(r.min, r.driveMin ?? r.min) : r.min)
  const snap = (v: number) => Math.round(Math.floor(v / c.quantum + 1e-6) * c.quantum * 1e4) / 1e4
  const bound = (v: number) => clamp(snap(v), floor(), ceiling())
  // A page opens at the Quality scale (capped at the max) and climbs: a phone without a clock would need several backoffs to come down.
  let scale = Math.min(ceiling(), r.quality), shed = 0, clocked = false, whole = false, changes = 0
  // The GPU model: cost = fixed + k * scale^2.
  let k = 0, fixed = 0
  // A reading waiting for the next frame: the scale it was drawn at, the march's span, the clock's fixed passes (partial) and the frame's whole cost (whole).
  let pending = false, pScale = 0, pScaled = 0, pFixed = 0, pFrame = 0, pWhole = false
  // The newest reading as a model (k per scale squared, fixed) and its age in frames: the guard trusts it over the history.
  let newK = 0, newFixed = 0, newAge = 1e6
  let overRun = 0, outliers = 0, panic = false
  let sinceChange = 1e6, raiseRun = 0
  let late = 0, calmRun = 0, backoffs = 0, hold = 0, sinceDrop = 1e6, lastRaise = false
  // Steering on intervals: whether it is coming back up after coming down (quick until a probe fails), whether the last
  // probe gave a step back, whether it has held its second, drops in a row, and frames since a step was shed or given back.
  let climbing = true, lastRaiseStep = false, heldASecond = false, descents = 0, sinceStep = 1e6
  let overMinRun = 0, restoreRun = 0, measureIn = 0, before = 0
  const savings = new Float64Array(ALL)
  // This frame, in frames of the mode's rate (an interval of two of them counts two), and what `lateness` found of it.
  let tk = 1, lateNow = false, cpuBound = false, taught = false
  // The picture given back where the floor does not buy the mode's frame (`given`): the frame it is fitted to
  // (`paceMs`, 0: the mode's own), the floor's share of frames later than that and later than the mode's, the cost
  // seen when the floor was last asked, and the share of frames late against the mode's since.
  let given = false, paceMs = 0, floorLate = 0, refCost = 0, baseLate = 1, fitRun = 0
  // The share of frames late by the GPU alone on the slow average (`missShare`); the lock as the pacer was last
  // asked for it and how often that changed; visits begun; and, since a visit last let a lock go, the frames and the
  // rung of `visitHolds` it had reached (a lock taken again soon starts from the next).
  let miss = 0, lockWas = 0, lockChanges = 0, visitsMade = 0, sinceRelease = 1e6, rungWas = 0
  // A visit to the floor (frames left; `trial`: the first one, which decides), what it found, the picture to go back
  // to, visits in a row that found the floor still late, and the frames until the next and since the last.
  let visiting = 0, trial = false, vN = 0, vLate = 0, vSum = 0, vReads = 0
  let savedScale = 0, savedShed = 0, savedPace = 0, savedK = 0, savedFixed = 0
  let visits = 0, visitIn = 0, sinceVisit = 1e6
  /** The intervals the GPU made since the picture last changed (the last 32), and the thread's own work in each. */
  const gaps = new Float32Array(32), helds = new Float32Array(32)
  let gapN = 0
  /** Frames left, after the world has arrived, in which a reading is still of a frame drawn while it was arriving. */
  let arrived = 0
  // Whole cost: what shrinks with the pixels over the march's span (`grow`), fitted from the last readings before a
  // change of scale (`recent`) and the first after it; and the frames since a reading came.
  let grow = 1, fitS = 0, fitC = 0, fitN = 0, fitSum = 0, recentN = 0, recentShed = 0, sinceRead = 0
  const recent = new Float32Array(2)

  const aim = (budget: number) => budget * c.aimShare
  const want = (budget: number) => (k > 0 ? Math.sqrt(Math.max(0, aim(budget) - fixed) / k) : scale)
  const costAt = (s: number) => fixed + k * s * s
  /** The frame the picture is fitted to: the mode's, or the longer one the floor gives. */
  const fitted = (f: GovernorFrame) => (paceMs > f.budgetMs ? paceMs : f.budgetMs)
  const refreshOf = (f: GovernorFrame) => (f.refreshMs !== undefined && f.refreshMs > 0 ? f.refreshMs : f.budgetMs)
  /**
   * The interval over which a frame fitted to `ms` is late: `lateFactor` times it, and never more than half a refresh
   * over it (a lock of four refreshes or more: 30 on 120 Hz, 41.25 on 165 Hz, where a frame a whole refresh late is
   * 1.25 times the lock or less and was not late by the factor alone).
   */
  const lateOver = (f: GovernorFrame, ms: number) => Math.min(ms * c.lateFactor, ms + refreshOf(f) * 0.5)
  const slowestOf = (f: GovernorFrame) => (f.slowestMs !== undefined && f.slowestMs > 0 ? f.slowestMs : Infinity)
  const settle = () => { given = false; paceMs = 0; fitRun = 0; floorLate = 0; refCost = 0; baseLate = 1; visiting = 0; trial = false; visits = 0; visitIn = 0 }
  const lock = () => (visiting > 0 ? (whole ? savedPace : 0) : paceMs)
  /**
   * On intervals: a visit's frames, and the late ones at which it has not found the mode's frame. A first visit, which
   * decides whether a lock is taken, at the share that says the rate is not held; a later one, which may let a lock go,
   * is longer and asks more. Between the two a floor keeps what it has, lock or none.
   */
  const visitFramesOf = () => (whole ? c.visitFrames : trial ? c.visitPacedFrames : c.releaseFrames)
  const visitBar = () => (trial ? Math.min(c.missShare, c.lateShare) * c.visitPacedFrames : c.releaseShare * c.releaseFrames)
  /** The picture given back: the first rung of `visitHolds`, or the next after the one a release that did not last had reached. */
  const firstHold = () => {
    const last = c.visitHolds.length - 1, next = Math.min(rungWas + 1, last)
    visits = sinceRelease < c.visitHolds[next] ? next : 0
    visitIn = c.visitHolds[Math.min(visits, last)]; sinceVisit = 0
  }

  const setScale = (next: number): boolean => {
    if (Math.abs(next - scale) < 1e-6) return false
    if (next < scale) { sinceDrop = 0; raiseRun = 0 }
    // The readings before this change, with the first after it, say what shrinks with the pixels (`fit`).
    if (whole && visiting === 0 && recentN >= recent.length) { fitS = scale; fitC = (recent[0] + recent[1]) / 2; fitN = 0; fitSum = 0 } else fitS = 0
    recentN = 0
    scale = next
    sinceChange = 0
    gapN = 0
    changes++
    return true
  }

  /**
   * Whole cost: a reading of the scale now drawn. With the readings before the last change of scale it gives the slope
   * of the frame's cost by the pixels, between the march's own (nothing else shrinks) and the whole frame's (all of it
   * does): two readings a few frames apart see the same scene, where readings far apart see the scale and the scene
   * move together.
   */
  const fit = (): void => {
    if (Math.abs(pScale - scale) > 1e-6) return
    if (shed !== recentShed) { recentShed = shed; recentN = 0; fitS = 0 }
    if (fitS > 0) {
      fitSum += pFrame
      if (++fitN >= c.fitReadings) {
        const span = fitS * fitS - scale * scale, after = fitSum / fitN, march = pScaled / (pScale * pScale)
        if (march > 0 && Math.abs(span) >= c.fitSpan) {
          const was = grow, at = costAt(scale)
          grow += (clamp((fitC - after) / span / march, 1, Math.max(1, after / (scale * scale) / march)) - grow) * c.fitWeight
          // (The model keeps the cost it has at this scale: only its split moves.)
          if (k > 0) { k *= grow / was; fixed = Math.max(0, at - k * scale * scale) }
        }
        fitS = 0
      }
    }
    recent[recentN++ % recent.length] = pFrame
  }

  /** Feeds a pending GPU reading into the model; a panic (over budget `panicConfirm` times) is left in `panic`. */
  const take = (budget: number): void => {
    pending = false
    if (!(pScale > 0) || !(pScaled > 0)) return
    clocked = true
    // A partial clock's model and a whole cost's are not the same quantity: the first reading of the other kind starts afresh.
    if (pWhole !== whole) { whole = pWhole; k = 0; fixed = 0; overRun = 0; outliers = 0; fitS = 0; recentN = 0; settle() }
    let kS = pScaled / (pScale * pScale), fixedS = pFixed
    if (whole) {
      sinceRead = 0
      fit()
      // (The whole frame: the march's span and what shrinks with it grow with the pixels; the rest is fixed.)
      const scaled = Math.min(pFrame, pScaled * grow)
      kS = scaled / (pScale * pScale); fixedS = pFrame - scaled
      if (visiting > 0 && pScale <= floor() + 1e-6) { vSum += pFrame; vReads++ }
    }
    newK = kS; newFixed = fixedS; newAge = 0
    const over = fixedS + kS * scale * scale > aim(budget) * c.panicRatio
    overRun = over ? overRun + 1 : 0
    // A reading that says a raise would not fit starts the raise's dwell again (a load that flips is judged by its dear half).
    const up = scale + c.deadband
    if (fixedS + kS * up * up > aim(budget)) raiseRun = 0
    if (k === 0) { k = kS; fixed = fixedS; return }
    if (overRun >= c.panicConfirm) {
      // Over budget twice in a row: believe it now and forget the history (UE's panic drop).
      k = kS; fixed = fixedS; overRun = 0; outliers = 0; panic = true
      return
    }
    // (With a whole cost a dear frame may show in any part: the whole reading is what is compared.)
    const dear = whole ? fixedS + kS * pScale * pScale > costAt(pScale) * c.outlierRatio : kS > k * c.outlierRatio
    if (dear && ++outliers < c.outlierConfirm) return
    outliers = 0
    k += (kS - k) * c.history
    fixed += (fixedS - fixed) * c.history
  }

  /** The floor's cost with every step shed, by the model: what is drawn now less the measured savings of the steps not shed. */
  const floorCost = () => {
    let cost = costAt(floor())
    for (let i = shed; i < ALL; i++) cost -= savings[i]
    return Math.max(0, cost)
  }

  /**
   * One frame's lateness against the frame `budget`, into `late` (and `lateNow`, `cpuBound`, `taught`). A late interval
   * the thread held is left out (fewer pixels would not have made it sooner), and one it had a hand in counts for half.
   */
  const lateness = (f: GovernorFrame, budget: number): void => {
    const held = f.heldMs ?? 0, work = f.workMs ?? held
    lateNow = !f.calm && f.intervalMs > lateOver(f, budget)
    taught = !f.calm && !(lateNow && held > budget * c.heldShare)
    if (taught) {
      const joint = work > budget * c.jointShare
      late += ((lateNow ? (joint ? 0.5 : 1) : 0) - late) * c.lateWeight
      // (The slow average counts only what the GPU made alone: one frame in four late under a busy thread is 12% by
      // halves, and a picture brought down for it bought nothing.)
      miss += ((lateNow && !joint ? 1 : 0) - miss) * c.missWeight
    }
    cpuBound = f.workCpuMs > budget * c.cpuBoundShare
  }

  /** A visit to the floor begins: every step shed, judged against the mode's own frame. */
  const startVisit = (first: boolean): boolean => {
    savedScale = scale; savedShed = shed; savedPace = paceMs; savedK = k; savedFixed = fixed
    trial = first
    paceMs = 0; shed = ALL; late = 0; miss = 0
    visiting = visitFramesOf(); vN = 0; vLate = 0; vSum = 0; vReads = 0; visitsMade++
    setScale(floor())
    sinceChange = 0; sinceStep = 0; gapN = 0; fitRun = 0
    return true
  }

  /**
   * Partial clock, at the floor with every step shed and the frames still late: the picture is given back, fitted to the
   * frame the floor gives (the next whole number of refreshes or the floor's usual one, `slowestMs` at most), which the
   * pacer is then asked to hold. Where the thread had a hand in most of the late frames that is the mode's own frame:
   * nothing says the GPU's floor is slower, so the picture may never fill a longer one and no lock is taken.
   */
  const decide = (f: GovernorFrame): boolean => {
    const n = Math.min(gapN, gaps.length)
    if (n < 8) return false
    const refresh = refreshOf(f), top = fitted(f)
    let sum = 0, lateN = 0, joint = 0
    for (let i = 0; i < n; i++) {
      sum += gaps[i]
      if (gaps[i] > lateOver(f, top)) { lateN++; if (helds[i] > top * c.jointShare) joint++ }
    }
    const next = joint * 2 >= lateN ? top : Math.min(Math.max(top, slowestOf(f)), Math.max(Math.round(top / refresh) + 1, Math.round(sum / n / refresh)) * refresh)
    // The floor's own share of frames later than that: the picture given back may have this and `paceTolerance` more.
    let over = 0
    for (let i = 0; i < n; i++) if (gaps[i] > lateOver(f, next)) over += helds[i] > next * c.jointShare ? 0.5 : 1
    const first = !given
    given = true; paceMs = next > f.budgetMs + 1e-3 ? next : 0
    // (Under a lock at most half the bound for even frames: with `paceTolerance` that is the bound itself. A floor
    // later than that against the lock does not hold the lock's frame either, and a visit's dozen frames, one of them
    // three refreshes long, said 8%: the picture then rose until one frame in four was late, at 25 a second.)
    floorLate = paceMs > 0 ? Math.min(over / n, c.missShare * 0.5) : over / n
    refCost = costAt(floor()); baseLate = 1; fitRun = 0
    if (first) firstHold(); else { visitIn = c.visitHolds[Math.min(visits, c.visitHolds.length - 1)]; sinceVisit = 0 }
    // Every step back at once: they bought nothing. The scale then climbs while the frames stay the floor's.
    shed = 0; late = floorLate; miss = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = c.descendHold; sinceChange = 0; sinceStep = 0; gapN = 0
    return true
  }

  /**
   * The visit's end. The mode's frame found at the floor (the passes read there fit the aim; on intervals, fewer late
   * frames than `visitBar`) is kept, and the picture climbs from there. Else a first visit
   * decides what the floor gives, and a later one goes back to the picture and the frame held before, and waits longer.
   */
  const visited = (f: GovernorFrame): boolean => {
    const share = vN > 0 ? vLate / vN : 1
    visiting = 0
    const ok = whole && vReads >= 3 ? vSum / vReads <= aim(f.budgetMs) : vN >= 8 && vLate < visitBar()
    sinceVisit = 0
    if (ok) {
      // A lock let go: remembered, so that one taken again soon is held longer before the floor is next asked.
      if (savedPace > 0) { rungWas = visits; sinceRelease = 0 }
      // The floor holds the mode's frame. With a whole cost the steps shed for the asking go back as they were (the
      // model says what each costs). On intervals nothing does: what the visit proved is kept, every step shed, and
      // they are given back one at a time while the frames stay on time (as they were, the floor may be late again).
      const back = whole && shed !== savedShed
      settle()
      if (whole) shed = savedShed
      sinceStep = 0
      late = 0; miss = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = 0
      overMinRun = 0; restoreRun = 0; raiseRun = 0
      return back
    }
    if (trial) {
      trial = false; late = share
      // (Too few frames to say what the floor gives: the frame it had stays, and the floor decides once it has them.)
      if (!decide(f)) paceMs = savedPace
      return true
    }
    given = true; paceMs = savedPace; shed = savedShed; late = floorLate; lastRaise = false; calmRun = 0; hold = c.descendHold
    // (The model goes back with the picture: the readings of the floor's last frames, still to come, are let go by.)
    k = savedK; fixed = savedFixed; overRun = 0; outliers = 0; panic = false; arrived = 3
    setScale(bound(savedScale))
    sinceChange = 0; sinceStep = 0
    visits++
    visitIn = c.visitHolds[Math.min(visits, c.visitHolds.length - 1)]
    refCost = whole ? floorCost() : costAt(floor())
    return true
  }

  /**
   * A visit the world's arrival cuts short (a reset, a shading pipeline's first draw: shedding every step may be one)
   * is called off: its frames would teach nothing, and the floor is no place to wait. The picture goes back as it was
   * and the floor is asked again after the first of `visitHolds`.
   */
  const callOff = (): boolean => {
    // (A first visit called off is made again a step's wait after the arrival, not `visitHolds[0]`: the pipelines its
    // shedding compiled are warm by then, and 10 s of steps shed one at a time is 10 s of late frames.)
    sinceVisit = trial ? Math.max(0, c.visitHolds[0] - c.stepHold) : 0; visitIn = Math.max(visitIn, c.visitHolds[0])
    visiting = 0; trial = false
    paceMs = savedPace; shed = savedShed; k = savedK; fixed = savedFixed
    setScale(bound(savedScale))
    sinceChange = 0; sinceStep = 0
    return true
  }

  /**
   * A frame of a visit: its interval is kept unless the thread held it (the first three are still the last picture's).
   * On intervals the visit ends at the late frame that says it cannot find the mode's frame (once it has the frames
   * `decide` needs): a floor far from the rate is left within a quarter of a second.
   */
  const visit = (f: GovernorFrame): boolean => {
    const held = f.heldMs ?? 0, work = f.workMs ?? held, isLate = f.intervalMs > lateOver(f, f.budgetMs)
    if (!f.calm && visiting <= visitFramesOf() - 3 && !(isLate && held > f.budgetMs * c.heldShare)) {
      vN++
      if (isLate) vLate += work > f.budgetMs * c.jointShare ? 0.5 : 1
      gaps[gapN % gaps.length] = f.intervalMs; helds[gapN % gaps.length] = work; gapN++
    }
    visiting -= whole ? 1 : tk
    const lost = !whole && vN >= 8 && vLate >= visitBar()
    return visiting > 0 && !lost ? false : visited(f)
  }

  /**
   * Given back: whether the floor is to be asked again. After `visitHolds` (longer after each visit that found it still
   * late), or when the cost it can see is under `rearmShare` of what it was when the floor was last asked (with a whole
   * cost, and the model says the floor would fit): never sooner than the first of `visitHolds` after the last visit.
   */
  const due = (f: GovernorFrame): boolean => {
    visitIn -= tk
    sinceVisit += whole ? tk : 0
    const cost = whole ? floorCost() : costAt(floor())
    fitRun = clocked && refCost > 0 && cost < refCost * c.rearmShare && (!whole || cost <= aim(f.budgetMs)) ? fitRun + tk : 0
    return sinceChange >= c.raiseDwell && (visitIn <= 0 || (fitRun >= c.raiseDwell && sinceVisit >= c.visitHolds[0]))
  }

  /**
   * Whole cost only: gives the picture back, fitted to the frame the floor gives, where the model says the floor with
   * every step shed is over the mode's whole frame; given back, asks the floor again when it is due. Returns whether
   * anything changed.
   */
  const reach = (f: GovernorFrame): boolean => {
    if (!c.returnPicture || measureIn > 0) return false
    const refresh = refreshOf(f)
    // (Whole refreshes: a frame of 20 ms on a 60 Hz display is shown every other refresh.)
    const slots = (cost: number) => Math.max(1, Math.ceil(cost / refresh - 0.05)) * refresh
    if (given && due(f)) return startVisit(false)
    // At the floor with every step shed and still over the whole frame (not only its headroom): it cannot be had here.
    const top = fitted(f)
    if (scale <= floor() + 1e-6 && shed >= ALL && costAt(floor()) > top) {
      if (++overMinRun < c.shedDwell) return false
      overMinRun = 0
      const next = Math.min(Math.max(top, slowestOf(f)), slots(costAt(floor())))
      if (next > top + 1e-3) {
        if (!given) firstHold()
        given = true; paceMs = next; fitRun = 0; refCost = costAt(floor())
        return true
      }
    }
    return false
  }

  const driveWhole = (f: GovernorFrame): boolean => {
    lateness(f, f.budgetMs)
    if (visiting > 0) return visit(f)
    let changed = reach(f)
    if (visiting > 0) return changed
    const budget = fitted(f)
    const w = want(budget)
    if (panic) {
      panic = false
      changed = setScale(bound(Math.min(w, scale))) || changed
      // (No fit across a panic drop: the scene has just changed, and a burst that passes would read as pixels saved.)
      fitS = 0
    } else if (w < scale - c.quantum * 0.5 && costAt(scale) > aim(budget) * (1 + c.dropBand)) {
      raiseRun = 0
      if (sinceChange >= c.minChangeFrames) changed = setScale(bound(w)) || changed
    } else if (w > scale + c.deadband && sinceDrop >= c.minChangeFrames) {
      if (++raiseRun >= c.raiseDwell && sinceChange >= c.minChangeFrames) {
        changed = setScale(bound(scale + Math.min(c.maxRaise, (w - scale) * c.raiseShare))) || changed
        raiseRun = 0
      }
    } else raiseRun = 0
    // Quality steps: at the minimum and still over, shed the next; give the last back when its saving fits.
    if (measureIn > 0 && --measureIn === 0) savings[shed - 1] = Math.max(0.25, before - costAt(floor()))
    if (scale <= floor() + 1e-6 && w < floor() - 1e-6) {
      restoreRun = 0
      if (shed < ALL && ++overMinRun >= c.shedDwell && measureIn === 0) {
        before = costAt(floor())
        shed++
        measureIn = c.shedDwell
        overMinRun = 0
        changed = true
      }
    } else {
      overMinRun = 0
      if (shed > 0 && measureIn === 0) {
        const lift = Math.min(ceiling(), floor() + c.restoreMargin)
        if (aim(budget) - costAt(lift) - savings[shed - 1] >= 0) {
          if (++restoreRun >= c.restoreDwell) { shed--; restoreRun = 0; changed = true }
        } else restoreRun = 0
      }
    }
    return changed
  }

  const drivePaced = (f: GovernorFrame): boolean => {
    if (visiting > 0) return visit(f)
    const budget = fitted(f)
    lateness(f, budget)
    if (taught) { gaps[gapN % gaps.length] = f.intervalMs; helds[gapN % gaps.length] = f.workMs ?? f.heldMs ?? 0; gapN++ }
    // A probing raise that held for ten seconds was right: the next drop starts the backoff afresh.
    if (lastRaise && sinceChange > 600) backoffs = 0
    // One that held for a second found room (the load went): the next come as quickly as it came down, until one fails.
    if (lastRaise && !climbing && !heldASecond && sinceChange >= 2 * c.raiseDwell && late <= c.lateShare) { heldASecond = true; climbing = true; hold = 0 }
    if (f.calm) return false
    sinceVisit += tk
    if (given) {
      // Let go when frames come at the mode's rate by themselves; else the floor is asked again when that is due.
      const onBase = f.intervalMs <= lateOver(f, f.budgetMs)
      if (taught || onBase) baseLate += ((onBase ? 0 : 1) - baseLate) * c.lateWeight
      if (baseLate < 0.1) { settle(); late = 0; return false }
      if (due(f)) return startVisit(false)
    }
    // Given back, the picture may have the late frames the floor had, `paceTolerance` more, and what a share that size wanders by when smoothed.
    const limit = given ? Math.min(0.9, floorLate + c.paceTolerance + 2 * Math.sqrt(floorLate * (1 - floorLate) * c.lateWeight / (2 - c.lateWeight))) : c.lateShare
    // A probing raise is on trial for ten seconds, against a stricter share: it was made with the frames on time.
    const probing = lastRaise && sinceChange <= 600
    // (With a clock: over one frame in ten late on the slow average is a rate not held, the mode's or the lock's,
    // though no second of it passes `lateShare`. A phone keeps `lateShare` alone, and so does a picture given back at
    // the mode's own frame: its late frames are the thread's too.)
    const missed = clocked && (!given || paceMs > 0) && miss > c.missShare
    // (A probing raise is judged as strictly under a lock as without one: the lock is there for even frames. Read
    // against the floor's own share alone, the MacBook's picture rose under it until one frame in ten took three refreshes.)
    if ((missed || late > (probing && (!given || paceMs > 0) ? Math.min(limit, c.probeShare) : limit)) && !cpuBound) {
      calmRun = 0
      // Late within ten seconds of a probing raise: the probe failed. It is undone as soon as the frames say so (the
      // holds are between drops, never a wait with a picture that is late), and the next one waits longer.
      if (probing) {
        if (sinceChange < c.minChangeFrames) return false
        lastRaise = false
        late = given ? floorLate : 0; miss *= 0.75
        backoffs++
        climbing = false
        descents = 0
        hold = c.dropHolds[Math.min(backoffs - 1, c.dropHolds.length - 1)]
        if (lastRaiseStep) { shed++; sinceChange = 0; sinceStep = 0; gapN = 0; return true }
        return setScale(bound(scale - 2 * c.quantum))
      }
      // (The slow average over the bound is a second of evidence: it waits a drop's own hold, not the longer one a
      // failed probe earned, which is the wait before the next probe and no time to sit with late frames.)
      if (sinceChange < (missed ? Math.min(hold, c.descendHold) : hold)) return false
      lastRaise = false
      if (scale > floor() + 1e-6) {
        // Down by a tenth at a time, quickly. Two drops running are a load that grew: what earlier probes found was for
        // the load that was, so the way back is quick once it has gone. One drop alone is the level's own wander, and
        // keeps the wait its failed probes earned.
        descents = sinceDrop <= 3 * c.descendHold ? descents + 1 : 1
        if (descents >= 2) { climbing = true; backoffs = 0 }
        const next = bound(scale * 0.9)
        // (The slow average starts from three quarters of what it was: a tenth off the scale is evidence to gather
        // again, a third of a second of it where one frame in five is late. Not at the floor: the visit there is its
        // own evidence.)
        late = given ? floorLate : 0; if (next > floor() + 1e-6) miss *= 0.75
        hold = c.descendHold
        return setScale(next)
      }
      // The floor. With a clock to say when the cost changes, the floor itself is asked whether every step shed buys
      // the frame (one visit, not seven steps a few frames apart), at most once in `visitHolds[0]`; with every step
      // shed already (a visit that found the frame left them so) a visit changes nothing on screen, and is made at once.
      if (c.returnPicture && clocked) {
        // Fitted to a longer frame already: no visit (it would let the lock go to ask what the lock's own late frames
        // have answered). With every step shed the floor gives the next frame, if there is one (`slowestMs`).
        if (paceMs > 0) { if (shed >= ALL) return budget + 1e-3 < slowestOf(f) ? decide(f) : false }
        else if (shed >= ALL || sinceVisit >= c.visitHolds[0]) return startVisit(true)
      }
      // Else the steps go one at a time, slowly: nothing says what a step saves, and each changes the lighting.
      if (shed >= ALL || sinceStep < c.stepHold) return false
      late = 0; miss = 0
      hold = c.descendHold
      shed++; sinceChange = 0; sinceStep = 0; gapN = 0
      return true
    }
    // Probe up only on frames that are on time (not merely not late) with the main thread comfortably inside the frame.
    const calmUnder = given ? floorLate + c.paceTolerance * 0.4 : 0.02
    if (late <= calmUnder && !lateNow && (given || f.intervalMs <= budget * 1.04) && f.workCpuMs < budget * 0.65) {
      // Coming back is as quick as coming down until a probe fails; each failed probe then doubles the wait, up to eight times.
      const dwell = climbing ? Math.min(c.probeDwell, c.raiseDwell) : c.probeDwell * (1 << Math.min(3, Math.max(0, backoffs - 1)))
      calmRun += tk
      if (calmRun < dwell || sinceChange < hold) return false
      if (shed > 0) {
        if (sinceStep < c.stepHold) return false
        calmRun = 0
        shed--; sinceChange = 0; sinceStep = 0; gapN = 0; lastRaise = true; lastRaiseStep = true; heldASecond = false
        return true
      }
      calmRun = 0
      if (scale >= ceiling() - 1e-6) return false
      lastRaise = true; lastRaiseStep = false; heldASecond = false
      return setScale(bound(scale + 2 * c.quantum))
    }
    // (Given back, a late frame is one of those the floor had: it does not start the wait again.)
    if (!given || late > limit) calmRun = 0
    return false
  }

  const guard = (f: GovernorFrame): boolean => {
    lateness(f, f.budgetMs)
    const top = ceiling()
    panic = false
    newAge++
    if (scale > top) return setScale(top)
    if (f.calm) return false
    // The cost to believe: the smoothed model, or the newest reading when it is fresh and dearer. Only a missed lock
    // reads it, so a noisy reading cannot lower the scale while the lock holds.
    const fresh = c.guardJump && newAge <= c.freshFrames && newFixed + newK * scale * scale > costAt(scale)
    const kUse = fresh ? newK : k, fixedUse = fresh ? newFixed : fixed
    const cost = fixedUse + kUse * scale * scale
    // The lock is being missed, and not by the main thread (and, with a clock, the GPU is near the frame).
    const gpuNear = !clocked || cost > f.budgetMs * 0.7
    if (late > c.lateShare && !cpuBound && gpuNear) {
      calmRun = 0
      if (sinceChange < Math.max(hold, c.minChangeFrames) || scale <= floor() + 1e-6) return false
      late = 0
      // The scale the model says fits the aim, if that is more than a creep's step below; else the creep (the model
      // thinks it fits, so the passes the clock does not time are the cost: lower slowly and let the lock say when to stop).
      const fits = kUse > 0 ? Math.sqrt(Math.max(0, aim(f.budgetMs) - fixedUse) / kUse) : scale
      const creep = scale - 2 * c.quantum
      if (c.guardJump && clocked && fits < creep) {
        k = kUse; fixed = fixedUse
        hold = c.minChangeFrames
        return setScale(bound(fits))
      }
      hold = c.dropHolds[0]
      return setScale(bound(creep))
    }
    if (scale < top && late < 0.02) {
      if (++calmRun < c.probeDwell || sinceChange < hold) return false
      const next = bound(scale + 2 * c.quantum)
      if (clocked && costAt(next) > aim(f.budgetMs)) return false
      calmRun = 0
      return setScale(next)
    }
    calmRun = 0
    return false
  }

  /** Steps one frame; returns whether `scale` or `shed` changed. */
  const step = (f: GovernorFrame): boolean => {
    // While the world arrives, readings are of a frame that will not last and late frames are the loading's. (The
    // readings of its last frames come a few frames after it: they are let go by too.)
    if (role === 'off' || f.arriving) { pending = false; arrived = 4; return visiting > 0 && role !== 'off' ? callOff() : false }
    if (arrived > 0) { arrived--; pending = false }
    tk = f.calm ? 1 : clamp(Math.round(f.intervalMs / f.budgetMs), 1, 4)
    // Whole cost: readings that stop (a GPU whose frames the frame clock times every one of) leave a model that
    // says what the last one said for good. It is let go, and intervals steer until a reading comes.
    if (whole && role === 'drive' && !pending && !f.calm && (sinceRead += tk) > c.staleFrames) {
      const was = visiting > 0
      whole = false; clocked = false; k = 0; fixed = 0; overRun = 0; outliers = 0; panic = false; measureIn = 0; fitS = 0; recentN = 0; sinceRead = 0
      if (was) shed = savedShed
      settle()
      late = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = 0
    }
    if (pending) take(fitted(f))
    const paced = role === 'drive' && !whole
    sinceChange += paced ? tk : 1
    sinceDrop += paced ? tk : 1
    sinceStep += tk
    sinceRelease += tk
    if (role === 'guard') return guard(f)
    return whole ? driveWhole(f) : drivePaced(f)
  }

  return {
    get role() { return role },
    get scale() { return scale },
    get shed() { return shed },
    get clocked() { return clocked },
    get whole() { return whole },
    get paceMs() { return paceMs },
    get lockMs() { return lock() },
    get lockChanges() { return lockChanges },
    get visits() { return visitsMade },
    get given() { return given },
    get grow() { return grow },
    get changes() { return changes },
    get costPerScale2() { return k },
    get fixedMs() { return fixed },
    get floor() { return floor() },
    get lateShare() { return late },
    get range() { return r },
    get pinned() { return pinned },
    setRange(next: GovernorRange) {
      const lo = floor(), hi = ceiling()
      r = next
      // A new floor or ceiling (another tier, another upscaler) is another machine to the floor's verdict: it is asked afresh.
      if (Math.abs(floor() - lo) > 1e-6 || Math.abs(ceiling() - hi) > 1e-6) {
        if (visiting > 0) shed = savedShed
        settle()
      }
      if (!pinned) scale = clamp(scale, floor(), ceiling())
    },
    setRole(next: 'drive' | 'guard') {
      if (next === wantRole && role !== 'off') return
      wantRole = next
      if (pinned) return
      role = next
      shed = 0; late = 0; calmRun = 0; raiseRun = 0; overMinRun = 0; restoreRun = 0; measureIn = 0
      settle()
      // Quality rests at its ceiling; Performance starts from where it was (or the ceiling) and finds its level.
      scale = next === 'guard' ? ceiling() : clamp(scale, floor(), ceiling())
      sinceChange = 1e6
    },
    pin(at: number) {
      pinned = true
      role = 'off'
      shed = 0
      scale = at
      settle()
    },
    unpin() {
      if (!pinned) return
      pinned = false
      role = wantRole
      scale = clamp(snap(scale), floor(), ceiling())
      sinceChange = 1e6
    },
    sample(at: number, scaledMs: number, fixedMs: number, frameMs?: number) {
      if (!(Number.isFinite(at) && Number.isFinite(scaledMs) && Number.isFinite(fixedMs))) return
      pWhole = frameMs !== undefined && Number.isFinite(frameMs) && frameMs > 0
      // (The whole frame: the march's span cannot be more of it than all.)
      pending = true; pScale = at; pFrame = pWhole ? (frameMs as number) : 0
      pScaled = pWhole ? Math.min(scaledMs, pFrame) : scaledMs
      pFixed = pWhole ? pFrame - pScaled : Math.max(0, fixedMs)
    },
    frame(f: GovernorFrame): boolean {
      const changed = step(f)
      if (lock() !== lockWas) { lockWas = lock(); lockChanges++ }
      return changed
    },
  }
}

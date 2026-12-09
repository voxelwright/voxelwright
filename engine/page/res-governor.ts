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
//                   with the pixels drawn) and everything else of the frame is taken as fixed; the loop reads again at
//                   each new scale, so a part that also shrinks only makes it settle from below. Readings come two or
//                   three frames late, on two frames in three. Only this drives by a model (`driveWhole`).
//   partial clock   `sample(scale, scaledMs, fixedMs)`: the frame clock alone (main/frame-loop.ts `clock`), where passes
//                   cannot all be timed: a tile-based GPU (Apple's), whose pass times overlap. It read 60% of the frame
//                   on an AMD APU and a quarter of it on an M1 Pro, so it is never taken for the frame's cost: it only
//                   says when the cost has changed (`rearmShare`).
//   interval        the frame's rAF delta (`intervalMs`). With a partial clock or none (Safari, phones) the governor
//                   steers on late intervals (`drivePaced`), and only on those the GPU made: an interval the page's
//                   thread held (`heldMs`, its own work and any long task, over `heldShare` of the frame) teaches
//                   nothing, and neither does any frame while the world is arriving (`arriving`).
//
// Where no picture holds the mode's frame (the floor with every step shed is still over), the picture was given up for
// nothing: the governor then fits the picture to the frame the floor does give (`paceMs`, a whole number of refreshes)
// and stays there until the cost changes. With a whole cost that is read off the model; with a partial clock it is the
// intervals measured at the floor, and the clock's own drop re-arms it by one short visit to the floor. Without any
// clock nothing says when the cost has changed, so there the floor is kept as before. It never asks the pacer for a
// lower rate: that is a separate decision.
//
// What keeps the scale from chasing noise or oscillating (each a field of `GovernorConfig`, so a check can turn it off):
//   smoothing (`history`), a lone outlier held back until confirmed (`outlierRatio`), a panic drop only after
//   `panicConfirm` over-budget readings in a row, `minChangeFrames` between changes, a deadband and a dwell before any
//   raise (`deadband`, `raiseDwell`), raises amortised (`raiseShare`, `maxRaise`), quality steps shed and restored on
//   long dwells with their measured saving. Sources: .agents/skills/performance/references/dynamic-resolution.md.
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
  /** Frames of a visit to the floor (every step shed) that asks whether the mode's frame can be had again. */
  readonly visitFrames: number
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
  /** The world is still arriving (loading, pipelines compiling, the first seconds): nothing is learned and nothing moves. */
  readonly arriving?: boolean
  /** The display's refresh, ms: a frame that does not fit takes a whole number of these. Unset: the budget. */
  readonly refreshMs?: number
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
  let r = range
  let role: GovernorRole = 'drive', wantRole: 'drive' | 'guard' = 'drive', pinned = false
  const ceiling = () => (wantRole === 'guard' ? Math.min(r.max, r.quality) : r.max)
  const floor = () => (wantRole === 'drive' ? Math.min(r.min, r.driveMin ?? r.min) : r.min)
  const snap = (v: number) => Math.round(Math.floor(v / c.quantum + 1e-6) * c.quantum * 1e4) / 1e4
  const bound = (v: number) => clamp(snap(v), floor(), ceiling())
  // A page opens at the Quality scale (capped at the max) and climbs: a phone without a clock would need several backoffs to come down.
  let scale = Math.min(ceiling(), r.quality), shed = 0, clocked = false, whole = false
  // The GPU model: cost = fixed + k * scale^2.
  let k = 0, fixed = 0
  let pending = false, pScale = 0, pScaled = 0, pFixed = 0, pWhole = false
  // The newest reading as a model (k per scale squared, fixed) and its age in frames: the guard trusts it over the history.
  let newK = 0, newFixed = 0, newAge = 1e6
  let overRun = 0, outliers = 0, panic = false
  let sinceChange = 1e6, raiseRun = 0
  let late = 0, calmRun = 0, backoffs = 0, hold = 0, sinceDrop = 1e6, lastRaise = false
  // Steering on intervals: whether it is coming back up after coming down (quick until a probe fails), and whether the last probe gave a step back.
  let climbing = true, lastRaiseStep = false
  let overMinRun = 0, restoreRun = 0, measureIn = 0, before = 0
  const savings = new Float64Array(QUALITY_STEPS.length)
  // The frame the picture is fitted to where the floor cannot hold the mode's (`paceMs`, 0: the mode's own), and how
  // it is let go again: runs of frames that say the floor would fit, the floor's own share of late frames and the
  // partial clock's cost when it was decided, and a visit to the floor (frames left, and the picture to go back to).
  let paceMs = 0, fitRun = 0, floorLate = 0, refCost = 0, baseLate = 1, visiting = 0, savedScale = 0, savedShed = 0, savedPace = 0
  /** The intervals the GPU made since the picture last changed (the last 32). */
  const gaps = new Float32Array(32)
  let gapN = 0
  /** Frames left, after the world has arrived, in which a reading is still of a frame drawn while it was arriving. */
  let arrived = 0

  const aim = (budget: number) => budget * c.aimShare
  const want = (budget: number) => (k > 0 ? Math.sqrt(Math.max(0, aim(budget) - fixed) / k) : scale)
  const costAt = (s: number) => fixed + k * s * s
  /** The frame the picture is fitted to: the mode's, or the longer one the floor gives. */
  const fitted = (f: GovernorFrame) => (paceMs > f.budgetMs ? paceMs : f.budgetMs)
  const refreshOf = (f: GovernorFrame) => (f.refreshMs !== undefined && f.refreshMs > 0 ? f.refreshMs : f.budgetMs)
  const settle = () => { paceMs = 0; fitRun = 0; floorLate = 0; refCost = 0; baseLate = 1; visiting = 0 }

  const setScale = (next: number): boolean => {
    if (Math.abs(next - scale) < 1e-6) return false
    if (next < scale) { sinceDrop = 0; raiseRun = 0 }
    scale = next
    sinceChange = 0
    gapN = 0
    return true
  }

  /** Feeds a pending GPU reading into the model; a panic (over budget `panicConfirm` times) is left in `panic`. */
  const take = (budget: number): void => {
    pending = false
    if (!(pScale > 0) || !(pScaled > 0)) return
    clocked = true
    // A partial clock's model and a whole cost's are not the same quantity: the first reading of the other kind starts afresh.
    if (pWhole !== whole) { whole = pWhole; k = 0; fixed = 0; overRun = 0; outliers = 0; settle() }
    const kS = pScaled / (pScale * pScale)
    newK = kS; newFixed = pFixed; newAge = 0
    const over = pFixed + kS * scale * scale > aim(budget) * c.panicRatio
    overRun = over ? overRun + 1 : 0
    // A reading that says a raise would not fit starts the raise's dwell again (a load that flips is judged by its dear half).
    const up = scale + c.deadband
    if (pFixed + kS * up * up > aim(budget)) raiseRun = 0
    if (k === 0) { k = kS; fixed = pFixed; return }
    if (overRun >= c.panicConfirm) {
      // Over budget twice in a row: believe it now and forget the history (UE's panic drop).
      k = kS; fixed = pFixed; overRun = 0; outliers = 0; panic = true
      return
    }
    // (With a whole cost the march's share is its last reading by the pixels, so a dear frame shows in the rest: the whole reading is what is compared.)
    const dear = whole ? pFixed + kS * pScale * pScale > costAt(pScale) * c.outlierRatio : kS > k * c.outlierRatio
    if (dear && ++outliers < c.outlierConfirm) return
    outliers = 0
    k += (kS - k) * c.history
    fixed += (pFixed - fixed) * c.history
  }

  /** The floor's cost with every step shed, by the model: what is drawn now less the measured savings of the steps not shed. */
  const floorCost = () => {
    let cost = costAt(floor())
    for (let i = shed; i < QUALITY_STEPS.length; i++) cost -= savings[i]
    return Math.max(0, cost)
  }

  /**
   * Whole cost only: fits the picture to the frame the floor gives where it cannot hold the mode's, and lets go when
   * the model says the floor would fit again. Returns whether `paceMs` changed.
   */
  const reach = (f: GovernorFrame): boolean => {
    if (!c.returnPicture || measureIn > 0) return false
    const refresh = refreshOf(f)
    // (Whole refreshes: a frame of 20 ms on a 60 Hz display is shown every other refresh.)
    const slots = (cost: number) => Math.max(1, Math.ceil(cost / refresh - 0.05)) * refresh
    if (paceMs > f.budgetMs) {
      // Let go as soon as the floor would fit the mode's frame with its headroom (as many frames as a step is shed after).
      const cost = floorCost()
      const next = cost <= aim(f.budgetMs) ? 0 : slots(cost)
      if (next < paceMs - 1e-3) { if (++fitRun >= c.shedDwell) { paceMs = next <= f.budgetMs + 1e-3 ? 0 : next; fitRun = 0; return true } } else fitRun = 0
    }
    // At the floor with every step shed and still over the whole frame (not only its headroom): it cannot be had here.
    const top = fitted(f)
    if (scale <= floor() + 1e-6 && shed >= QUALITY_STEPS.length && costAt(floor()) > top) {
      if (++overMinRun < c.shedDwell) return false
      overMinRun = 0
      const next = slots(costAt(floor()))
      if (next > top + 1e-3) { paceMs = next; fitRun = 0; return true }
    }
    return false
  }

  const driveWhole = (f: GovernorFrame): boolean => {
    lateness(f, f.budgetMs)
    let changed = reach(f)
    const budget = fitted(f)
    const w = want(budget)
    if (panic) {
      panic = false
      changed = setScale(bound(Math.min(w, scale))) || changed
    } else if (w < scale - c.quantum * 0.5) {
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
      if (shed < QUALITY_STEPS.length && ++overMinRun >= c.shedDwell && measureIn === 0) {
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

  /**
   * One frame's lateness against the frame `budget`, into `late`. A late interval the thread held is left out: fewer
   * pixels would not have made it sooner.
   */
  const lateness = (f: GovernorFrame, budget: number): { lateNow: boolean; cpuBound: boolean; taught: boolean } => {
    const lateNow = !f.calm && f.intervalMs > budget * c.lateFactor
    const taught = !f.calm && !(lateNow && (f.heldMs ?? 0) > budget * c.heldShare)
    if (taught) late += ((lateNow ? 1 : 0) - late) * c.lateWeight
    return { lateNow, cpuBound: f.workCpuMs > budget * c.cpuBoundShare, taught }
  }

  /** Partial clock: decides at the floor, every step shed and the GPU still late, what frame the floor does give. */
  const decide = (f: GovernorFrame): boolean => {
    const n = Math.min(gapN, gaps.length)
    if (n < 8) return false
    const refresh = refreshOf(f), top = fitted(f)
    let sum = 0
    for (let i = 0; i < n; i++) sum += gaps[i]
    const next = Math.max(Math.round(top / refresh) + 1, Math.round(sum / n / refresh)) * refresh
    // The floor's own share of frames later than that: the picture given back may have this and `paceTolerance` more.
    let over = 0
    for (let i = 0; i < n; i++) if (gaps[i] > next * c.lateFactor) over++
    paceMs = next; floorLate = over / n; refCost = costAt(floor()); baseLate = 1; fitRun = 0
    // Every step back at once: they bought nothing. The scale then climbs while the frames stay the floor's.
    shed = 0; late = floorLate; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = c.descendHold; sinceChange = 0; gapN = 0
    return true
  }

  /** The visit's end: frames on time at the floor keep the mode's frame; late ones go back to the picture and the frame held before. */
  const visited = (f: GovernorFrame): boolean => {
    refCost = costAt(floor())
    if (late > c.lateShare) {
      paceMs = savedPace; shed = savedShed; late = floorLate; lastRaise = false; calmRun = 0; hold = c.descendHold
      setScale(bound(savedScale))
      sinceChange = 0
      return true
    }
    settle()
    backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = 0
    return false
  }

  const drivePaced = (f: GovernorFrame): boolean => {
    const budget = fitted(f)
    const { lateNow, cpuBound, taught } = lateness(f, budget)
    if (taught && gapN < 1e9) gaps[gapN++ % gaps.length] = f.intervalMs
    // A probing raise that held for ten seconds was right: the next drop starts the backoff afresh.
    if (lastRaise && sinceChange > 600) backoffs = 0
    // One that held for a second found room (the load went): the next come as quickly as it came down, until one fails.
    if (lastRaise && !climbing && sinceChange === 2 * c.raiseDwell && late <= c.lateShare) { climbing = true; hold = 0 }
    if (f.calm) return false
    if (visiting > 0) return --visiting === 0 ? visited(f) : false
    if (paceMs > f.budgetMs) {
      // Fitted to the floor's frame. Let go when frames come at the mode's rate by themselves, or (after a visit to
      // the floor that finds them on time) when the partial clock says the cost has dropped.
      const onBase = f.intervalMs <= f.budgetMs * c.lateFactor
      if (taught || onBase) baseLate += ((onBase ? 0 : 1) - baseLate) * c.lateWeight
      if (baseLate < 0.1) { settle(); late = 0; return false }
      if (clocked && refCost > 0 && costAt(floor()) < refCost * c.rearmShare && sinceChange >= c.raiseDwell) {
        if (++fitRun >= c.raiseDwell) {
          fitRun = 0
          savedScale = scale; savedShed = shed; savedPace = paceMs
          paceMs = 0; shed = QUALITY_STEPS.length; late = 0; visiting = c.visitFrames
          setScale(floor())
          sinceChange = 0
          return true
        }
      } else fitRun = 0
    }
    const limit = paceMs > f.budgetMs ? Math.min(0.9, floorLate + c.paceTolerance) : c.lateShare
    if (late > limit && !cpuBound) {
      calmRun = 0
      // A drop within ten seconds of a probing raise: the probe failed. It is undone as soon as the frames say so (the
      // holds are between drops, never a wait with a picture that is late), and the next one waits longer.
      const failed = lastRaise && sinceChange <= 600
      if (sinceChange < (failed ? c.minChangeFrames : hold)) return false
      lastRaise = false
      late = paceMs > f.budgetMs ? floorLate : 0
      if (failed) {
        // The probe is undone (what it raised or gave back), and the next one waits longer.
        backoffs++
        climbing = false
        hold = c.dropHolds[Math.min(backoffs - 1, c.dropHolds.length - 1)]
        if (lastRaiseStep) { shed++; sinceChange = 0; gapN = 0; return true }
        return setScale(bound(scale - 2 * c.quantum))
      }
      // The load grew: down by a tenth at a time, quickly, and quick again on the way back once it has gone (what
      // earlier probes found was for the load that was).
      climbing = true
      backoffs = 0
      hold = c.descendHold
      if (scale > floor() + 1e-6) return setScale(bound(scale * 0.9))
      if (shed < QUALITY_STEPS.length) { shed++; sinceChange = 0; gapN = 0; return true }
      // The floor, every step shed, and the GPU still makes the frames late: with a clock to say when that changes, the picture is given back.
      return c.returnPicture && clocked ? decide(f) : false
    }
    // Probe up only on frames that are on time (not merely not late) with the main thread comfortably inside the frame.
    const calmUnder = paceMs > f.budgetMs ? floorLate + c.paceTolerance * 0.4 : 0.02
    if (late <= calmUnder && !lateNow && (paceMs > f.budgetMs || f.intervalMs <= budget * 1.04) && f.workCpuMs < budget * 0.65) {
      // Coming back is as quick as coming down until a probe fails; each failed probe then doubles the wait, up to eight times.
      const dwell = climbing ? Math.min(c.probeDwell, c.raiseDwell) : c.probeDwell * (1 << Math.min(3, Math.max(0, backoffs - 1)))
      if (++calmRun < dwell || sinceChange < hold) return false
      calmRun = 0
      if (shed > 0) { shed--; sinceChange = 0; gapN = 0; lastRaise = true; lastRaiseStep = true; return true }
      if (scale >= ceiling() - 1e-6) return false
      lastRaise = true; lastRaiseStep = false
      return setScale(bound(scale + 2 * c.quantum))
    }
    calmRun = 0
    return false
  }

  const guard = (f: GovernorFrame): boolean => {
    const { cpuBound } = lateness(f, f.budgetMs)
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

  return {
    get role() { return role },
    get scale() { return scale },
    get shed() { return shed },
    get clocked() { return clocked },
    get whole() { return whole },
    get paceMs() { return paceMs },
    get costPerScale2() { return k },
    get fixedMs() { return fixed },
    get floor() { return floor() },
    get lateShare() { return late },
    get range() { return r },
    get pinned() { return pinned },
    setRange(next: GovernorRange) {
      r = next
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
      // (The whole frame: what is not the march's is taken as fixed, the timed output-size passes among it.)
      pending = true; pScale = at; pScaled = pWhole ? Math.min(scaledMs, frameMs as number) : scaledMs
      pFixed = pWhole ? Math.max(0, (frameMs as number) - pScaled) : Math.max(0, fixedMs)
    },
    frame(f: GovernorFrame): boolean {
      // While the world arrives, readings are of a frame that will not last and late frames are the loading's. (The
      // readings of its last frames come a few frames after it: they are let go by too.)
      if (role === 'off' || f.arriving) { pending = false; arrived = 4; return false }
      if (arrived > 0) { arrived--; pending = false }
      if (pending) take(fitted(f))
      sinceChange++
      sinceDrop++
      if (role === 'guard') return guard(f)
      return whole ? driveWhole(f) : drivePaced(f)
    },
  }
}

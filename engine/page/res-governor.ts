// The dynamic resolution governor (#704): how many pixels the march draws, and which quality steps are shed, so the
// frame rate the player chose holds. Owned by the pacing feature (features/pacing.ts `governor`); main.ts feeds it the
// GPU clock's readings and each frame's interval, and draws at its `scale` with its `shed` quality steps.
//
// Roles, from the frame rate's mode and the Dynamic resolution switch (features/pacing.ts):
//   drive  Performance mode with Dynamic resolution on: the scale follows the GPU's cost between the tier's floor
//          (`driveMin` when TSR upscales, else `min`) and `max`, aiming the measured GPU time at `aimShare` of the frame.
//          At the floor and still over, it sheds quality
//          steps (`QUALITY_STEPS`, in order) and gives them back in reverse once their measured cost fits again.
//   guard  Quality mode (a locked 30): a safety net. The scale rests at the mode's ceiling and is lowered only while
//          the lock is being missed (late intervals) and the CPU is not the cause; it never moves while the lock holds.
//          With a clock it drops straight to the scale the cost model says fits (as Performance's panic drop does),
//          trusting the newest reading over the smoothed history, and without one it steps down 0.05 at a time.
//          It climbs back to the rest slowly, 0.05 after each 240 calm frames, and only when the model says it fits.
//   off    pinned: the Settings' manual resolution, `?scale=`, or a check. `scale` is whatever it was pinned to.
//
// Two things `drive` does when its clock or its rate is wrong (#941):
//   clock gain  The clock times some passes and reads low on some GPUs (an M1 Pro's read 5 ms of a 25 ms frame). When
//               frames keep coming late that the model says fit, and the main thread is not why, the governor learns
//               `clockGain`: what a frame takes by its intervals over what the clock says, and the model is the clock's
//               cost times it from then on. It only rises on late frames; calm stretches ease it 5% at a time, and
//               never more than `easeFloor` under what was learned, so it does not creep back to the edge it found.
//   hold        With the scale at its floor and every step shed (or the main thread over its share) and frames still
//               late for `holdDwellMs`, no setting holds the rate: `holdMs` becomes the shortest whole number of
//               refreshes the frame does fit, pacing locks drawing to it (features/pacing.ts), and every frame is on
//               screen as long as the next. The budget is then the held frame, so the scale and the steps come back
//               where it leaves room. A faster rate is tried again only after `holdUpMs` of clear room for it, and
//               each try that fails doubles that wait.
//
// The cost signal, by name:
//   GPU sample      a reading of the frame clock (main.ts `clock`, timestamp-query): `scaledMs`, the march's own span
//                   (it grows with the pixels drawn), and `fixedMs`, the timed passes drawn at the output size (TAA,
//                   froxel fog, dynamic shadows, clouds). Readings arrive two or three frames late, on about one frame
//                   in three, each tagged with the scale its frame was drawn at. It is not the frame's whole GPU time:
//                   the passes the clock does not time are what `aimShare`'s headroom is for.
//   interval        the frame's rAF delta (`intervalMs`), with `workCpuMs`, the main thread's own work. Where there is no
//                   trustworthy clock (Safari, phones: raw-webgpu) the governor steers on late intervals alone, and
//                   only when the main thread is not the reason they are late.
//
// What keeps the scale from chasing noise or oscillating (each a field of `GovernorConfig`, so a check can turn it off):
//   smoothing (`history`), a lone outlier held back until confirmed (`outlierRatio`), a panic drop only after
//   `panicConfirm` over-budget readings in a row, `minChangeFrames` between changes, a deadband and a dwell before any
//   raise (`deadband`, `raiseDwell`), raises amortised (`raiseShare`, `maxRaise`), quality steps shed and restored on
//   long dwells with their measured saving; the gain learned only after `learnFrames` of contradiction and the rate
//   lowered only after seconds of it. Sources: .agents/skills/performance/references/dynamic-resolution.md.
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
  /** Share of the frame the measured GPU work is aimed at (UE: 10% headroom; ours leaves 15% for untimed passes). */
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
  /** Performance learns how far the clock under-reads from late frames the model says fit (false: the clock is believed, as before #941). */
  readonly learnGain: boolean
  /** Frames the model must be contradicted by late frames before the gain is learned. */
  readonly learnFrames: number
  /** The most the clock may be said to under-read by. */
  readonly maxGain: number
  /** After `probeDwell` calm frames the gain is eased by this factor (1: never), down to `easeFloor` of what was learned. */
  readonly easeGain: number
  readonly easeFloor: number
  /** Weight of one interval in the slow share of late ones (`uneven`), and the share over which frames are felt as uneven. */
  readonly unevenWeight: number
  readonly unevenShare: number
  /** Performance lowers the rate it holds when nothing else is left (false: never, as before #941). */
  readonly holdRate: boolean
  /** Milliseconds exhausted and still late before the rate is lowered (twice this when the main thread is why). */
  readonly holdDwellMs: number
  /** A rate is taken when what a frame is estimated to take is within this share of its interval. */
  readonly holdFit: number
  /** The longest frame a hold locks to, ms (15 a second). */
  readonly holdMaxMs: number
  /** Milliseconds of clear room before a faster rate is tried again; each try that failed doubles it. */
  readonly holdUpMs: number
  /** Clear room: the cost at the floor within this share of the faster rate's aim. */
  readonly holdUpShare: number
  /** While frames are late (`lateShare`, `unevenShare`), a quality step is shed after this share of `shedDwell`. */
  readonly shedHaste: number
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
  maxRaise: 0.05,
  quantum: 0.025,
  shedDwell: 45,
  restoreDwell: 240,
  restoreMargin: 0.1,
  lateFactor: 1.25,
  lateWeight: 0.1,
  lateShare: 0.25,
  cpuBoundShare: 0.72,
  probeDwell: 240,
  dropHolds: [90, 180, 360],
  guardJump: true,
  freshFrames: 12,
  learnGain: true,
  learnFrames: 20,
  maxGain: 8,
  easeGain: 0.95,
  easeFloor: 0.9,
  unevenWeight: 0.02,
  unevenShare: 0.1,
  holdRate: true,
  holdDwellMs: 2500,
  holdFit: 0.92,
  holdMaxMs: 67,
  holdUpMs: 30000,
  holdUpShare: 0.8,
  shedHaste: 0.45,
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
   * The display's refresh period, ms (features/pacing.ts `refreshMs`). Given, a frame is late when it is half a refresh
   * over (a fifth refresh in a lock of four is late), and the governor may lower the rate (`holdMs`). Not given, it never does.
   */
  readonly refreshMs?: number
  /**
   * What the main thread held of this interval, ms: the last frame's own work and how long after its refresh this
   * frame began. A late frame it explains says nothing of the GPU.
   */
  readonly heldMs?: number
  /** The world is still arriving (loading, a reset, pipelines compiling): late frames teach nothing and lower no rate. */
  readonly busy?: boolean
}

export interface Governor {
  readonly role: GovernorRole
  /** The scale to draw this frame at. */
  readonly scale: number
  /** Quality steps shed (0 to `QUALITY_STEPS.length`): step `i` is shed while `shed > i`. */
  readonly shed: number
  /** Whether the GPU clock steers (a sample has been given), else late intervals do. */
  readonly clocked: boolean
  /** The smoothed GPU cost per unit of scale squared, ms, and of the output-size passes, ms (0 before a sample). */
  readonly costPerScale2: number
  readonly fixedMs: number
  /** Active minimum render scale floor (`driveMin` in `drive` role when set, else `range.min`). */
  readonly floor: number
  /** Smoothed share (`0..1`) of recent non-calm frames whose interval exceeded `budgetMs * lateFactor`. */
  readonly lateShare: number
  /** The slow share (`0..1`) of late frames, whoever made them late: over `unevenShare` the frames are felt as uneven. */
  readonly unevenShare: number
  /** The slow share of late frames the main thread did not hold: what the scale, the steps and the hold answer. */
  readonly unevenGpuShare: number
  /** How many times the clock's cost a frame takes, learned from late frames the clock did not explain (1: the clock is believed). */
  readonly clockGain: number
  /**
   * The frame drawing should be locked to, ms, when the mode's own rate cannot be held: a whole number of refreshes
   * (33.3 for 30 a second). 0: the mode's own rate. Pacing applies it, and `budgetMs` is then this frame.
   */
  readonly holdMs: number
  /** Forgets the hold (the tier or the rate changed: the mode's own rate is tried again). */
  resetHold(): void
  readonly range: GovernorRange
  setRange(range: GovernorRange): void
  /** `drive` or `guard` (from the mode); `guard` lowers its resting scale to the mode's ceiling. Ignored while pinned. */
  setRole(role: 'drive' | 'guard'): void
  /** Pins the scale (manual resolution, `?scale=`): the role is `off` until `unpin`. */
  pin(scale: number): void
  unpin(): void
  readonly pinned: boolean
  /** A GPU clock reading of a frame drawn at `scale` (see the header). Used on the next `frame`. */
  sample(scale: number, scaledMs: number, fixedMs: number): void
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
  let scale = Math.min(ceiling(), r.quality), shed = 0, clocked = false
  // The GPU model: cost = fixed + k * scale^2.
  let k = 0, fixed = 0
  let pending = false, pScale = 0, pScaled = 0, pFixed = 0
  // The newest reading as a model (k per scale squared, fixed) and its age in frames: the guard trusts it over the history.
  let newK = 0, newFixed = 0, newAge = 1e6
  let overRun = 0, outliers = 0, panic = false
  let sinceChange = 1e6, raiseRun = 0
  let late = 0, calmRun = 0, backoffs = 0, hold = 0, sinceDrop = 1e6, lastRaise = false
  let overMinRun = 0, restoreRun = 0, measureIn = 0, before = 0
  const savings = new Float64Array(QUALITY_STEPS.length)
  // The clock's gain (see the header): `gain` times the clock's cost is what a frame takes. `gainFloor` is as far as a
  // calm stretch eases it: `easeFloor` of what the late frames last said.
  let gain = 1, gainFloor = 1, easeRun = 0, learnRun = 0
  // The mean interval since the last change (what a frame takes, in whole refreshes), and the slow share of late frames:
  // all of them (`uneven`, what the player sees) and those the main thread did not hold (`unevenGpu`).
  let iv = 0, ivN = 0, uneven = 0, unevenGpu = 0
  // The hold: the frame locked to (0: the mode's own, whose budget is `base`), and its dwells in milliseconds.
  let holdMs = 0, base = 0, stuckMs = 0, roomMs = 0, upFails = 0, sinceUpMs = 1e9

  const aim = (budget: number) => budget * c.aimShare
  /** What the clock says a frame at `s` costs, and what it takes (the clock's cost times the learned gain). */
  const seenAt = (s: number) => fixed + k * s * s
  const costAt = (s: number) => gain * seenAt(s)
  const want = (budget: number) => (k > 0 ? Math.sqrt(Math.max(0, aim(budget) / gain - fixed) / k) : scale)
  /** The slack before a frame is late: `lateFactor`'s, and never more than half a refresh where the refresh is known. */
  const slackOf = (f: GovernorFrame) => {
    const slack = f.budgetMs * (c.lateFactor - 1)
    return f.refreshMs !== undefined && f.refreshMs > 0 ? Math.min(slack, f.refreshMs * 0.5) : slack
  }
  /**
   * What a frame takes by its intervals, and no less than the frame missed. Drawing every refresh, a browser keeps a
   * frame in flight behind the GPU and the mean interval is what a frame takes (the M1 Pro's 22 ms came as 16.7 and
   * 33.3 on a 60 Hz display). Under a lock of two refreshes or more a late frame starts the schedule again, so the
   * intervals are the cost rounded up to whole refreshes: half a refresh under their mean.
   */
  const taken = (f: GovernorFrame) => {
    const r = f.refreshMs !== undefined && f.refreshMs > 0 ? f.refreshMs : f.budgetMs
    return Math.max(iv - (f.budgetMs > r * 1.5 ? r * 0.5 : 0), f.budgetMs)
  }
  /** A change of what is drawn: the intervals and the slow share before it say nothing of what comes after. */
  const changedNow = () => { ivN = 0; uneven = 0; unevenGpu = 0; learnRun = 0 }

  const setScale = (next: number): boolean => {
    if (Math.abs(next - scale) < 1e-6) return false
    if (next < scale) { sinceDrop = 0; raiseRun = 0 }
    scale = next
    sinceChange = 0
    changedNow()
    return true
  }

  /** Feeds a pending GPU reading into the model; returns whether it was a panic (over budget `panicConfirm` times). */
  const take = (budget: number): void => {
    pending = false
    if (!(pScale > 0) || !(pScaled > 0)) return
    clocked = true
    const kS = pScaled / (pScale * pScale)
    newK = kS; newFixed = pFixed; newAge = 0
    const over = gain * (pFixed + kS * scale * scale) > aim(budget) * c.panicRatio
    overRun = over ? overRun + 1 : 0
    // A reading that says a raise would not fit starts the raise's dwell again (a load that flips is judged by its dear half).
    const up = scale + c.deadband
    if (gain * (pFixed + kS * up * up) > aim(budget)) raiseRun = 0
    if (k === 0) { k = kS; fixed = pFixed; return }
    if (overRun >= c.panicConfirm) {
      // Over budget twice in a row: believe it now and forget the history (UE's panic drop).
      k = kS; fixed = pFixed; overRun = 0; outliers = 0; panic = true
      return
    }
    if (kS > k * c.outlierRatio && ++outliers < c.outlierConfirm) return
    outliers = 0
    k += (kS - k) * c.history
    fixed += (pFixed - fixed) * c.history
  }

  /**
   * Learns the clock's gain. The model says the frame fits its aim and frames keep coming late, not by the main thread:
   * the clock is not the frame's GPU time. After `learnFrames` of that, the gain is what the intervals say a frame takes
   * over what the clock says, and it only rises here (a gain that followed every late frame down again would chase noise).
   */
  const learn = (f: GovernorFrame, cpuBound: boolean): void => {
    if (!c.learnGain || f.calm || f.busy || !(k > 0)) { learnRun = 0; return }
    if (cpuBound || sinceChange < c.minChangeFrames || costAt(scale) > aim(f.budgetMs)) { learnRun = 0; return }
    if (late > c.lateShare || unevenGpu > c.unevenShare) learnRun++
    else learnRun = Math.max(0, learnRun - 1)
    if (learnRun < c.learnFrames) return
    learnRun = 0
    const next = Math.min(c.maxGain, taken(f) / seenAt(scale))
    if (!(next > gain)) return
    setGain(next)
  }
  const setGain = (next: number) => {
    gain = Math.max(1, Math.min(c.maxGain, next))
    gainFloor = Math.max(1, gain * c.easeFloor)
    easeRun = 0; raiseRun = 0
  }

  /** Eases the gain after a long calm stretch, where it holds something back: the intervals it was learned from are whole refreshes, so it may be a little high. */
  const ease = (f: GovernorFrame, cpuBound: boolean): void => {
    if (c.easeGain >= 1 || gain <= Math.max(1, gainFloor) + 1e-6 || f.calm || f.busy) return
    const holding = scale < ceiling() - 1e-6 || shed > 0 || holdMs > 0
    if (!holding || cpuBound || late >= 0.02 || unevenGpu >= 0.02 || f.intervalMs > f.budgetMs + slackOf(f)) { easeRun = 0; return }
    if (++easeRun < c.probeDwell) return
    easeRun = 0
    gain = Math.max(1, gainFloor, gain * c.easeGain)
  }

  /**
   * The hold (see the header). `exhausted`: the scale is at its floor with every step shed. Returns whether `holdMs` changed.
   */
  const pace = (f: GovernorFrame, cpuBound: boolean, exhausted: boolean): boolean => {
    const r = f.refreshMs
    if (!c.holdRate || r === undefined || !(r > 0) || f.calm || f.busy) return false
    if (holdMs === 0) base = f.budgetMs
    const dt = Math.min(f.intervalMs, 100)
    sinceUpMs += dt
    // Late frames the GPU made (the scale and the steps answer those, and at the floor only a longer frame does), and
    // late frames at all (a main thread over its share makes them, and fewer pixels would not help).
    const gpuLate = unevenGpu > c.unevenShare || late > c.lateShare
    const missing = gpuLate || uneven > c.unevenShare
    // The dwell runs from the floor, while the steps are still going: late frames there are already seconds of them.
    if ((gpuLate && scale <= floor() + 1e-6) || (missing && cpuBound)) {
      roomMs = 0
      stuckMs += dt
      const gpuStuck = gpuLate && exhausted
      if (!(gpuStuck || cpuBound) || stuckMs < c.holdDwellMs * (gpuStuck ? 1 : 2)) return false
      stuckMs = 0
      // The shortest whole number of refreshes the frame fits, at least one more than now.
      const est = taken(f)
      let n = Math.round(f.budgetMs / r) + 1
      while (n * r * c.holdFit < est && (n + 1) * r <= c.holdMaxMs) n++
      if (n * r > c.holdMaxMs) return false
      // Back down soon after coming up: that try failed, and the next waits twice as long.
      if (sinceUpMs < c.holdUpMs * 2) upFails++
      holdMs = n * r
      // What a frame takes here is known now, at this scale: the model is set by it (up or down), so what the longer
      // frame gives back is measured from here and not from the scale the gain was first learned at.
      if (gpuStuck && clocked && k > 0 && c.learnGain) setGain(est / seenAt(scale))
      late = 0
      changedNow()
      return true
    }
    if (!missing) stuckMs = Math.max(0, stuckMs - dt)
    // (Late frames that are only the thread's hitches run no dwell: no rate would have made them even.)
    else if (!gpuLate && !cpuBound) stuckMs = Math.max(0, stuckMs - dt)
    if (holdMs === 0) return false
    // Room for the next faster rate: on time, the main thread at half of it, and the cost at the floor well inside its
    // aim (without a clock: everything already given back).
    const faster = Math.max(base, (Math.round(holdMs / r) - 1) * r)
    const fits = clocked ? costAt(floor()) <= aim(faster) * c.holdUpShare : scale >= ceiling() - 1e-6 && shed === 0
    const roomy = !missing && late < 0.02 && fits && f.workCpuMs <= faster * c.cpuBoundShare * 0.7
    roomMs = roomy ? roomMs + dt : 0
    if (roomMs < c.holdUpMs * (1 << Math.min(5, upFails))) return false
    roomMs = 0
    sinceUpMs = 0
    holdMs = faster <= base + 0.5 ? 0 : faster
    late = 0
    changedNow()
    return true
  }
  const exhaustedNow = () => scale <= floor() + 1e-6 && shed >= QUALITY_STEPS.length

  const driveClocked = (f: GovernorFrame): boolean => {
    const { cpuBound } = lateness(f)
    learn(f, cpuBound)
    ease(f, cpuBound)
    const w = want(f.budgetMs)
    let changed = false
    if (panic) {
      panic = false
      changed = setScale(bound(Math.min(w, scale)))
    } else if (w < scale - c.quantum * 0.5) {
      raiseRun = 0
      if (sinceChange >= c.minChangeFrames) changed = setScale(bound(w))
    } else if (w > scale + c.deadband && sinceDrop >= c.minChangeFrames) {
      if (++raiseRun >= c.raiseDwell && sinceChange >= c.minChangeFrames) {
        changed = setScale(bound(scale + Math.min(c.maxRaise, (w - scale) * c.raiseShare)))
        raiseRun = 0
      }
    } else raiseRun = 0
    // Quality steps: at the minimum and still over, shed the next; give the last back when its saving fits.
    if (measureIn > 0 && --measureIn === 0) savings[shed - 1] = Math.max(0.25, before - costAt(floor()))
    if (scale <= floor() + 1e-6 && w < floor() - 1e-6) {
      restoreRun = 0
      // Frames late as well as the model over: the steps go sooner (seven at the full dwell is ten seconds of late frames at 30 a second).
      const dwell = late > c.lateShare || unevenGpu > c.unevenShare ? Math.max(1, Math.round(c.shedDwell * c.shedHaste)) : c.shedDwell
      if (++overMinRun >= dwell && shed < QUALITY_STEPS.length && measureIn === 0) {
        before = costAt(floor())
        shed++
        measureIn = dwell
        overMinRun = 0
        // (A step is a small change at the same scale: the slow share of late frames carries over it, or seven steps would each start it again.)
        ivN = 0; learnRun = 0
        changed = true
      }
    } else {
      overMinRun = 0
      if (shed > 0 && measureIn === 0) {
        const lift = Math.min(ceiling(), floor() + c.restoreMargin)
        if (aim(f.budgetMs) - costAt(lift) - savings[shed - 1] >= 0) {
          if (++restoreRun >= c.restoreDwell) { shed--; restoreRun = 0; changedNow(); changed = true }
        } else restoreRun = 0
      }
    }
    return pace(f, cpuBound, exhaustedNow()) || changed
  }

  const lateness = (f: GovernorFrame): { lateNow: boolean; cpuBound: boolean } => {
    const lateNow = !f.calm && f.intervalMs > f.budgetMs + slackOf(f)
    if (!f.calm) {
      uneven += ((lateNow ? 1 : 0) - uneven) * c.unevenWeight
      // A late frame the main thread held says nothing of the GPU: it is in the slow share of all late frames (the
      // player saw it) and nowhere else. Held: the thread had most of the frame, or a hitch a quarter of a frame over
      // its usual work (under a lock the thread's work and the GPU's come one after the other, so a hitch makes a
      // frame late that the GPU alone would not have).
      const held = f.heldMs ?? 0
      if (!(lateNow && (held > f.budgetMs * c.cpuBoundShare || held > f.workCpuMs + f.budgetMs * 0.25))) {
        late += ((lateNow ? 1 : 0) - late) * c.lateWeight
        unevenGpu += ((lateNow ? 1 : 0) - unevenGpu) * c.unevenWeight
        ivN++
        // (A stall is not what a frame takes: held to 100 ms, or three frames where that is longer.)
        iv += (Math.min(f.intervalMs, Math.max(100, f.budgetMs * 3)) - iv) * Math.max(c.lateWeight, 1 / ivN)
      }
    }
    return { lateNow, cpuBound: f.workCpuMs > f.budgetMs * c.cpuBoundShare }
  }

  const driveUnclocked = (f: GovernorFrame): boolean => {
    const { cpuBound } = lateness(f)
    const changed = stepUnclocked(f, cpuBound)
    return pace(f, cpuBound, exhaustedNow()) || changed
  }
  const stepUnclocked = (f: GovernorFrame, cpuBound: boolean): boolean => {
    // A probing raise that held for ten seconds was right: the next drop starts the backoff afresh.
    if (lastRaise && sinceChange > 600) backoffs = 0
    if (f.calm) return false
    if (late > c.lateShare && !cpuBound) {
      calmRun = 0
      if (sinceChange < hold) return false
      if (scale > floor() + 1e-6) {
        hold = c.dropHolds[Math.min(backoffs, c.dropHolds.length - 1)]
        backoffs++
        late = 0
        lastRaise = false
        return setScale(bound(scale * 0.9))
      }
      if (shed < QUALITY_STEPS.length) { shed++; hold = c.dropHolds[0]; sinceChange = 0; late = 0; return true }
      return false
    }
    // Probe up only on frames that are on time (not merely not late) with the main thread comfortably inside the frame.
    if (late < 0.02 && f.intervalMs <= f.budgetMs * 1.04 && f.workCpuMs < f.budgetMs * 0.65) {
      // Each failed probe (a raise that was dropped again) doubles the wait before the next, up to eight times.
      if (++calmRun < c.probeDwell * (1 << Math.min(3, backoffs)) || sinceChange < hold) return false
      calmRun = 0
      lastRaise = true
      if (shed > 0) { shed--; sinceChange = 0; return true }
      return setScale(bound(scale + 2 * c.quantum))
    }
    calmRun = 0
    return false
  }

  const guard = (f: GovernorFrame): boolean => {
    const { cpuBound } = lateness(f)
    const top = ceiling()
    panic = false
    newAge++
    if (scale > top) return setScale(top)
    if (f.calm) return false
    // The cost to believe: the smoothed model, or the newest reading when it is fresh and dearer. Only a missed lock
    // reads it, so a noisy reading cannot lower the scale while the lock holds.
    const fresh = c.guardJump && newAge <= c.freshFrames && newFixed + newK * scale * scale > seenAt(scale)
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
      if (clocked && seenAt(next) > aim(f.budgetMs)) return false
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
    get costPerScale2() { return k },
    get fixedMs() { return fixed },
    get floor() { return floor() },
    get lateShare() { return late },
    get unevenShare() { return uneven },
    get unevenGpuShare() { return unevenGpu },
    get clockGain() { return gain },
    get holdMs() { return holdMs },
    resetHold() { holdMs = 0; stuckMs = 0; roomMs = 0; upFails = 0; sinceUpMs = 1e9; late = 0; changedNow() },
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
      holdMs = 0; stuckMs = 0; roomMs = 0; changedNow()
      // Quality rests at its ceiling; Performance starts from where it was (or the ceiling) and finds its level.
      scale = next === 'guard' ? ceiling() : clamp(scale, floor(), ceiling())
      sinceChange = 1e6
    },
    pin(at: number) {
      pinned = true
      role = 'off'
      shed = 0
      holdMs = 0; stuckMs = 0; roomMs = 0
      scale = at
    },
    unpin() {
      if (!pinned) return
      pinned = false
      role = wantRole
      scale = clamp(snap(scale), floor(), ceiling())
      sinceChange = 1e6
    },
    sample(at: number, scaledMs: number, fixedMs: number) {
      if (!(Number.isFinite(at) && Number.isFinite(scaledMs) && Number.isFinite(fixedMs))) return
      pending = true; pScale = at; pScaled = scaledMs; pFixed = Math.max(0, fixedMs)
    },
    frame(f: GovernorFrame): boolean {
      if (role === 'off') { pending = false; return false }
      if (pending) take(f.budgetMs)
      sinceChange++
      sinceDrop++
      if (role === 'guard') return guard(f)
      return clocked ? driveClocked(f) : driveUnclocked(f)
    },
  }
}

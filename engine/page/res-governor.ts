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
//                   steers on late intervals (`drivePaced`), and only on those the GPU made: an interval is the
//                   thread's, and teaches nothing, where the thread's own work in the frame before it overran the
//                   frame (`workMs` over `heldShare` of it) or a long task began the frame that late (`heldMs` less
//                   `workMs`); and no frame teaches anything while the world is arriving (`arriving`). A share of
//                   the frame the thread uses in ordinary play is no such test: an M1 Pro's works 7 ms of every 16.7,
//                   late frame or not. Its dwells are counted in frames of the mode's rate (an interval of two of
//                   them counts two), so they take as long at 30 a second as at 60; its holds are milliseconds.
//
// Where the floor does not hold the mode's frame, the picture was given up for nothing and the frames come at two
// rates mixed (judder on a display that cannot vary its refresh). The governor then gives the picture back (`given`),
// fits it to the frame the floor does give (`paceMs`, the next whole number of refreshes, never longer than Quality's
// lock, `slowestMs`) and asks the pacer to draw at that frame, evenly (`lockMs`, #941: features/pacing.ts holds the
// pacer to it). The lead's ruling of 2026-12-08: the lock is taken where it helps, whoever looks to blame, and not
// where it does not. In shares of frames late against the mode's own frame:
//   under 10%       never locked: nine frames in ten on the beat is the play gate's bound for even frames, and an
//                   even 30 is the worse picture. The slow average (`missWeight`: about a second) over `missShare`
//                   brings the scale down, as a fast rise does (`lateShare`); at the floor no step is shed for it
//                   (with a clock: nothing says what a step saves, and a step shed for nothing stays shed).
//   over 15%        at the floor (`takeShare` on the slow average), the floor itself is asked, by a first visit of
//                   two parts, frames drawn as they come and each counted against the mode's frame. First the floor
//                   as it is (`asking`: nothing changes on screen; the average that asked is a noisy second, and
//                   under 15% late here the visit is over with nothing touched). Then with every step shed at once:
//                   over 15% late, the lock is taken; under, the steps bought that and stay shed, given back one at a
//                   time while the frames stay on time. Each part has its answer as soon as its late frames are three
//                   over 15% of those counted (every frame late: eight frames; one in three: seventeen), or at its
//                   end (`visitPacedFrames`).
//   5% or under     lets a lock go (`releaseShare`), by a later visit over its whole length (`releaseFrames`). So a
//                   floor between 5 and 15% keeps what it has, lock or none, and nothing flaps: simulated, a floor
//                   at 10% takes a lock on one first visit in 250 and lets one go on one later visit in 35.
// With a whole cost the same first visit reads the passes at the floor with every step shed (`visitFrames`), a
// `raiseDwell` after the model says the floor is over the whole frame: over it, and the frames late, the lock is taken
// (within a second and a half; shed one every `shedDwell` first, it was nine); under it, the steps are shed one at a
// time, each with its saving measured. Readings that stop or come back change no lock.
// Under a lock the picture keeps headroom (`lockLate`): a frame late at 30 is three refreshes long. Above the floor
// the second late frame within the slow average's reach (96 frames) brings the picture down, and a raise on trial is
// undone at its first. The quick way up from the floor stops where the clock leaves no room: the clock reads a part
// of the frame, but its growth with the scale, against what it read at the floor and the frame the floor drew there
// (the usual gap of the visit that took the lock), says where the lock's frame would be full. Past that, and past any
// probe that failed, the picture rises one probe a `probeDwell` and more. A visit that keeps the lock brings the
// picture back a tenth lower (the steps put back are a second of dearer frames).
// The lock is let go by a visit alone. The floor is asked again after 10 s, then 20, 80 and every 160 (`visitHolds`,
// milliseconds: rare once the lock has been confirmed twice), and when the cost the clock sees drops a fifth, never
// sooner than 10 s after the last: so a lock is kept 10 s at least, on any display. A partial clock's visit lets the
// lock go while it lasts (only frames drawn as they come say whether the mode's rate can be had), so it ends at the
// late frame that settles it (`visitEarly`: three frames where every one is late, thirteen at one in four); a whole
// cost's keeps it (the passes read at the floor say it at any rate). A lock taken again sooner after a release than
// the next hold starts from that hold. On another display (the window moved) the lock is fitted to the new refresh at
// the next frame; another frame for the mode (a new rate) asks the floor afresh.
// Without any clock (phones) the floor is kept as before, steps shed one every `stepHold`, and no lock is taken.
// Pinned (Dynamic resolution off, `?scale=`) the governor is off and holds nothing: frames come as the GPU gives them.
//
// What keeps the scale from chasing noise or oscillating (each a field of `GovernorConfig`, so a check can turn it off):
//   smoothing (`history`), a lone outlier held back until confirmed (`outlierRatio`), a panic drop only after
//   `panicConfirm` over-budget readings in a row, `minChangeFrames` between changes, a band over the aim before any
//   drop (`dropBand`), a deadband and a dwell before any raise (`deadband`, `raiseDwell`), raises amortised
//   (`raiseShare`, `maxRaise`), the fitted split (`fitWeight`), quality steps shed and restored on long dwells with
//   their measured saving; on intervals, a single drop keeps the wait its failed probes earned (`dropHolds`); a lock
//   taken over 15% late and let go only at 5%, by visits whose holds grow. Sources: .agents/skills/performance/references/dynamic-resolution.md.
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
  /** The voxel GI off: the frame is lit as Graphics quality Medium lights it. */
  'giOff',
  /** Skip the GTAO compute passes and bind the 1.0 fallback view without switching shade pipelines (#2114). */
  'gtaoOff',
  /** Skip the output-size RCAS filter. Native demodulation still remodulates when necessary. */
  'rcasOff',
  /** Widen the march ray cone to the lean preset's LOD without a shader change. */
  'coarseDetail',
] as const
export type QualityStep = (typeof QUALITY_STEPS)[number]
/** The first step whose loss is plainly seen (the lights' and the bounced light's own): where a fast frame has a lower floor, the resolution goes to it before these do. */
const FIRST_SEEN = QUALITY_STEPS.indexOf('restirOff')

export type PinReason = 'manual-scale' | 'saved-scale' | 'query-scale' | 'dynamic-off' | 'podium' | 'external'

export interface GovernorRange {
  /** The lowest scale the governor drives to (per axis; crisp floor: >= 0.80 desktop, >= 0.90 phone, #1598). */
  readonly min: number
  /**
   * Performance's (`drive`) floor when it is below `min` (#704). Unset: `min`.
   */
  readonly driveMin?: number
  /**
   * The floor (`drive`) while the player asks for a frame of `FAST_FRAME_MS` or shorter (72 fps and up, `asked`, #2590):
   * what such a rate costs in pixels. Never above the ordinary floor. Unset: the ordinary floor holds at every rate.
   */
  readonly fastMin?: number
  /**
   * Emergency lower scale bound unlocked only in `drive` role after every active quality step is shed and GPU time
   * remains severely over budget (`emergencyRatio` / `emergencyFloorMs` for `emergencyDwellMs`) (#1704). Unset: crisp floor is hard.
   */
  readonly emergencyMin?: number
  /** The highest: the tier's `maxRenderScale` (or active upscaler preset ceiling, #1598), what the targets are allocated for. */
  readonly max: number
  /** Where Quality mode rests (capped at `max`). */
  readonly quality: number
  /** Optional bitmask of `QUALITY_STEPS` that are actually enabled on the current tier/features (default: all steps active, #1598). */
  readonly stepMask?: number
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
  /**
   * A late interval was the thread's, and teaches nothing, where the thread's own work in the frame before it
   * (`workMs`) was over this share of the frame, or the frame began that long after its refresh (`heldMs` less
   * `workMs`: a long task). Infinity: every late frame counts as the GPU's.
   */
  readonly heldShare: number
  /** Steering on intervals: frames between two drops while it is coming down (the `dropHolds` are for a probe that failed). */
  readonly descendHold: number
  /** Whether the picture is given back where the floor cannot hold the mode's frame (`paceMs`). */
  readonly returnPicture: boolean
  /** Fitted to the floor's frame with a partial clock: the clock's cost at the floor under this share of what it was says the cost changed. */
  readonly rearmShare: number
  /** Whole cost: frames of a visit to the floor (every step shed), judged by the passes read there. */
  readonly visitFrames: number
  /** On intervals: frames (of the mode's rate) of a first visit, which takes the lock where `takeShare` of them are late. */
  readonly visitPacedFrames: number
  /** On intervals: frames of a later visit, which lets a lock go only where no more than `releaseShare` of them are late. */
  readonly releaseFrames: number
  readonly releaseShare: number
  /** With a clock: a share of frames late over this, on an average of weight `missWeight` a frame, says the rate is not held (the play gate's bound for even frames) and brings the scale down. Infinity: only `lateShare` does. */
  readonly missShare: number
  readonly missWeight: number
  /** The same average over this at the floor asks the floor whether the lock is to be taken, and a first visit takes it where this share of its frames are late. Between `releaseShare` and this nothing changes hands. Infinity: no lock is taken on intervals. */
  readonly takeShare: number
  /** On intervals: whether a visit ends as soon as its late frames have answered it (false: every visit runs its whole length). */
  readonly visitEarly: boolean
  /** Milliseconds before the floor is asked again, by how many visits in a row changed nothing (the last one repeats). */
  readonly visitHolds: readonly number[]
  /** Milliseconds after which the floor may be asked again before its hold is up, where the average is over twice `takeShare` (or a first visit was called off). */
  readonly retryMs: number
  /**
   * Under a lock, above the floor, the picture keeps headroom. The same average of frames late against the lock over
   * this brings it down (the second late frame within 96 frames of the first, by `missWeight`); a raise on trial is
   * undone at one; the quick way up stops where the clock's own cost, against what it read at the floor, says the
   * floor's frame would fill the lock's aim (past that, and past any failed probe, one probe a `probeDwell` and more);
   * and a visit that keeps the lock brings the picture back a tenth lower. Infinity: none of it, and the picture
   * climbs until `lateShare` are late.
   */
  readonly lockLate: number
  /** Steering on intervals: frames between two quality steps, shed or given back (they change the lighting, and without a clock nothing says what one saves). */
  readonly stepHold: number
  /** Steering on intervals: a probing raise is undone when the share of late frames passes this in the ten seconds after it (a raise is kept only where the frames stay on time; `lateShare` is for a load that grew). */
  readonly probeShare: number
  /**
   * Steering on intervals: milliseconds with no drop, no step shed and no late frame the GPU made before the scale goes
   * up (#1658). A raise on trial is undone by one late frame, so it is not started while they still come: an iPhone went
   * 0.9, 0.95, 0.9 in under half a second. A step shed is judged by `lateShare` and comes back as before. Not under a
   * lock, whose climb has its own stricter rule (`lockLate`), nor with `shedFirst` off. 0: the calm dwell alone.
   */
  readonly raiseCalmMs: number
  /**
   * The wait above ends all the same after this long with no drop and no step shed: a probe is tried among the late
   * frames. Without it a stray late frame every few seconds, one a step given back can bring, held the scale down for good.
   * The probe's own backoff (`probeDwell`, doubled by each failure) still keeps a second one out while they come.
   */
  readonly raiseAnywayMs: number
  /** Whole cost: the smoothed cost must be over the aim by this share before the scale drops (a raise has `deadband`). */
  readonly dropBand: number
  /** Whole cost: frames without a reading after which the model is let go and intervals steer, until one comes. */
  readonly staleFrames: number
  /** Whole cost: readings after a change of scale that, with the ones before it, give what shrinks with the pixels; the weight of one such pair; the least change of scale squared worth fitting. */
  readonly fitReadings: number
  readonly fitWeight: number
  readonly fitSpan: number
  /** Crisp Resolution First (#1598): shed active optional render passes (`QUALITY_STEPS`) BEFORE lowering render scale, and restore scale to ceiling BEFORE restoring shed passes. */
  readonly shedFirst: boolean
  /** Steering on intervals with `shedFirst`: mode-frames between shedding consecutive optional passes under sustained GPU load (restoring still waits `stepHold`). */
  readonly shedStepHold: number
  /** Emergency over-budget escape (#1704): GPU time must exceed `max(budget * emergencyRatio, emergencyFloorMs)` while all active quality steps are shed at the crisp floor... */
  readonly emergencyRatio: number
  /** ...and be slower than this playable frame-time ceiling (ms; default `1000 / 24`, so both 60 fps and 30 fps locks escape below 24 fps while 30 fps holds crisp)... */
  readonly emergencyFloorMs: number
  /** ...for this many milliseconds of raw over-threshold frames before unlocking `range.emergencyMin` (#1704). */
  readonly emergencyDwellMs: number
  /** Initial calm dwell (ms) in unclocked emergency mode before probing back to `crispFloor` (backs off exponentially up to 8x if emergency immediately re-trips, #1704). */
  readonly emergencyProbeMs: number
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
  rearmShare: 0.8,
  visitFrames: 30,
  visitPacedFrames: 240,
  releaseFrames: 120,
  releaseShare: 0.05,
  missShare: 0.1,
  missWeight: 1 / 60,
  takeShare: 0.15,
  visitEarly: true,
  visitHolds: [10_000, 20_000, 80_000, 160_000],
  retryMs: 3000,
  lockLate: 0.02,
  stepHold: 150,
  probeShare: 0.1,
  raiseCalmMs: 5000,
  raiseAnywayMs: 30_000,
  dropBand: 0.05,
  staleFrames: 90,
  fitReadings: 3,
  fitWeight: 0.3,
  fitSpan: 0.05,
  shedFirst: true,
  shedStepHold: 45,
  emergencyRatio: 1.25,
  emergencyFloorMs: 1000 / 24,
  emergencyDwellMs: 1500,
  emergencyProbeMs: 10_000,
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
   * frame began. Unset: none.
   */
  readonly heldMs?: number
  /**
   * The thread's own work in the frame before this one, ms, as it was (not smoothed). A late interval is the thread's
   * where this alone, or the rest of `heldMs` alone (the wait before the frame began: a long task), is over
   * `heldShare` of the frame. (Not the two added up, and not a share of the frame the thread uses in ordinary play:
   * an M1 Pro's thread works 7 ms of every 16.7, late frame or not, and its frames begin up to a refresh late when
   * it is the GPU that is behind. Read as the thread's hand, either gave its late frames to the thread and withheld
   * the lock.) Unset: `heldMs`.
   */
  readonly workMs?: number
  /** The world is still arriving (loading, pipelines compiling, the first seconds): nothing is learned and nothing moves. */
  readonly arriving?: boolean
  /** The display's refresh, ms: a frame that does not fit takes a whole number of these. Unset: the budget. */
  readonly refreshMs?: number
  /** The longest frame the picture may be fitted to and the pacer asked to hold, ms (Quality's lock on this display). Unset: no bound. */
  readonly slowestMs?: number
  /** The rate is one the player asked for (a frame limit), not the mode's own lock: only that gets `GovernorRange.fastMin`. */
  readonly asked?: boolean
}

export interface Governor {
  readonly role: GovernorRole
  /** Serial of the last decision, including decisions that left the picture unchanged. */
  readonly turn: number
  /** A draw skipped steering. Do not compare step costs across this boundary. */
  resetCostOrigin(): void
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
  /** Pinned scale while off, otherwise the crisp minimum. Kept as `floor` so the auto-settler stays active during emergency escape (#1704). */
  readonly floor: number
  /** Effective minimum render scale floor currently enforced by the governor (`emergencyMin` while emergency escape is active, else `crispFloor`). */
  readonly activeFloor: number
  /** Normal crisp minimum render scale floor (`driveMin` in `drive` role when set, else `range.min`). */
  readonly crispFloor: number
  /** True while the governor has unlocked `range.emergencyMin` under sustained severe GPU overload (#1704). */
  readonly emergency: boolean
  /** Smoothed share (`0..1`) of recent frames late against the frame the picture is fitted to, those the thread made left out: the quick average, and the slow one (`missWeight`) the lock is taken by. */
  readonly lateShare: number
  readonly slowLateShare: number
  readonly range: GovernorRange
  /**
   * A new range. A new floor or ceiling asks the floor's verdict afresh (the lock and the picture given back are let
   * go); so does `fresh` where the range is the same: another quality tier is another frame to fit (#941: High, Med
   * and Min share one range, and a lock kept from Ultra would lower them too, one after another).
   */
  setRange(range: GovernorRange, fresh?: boolean): void
  /** `drive` or `guard` (from the mode); `guard` lowers its resting scale to the mode's ceiling. Pass `startAtFloor = true` on an exhausted fallback lock so `drive` starts cleanly at its floor (#941). Ignored while pinned. */
  setRole(role: 'drive' | 'guard', startAtFloor?: boolean): void
  /** Pins the scale (manual resolution, `?scale=`): the role is `off` until `unpin`. */
  pin(scale: number, reason?: PinReason): void
  readonly pinnedReason: PinReason | null
  unpin(): void
  readonly pinned: boolean
  /** A GPU clock reading for the next frame. For whole costs, sampleAge counts decisions from the draw to that frame (0 if unknown). */
  sample(scale: number, scaledMs: number, fixedMs: number, frameMs?: number, sampleAge?: number): void
  /** Steps one frame; returns whether `scale` or `shed` changed. */
  frame(f: GovernorFrame): boolean
}

/**
 * What a governor was fed, frame by frame (the last `frames`), and what it answered: kept so a check can replay a real
 * machine's play through `createGovernor` in Node (engine/test/res-governor.mjs `replay`; the play gate keeps it beside
 * its `--json`). A row is `GOVERNOR_FEED_FIELDS`: the frame's inputs (`Governor.frame`), the clock reading given since
 * the frame before (`Governor.sample`; `sampleScale` 0 where none came, `sampleFrameMs` 0 where it was the frame clock's
 * alone), then the scale, steps shed and lock the governor left. One Float64Array, written in place. (Where more
 * than one reading comes between two frames, as a whole cost's can, the last is kept: a replay there is close, not exact.)
 */
export const GOVERNOR_FEED_FIELDS = ['budgetMs', 'intervalMs', 'workCpuMs', 'heldMs', 'workMs', 'calm', 'arriving', 'refreshMs', 'slowestMs', 'sampleScale', 'sampleScaledMs', 'sampleFixedMs', 'sampleFrameMs', 'scale', 'shed', 'lockMs', 'asked', 'sampleAge'] as const
export interface GovernorFeed {
  /** A clock reading as the governor was given it. */
  sample(at: number, scaledMs: number, fixedMs: number, frameMs?: number, sampleAge?: number): void
  /** A frame as the governor was given it, after it answered. */
  frame(f: GovernorFrame, scale: number, shed: number, lockMs: number): void
  /** The rows kept, oldest first, as they were given (a replay is then the same governor frame for frame): built only when read. */
  rows(): number[][]
}
export function createGovernorFeed(frames = 4096): GovernorFeed {
  const W = GOVERNOR_FEED_FIELDS.length, ring = new Float64Array(frames * W)
  let n = 0, sScale = 0, sScaled = 0, sFixed = 0, sFrame = 0, sAge = 0
  return {
    sample(at, scaledMs, fixedMs, frameMs = 0, sampleAge = 0) {
      sScale = at; sScaled = scaledMs; sFixed = fixedMs; sFrame = frameMs; sAge = frameMs > 0 ? sampleAge : 0
    },
    frame(f, scale, shed, lockMs) {
      const at = (n++ % frames) * W
      ring[at] = f.budgetMs; ring[at + 1] = f.intervalMs; ring[at + 2] = f.workCpuMs; ring[at + 3] = f.heldMs ?? 0; ring[at + 4] = f.workMs ?? f.heldMs ?? 0
      ring[at + 5] = f.calm ? 1 : 0; ring[at + 6] = f.arriving ? 1 : 0; ring[at + 7] = f.refreshMs ?? 0; ring[at + 8] = f.slowestMs ?? 0
      ring[at + 9] = sScale; ring[at + 10] = sScaled; ring[at + 11] = sFixed; ring[at + 12] = sFrame
      ring[at + 13] = scale; ring[at + 14] = shed; ring[at + 15] = lockMs; ring[at + 16] = f.asked ? 1 : 0
      ring[at + 17] = sAge
      sScale = 0; sAge = 0
    },
    rows() {
      const out: number[][] = [], count = Math.min(n, frames)
      for (let k = n - count; k < n; k++) { const at = (k % frames) * W; out.push(Array.from(ring.subarray(at, at + W))) }
      return out
    },
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
/**
 * A lock carried to another display takes the whole number of refreshes that makes its frame no shorter, give or take
 * this share of a refresh: 25 ms from 120 Hz is 4.1 refreshes of 165 Hz and takes 4 (24.2 ms), not 5.
 */
export const REFRESH_SLACK = 0.15
/** A frame this short or shorter is a fast one, for which the range may have a lower floor (`GovernorRange.fastMin`): 72 fps. */
export const FAST_FRAME_MS = 14

export function createGovernor(range: GovernorRange, config: Partial<GovernorConfig> = {}): Governor {
  const c: GovernorConfig = { ...GOVERNOR_DEFAULTS, ...config }
  const ALL = QUALITY_STEPS.length
  const ALL_STEPS_MASK = (1 << ALL) - 1
  let r = range
  let role: GovernorRole = 'drive', wantRole: 'drive' | 'guard' = 'drive'
  let pinnedReason: PinReason | null = null
  let emergencyActive = false, emergencyRunMs = 0, emergencyCalmMs = 0, emergencyRetryMs = c.emergencyProbeMs, sinceEmergencyExitMs = 1e9
  const ceiling = () => (wantRole === 'guard' ? Math.min(r.max, r.quality) : r.max)
  // Whether the player asked for a fast frame (`FAST_FRAME_MS`): that frame, not the lock given in its place, and not a mode's own.
  let fast = false
  const ownFloor = () => (wantRole === 'drive' ? Math.min(r.min, r.driveMin ?? r.min) : r.min)
  const crispFloor = () => (fast && wantRole === 'drive' && r.fastMin !== undefined && Number.isFinite(r.fastMin) ? Math.min(ownFloor(), Math.max(0.25, r.fastMin)) : ownFloor())
  /** Whether the resolution goes before the steps that are plainly seen do, and comes back after them (`FIRST_SEEN`). */
  const pixelsFirst = () => crispFloor() < ownFloor() - 1e-6
  /** The next step would be seen, and the resolution can still go in its place. */
  const pixelsNow = () => pixelsFirst() && scale > floor() + 1e-6 && nextShed(shed) > FIRST_SEEN
  /** A step that is seen is shed: it comes back before the resolution does. */
  const seenBack = () => pixelsFirst() && activeShedIndex(shed) >= FIRST_SEEN
  const emergencyFloor = () => (r.emergencyMin !== undefined && Number.isFinite(r.emergencyMin) ? Math.min(crispFloor(), Math.max(0.25, r.emergencyMin)) : crispFloor())
  const hasEmergencyEscape = () => wantRole === 'drive' && emergencyFloor() < crispFloor() - 1e-6
  const floor = () => (emergencyActive && wantRole === 'drive' ? emergencyFloor() : crispFloor())
  const stepMask = () => (r.stepMask === undefined ? ALL_STEPS_MASK : r.stepMask & ALL_STEPS_MASK)
  const nextShed = (cur: number): number => {
    const m = stepMask()
    for (let i = cur; i < ALL; i++) if (m & (1 << i)) return i + 1
    return ALL
  }
  const activeShedIndex = (cur: number): number => {
    const m = stepMask()
    for (let i = Math.min(cur, ALL) - 1; i >= 0; i--) if (m & (1 << i)) return i
    return -1
  }
  const prevShed = (cur: number): number => {
    const hit = activeShedIndex(cur)
    if (hit < 0) return 0
    const m = stepMask()
    for (let i = hit - 1; i >= 0; i--) if (m & (1 << i)) return i + 1
    return 0
  }
  const hasMoreSteps = (cur: number): boolean => {
    const m = stepMask()
    for (let i = cur; i < ALL; i++) if (m & (1 << i)) return true
    return false
  }
  const hasShedSteps = (cur: number): boolean => activeShedIndex(cur) >= 0
  const snap = (v: number) => Math.round(Math.floor(v / c.quantum + 1e-6) * c.quantum * 1e4) / 1e4
  const bound = (v: number) => clamp(snap(v), floor(), ceiling())
  // A page opens at the Quality scale (clamped to [floor, ceiling]) and climbs: a phone without a clock would need several backoffs to come down.
  let scale = clamp(Math.min(ceiling(), r.quality), floor(), ceiling()), shed = 0, clocked = false, whole = false, changes = 0
  // The GPU model: cost = fixed + k * scale^2.
  let k = 0, fixed = 0
  // A reading waiting for the next frame: the scale it was drawn at, the march's span, the clock's fixed passes (partial) and the frame's whole cost (whole).
  let pending = false, pScale = 0, pScaled = 0, pFixed = 0, pFrame = 0, pWhole = false, pAge = 0
  // The newest reading as a model (k per scale squared, fixed) and its age in frames: the guard trusts it over the history.
  let newK = 0, newFixed = 0, newAge = 1e6
  let overRun = 0, outliers = 0, panic = false
  let sinceChange = 1e6, raiseRun = 0
  let late = 0, calmRun = 0, backoffs = 0, hold = 0, sinceDrop = 1e6, lastRaise = false, missRun = 0
  // Steering on intervals: whether it is coming back up after coming down (quick until a probe fails), whether the last
  // probe gave a step back, whether it has held its second, drops in a row, and frames since a step was shed or given back.
  let climbing = true, lastRaiseStep = false, heldASecond = false, descents = 0, sinceStep = 1e6, scaleFailedAt = Infinity, stepBackoffs = 0
  let overMinRun = 0, shedRun = 0, restoreRun = 0, measureIn = 0, before = 0, beforeScale = scale, measuredStep = -1
  const savings = new Float64Array(ALL)
  const savedAtCost = new Float64Array(ALL)
  const estSaving = (idx: number, curCost: number): number => {
    const s = savings[idx]
    const ref = savedAtCost[idx]
    return ref > 0 ? s * Math.min(1, curCost / ref) : s
  }
  // This frame, in frames of the mode's rate (an interval of two of them counts two) and in milliseconds (the holds
  // are times: a lock is kept 10 s on any display), and what `lateness` found of it.
  let tk = 1, dt = 0, lateNow = false, cpuBound = false, taught = false
  /** Milliseconds since steering on intervals last saw a drop, a step shed or a late frame the GPU made (`raiseCalmMs`). */
  let troubleMs = 1e9
  /** The same since the last drop or step shed alone (`raiseAnywayMs`). */
  let downMs = 1e9
  // The picture given back where the floor does not hold the mode's frame (`given`): the frame it is fitted to and
  // the pacer is asked for (`paceMs`), the cost seen when the floor was last asked, and the share of frames late
  // against the mode's since.
  let given = false, paceMs = 0, refCost = 0, baseLate = 1, fitRun = 0
  // The share of frames late on the slow average (`missShare`, `takeShare`, `lockLate`); the lock as the pacer was
  // last asked for it and how often that changed; visits begun; and, since a visit last let a lock go, the
  // milliseconds and the rung of `visitHolds` it had reached (a lock taken again soon starts from the next).
  let miss = 0, lockWas = 0, lockChanges = 0, visitsMade = 0, sinceRelease = 1e9, rungWas = 0
  // A visit to the floor (frames left; `trial`: a first one, which may take the lock), what it found, the slow
  // average that asked for it, the picture to go back to, visits in a row that changed nothing, and the milliseconds
  // until the next and since the last.
  let visiting = 0, trial = false, vN = 0, vLate = 0, vSum = 0, vReads = 0, missAt = 0
  // On intervals a first visit begins by counting the floor's frames as they are (`asking`): nothing changes on
  // screen, and only if they too say the rate is not held (the slow average that asked is a noisy second) are the
  // steps shed for its second part.
  let asking = false
  let savedScale = 0, savedShed = 0, savedPace = 0, savedK = 0, savedFixed = 0
  let visits = 0, visitIn = 0, sinceVisit = 1e9, trialRun = 0
  // On intervals: whether the steps shed are those a visit left shed because the floor held the mode's frame with
  // them, and the steps the picture had before it. They are on trial: the rate not held again, they go back at once.
  let kept = false, keptShed = 0
  /** The intervals the GPU made since the picture last changed (the last 32). */
  const gaps = new Float32Array(32)
  let gapN = 0
  // The display's refresh and the mode's frame as last given: a lock is fitted again when the first changes, and the
  // floor asked afresh when the second does.
  let lastRefresh = 0, lastBudget = 0
  // Under a lock taken on intervals: the frame the floor drew when it was asked (its usual gap: a swap chain shows a
  // 22 ms frame in gaps of one and two refreshes, 22 ms apart on average) and the clock's cost there. The clock reads
  // a part of the frame, so its cost says nothing of the frame's; its growth with the scale bounds the quick climb.
  let lockFloorMs = 0, lockFloorCost = 0
  /** Frames left, after the world has arrived, in which a reading is still of a frame drawn while it was arriving. */
  let arrived = 0
  // Whole cost: what shrinks with the pixels over the march's span (`grow`), fitted from the last readings before a
  // change of scale (`recent`) and the first after it; and the frames since a reading came.
  let grow = 1, fitS = 0, fitC = 0, fitN = 0, fitSum = 0, recentN = 0, recentShed = 0, sinceRead = 0
  const recent = new Float32Array(2)

  const aim = (budget: number) => budget * c.aimShare
  const want = (budget: number) => (k > 0 ? Math.sqrt(Math.max(0, aim(budget) - fixed) / k) : scale)
  const costAt = (s: number) => fixed + k * s * s

  // #2855. A run is an uninterrupted picture at one scale and shed setting. Only a measured
  // single step can compare two adjacent runs. priorRunStart is zero outside a trusted comparison.
  // The model still takes every reading as before.
  let turn = 0, runStart = 1, priorRunStart = 0, lastOrigin = 0, lastTagged = false
  let oldReference = 0, oldFit = false, firstNew = 0, newReadings = 0, waitingForCosts = false
  const resetCostOrigin = () => {
    runStart = turn + 1
    priorRunStart = 0
    waitingForCosts = false
  }
  const observeCost = (budget: number) => {
    const origin = turn - pAge
    lastTagged = pWhole && pScaled > 0 && pScale === scale && Number.isSafeInteger(pAge) && pAge > 0 &&
      pAge <= c.freshFrames && origin > lastOrigin && origin >= (priorRunStart || runStart)
    if (!lastTagged) { priorRunStart = 0; return }
    lastOrigin = origin
    if (!priorRunStart) return
    if (origin < runStart) {
      // A lone low old reading may be noise. Require two consecutive fits to disregard
      // the smoothing left by a pulse that had already ended before the switch.
      const fits = pFrame <= aim(budget)
      oldReference = fits && oldFit ? pFrame : Math.max(pFrame, costAt(scale))
      oldFit = fits
    } else if (++newReadings === 1) {
      firstNew = pFrame
    } else if (newReadings === 2 && origin - runStart > c.freshFrames) {
      // The samples themselves can be recent even after a long gap at the switch.
      priorRunStart = 0
    }
  }
  const learnSaving = (idx: number) => {
    const minSavingMs = 0.25
    const after = costAt(beforeScale)
    const saving = Math.max(minSavingMs, before - after)
    // Keep a real immediate drop even if the model still lags. Reduce the estimate only
    // when the old run already fell materially and the cost-relative penalty also falls.
    if (priorRunStart && oldReference > 0 && before - oldReference >= minSavingMs) {
      const corrected = Math.max(minSavingMs, oldReference - Math.min(after, firstNew))
      if (corrected / oldReference < saving / before) {
        savings[idx] = corrected
        savedAtCost[idx] = oldReference
        return
      }
    }
    savings[idx] = saving
    savedAtCost[idx] = before
  }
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
  const settle = () => { given = false; paceMs = 0; fitRun = 0; refCost = 0; baseLate = 1; visiting = 0; trial = false; asking = false; kept = false; visits = 0; visitIn = 0; trialRun = 0; scaleFailedAt = Infinity; stepBackoffs = 0 }
  const lock = () => (visiting > 0 ? (whole ? savedPace : 0) : paceMs)
  const visitFramesOf = () => (whole ? c.visitFrames : trial ? c.visitPacedFrames : c.releaseFrames)
  /**
   * On intervals: whether a visit has its answer before its last frame. A first visit, which may take the lock, once
   * its late frames are three over `takeShare` of the frames counted (a floor where every frame is late says so in
   * eight frames, one late in three in seventeen, one in five in sixty; at `takeShare` itself it runs to its end). A
   * later one, which may let a lock go, once they are two and a half over `releaseShare` (three frames where all are
   * late, thirteen at one in four): it lets the lock go while it lasts, so it is over as soon as the floor has said
   * no. Between `releaseShare` and `takeShare` a floor keeps what it has, lock or none.
   */
  const answered = () => c.visitEarly && (trial ? vN >= 8 && vLate >= 3 + c.takeShare * vN : vN >= 3 && vLate >= 2.5 + c.releaseShare * vN)
  /** The wait before the floor is next asked, ms: longer after each visit that changed nothing. */
  const holdNow = () => c.visitHolds[Math.min(visits, c.visitHolds.length - 1)]
  /** Whether a late interval was the thread's doing (see `GovernorFrame.workMs`). */
  const threadMade = (f: GovernorFrame, budget: number) => { const held = f.heldMs ?? 0, work = f.workMs ?? held; return Math.max(work, held - work) > budget * c.heldShare }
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
    if (clocked && pWhole !== whole) resetCostOrigin()
    clocked = true
    // A partial clock's model and a whole cost's are not the same quantity: the first reading of the other kind starts afresh.
    // (A lock is kept across it: its next visit asks the floor by the new kind.)
    if (pWhole !== whole) {
      if (visiting > 0) goBack()
      whole = pWhole; k = 0; fixed = 0; overRun = 0; outliers = 0; fitS = 0; recentN = 0
      if (paceMs > 0) { refCost = 0; fitRun = 0; visitIn = Math.max(visitIn, c.visitHolds[0]) } else settle()
    }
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
    if (c.shedFirst && hasShedSteps(shed)) {
      const idx = activeShedIndex(shed)
      const raw = fixedS + kS * scale * scale
      if (idx >= 0 && raw + estSaving(idx, raw) > aim(budget)) restoreRun = 0
    }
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

  /** The floor's cost with every active step shed, by the model: what is drawn now less the measured savings of the active steps not yet shed. */
  const floorCost = () => {
    let cost = costAt(floor())
    const m = stepMask()
    for (let i = shed; i < ALL; i++) if (m & (1 << i)) cost -= savings[i]
    return Math.max(0, cost)
  }

  /**
   * One frame's lateness against the frame `budget`, into `late` and `miss` (and `lateNow`, `cpuBound`, `taught`). A
   * late interval the thread made is left out of both: fewer pixels would not have made it sooner, and no lock either.
   */
  const lateness = (f: GovernorFrame, budget: number): void => {
    lateNow = !f.calm && f.intervalMs > lateOver(f, budget)
    taught = !f.calm && !(lateNow && threadMade(f, budget))
    cpuBound = f.workCpuMs > budget * c.cpuBoundShare
    troubleMs = lateNow && taught ? 0 : Math.min(1e9, troubleMs + dt)
    downMs = Math.min(1e9, downMs + dt)
    if (taught) {
      late += ((lateNow ? 1 : 0) - late) * c.lateWeight
      miss += ((lateNow ? 1 : 0) - miss) * c.missWeight
    }
  }

  /**
   * Emergency over-budget escape (#1704): once every active quality step is shed and scale is pinned at `crispFloor`,
   * sustained severe GPU overload (`> max(budget * emergencyRatio, emergencyFloorMs)` — exact `< 24 fps` at both
   * 60 fps and 30 fps budgets) across raw non-CPU-bound frames for `emergencyDwellMs` unlocks `range.emergencyMin`.
   */
  const checkEmergency = (f: GovernorFrame, budget: number, wholeMode: boolean): boolean => {
    if (emergencyActive) return false
    if (!hasEmergencyEscape() || f.calm || visiting > 0 || cpuBound || hasMoreSteps(shed) || scale > crispFloor() + 1e-6) {
      emergencyRunMs = 0
      return false
    }
    const severeMs = Math.max(budget * c.emergencyRatio, c.emergencyFloorMs)
    const canTakeSlowerLock = c.returnPicture && (wholeMode || clocked) && budget + 1e-3 < slowestOf(f)
    // On unclocked interval steering, require each counted frame's raw interval to exceed `severeMs` (never a lagging EMA)
    // so short frame hitches decay immediately instead of tripping emergency mode (#1704).
    const severe = !canTakeSlowerLock && (wholeMode
      ? costAt(scale) > severeMs
      : taught && f.intervalMs > severeMs && late > c.lateShare)
    if (severe) {
      emergencyRunMs += dt
      if (emergencyRunMs >= c.emergencyDwellMs) {
        if (sinceEmergencyExitMs < 5000) {
          emergencyRetryMs = Math.min(c.emergencyProbeMs * 8, emergencyRetryMs * 2)
        }
        emergencyActive = true
        emergencyRunMs = 0
        emergencyCalmMs = 0
        return true
      }
    } else if (wholeMode || taught) {
      emergencyRunMs = Math.max(0, emergencyRunMs - dt * 2)
    }
    return false
  }

  /** A visit to the floor begins: every step shed, judged against the mode's own frame. */
  const startVisit = (first: boolean): boolean => {
    savedScale = scale; savedShed = shed; savedPace = paceMs; savedK = k; savedFixed = fixed
    trial = first; missAt = miss
    asking = first && !whole && hasMoreSteps(shed)
    paceMs = 0
    if (!asking) { shed = stepMask() === 0 ? 0 : ALL; visitsMade++ }
    // (On intervals the visit's own frames are the evidence; a whole cost's is the passes read, and the averages run on.)
    if (!whole) { late = 0; miss = 0 }
    visiting = visitFramesOf(); vN = 0; vLate = 0; vSum = 0; vReads = 0
    setScale(floor())
    sinceChange = 0; sinceStep = 0; gapN = 0; fitRun = 0
    return true
  }

  /**
   * On intervals, at the floor with every step shed and over `takeShare` of the frames late: the picture is given
   * back, fitted to the frame the floor gives (the next whole number of refreshes or the floor's usual one,
   * `slowestMs` at most), which the pacer is then asked to hold. False where there is no longer frame to give.
   */
  const decide = (f: GovernorFrame): boolean => {
    const n = Math.min(gapN, gaps.length)
    if (n < 8) return false
    const refresh = refreshOf(f), top = fitted(f)
    let sum = 0
    for (let i = 0; i < n; i++) sum += gaps[i]
    const next = Math.min(Math.max(top, slowestOf(f)), Math.max(Math.round(top / refresh) + 1, Math.round(sum / n / refresh)) * refresh)
    if (!(next > top + 1e-3)) return false
    const first = !given
    given = true; paceMs = next
    lockFloorMs = sum / n; lockFloorCost = costAt(floor())
    refCost = costAt(floor()); baseLate = 1; fitRun = 0
    if (first) firstHold(); else { visitIn = holdNow(); sinceVisit = 0 }
    // Every step back at once: they bought nothing. The scale then climbs while the frames stay the lock's.
    kept = false
    shed = 0; late = 0; miss = 0; missRun = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = c.descendHold; sinceChange = 0; sinceStep = 0; gapN = 0
    return true
  }

  /** A visit's picture and lock put back as they were (its end where nothing changes, or a visit cut short). */
  const goBack = (): void => {
    visiting = 0; trial = false; asking = false
    paceMs = savedPace; shed = savedShed; lastRaise = false; calmRun = 0; hold = c.descendHold
    // (The model goes back with the picture: the readings of the floor's last frames, still to come, are let go by.)
    k = savedK; fixed = savedFixed; overRun = 0; outliers = 0; panic = false; arrived = 3
    setScale(bound(savedScale))
    sinceChange = 0; sinceStep = 0
  }

  /**
   * The visit's end.
   * A first one (no lock held) takes the lock where the floor with every step shed does not hold the mode's frame:
   * on intervals over `takeShare` of its frames late, with a whole cost the passes read there over the whole frame.
   * On intervals it has two parts: the floor counted as it is (`asking`: nothing changes on screen; under `takeShare`
   * late and the visit is over, nothing touched), then with every step shed. Under `takeShare` late with them shed,
   * the steps bought that and stay shed, given back one at a time while the frames stay on time. (A whole cost's
   * first visit only decides the lock: where the floor fits, the steps go back and are shed one at a time, each with
   * its saving measured.)
   * A later one (a lock held) lets go where the floor holds the mode's frame (the passes read there fit the aim; on
   * intervals no more than `releaseShare` of its frames late, over its whole length), and the picture climbs from
   * there. Else the picture and the lock go back as they were, and the next visit waits longer.
   */
  const visited = (f: GovernorFrame): boolean => {
    const share = vN > 0 ? vLate / vN : 1, read = vReads >= 3 ? vSum / vReads : NaN, first = trial
    if (asking) {
      asking = false
      // The floor as it is does not hold the rate either: now with every step shed, the visit proper.
      if (vN >= 8 && share >= c.takeShare) {
        shed = stepMask() === 0 ? 0 : ALL; visitsMade++
        visiting = visitFramesOf(); vN = 0; vLate = 0; gapN = 0; sinceChange = 0; sinceStep = 0
        return true
      }
      // It holds it, or near enough: nothing was touched, and the floor is not asked again before its hold.
      visiting = 0; trial = false; sinceVisit = 0; visits++
      late = share; miss = share
      return false
    }
    visiting = 0; trial = false; sinceVisit = 0
    if (first) {
      if (whole) {
        // (What every step saves together is shared out among them until each is measured: the floor's cost with every step shed is then the one read.)
        const before = savedFixed + savedK * floor() * floor(), left = ALL - savedShed
        goBack()
        if (read > f.budgetMs && miss > c.takeShare) {
          const refresh = refreshOf(f), next = Math.min(Math.max(f.budgetMs, slowestOf(f)), Math.max(1, Math.ceil(read / refresh - 0.05)) * refresh)
          if (next > f.budgetMs + 1e-3) {
            for (let i = savedShed; i < ALL; i++) savings[i] = Math.max(savings[i], (before - read) / left)
            firstHold(); given = true; paceMs = next; fitRun = 0; refCost = read; overMinRun = 0
            return true
          }
        }
        visits++
        return true
      }
      if (vN >= 8 && share >= c.takeShare && decide(f)) return true
      visits++
      late = share; miss = share; missRun = 0; backoffs = 0; lastRaise = false; calmRun = 0; hold = 0; sinceStep = 0
      // The floor as it was did not hold the rate and with every step shed it does, or nearer: the steps bought
      // that and stay shed (`kept`), given back one at a time while the frames stay on time. (Too few frames to say,
      // a crash in the middle of it: they go back as they were.)
      if (vN >= 8) { kept = true; keptShed = savedShed } else shed = savedShed
      return true
    }
    const ok = whole ? read <= aim(f.budgetMs) : vN >= c.releaseFrames / 4 && share <= c.releaseShare
    if (ok) {
      // A lock let go: remembered, so that one taken again soon is held longer before the floor is next asked.
      if (savedPace > 0) { rungWas = visits; sinceRelease = 0 }
      // The floor holds the mode's frame. With a whole cost the steps shed for the asking go back as they were (the
      // model says what each costs). On intervals nothing does: what the visit proved is kept, every step shed, and
      // they are given back one at a time while the frames stay on time (as they were, the floor may be late again).
      const back = whole && shed !== savedShed
      settle()
      if (whole) shed = savedShed; else { kept = true; keptShed = savedShed }
      sinceStep = 0
      late = 0; miss = 0; missRun = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = 0
      overMinRun = 0; restoreRun = 0; raiseRun = 0
      return back
    }
    goBack()
    // (On intervals the picture comes back a tenth lower: the steps put back are a second of dearer frames, the GI
    // traced again, and on the MacBook each such visit was followed by two to six frames of three refreshes.)
    if (!whole && Number.isFinite(c.lockLate) && scale > floor() + 1e-6) setScale(bound(scale * 0.9))
    given = true; late = 0; miss = 0
    visits++
    visitIn = holdNow()
    refCost = whole ? floorCost() : costAt(floor())
    return true
  }

  /**
   * A visit the world's arrival cuts short (a reset, a shading pipeline's first draw: shedding every step may be one)
   * is called off: its frames would teach nothing, and the floor is no place to wait. The picture and the lock go
   * back as they were; a lock's floor is asked again after the first of `visitHolds`, and a first visit is made again
   * `retryMs` after the arrival (the pipelines its shedding compiled are warm by then).
   */
  const callOff = (): boolean => {
    const first = trial
    goBack()
    if (first) { miss = missAt; sinceVisit = Math.max(0, holdNow() - c.retryMs) } else { sinceVisit = 0; visitIn = Math.max(visitIn, c.visitHolds[0]) }
    return true
  }

  /**
   * A frame of a visit: its interval is counted unless the thread made it late (the first three are still the last
   * picture's). On intervals the visit ends as soon as it has its answer (`answered`).
   */
  const visit = (f: GovernorFrame): boolean => {
    const isLate = f.intervalMs > lateOver(f, f.budgetMs)
    if (!f.calm && (asking || visiting <= visitFramesOf() - 3) && !(isLate && threadMade(f, f.budgetMs))) {
      vN++
      if (isLate) vLate++
      gaps[gapN % gaps.length] = f.intervalMs; gapN++
    }
    visiting -= whole ? 1 : tk
    return visiting > 0 && !(!whole && answered()) ? false : visited(f)
  }

  /**
   * Under a lock: whether the floor is to be asked again. After `visitHolds` (longer after each visit that found it
   * still late), or when the cost it can see is under `rearmShare` of what it was when the floor was last asked (with a
   * whole cost, and the model says the floor would fit): never sooner than the first of `visitHolds` after the last visit.
   */
  const due = (f: GovernorFrame): boolean => {
    visitIn -= dt
    const cost = whole ? floorCost() : costAt(floor())
    fitRun = clocked && refCost > 0 && cost < refCost * c.rearmShare && (!whole || cost <= aim(f.budgetMs)) ? fitRun + tk : 0
    return sinceChange >= c.raiseDwell && (visitIn <= 0 || (fitRun >= c.raiseDwell && sinceVisit >= c.visitHolds[0]))
  }

  /**
   * Whole cost only: takes the lock where the model says the floor is over the mode's whole frame and the frames are
   * late (`takeShare`). With steps still to shed, one visit asks the floor with all of them shed at once (their
   * savings are not known until each is measured, and seven steps `shedDwell` apart were nine seconds of mixed
   * frames); with every step shed, the model's own word after `shedDwell`. Under a lock, asks the floor again when it
   * is due. Returns whether anything changed.
   */
  const reach = (f: GovernorFrame): boolean => {
    if (!c.returnPicture || measureIn > 0) return false
    const refresh = refreshOf(f)
    // (Whole refreshes: a frame of 20 ms on a 60 Hz display is shown every other refresh.)
    const slots = (cost: number) => Math.max(1, Math.ceil(cost / refresh - 0.05)) * refresh
    if (given && !emergencyActive && due(f)) return startVisit(false)
    // At the floor and still over the whole frame (not only its headroom): it cannot be had with the steps as they are.
    const top = fitted(f)
    if (!(scale <= floor() + 1e-6 && costAt(floor()) > top)) { trialRun = 0; return false }
    if (hasMoreSteps(shed)) {
      // (`raiseDwell`: sooner than the first step would be shed by itself, `shedDwell`.)
      if (given || sinceVisit < holdNow() || ++trialRun < c.raiseDwell) return false
      trialRun = 0
      return startVisit(true)
    }
    if (!(miss > c.takeShare) || ++overMinRun < c.shedDwell) return false
    overMinRun = 0
    const next = Math.min(Math.max(top, slowestOf(f)), slots(costAt(floor())))
    if (next > top + 1e-3) {
      if (!given) firstHold()
      given = true; paceMs = next; fitRun = 0; refCost = costAt(floor())
      // Every step back at once when taking the lock (matching `decide` on intervals): they bought nothing at the mode's rate,
      // and the picture now fits the longer locked frame cleanly.
      shed = 0; overMinRun = 0; shedRun = 0; restoreRun = 0; measureIn = 0; measuredStep = -1
      return true
    }
    return false
  }

  const driveWhole = (f: GovernorFrame): boolean => {
    lateness(f, f.budgetMs)
    if (visiting > 0) return visit(f)
    let changed = reach(f)
    if (visiting > 0) return changed
    const budget = fitted(f)
    if (emergencyActive && scale >= crispFloor() - 1e-6 && costAt(scale) <= aim(budget) * (1 + c.dropBand)) {
      emergencyActive = false
      emergencyRunMs = 0
      emergencyCalmMs = 0
      emergencyRetryMs = c.emergencyProbeMs
      sinceEmergencyExitMs = 1e9
    }
    if (checkEmergency(f, budget, true)) {
      sinceChange = Math.max(sinceChange, c.minChangeFrames)
      raiseRun = 0
    }
    const w = want(budget)
    // The normal countdown still releases urgent shedding. Only the write and restoration
    // wait for two distinct draws of the new picture, or fall back if the tags fail.
    if ((measureIn > 0 && --measureIn === 0) || waitingForCosts) {
      waitingForCosts = priorRunStart > 0 && newReadings < 2
      if (!waitingForCosts) {
        const idx = measuredStep >= 0 ? measuredStep : shed - 1
        if (idx >= 0 && idx < ALL) learnSaving(idx)
        priorRunStart = 0
        measuredStep = -1
      }
    }
    const overAim = costAt(scale) > aim(budget) * (1 + c.dropBand)
    if (c.shedFirst) {
      // Crisp Resolution First (#1598): shed active optional render passes FIRST before scaling resolution down,
      // and when GPU headroom returns, restore resolution back to ceiling FIRST before restoring shed passes.
      if (hasMoreSteps(shed) && (panic || overAim) && !pixelsNow()) {
        raiseRun = 0
        restoreRun = 0
        const urgent = panic || costAt(scale) > aim(budget) * c.panicRatio
        const dwell = urgent ? c.minChangeFrames : c.shedDwell
        if (measureIn === 0 && sinceStep >= dwell && (urgent || ++shedRun >= c.shedDwell)) {
          const next = nextShed(shed)
          panic = false
          fitS = 0
          before = costAt(scale)
          beforeScale = scale
          measuredStep = next - 1
          shed = next
          sinceStep = 0
          measureIn = dwell
          shedRun = 0
          changed = true
        }
        return changed
      }
      shedRun = 0
      const canFinishCeiling = scale < ceiling() - 1e-6 && w >= ceiling() - 1e-6 && costAt(ceiling()) <= aim(budget)
      const seenFirst = seenBack()
      const wantsScaleRaise = !seenFirst && scale < ceiling() - 1e-6 && (w > scale + c.deadband || canFinishCeiling)
      if (panic) {
        panic = false
        changed = setScale(bound(Math.min(w, scale))) || changed
        fitS = 0
      } else if (w < scale - c.quantum * 0.5 && overAim) {
        raiseRun = 0
        if (sinceChange >= c.minChangeFrames) changed = setScale(bound(w)) || changed
      } else if (wantsScaleRaise && sinceDrop >= c.minChangeFrames) {
        if (++raiseRun >= c.raiseDwell && sinceChange >= c.minChangeFrames) {
          const next = canFinishCeiling && w <= scale + c.deadband
            ? ceiling()
            : scale + Math.min(c.maxRaise, (w - scale) * c.raiseShare)
          changed = setScale(bound(next)) || changed
          raiseRun = 0
        }
      } else raiseRun = 0

      // Restore shed passes in reverse order once resolution is at ceiling (or cannot fit even one more quantum step)
      // and GPU headroom covers the estimated cost of restoring the pass.
      const hasResolutionRoom = !seenFirst && scale < ceiling() - 1e-6 && w > scale + c.quantum * 0.5
      if (hasShedSteps(shed) && measureIn === 0 && !waitingForCosts && !wantsScaleRaise && !hasResolutionRoom && !overAim) {
        const idx = activeShedIndex(shed)
        const curCost = costAt(scale)
        if (idx >= 0 && aim(budget) - curCost - estSaving(idx, curCost) >= 0) {
          if (++restoreRun >= c.restoreDwell) {
            shed = prevShed(shed)
            restoreRun = 0
            sinceStep = 0
            changed = true
          }
        } else restoreRun = 0
      } else restoreRun = 0
      return changed
    }
    if (panic) {
      panic = false
      changed = setScale(bound(Math.min(w, scale))) || changed
      // (No fit across a panic drop: the scene has just changed, and a burst that passes would read as pixels saved.)
      fitS = 0
    } else if (w < scale - c.quantum * 0.5 && overAim) {
      raiseRun = 0
      if (sinceChange >= c.minChangeFrames) changed = setScale(bound(w)) || changed
    } else if (w > scale + c.deadband && sinceDrop >= c.minChangeFrames) {
      if (++raiseRun >= c.raiseDwell && sinceChange >= c.minChangeFrames) {
        changed = setScale(bound(scale + Math.min(c.maxRaise, (w - scale) * c.raiseShare))) || changed
        raiseRun = 0
      }
    } else raiseRun = 0
    // Quality steps: at the minimum and still over, shed the next; give the last back when its saving fits.
    if (scale <= floor() + 1e-6 && w < floor() - 1e-6) {
      restoreRun = 0
      if (hasMoreSteps(shed) && ++overMinRun >= c.shedDwell && measureIn === 0) {
        const next = nextShed(shed)
        before = costAt(floor())
        beforeScale = floor()
        measuredStep = next - 1
        shed = next
        measureIn = c.shedDwell
        overMinRun = 0
        changed = true
      }
    } else {
      overMinRun = 0
      if (hasShedSteps(shed) && measureIn === 0 && !waitingForCosts) {
        const idx = activeShedIndex(shed)
        const lift = Math.min(ceiling(), floor() + c.restoreMargin)
        if (idx >= 0 && aim(budget) - costAt(lift) - savings[idx] >= 0) {
          if (++restoreRun >= c.restoreDwell) { shed = prevShed(shed); restoreRun = 0; changed = true }
        } else restoreRun = 0
      }
    }
    return changed
  }

  const drivePaced = (f: GovernorFrame): boolean => {
    if (visiting > 0) return visit(f)
    const budget = fitted(f)
    lateness(f, budget)
    if (taught) { gaps[gapN % gaps.length] = f.intervalMs; gapN++ }
    // A probing raise that held for ten seconds was right: the next drop starts the backoff afresh.
    if (lastRaise && sinceChange > 600) {
      if (lastRaiseStep) stepBackoffs = 0
      else backoffs = 0
    }
    // One that held for a second found room (the load went): the next come as quickly as it came down, until one fails.
    // (Not under a lock: there the way up past a probe that failed stays slow, one probe a `probeDwell` and more. The
    // quick climb found the edge by overshooting it, and at 30 each frame of that is three refreshes long: the
    // MacBook's picture went from 0.57 to 0.82 in three seconds and drew seven such frames coming back.)
    if (lastRaise && (!climbing || (c.shedFirst && lastRaiseStep)) && !heldASecond && sinceChange >= 2 * c.raiseDwell && late <= c.lateShare && !(paceMs > 0 && Number.isFinite(c.lockLate))) { heldASecond = true; climbing = true; hold = 0 }
    if (emergencyActive && (scale > crispFloor() + 1e-6 || (scale >= crispFloor() - 1e-6 && (!lastRaise || heldASecond)))) {
      emergencyActive = false
      emergencyRunMs = 0
      emergencyCalmMs = 0
      emergencyRetryMs = c.emergencyProbeMs
      sinceEmergencyExitMs = 1e9
    }
    if (f.calm) return false
    if (!emergencyActive) {
      sinceEmergencyExitMs = Math.min(1e9, sinceEmergencyExitMs + dt)
      if (sinceEmergencyExitMs >= 5000 && emergencyRunMs === 0) emergencyRetryMs = c.emergencyProbeMs
    } else if (taught && !cpuBound) {
      // Evidence-based exit for unclocked 60 fps budgets where a 30-40 fps device never climbs back to `crispFloor`:
      // once emergency frames stay cleanly playable (`<= severeMs`) for `emergencyRetryMs`, probe back to `crispFloor`
      // (with exponential backoff if overload immediately re-trips, #1704).
      const severeMs = Math.max(budget * c.emergencyRatio, c.emergencyFloorMs)
      if (f.intervalMs <= severeMs) {
        emergencyCalmMs += dt
        if (emergencyCalmMs >= emergencyRetryMs) {
          emergencyActive = false
          emergencyRunMs = 0
          emergencyCalmMs = 0
          sinceEmergencyExitMs = 0
          climbing = false
          lastRaise = false
          late = 0
          hold = 0
          return setScale(crispFloor())
        }
      } else {
        emergencyCalmMs = 0
      }
    }
    if (given) {
      // Let go when frames come at the mode's rate by themselves; else the floor is asked again when that is due.
      const onBase = f.intervalMs <= lateOver(f, f.budgetMs)
      if (taught || onBase) baseLate += ((onBase ? 0 : 1) - baseLate) * c.lateWeight
      if (baseLate < 0.1) { settle(); late = 0; miss = 0; return false }
      if (!emergencyActive && due(f)) return startVisit(false)
    }
    if (checkEmergency(f, budget, false)) {
      climbing = true; backoffs = 0; scaleFailedAt = Infinity; lastRaise = false; late = 0; hold = c.descendHold
      return setScale(bound(scale * 0.9))
    }
    const atFloor = scale <= floor() + 1e-6
    // Under a lock the picture keeps headroom: a frame late at 30 is on screen for three refreshes, and is worse than
    // one late at 60. Above the floor it comes down at the second late frame the slow average still holds
    // (`lockLate`), and a raise on trial is undone at its first. (Read against the floor's own share of late frames,
    // the MacBook's picture rose under the lock until 2 to 4.5% of its frames took three refreshes.)
    const headroom = paceMs > 0 && !atFloor
    // A probing raise is on trial for ten seconds, against a stricter share: it was made with the frames on time.
    const probing = lastRaise && sinceChange <= 600
    // (With a clock: over one frame in ten late on the slow average is a rate not held, the mode's or the lock's,
    // though no second of it passes `lateShare`. A phone keeps `lateShare` alone.)
    const missed = clocked && miss > (headroom ? c.lockLate : c.missShare)
    if (clocked && !headroom && miss > c.missShare && !cpuBound) missRun += tk; else missRun = 0
    // A restored quality step is judged by `lateShare` and the slow average rather than `probeShare` so stray
    // 3-9% late frames do not immediately re-shed it after a lock release or under `shedFirst` (#1014, #1598, #2114).
    const strict = probing && !lastRaiseStep
    const quick = late > (strict ? Math.min(c.lateShare, c.probeShare) : c.lateShare) || (headroom && probing && lateNow && taught && Number.isFinite(c.lockLate))
    if ((missed || quick) && !cpuBound) {
      calmRun = 0
      // Late within ten seconds of a probing raise: the probe failed. It is undone as soon as the frames say so (the
      // holds are between drops, never a wait with a picture that is late), and the next one waits longer.
      if (probing) {
        if (sinceChange < c.minChangeFrames) return false
        lastRaise = false
        late = 0; miss *= headroom ? 0 : 0.75
        if (lastRaiseStep) {
          if (c.shedFirst) {
            stepBackoffs++
            hold = Math.max(
              c.dropHolds[Math.min(stepBackoffs - 1, c.dropHolds.length - 1)],
              c.probeDwell * (1 << Math.min(3, stepBackoffs - 1)),
            )
          } else {
            backoffs++
            climbing = false
            descents = 0
            hold = c.dropHolds[Math.min(backoffs - 1, c.dropHolds.length - 1)]
          }
          shed = nextShed(shed); sinceChange = 0; sinceStep = 0; gapN = 0; return true
        }
        backoffs++
        climbing = false
        descents = 0
        hold = c.dropHolds[Math.min(backoffs - 1, c.dropHolds.length - 1)]
        scaleFailedAt = scale
        return setScale(bound(scale - 2 * c.quantum))
      }
      // (The slow average over the bound is a second of evidence: it waits a drop's own hold, not the longer one a
      // failed probe earned, which is the wait before the next probe and no time to sit with late frames.)
      // (Under a lock's headroom, a change's own period: every late frame there is 50 ms on screen.)
      if (sinceChange < (headroom ? c.minChangeFrames : missed ? Math.min(hold, c.descendHold) : hold)) return false
      lastRaise = false
      if (c.shedFirst && !headroom && hasMoreSteps(shed) && !pixelsNow()) {
        // Crisp Resolution First (#1598): shed active optional render passes FIRST before scaling resolution down.
        // On partial-clock GPUs, shed immediately once `miss > takeShare` (15%), or after ~2 s (`missRun >= 120`) of
        // sustained 10-15% lateness (`miss > missShare`), so rare 3-9% stray bursts never ratchet lighting off (#1014)
        // while sustained 10-15% lateness still sheds passes cleanly instead of stalling.
        if (clocked && miss <= c.takeShare && missRun < 120) return false
        const stepWait = clocked ? Math.min(c.stepHold, c.descendHold) : Math.min(c.stepHold, c.shedStepHold)
        if (sinceStep < stepWait) return false
        const next = nextShed(shed)
        late = 0; if (hasMoreSteps(next) || !atFloor) miss *= 0.75
        missRun = 0
        hold = c.descendHold
        shed = next; sinceChange = 0; sinceStep = 0; gapN = 0
        return true
      }
      if (!atFloor) {
        // Down by a tenth at a time, quickly. Two drops running are a load that grew: what earlier probes found was for
        // the load that was, so the way back is quick once it has gone. One drop alone is the level's own wander, and
        // keeps the wait its failed probes earned.
        descents = sinceDrop <= 3 * c.descendHold ? descents + 1 : 1
        if (descents >= 2 && !headroom) { climbing = true; backoffs = 0; scaleFailedAt = Infinity }
        const next = bound(scale * 0.9)
        // (The slow average starts from three quarters of what it was: a tenth off the scale is evidence to gather
        // again, a third of a second of it where one frame in five is late. Not at the floor: the visit there is its
        // own evidence. Under a lock it starts from nothing: the next late frame is the new picture's first.)
        late = 0; if (headroom) miss = 0; else if (next > floor() + 1e-6) miss *= 0.75
        hold = c.descendHold
        return setScale(next)
      }
      // The floor, with a clock: no step is shed for the asking of it (nothing says what a step saves, and each
      // changes the lighting). Where the slow average says over `takeShare` of the frames are late, the floor itself
      // is asked, by a first visit: every step shed at once. No sooner than its hold after the last (`retryMs` where
      // the average is over twice the share: the floor is not what it was when last asked).
      if (c.returnPicture && clocked && paceMs === 0) {
        if (miss > c.takeShare && (sinceVisit >= holdNow() || (miss > 2 * c.takeShare && sinceVisit >= c.retryMs))) return startVisit(true)
        return false
      }
      // Under a lock with every step shed, the floor gives the next frame, if there is one (`slowestMs`).
      if (paceMs > 0 && !hasMoreSteps(shed)) return budget + 1e-3 < slowestOf(f) ? decide(f) : false
      // Else the steps go one at a time, slowly: nothing says what a step saves, and each changes the lighting.
      if (!hasMoreSteps(shed) || sinceStep < c.stepHold) return false
      late = 0; miss = 0
      hold = c.descendHold
      shed = nextShed(shed); sinceChange = 0; sinceStep = 0; gapN = 0
      return true
    }
    // Probe up only on frames that are on time (not merely not late) with the main thread comfortably inside the frame
    // (under a lock, with no late frame the slow average still holds half of).
    if (late <= 0.02 && !lateNow && (given || f.intervalMs <= budget * 1.04) && f.workCpuMs < budget * 0.65 && !(headroom && miss > c.lockLate * 0.5)) {
      // Coming back is as quick as coming down until a probe fails; each failed probe then doubles the wait, up to eight times.
      // (Under a lock, quick only while the clock leaves room: `lockLate`.)
      const up = bound(scale + 2 * c.quantum)
      const room = !(headroom || paceMs > 0) || !(clocked && k > 0 && lockFloorCost > 0 && Number.isFinite(c.lockLate)) || costAt(up) * lockFloorMs / lockFloorCost <= aim(paceMs)
      // Whether the scale may go up at all yet (`raiseCalmMs`). Until then a step still comes back.
      const scaleCalm = paceMs > 0 || troubleMs >= c.raiseCalmMs || downMs >= c.raiseAnywayMs
      const wantScaleFirst = c.shedFirst && scaleCalm && !seenBack() && scale < ceiling() - 1e-6 && (up < scaleFailedAt - 1e-6 || !hasShedSteps(shed))
      const wantStepNow = c.shedFirst && !wantScaleFirst && hasShedSteps(shed)
      const dwell = wantStepNow
        ? Math.min(c.probeDwell, c.raiseDwell)
        : (climbing && room ? Math.min(c.probeDwell, c.raiseDwell) : c.probeDwell * (1 << Math.min(3, Math.max(0, backoffs - 1))))
      calmRun += tk
      if (calmRun < dwell || sinceChange < hold) return false
      if (c.shedFirst) {
        // Crisp Resolution First: climb resolution back up FIRST while below any scale that already failed a probe;
        // once at ceiling or at the sustainable scale ceiling, restore shed optional passes cleanly before re-probing scale.
        if (wantScaleFirst) {
          calmRun = 0
          if (!given) visits = 0
          lastRaise = true; lastRaiseStep = false; heldASecond = false
          return setScale(up)
        }
        if (hasShedSteps(shed)) {
          if (sinceStep < c.stepHold) return false
          calmRun = 0
          shed = prevShed(shed); sinceChange = 0; sinceStep = 0; gapN = 0; lastRaise = true; lastRaiseStep = true; heldASecond = false
          if (shed <= keptShed) kept = false
          return true
        }
        if (!scaleCalm) return false
        calmRun = 0
        if (scale >= ceiling() - 1e-6) return false
        if (!given) visits = 0
        lastRaise = true; lastRaiseStep = false; heldASecond = false
        return setScale(up)
      }
      if (hasShedSteps(shed)) {
        if (sinceStep < c.stepHold) return false
        calmRun = 0
        shed = prevShed(shed); sinceChange = 0; sinceStep = 0; gapN = 0; lastRaise = true; lastRaiseStep = true; heldASecond = false
        if (shed <= keptShed) kept = false
        return true
      }
      calmRun = 0
      if (scale >= ceiling() - 1e-6) return false
      // (Leaving the floor with the frames on time: what its last visits found is the past's.)
      if (!given) visits = 0
      lastRaise = true; lastRaiseStep = false; heldASecond = false
      return setScale(up)
    }
    calmRun = 0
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
    if (role === 'off' || f.arriving) { pending = false; arrived = 4; emergencyRunMs = 0; emergencyCalmMs = 0; return visiting > 0 && role !== 'off' ? callOff() : false }
    if (arrived > 0) { arrived--; pending = false }
    tk = f.calm ? 1 : clamp(Math.round(f.intervalMs / f.budgetMs), 1, 4)
    dt = f.calm ? 0 : Math.min(f.intervalMs, 250)
    // Another display (the window moved) or another frame for the mode (a new rate within Performance), under a lock
    // or a visit: the lock is fitted to the new refresh at once, the next whole number of refreshes that is no shorter
    // a frame (`slowestMs` at most; none where the mode's own frame is as long); a new frame for the mode asks afresh.
    const refresh = refreshOf(f)
    if (lastRefresh > 0 && (given || visiting > 0)) {
      const moved = Math.abs(refresh / lastRefresh - 1) > 0.03
      if (moved || Math.abs(f.budgetMs / lastBudget - 1) > 0.03) {
        if (visiting > 0) goBack()
        const next = Math.min(Math.max(f.budgetMs, slowestOf(f)), Math.ceil(paceMs / refresh - REFRESH_SLACK) * refresh)
        if (moved && next > f.budgetMs + 1e-3) { paceMs = next; given = true; late = 0; miss = 0; visitIn = Math.max(visitIn, c.visitHolds[0]) } else { settle(); sinceVisit = 1e9 }
      }
    }
    lastRefresh = refresh; lastBudget = f.budgetMs
    if (fast !== (f.asked === true && f.budgetMs <= FAST_FRAME_MS)) {
      resetCostOrigin()
      // (The floor under a longer frame is the higher one: the picture is brought up to it at once.)
      fast = !fast
      scale = clamp(scale, floor(), ceiling())
    }
    // Whole cost: readings that stop (a GPU whose frames the frame clock times every one of) leave a model that
    // says what the last one said for good. It is let go, and intervals steer until a reading comes. A lock is kept
    // (nothing says the floor got quicker): its visits ask the floor, on intervals until the readings are back.
    if (whole && role === 'drive' && !pending && !f.calm && (sinceRead += tk) > c.staleFrames) {
      resetCostOrigin()
      if (visiting > 0) goBack()
      whole = false; clocked = false; k = 0; fixed = 0; overRun = 0; outliers = 0; panic = false; measureIn = 0; fitS = 0; recentN = 0; sinceRead = 0
      if (paceMs > 0) { refCost = 0; fitRun = 0; visitIn = Math.max(visitIn, c.visitHolds[0]) } else settle()
      late = 0; miss = 0; missRun = 0; backoffs = 0; climbing = true; lastRaise = false; calmRun = 0; hold = 0
    }
    if (pending) {
      const budget = fitted(f)
      take(budget)
      if (whole) observeCost(budget)
    }
    const paced = role === 'drive' && !whole
    sinceChange += paced ? tk : 1
    sinceDrop += paced ? tk : 1
    sinceStep += tk
    sinceRelease += dt
    sinceVisit += dt
    if (role === 'guard') return guard(f)
    if (whole) return driveWhole(f)
    const was = scale, wasShed = shed, changed = drivePaced(f)
    // (A visit to the floor is a question, not trouble: its drop holds no raise back.)
    if (visiting === 0 && (scale < was - 1e-6 || shed > wasShed)) troubleMs = downMs = 0
    return changed
  }

  return {
    get role() { return role },
    get turn() { return turn },
    resetCostOrigin,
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
    get floor() { return pinnedReason ? scale : crispFloor() },
    get activeFloor() { return pinnedReason ? scale : floor() },
    get crispFloor() { return crispFloor() },
    get emergency() { return emergencyActive },
    get lateShare() { return late },
    get slowLateShare() { return miss },
    get range() { return r },
    get pinned() { return pinnedReason !== null },
    get pinnedReason() { return pinnedReason },
    setRange(next: GovernorRange, fresh = false) {
      resetCostOrigin()
      const lo = crispFloor(), hi = ceiling(), em = emergencyFloor()
      r = next
      // A new floor or ceiling (another tier, another upscaler) is another machine to the floor's verdict: it is asked afresh.
      if (fresh || Math.abs(crispFloor() - lo) > 1e-6 || Math.abs(ceiling() - hi) > 1e-6 || Math.abs(emergencyFloor() - em) > 1e-6) {
        if (visiting > 0) shed = savedShed
        emergencyActive = false; emergencyRunMs = 0; emergencyCalmMs = 0; emergencyRetryMs = c.emergencyProbeMs; sinceEmergencyExitMs = 1e9
        settle()
        sinceVisit = 1e9
      }
      // (Another tier: a reading still waiting was the old picture's, and so were the late frames averaged.)
      if (fresh) { pending = false; late = 0; miss = 0; measureIn = 0; measuredStep = -1; shedRun = 0 }
      if (fresh) shed = 0
      else shed = activeShedIndex(shed) + 1
      if (!pinnedReason) scale = clamp(scale, floor(), ceiling())
    },
    setRole(next: 'drive' | 'guard', startAtFloor = false) {
      if (next === wantRole && role !== 'off' && !startAtFloor) return
      wantRole = next
      if (pinnedReason) return
      resetCostOrigin()
      role = next
      shed = 0; late = 0; miss = 0; missRun = 0; calmRun = 0; raiseRun = 0; overMinRun = 0; shedRun = 0; restoreRun = 0; measureIn = 0; measuredStep = -1
      emergencyActive = false; emergencyRunMs = 0; emergencyCalmMs = 0; emergencyRetryMs = c.emergencyProbeMs; sinceEmergencyExitMs = 1e9
      settle()
      // Quality rests at its ceiling; Performance starts from where it was (or its floor on an exhausted fallback lock) and finds its level.
      scale = next === 'guard' ? ceiling() : startAtFloor ? floor() : clamp(scale, floor(), ceiling())
      sinceChange = 1e6
    },
    pin(at: number, reason: PinReason = 'external') {
      if (!(Number.isFinite(at) && at > 0)) throw new RangeError('A pinned scale must be positive and finite')
      resetCostOrigin()
      pinnedReason = reason
      role = 'off'
      shed = 0
      scale = at
      emergencyActive = false; emergencyRunMs = 0; emergencyCalmMs = 0; emergencyRetryMs = c.emergencyProbeMs; sinceEmergencyExitMs = 1e9
      settle()
    },
    unpin() {
      if (!pinnedReason) return
      resetCostOrigin()
      pinnedReason = null
      role = wantRole
      scale = clamp(snap(scale), floor(), ceiling())
      sinceChange = 1e6
    },
    sample(at: number, scaledMs: number, fixedMs: number, frameMs?: number, sampleAge = 0) {
      if (!(Number.isFinite(at) && Number.isFinite(scaledMs) && Number.isFinite(fixedMs))) return
      pWhole = frameMs !== undefined && Number.isFinite(frameMs) && frameMs > 0
      pAge = sampleAge
      // (The whole frame: the march's span cannot be more of it than all.)
      pending = true; pScale = at; pFrame = pWhole ? (frameMs as number) : 0
      pScaled = pWhole ? Math.min(scaledMs, pFrame) : scaledMs
      pFixed = pWhole ? pFrame - pScaled : Math.max(0, fixedMs)
    },
    frame(f: GovernorFrame): boolean {
      ++turn
      const wasScale = scale, wasShed = shed, wasVisiting = visiting > 0
      const changed = step(f)
      if (f.arriving || role !== 'drive' || wasVisiting || visiting > 0) resetCostOrigin()
      else if (scale !== wasScale || shed !== wasShed) {
        const measuring = whole && scale === wasScale && shed > wasShed && measuredStep === shed - 1 && measureIn > 0
        priorRunStart = measuring && lastTagged && lastOrigin >= runStart && turn - lastOrigin <= c.freshFrames ? runStart : 0
        runStart = turn
        waitingForCosts = false
        oldReference = 0; oldFit = false; newReadings = 0
      }
      if (lock() !== lockWas) { lockWas = lock(); lockChanges++ }
      return changed
    },
  }
}

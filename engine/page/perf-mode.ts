// Quality vs Performance, frame pacing, and where the world is streamed ahead (#651 follow-up).
//
// Pure and import-free so the page, the far model, a worker and a Node test all read the same numbers.
//   Tiers:    `phone | tablet | desktop | ultra | xr` (bay.ts `BUDGETS` owns every memory cap; this owns the clock).
//   Modes:    `quality` is a locked 30 fps with a calibrated 180 degree shutter's motion blur; `performance` is 60+ fps.
//             XR has no 30 fps: a headset below its stereo floor is sick-making, so both modes hold >= 72 fps and blur is off.
//   Pacing:   `createFixedStep` runs the sim at 120/240 Hz in fixed steps and says how far between two sim states the
//             picture is (render interpolation); `createFramePacer` caps drawing at the mode's rate without drifting.
//   Streaming: `lookahead` shifts the prefetch centre forward along the velocity (up to ~350-500 m at 150 mph).
// Strictly erasable TypeScript (Node strips the types): no enums, namespaces or parameter properties.

export type BudgetTier = 'phone' | 'tablet' | 'desktop' | 'ultra' | 'xr'
export type PerfMode = 'quality' | 'performance'

/** The frame the look (glow.ts `GlowLookInput.motionBlur`, `motionBlurMaxPx`) is given, with its clamps (`0..1`, `4..48`). */
export interface MotionBlurLook { readonly motionBlur: number; readonly motionBlurMaxPx: number }

export interface PerfProfile {
  readonly tier: BudgetTier
  readonly mode: PerfMode
  /** Frames drawn a second the pacer allows (`quality`: a locked cap; `performance`: the display's rate, up to this). */
  readonly targetFps: number
  /** Whether `targetFps` is a lock (frames are held back to it) or a ceiling the display's own rate reaches first. */
  readonly locked: boolean
  /** The lowest rate the tier may fall to before the page should shed load (XR: the stereo comfort floor). */
  readonly floorFps: number
  /** Fixed physics/world steps a second, decoupled from drawing (`createFixedStep`). */
  readonly simHz: number
  /** Camera shutter angle in degrees the blur is calibrated to (`0` = none). */
  readonly shutterAngle: number
  /** What to give the look's `motionBlur` / `motionBlurMaxPx`, calibrated to `shutterAngle`. */
  readonly look: MotionBlurLook
}

/** Motion blur strength for a shutter: the velocity buffer is a rendered frame's travel, so a `angle` degree shutter blurs `angle / 360` of it. */
export const shutterBlur = (shutterAngle: number): number => Math.max(0, Math.min(1, shutterAngle / 360))

const MAX_PX_LO = 4, MAX_PX_HI = 48
const blurLook = (shutterAngle: number, maxPx: number): MotionBlurLook =>
  shutterAngle > 0 ? { motionBlur: shutterBlur(shutterAngle), motionBlurMaxPx: Math.max(MAX_PX_LO, Math.min(MAX_PX_HI, maxPx)) } : { motionBlur: 0, motionBlurMaxPx: 24 }

interface TierPace {
  readonly simHz: number
  readonly quality: { readonly fps: number; readonly locked: boolean; readonly floor: number; readonly shutter: number; readonly maxPx: number }
  readonly performance: { readonly fps: number; readonly locked: boolean; readonly floor: number; readonly shutter: number; readonly maxPx: number }
}
/**
 * Per tier: the sim rate and each mode's pace. A 180 degree shutter at a locked 30 fps exposes 1/60 s (film's look, and
 * what the 30 fps picture needs to read as smooth); the 60+ fps mode needs less (90 degrees, 1/240 s at 60 fps).
 * A phone draws no blur in `performance` to spare the pass. XR draws none at all and never locks below 72 fps.
 */
export const PACE: Readonly<Record<BudgetTier, TierPace>> = {
  phone: { simHz: 60, quality: { fps: 30, locked: true, floor: 24, shutter: 180, maxPx: 24 }, performance: { fps: 60, locked: false, floor: 30, shutter: 0, maxPx: 16 } },
  tablet: { simHz: 60, quality: { fps: 30, locked: true, floor: 24, shutter: 180, maxPx: 28 }, performance: { fps: 60, locked: false, floor: 30, shutter: 90, maxPx: 16 } },
  desktop: { simHz: 120, quality: { fps: 30, locked: true, floor: 30, shutter: 180, maxPx: 32 }, performance: { fps: 60, locked: false, floor: 45, shutter: 90, maxPx: 20 } },
  ultra: { simHz: 240, quality: { fps: 30, locked: true, floor: 30, shutter: 180, maxPx: 36 }, performance: { fps: 120, locked: false, floor: 60, shutter: 90, maxPx: 24 } },
  xr: { simHz: 120, quality: { fps: 72, locked: true, floor: 72, shutter: 0, maxPx: 4 }, performance: { fps: 90, locked: false, floor: 72, shutter: 0, maxPx: 4 } },
}

/** The profile for a tier and mode. */
export function perfProfile(tier: BudgetTier, mode: PerfMode): PerfProfile {
  const t = PACE[tier], m = t[mode]
  return { tier, mode, targetFps: m.fps, locked: m.locked, floorFps: m.floor, simHz: t.simHz, shutterAngle: m.shutter, look: blurLook(m.shutter, m.maxPx) }
}

/** `performance` unless a stored choice says `quality`: the default every tier opens in. */
export const DEFAULT_MODE: PerfMode = 'performance'
export const parseMode = (said: unknown): PerfMode | null => (said === 'quality' || said === 'performance' ? said : null)
const KEY = 'vw.perfmode'
/** Reads the stored mode (`storage` is the save's `save.prefs` on the page, a Map-backed stand-in in a check); a blocked or empty store is the default. */
export function readMode(storage: { getItem(k: string): string | null } | null | undefined): PerfMode {
  try { return parseMode(storage?.getItem(KEY)) ?? DEFAULT_MODE } catch { return DEFAULT_MODE }
}
/** Stores the mode; says whether it was kept (private windows refuse). */
export function writeMode(mode: PerfMode, storage: { setItem(k: string, v: string): void } | null | undefined): boolean {
  try { if (!storage) return false; storage.setItem(KEY, mode); return true } catch { return false }
}

/** A tier the player (or QA) picked, or `auto`: the hardware decides (bay.ts `budgetTierFor`). */
export type TierChoice = BudgetTier | 'auto'
export const TIER_NAMES: readonly BudgetTier[] = ['phone', 'tablet', 'desktop', 'ultra', 'xr']
export const parseTier = (said: unknown): TierChoice | null => (said === 'auto' || (TIER_NAMES as readonly unknown[]).includes(said) ? (said as TierChoice) : null)
const TIER_KEY = 'vw.tier'
/** The saved tier choice; `auto` when none is saved, it is not a tier, or the store is blocked. */
export function readTier(storage: { getItem(k: string): string | null } | null | undefined): TierChoice {
  try { return parseTier(storage?.getItem(TIER_KEY)) ?? 'auto' } catch { return 'auto' }
}
/** Saves the tier choice (`auto` clears it); says whether it was kept. */
export function writeTier(tier: TierChoice, storage: { setItem(k: string, v: string): void; removeItem?(k: string): void } | null | undefined): boolean {
  try {
    if (!storage || parseTier(tier) === null) return false
    if (tier === 'auto' && storage.removeItem) storage.removeItem(TIER_KEY); else storage.setItem(TIER_KEY, tier)
    return true
  } catch { return false }
}

// ---------------------------------------------------------------------------------------------------------------
// Frame pacing

export interface FramePacer {
  /** Milliseconds between frames at the cap. */
  readonly interval: number
  /** The display's refresh period the pacer has learned, ms. */
  readonly period: number
  /** True when a frame is due at `nowMs` (and counts it): call once per display refresh (`requestAnimationFrame`). */
  due(nowMs: number): boolean
  /** Forget the schedule (after the tab was hidden, or the mode changed). */
  reset(): void
}
/**
 * Caps drawing at `fps` by choosing which display refresh each frame is drawn on (#704). The pacer learns the refresh
 * period from the timestamps it is handed (the shortest steady gap between calls, so a 120 Hz panel is found within a
 * few refreshes) and admits the first refresh within half a period of the frame's due time:
 *   - on time (within half a period either side): admitted, and the next frame is due one interval later, nudged a
 *     tenth of the way towards the refresh actually taken, so the schedule follows the display's real rate and never
 *     drifts into its refreshes' jitter (the old 2 ms slack against Gate 1's measured 1.07 ms sd of rAF jitter skipped
 *     a refresh in 110 of 1,799 intervals of tiers-streaming.mjs's jittered display);
 *   - late (the due refresh was never offered: the GPU or the main thread was behind): admitted, and the schedule
 *     restarts from it. A late frame is never followed by a short catch-up frame (50 ms then 17 ms at 30 on 60 Hz),
 *     which gave the GPU half a budget and made the next frame late too;
 *   - early (more than half a period before the due time): let go by.
 * `fps` at or above the display's rate (or `0`) draws every refresh.
 */
export function createFramePacer(fps: number): FramePacer {
  const interval = fps > 0 && Number.isFinite(fps) ? 1000 / fps : 0
  /** The display's refresh period, learned from the gaps between calls (60 Hz until it is seen). */
  let period = 1000 / 60
  let next = -Infinity
  let lastCall = -Infinity
  return {
    interval,
    get period() { return period },
    due(nowMs: number): boolean {
      if (interval === 0) return true
      const gap = nowMs - lastCall
      lastCall = nowMs
      // A gap of one refresh (not a throttled or skipped run of several) refines the period.
      if (gap > 2 && gap < period * 1.5) period += (gap - period) * 0.25
      if (next === -Infinity) { next = nowMs + interval; return true }
      const half = Math.min(period, interval) * 0.5
      const late = nowMs - next
      if (late < -half) return false
      next = late > period * 0.75 ? nowMs + interval : next + interval + late * 0.1
      return true
    },
    reset() { next = -Infinity },
  }
}

export interface FixedStepResult {
  /** Sim steps to run this frame, each `dt` seconds. */
  readonly steps: number
  /** Seconds per step. */
  readonly dt: number
  /** How far the picture is from the last sim state toward the next, `0..1`: blend `previous -> current` by it. */
  readonly alpha: number
  /** Whole steps thrown away this frame because the page fell more than `maxSteps` behind. */
  readonly dropped: number
}
export interface FixedStep {
  readonly hz: number
  readonly dt: number
  /** Feeds a frame's elapsed milliseconds; says how many fixed steps to run and how far to interpolate. */
  advance(frameMs: number): FixedStepResult
  reset(): void
}
/**
 * "Fix your timestep": the sim runs at exactly `simHz` (120 or 240) whatever the frame rate, so a car's suspension
 * and a rigid body behave the same at 30 fps as at 120, and the picture blends the last two sim states by `alpha`.
 * A frame longer than `maxFrameMs` is clamped (a tab coming back is not a 40 second step), and more than `maxSteps`
 * steps in one frame are dropped, not run (the spiral of death: more steps make the next frame longer).
 */
export function createFixedStep(simHz: number, maxFrameMs = 100, maxSteps = Math.max(1, Math.ceil((simHz * maxFrameMs) / 1000))): FixedStep {
  const stepMs = 1000 / simHz, dt = 1 / simHz
  let acc = 0
  return {
    hz: simHz,
    dt,
    advance(frameMs: number): FixedStepResult {
      acc += Math.max(0, Math.min(maxFrameMs, frameMs))
      let steps = Math.floor(acc / stepMs + 1e-9), dropped = 0
      if (steps > maxSteps) { dropped = steps - maxSteps; steps = maxSteps }
      acc = Math.max(0, acc - (steps + dropped) * stepMs)
      return { steps, dt, alpha: Math.min(1, acc / stepMs), dropped }
    },
    reset() { acc = 0 },
  }
}

/** `previous + (current - previous) * alpha`, written into `out` (render interpolation of a position, a velocity, a quaternion's parts). */
export function blend(previous: ArrayLike<number>, current: ArrayLike<number>, alpha: number, out: number[] | Float32Array | Float64Array): void {
  for (let i = 0; i < out.length; i++) out[i] = previous[i] + (current[i] - previous[i]) * alpha
}

// ---------------------------------------------------------------------------------------------------------------
// Velocity-biased streaming

/** Cells are 10 cm: world positions and the distances below are in cells. */
export const CELLS_PER_M = 10
/** What a tier's lookahead is asked in (bay.ts `BUDGETS.<tier>.lookaheadSeconds`, `lookaheadMaxM`). */
export interface LookaheadParams { readonly seconds: number; readonly maxM: number }
export interface Lookahead {
  /** Offset to add to the eye to get the prefetch centre, cells. */
  readonly dx: number
  readonly dz: number
  /** Its length in metres (`0` when slow). */
  readonly metres: number
  /** Speed on the ground in metres a second. */
  readonly speed: number
}
export const NO_LOOKAHEAD: Lookahead = { dx: 0, dz: 0, metres: 0, speed: 0 }
/** Below this the eye is walking or parked and nothing is biased; it fades in to `FULL_AT` so a crawl does not twitch the centre. */
const BIAS_FROM = 6, FULL_AT = 14
/**
 * The prefetch centre's shift, forward along the velocity (cells a second, x and z): `speed * seconds` metres, no
 * further than `maxM` (the tier's streaming share), and faded in between 6 m/s (13 mph) and 14 m/s (31 mph). At 150 mph
 * (67 m/s) a desktop looks 402 m ahead, an ultra 469 m and an XR headset 369 m; a phone's 150 m cap is its whole spare budget.
 */
export function lookahead(vx: number, vz: number, params: LookaheadParams): Lookahead {
  const speed = Math.hypot(vx, vz) / CELLS_PER_M
  if (!(speed > BIAS_FROM) || !Number.isFinite(speed)) return NO_LOOKAHEAD
  const fade = Math.min(1, (speed - BIAS_FROM) / (FULL_AT - BIAS_FROM))
  const metres = Math.min(params.maxM, speed * params.seconds) * fade
  const k = (metres * CELLS_PER_M) / (speed * CELLS_PER_M)
  return { dx: vx * k, dz: vz * k, metres, speed }
}

export interface VelocityTracker {
  /** Feeds the eye's place (cells) at `nowMs`; returns the smoothed velocity in cells a second. Repeated calls in one frame change nothing. */
  update(x: number, z: number, nowMs: number): readonly [number, number]
  reset(): void
}
/**
 * Smooths the eye's velocity from its positions (exponential, `tauMs`), and forgets it across a jump (a teleport, a
 * camera cut, a tab coming back after `gapMs`, or a speed past `maxSpeed` m/s) so the centre never swings toward where
 * the eye was sent.
 */
export function createVelocityTracker(tauMs = 400, gapMs = 500, maxSpeed = 400): VelocityTracker {
  let px = NaN, pz = NaN, pt = NaN, vx = 0, vz = 0
  const v: [number, number] = [0, 0]
  return {
    update(x: number, z: number, nowMs: number): readonly [number, number] {
      const dt = nowMs - pt
      if (!(dt >= 0)) { px = x; pz = z; pt = nowMs; vx = vz = 0 }
      else if (dt >= 1) {
        if (dt > gapMs || Math.hypot(x - px, z - pz) / (dt / 1000) > maxSpeed * CELLS_PER_M) { vx = vz = 0 }
        else {
          const a = 1 - Math.exp(-dt / tauMs)
          vx += ((x - px) / (dt / 1000) - vx) * a
          vz += ((z - pz) / (dt / 1000) - vz) * a
        }
        px = x; pz = z; pt = nowMs
      }
      v[0] = vx; v[1] = vz
      return v
    },
    reset() { px = pz = pt = NaN; vx = vz = 0 },
  }
}

// Vehicle-agnostic 5-tier sculpted-car LOD planner, timer-driven complementary cross-fade state machine,
// and two-file (`_base.vlod` + on-demand `_hi.glb`) streaming/eviction controller (#2161, #2163).
// Pure TypeScript with zero WebGPU or DOM dependencies so Node tests and browser runtime share one owner.
import { SCULPTED_LOD_COUNT } from './sculpted-car-decode.ts'

export const SCULPTED_LOD_CULLED = SCULPTED_LOD_COUNT
export const SCULPTED_LOD_FADE_SEC = 0.25
export const SCULPTED_LOD_CAMERA_CUT_M = 12
export const SCULPTED_LOD_MAX_L0_CARS = 2

// Distance thresholds in meters with hysteresis bands so cameras hovering on a boundary never oscillate.
// enter[k]: switch finer to tier k when dist < enter[k]
// exit[k]:  switch coarser from tier k when dist > exit[k]
export const SCULPTED_LOD_ENTER_M: readonly number[] = Object.freeze([15, 30, 65, 135, 450])
export const SCULPTED_LOD_EXIT_M: readonly number[] = Object.freeze([18, 36, 78, 160, 510])

// Two-file streaming hysteresis thresholds for on-demand `<id>_hi.glb` (L0).
export const SCULPTED_HI_STREAM_IN_M = 24
export const SCULPTED_HI_EVICT_OUT_M = 40
export const SCULPTED_HI_EVICT_HOLD_SEC = 4.0
export const SCULPTED_HI_RETRY_SEC = 60.0
export const SCULPTED_HI_RETRY_HERO_SEC = 5.0

export type SculptedHiStreamState = 'unloaded' | 'loading' | 'resident' | 'error'

export interface SculptedHiStreamTracker {
  state: SculptedHiStreamState
  farSeconds: number
  errorSeconds: number
  loads: number
  evictions: number
  lastActionSec: number
}

export function createSculptedHiStreamTracker(): SculptedHiStreamTracker {
  return { state: 'unloaded', farSeconds: 0, errorSeconds: 0, loads: 0, evictions: 0, lastActionSec: 0 }
}

/**
 * Pure two-file streaming planner for `<id>_hi.glb` (L0).
 * - Requests `'load'` when a hero/driven car exists or any instance enters `streamInM` (24 m).
 * - Recovers from transient `'error'` states after a backoff (`retryHeroSec` for hero/driven cars, `retrySec` otherwise).
 * - Requests `'evict'` only when resident, no hero car exists, and every instance has remained
 *   beyond `evictOutM` (40 m) for at least `evictHoldSec` (4.0 s).
 */
export function stepSculptedHiStream(
  tracker: SculptedHiStreamTracker,
  nearestDistM: number,
  hasHero: boolean,
  dtSec: number,
  nowSec: number,
  opts: {
    readonly streamInM?: number
    readonly evictOutM?: number
    readonly evictHoldSec?: number
    readonly retrySec?: number
    readonly retryHeroSec?: number
    readonly allowEvict?: boolean
  } = {},
): 'none' | 'load' | 'evict' {
  const streamInM = opts.streamInM ?? SCULPTED_HI_STREAM_IN_M
  const evictOutM = opts.evictOutM ?? SCULPTED_HI_EVICT_OUT_M
  const evictHoldSec = opts.evictHoldSec ?? SCULPTED_HI_EVICT_HOLD_SEC
  const retrySec = opts.retrySec ?? SCULPTED_HI_RETRY_SEC
  const retryHeroSec = opts.retryHeroSec ?? SCULPTED_HI_RETRY_HERO_SEC
  const allowEvict = opts.allowEvict ?? true
  const dt = Math.max(0, Number.isFinite(dtSec) ? dtSec : 0)
  if (tracker.state === 'error') {
    tracker.errorSeconds += dt
    const backoff = hasHero ? retryHeroSec : retrySec
    if (tracker.errorSeconds >= backoff) {
      tracker.state = 'unloaded'
      tracker.errorSeconds = 0
    } else {
      return 'none'
    }
  } else {
    tracker.errorSeconds = 0
  }
  const wantHi = hasHero || nearestDistM < streamInM
  if (wantHi) {
    tracker.farSeconds = 0
    if (tracker.state === 'unloaded') {
      tracker.state = 'loading'
      tracker.loads++
      tracker.lastActionSec = nowSec
      return 'load'
    }
    return 'none'
  }
  if (tracker.state === 'resident' && allowEvict && nearestDistM > evictOutM) {
    tracker.farSeconds += dt
    if (tracker.farSeconds >= evictHoldSec) {
      tracker.state = 'unloaded'
      tracker.farSeconds = 0
      tracker.evictions++
      tracker.lastActionSec = nowSec
      return 'evict'
    }
  } else if (nearestDistM <= evictOutM) {
    tracker.farSeconds = 0
  }
  return 'none'
}

/** Raw tier for distance `distM` with no hysteresis (first-seen or camera-cut snap). */
export function rawSculptedTierForDistance(distM: number): number {
  for (let k = 0; k < SCULPTED_LOD_COUNT; k++) {
    if (distM < SCULPTED_LOD_ENTER_M[k]) return k
  }
  return SCULPTED_LOD_CULLED
}

/**
 * Hysteretic tier picker: keeps `prev` while `distM` stays inside its `[enter, exit]` band,
 * preventing rapid LOD oscillation when a camera weaves across a threshold.
 */
export function hystereticSculptedTierFor(distM: number, prev: number): number {
  if (prev < 0 || prev > SCULPTED_LOD_CULLED) return rawSculptedTierForDistance(distM)
  let tier = prev
  while (tier > 0 && distM < SCULPTED_LOD_ENTER_M[tier - 1]) tier--
  while (tier < SCULPTED_LOD_CULLED && distM > SCULPTED_LOD_EXIT_M[tier]) tier++
  return tier
}

/** Cascade-grouped shadow tier picker: cascade 0 uses L2 (<25m) / L3 (<90m) / L4 (>=90m); cascade 1 uses L3/L4. */
export function sculptedShadowTierFor(distM: number, cascade: 0 | 1): number {
  if (cascade === 0) return distM < 25 ? 2 : distM < 90 ? 3 : 4
  return distM < 90 ? 3 : 4
}

export interface SculptedLodInput {
  readonly key: number
  readonly distM: number
  readonly visible: boolean
  readonly isHero: boolean
  readonly forceTier?: number
}

export interface SculptedCarLodState {
  tier: number
  fromTier: number
  t: number
  lastFrame: number
}

export interface SculptedLodDraw {
  readonly key: number
  readonly index: number
  readonly tier: number
  /** `0` = settled Early-Z opaque, `-1` = outgoing dither, `+1` = incoming dither. */
  readonly mode: -1 | 0 | 1
  /** Cut threshold `1 - t` in `(0, 1)`. Outgoing keeps `mask < cut`; incoming keeps `mask >= cut`. */
  readonly cut: number
  readonly distM: number
}

export interface SculptedLodFramePlan {
  readonly settled: readonly SculptedLodDraw[]
  readonly fading: readonly SculptedLodDraw[]
  readonly byTier: readonly number[]
  readonly activeTransitions: number
  readonly l0HeldAtL1: number
  readonly nearestDistM: number
  readonly hasHero: boolean
}

export class SculptedLodController {
  readonly states: Map<number, SculptedCarLodState> = new Map()
  private frame = 0
  fadeSec: number
  readonly maxL0: number

  constructor(opts: { readonly fadeSec?: number; readonly maxL0?: number } = {}) {
    this.fadeSec = opts.fadeSec ?? SCULPTED_LOD_FADE_SEC
    this.maxL0 = opts.maxL0 ?? SCULPTED_LOD_MAX_L0_CARS
  }

  reset(): void {
    this.states.clear()
  }

  /**
   * Advances per-car hysteretic LOD targets and timer-driven cross-fades for one frame.
   * - `hiReady`: true only when `<id>_hi.glb` (L0) is resident on GPU; while false, L0 requests hold L1.
   * - `dtSec`: frame delta time in seconds (drives `t: 0 -> 1` strictly by timer, never raw distance).
   * - `cameraCut`: snaps immediately without dithered ghosting across teleports or cuts.
   */
  step(
    cars: readonly SculptedLodInput[],
    opts: {
      readonly hiReady: boolean
      readonly dtSec: number
      readonly cameraCut?: boolean
      readonly maxTier?: number
      readonly fadeEnabled?: boolean
    },
  ): SculptedLodFramePlan {
    this.frame++
    const dt = Math.max(0, Math.min(0.1, Number.isFinite(opts.dtSec) ? opts.dtSec : 1 / 60))
    const hiReady = opts.hiReady
    const cameraCut = Boolean(opts.cameraCut)
    const maxTier = Math.max(0, Math.min(SCULPTED_LOD_COUNT - 1, opts.maxTier ?? (SCULPTED_LOD_COUNT - 1)))
    const fadeEnabled = opts.fadeEnabled ?? true

    let nearestDistM = Infinity
    let hasHero = false
    let l0HeldAtL1 = 0

    const desired = new Int8Array(cars.length)
    const l0Candidates: { idx: number; score: number }[] = []

    for (let i = 0; i < cars.length; i++) {
      const c = cars[i]
      if (c.distM < nearestDistM) nearestDistM = c.distM
      if (c.isHero) hasHero = true

      const st = this.states.get(c.key)
      let want: number
      if (c.forceTier !== undefined && c.forceTier >= 0) {
        want = Math.min(SCULPTED_LOD_CULLED, c.forceTier)
      } else if (c.isHero) {
        want = 0
      } else {
        want = hystereticSculptedTierFor(c.distM, st ? st.tier : -1)
      }
      if (want < SCULPTED_LOD_CULLED && want > maxTier) want = maxTier

      if (want === 0) {
        if (!hiReady) {
          want = Math.min(1, maxTier)
          l0HeldAtL1++
        } else if (c.forceTier === 0) {
          // Explicit inspection / ablation override bypasses the global L0 cap.
        } else if (c.visible || c.isHero) {
          // Hero wins L0; existing L0 holders receive a 0.85x tie-break hysteresis bonus.
          const score = c.isHero ? -1e9 + c.distM : c.distM * (st && st.tier === 0 ? 0.85 : 1.0)
          l0Candidates.push({ idx: i, score })
        } else if (st && st.tier === 0) {
          // Off-screen L0 holders keep L0 behind visible/hero cars while room remains under maxL0,
          // avoiding a redundant L1 -> L0 re-fade when the camera turns back.
          l0Candidates.push({ idx: i, score: 1e6 + c.distM })
        } else {
          want = Math.min(1, maxTier)
        }
      }
      desired[i] = want
    }

    if (l0Candidates.length > this.maxL0) {
      l0Candidates.sort((a, b) => a.score - b.score)
      for (let k = this.maxL0; k < l0Candidates.length; k++) {
        desired[l0Candidates[k].idx] = Math.min(1, maxTier)
      }
    }

    const settled: SculptedLodDraw[] = []
    const fading: SculptedLodDraw[] = []
    const byTier = [0, 0, 0, 0, 0, 0]
    let activeTransitions = 0
    const stepT = this.fadeSec > 0 ? dt / this.fadeSec : 1

    for (let i = 0; i < cars.length; i++) {
      const c = cars[i]
      const target = desired[i]
      let st = this.states.get(c.key)
      if (!st || cameraCut || !fadeEnabled || st.lastFrame < this.frame - 2) {
        st = { tier: target, fromTier: -1, t: 1, lastFrame: this.frame }
        this.states.set(c.key, st)
      } else {
        st.lastFrame = this.frame
        if (!hiReady) {
          if (st.fromTier === 0) { st.fromTier = -1; st.t = 1 }
          if (st.tier === 0) { st.tier = Math.min(1, maxTier); st.fromTier = -1; st.t = 1 }
        }
        if (st.fromTier < 0) {
          if (target !== st.tier) {
            st.fromTier = st.tier
            st.tier = target
            st.t = Math.min(1, stepT)
            if (st.t >= 1) { st.fromTier = -1; st.t = 1 }
          }
        } else {
          if (target === st.fromTier) {
            const prevFrom = st.fromTier
            st.fromTier = st.tier
            st.tier = prevFrom
            st.t = Math.max(0, Math.min(1, 1 - st.t + stepT))
          } else if (target !== st.tier) {
            st.fromTier = st.t >= 0.5 ? st.tier : st.fromTier
            st.tier = target
            st.t = Math.min(1, stepT)
          } else {
            st.t = Math.min(1, st.t + stepT)
          }
          if (st.t >= 1) {
            st.fromTier = -1
            st.t = 1
          }
        }
      }

      if (!c.visible) continue
      byTier[st.tier]++
      if (st.fromTier < 0) {
        if (st.tier < SCULPTED_LOD_CULLED) {
          settled.push({ key: c.key, index: i, tier: st.tier, mode: 0, cut: 0, distM: c.distM })
        }
      } else {
        activeTransitions++
        const cut = Math.max(0.0001, Math.min(0.9999, 1 - st.t))
        if (st.fromTier < SCULPTED_LOD_CULLED) {
          fading.push({ key: c.key, index: i, tier: st.fromTier, mode: -1, cut, distM: c.distM })
        }
        if (st.tier < SCULPTED_LOD_CULLED) {
          fading.push({ key: c.key, index: i, tier: st.tier, mode: 1, cut, distM: c.distM })
        }
      }
    }

    if (this.states.size > cars.length + 16) {
      for (const [k, st] of this.states) {
        if (st.lastFrame < this.frame - 10) this.states.delete(k)
      }
    }

    return { settled, fading, byTier, activeTransitions, l0HeldAtL1, nearestDistM, hasHero }
  }
}

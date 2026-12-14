// The frame loop's time budgets, as plain functions of the pacing and the drive: the sun maps' share of a frame, the
// governor's target and what a frame may spend taking world columns.
import { REFRESH_MIN_MS } from '../../../../../engine/page/perf-mode.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'

/** Share of each moving frame's GPU budget reserved for sun shadow map tiles (#73). */
export const SUN_SHARE = 1 / 12

/**
 * Computes the governor's target frame budget (ms) from display/target pacing rather than observed `screenMs`,
 * so GPU-bound 70-88 ms rAF gaps never inflate `budget` and convince `res-governor` that 80 ms/frame is healthy.
 * `pacing.interval` is the mode's own frame: where the governor holds the pacer to a lower rate (`lockMs`, #941) the
 * budget is still the mode's, and the governor fits the picture to its own `paceMs`.
 */
export function governorBudgetMs(pacing: Pick<PacingFeature, 'interval' | 'refreshMs' | 'refreshKnown' | 'rate' | 'mode'>): number {
  const target = pacing.interval > 0 ? pacing.interval : pacing.refreshMs
  const lowLock = pacing.mode === 'quality' || (pacing.rate > 0 && pacing.rate <= 45)
  const cap = !pacing.refreshKnown && !lowLock ? 1000 / 60 + 0.01 : lowLock ? 1000 / 20 + 0.01 : 1000 / 30 + 0.01
  return Math.max(REFRESH_MIN_MS, Math.min(target, cap))
}

/** Scales post-boot column upload budget gently from 2.0 ms up to 3.25 ms during fast driving backlogs. */
export function worldTakeBudgetMs(eyeSpeed: number, wanted: number): number {
  if (!(eyeSpeed > 6) || wanted <= 8) return 2.0
  const speedShare = Math.min(1, (eyeSpeed - 6) / 24)
  const backlogShare = Math.min(1, (wanted - 8) / 48)
  return 2.0 + 1.25 * speedShare * backlogShare
}

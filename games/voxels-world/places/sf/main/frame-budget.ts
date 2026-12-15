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

/**
 * Scales post-boot column upload budget gently during fast driving backlogs.
 * Phones cap the main-thread upload slice (`1.0..1.5 ms`, vs `2.0..3.25 ms` on desktop) so 4-core
 * mobile SoCs sharing workers with rAF do not spike into 25-40 ms driving frame stalls (#1797).
 */
export function worldTakeBudgetMs(eyeSpeed: number, wanted: number, phone = false): number {
  const base = phone ? 1.0 : 2.0
  const extra = phone ? 0.5 : 1.25
  if (!(eyeSpeed > 6) || wanted <= 8) return base
  const speedShare = Math.min(1, (eyeSpeed - 6) / 24)
  const backlogShare = Math.min(1, (wanted - 8) / 48)
  return base + extra * speedShare * backlogShare
}

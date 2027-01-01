// Whom the smoke plume is thinned for (#3196): how far the eye is from the player on foot it stands behind, for
// `GpuSmokeGrid.record`. 0 where there is no such player: in first person, riding, in free flight.
import type { PlayHooks } from '../../../../../engine/page/main/types.ts'

/** A chest over its feet (cells), and how fast the thinning comes and goes where the eye stays behind (a second). */
const CHEST = 12, EASE = 8

export interface SmokeRunnerHooks {
  readonly me: Pick<PlayHooks['me'], 'view' | 'scoped' | 'visible'> & { readonly figure: { readonly at: readonly number[] } }
  readonly alive: { readonly riding: unknown }
}

/**
 * Cells from the eye to the chest, called once a frame the plume is drawn. It follows the eye at once. Getting into a car
 * or flying off keeps the eye behind, so there it eases to 0, which draws the thinned part in to the lens; first person is a cut.
 */
export function createSmokeRunner(): (hooks: SmokeRunnerHooks | null, eye: readonly number[], dt: number, cut?: boolean) => number {
  let share = -1, gap = 0
  return (hooks, eye, dt, cut = false) => {
    const me = hooks?.me
    if (!me || me.view === 'head' || me.scoped) return share = 0
    const on = me.visible && !hooks.alive.riding ? 1 : 0, at = me.figure.at
    if (on) gap = Math.hypot(at[0] - eye[0], at[1] + CHEST - eye[1], at[2] - eye[2])
    share = cut || share < 0 ? on : share + (on - share) * (1 - Math.exp(-EASE * Math.max(0, dt)))
    if (!on && share < 0.01) share = 0
    return share * gap
  }
}

// Whom the smoke plume is thinned for (#3196): how far the eye is from the player on foot it stands behind, for
// `GpuSmokeGrid.record`. Worked out anew each frame the plume is drawn, which most frames do not.
import type { PlayHooks } from '../../../../../engine/page/main/types.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { film } from './film.ts'

/** A chest over its feet, and the furthest from them a drawn one is: further, it is left from an earlier frame (cells). */
const CHEST = 12, REACH = 24

export interface SmokeRunnerHooks {
  readonly me: Pick<PlayHooks['me'], 'view' | 'scoped' | 'visible' | 'chest' | 'carEntryPose'> & { readonly figure: { readonly at: readonly number[] } }
  readonly alive: { readonly riding: unknown }
}

/**
 * Cells from the eye to the player's chest, or 0 where this frame is not seen from behind a player on foot: another
 * camera has it, or their body is not in it. `people`: who draws the people of this frame, null in one that
 * draws none or that a `CameraShot` has.
 */
export function smokeRunner(hooks: SmokeRunnerHooks | null, eye: readonly number[], people: Pick<People, 'hideOwn'> | null): number {
  const me = hooks?.me
  if (!me || !people || people.hideOwn || film.lens || hooks.alive.riding || me.carEntryPose || me.view === 'head' || me.scoped || !me.visible) return 0
  const [x, y, z] = me.figure.at, c = me.chest
  return c && Math.hypot(c[9] - x, c[10] - y, c[11] - z) < REACH
    ? Math.hypot(c[9] - eye[0], c[10] - eye[1], c[11] - eye[2])
    : Math.hypot(x - eye[0], y + CHEST - eye[1], z - eye[2])
}

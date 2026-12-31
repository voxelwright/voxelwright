// What a car going into the Bay looks and sounds like (#2362). `recovery.ts` says when, and how hard.
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { environmentSound } from '../../../../../engine/page/sound/environment.ts'
import type { ShallowWaterWakes } from '../../../../../engine/page/water.ts'

export interface SplashParts {
  readonly debris: Pick<Crumbs, 'burst'>
  readonly smoke: Pick<Puffs, 'steam'>
  /** Absent on phones and the low tier, which get no ring. The frame loop makes it as the player nears the water. */
  readonly wakes: Pick<ShallowWaterWakes, 'addBlastRing'> | null | undefined
  readonly environment: Pick<ReturnType<typeof environmentSound>, 'carSplash'> | null | undefined
}

/** Linear colour of foam and spray. */
const SPRAY = [0.72, 0.82, 0.88] as const
/** Where the mist rises, in cells from the car's middle: about its four corners. */
const CORNERS = [[-9, -14], [9, -14], [-9, 14], [9, 14]] as const

/** One entry into the water at `at` (cells), `strength` 0 to 1. */
export function splash(parts: SplashParts, at: readonly [number, number, number], strength: number): void {
  const [x, , z] = at
  // The Bay's surface is at height 0.
  parts.debris.burst([x, 2, z], 12, Math.round(30 + 110 * strength), SPRAY, 0.4 + 0.4 * strength, 1.4, 0.55 + 0.65 * strength)
  for (const [dx, dz] of CORNERS) parts.smoke.steam([x + dx, 2, z + dz], Math.round(1 + 5 * strength))
  parts.wakes?.addBlastRing(x, 0, z, 12 + 34 * strength)
  parts.environment?.carSplash([x, 2, z], strength)
}

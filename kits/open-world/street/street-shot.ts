// How a weapon's strike lands on a woken street car (#2266): one owner per round. A rifle round the shooter's
// glass probe already applied leaves no dent; one it put on body steel is not tested again; and a parked
// car, woken later, tests its panes along the real shot ray (the origin is copied, since the wake outlives it).
import type { Living, Thing } from '../../../engine/page/living.ts'
import type { StreetShot } from '../../../engine/page/street-api.ts'

type V3 = readonly [number, number, number]

export function streetShotLander(
  alive: Pick<Living, 'hit' | 'hitGlass'>,
  weapon: 'rifle' | 'rocket' | 'laser' | 'cannon',
  hitAt: V3,
  norm: V3,
  dir: V3,
  hitSpeed: number,
  hitPush: number,
  shot?: StreetShot,
): (thing: Thing) => void {
  const glassDone = weapon === 'rifle' ? shot?.glass : undefined
  const origin: V3 | undefined = shot?.origin ? [shot.origin[0], shot.origin[1], shot.origin[2]] : undefined
  return (thing) => {
    if (glassDone === 'hit') return
    if (weapon === 'rifle' && glassDone !== 'miss' && alive.hitGlass?.(thing, hitAt, norm, origin, dir)) return
    alive.hit(thing, hitAt, norm, hitSpeed, hitPush)
  }
}

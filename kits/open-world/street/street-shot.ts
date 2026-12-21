// How a weapon's strike lands on a woken street car (#2266): one owner per round. A rifle round the shooter's
// tire or glass probe already applied leaves no dent; one it put on body steel is not tested again; and a parked
// car, woken later, tests its panes along the real shot ray (the origin is copied, since the wake outlives it).
import type { Living, Thing } from '../../../engine/page/living.ts'
import { huskStreet } from '../../../engine/page/husk-car.ts'
import { getSculptedCarManifest } from '../../../engine/page/sculpted-car-manifest.ts'
import type { StreetGlassHit, StreetShot } from '../../../engine/page/street-api.ts'
import { rayHitVehicleGlass } from '../../../engine/page/vehicle-damage-glass.ts'
import { turnOf } from './models-render.ts'
import type { Model } from './types.ts'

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
  if (weapon === 'rifle' && (shot?.tire === 'hit' || shot?.glass === 'hit')) return () => {}
  const probeGlass = weapon === 'rifle' && shot?.glass !== 'miss'
  const origin: V3 | undefined = shot?.origin ? [shot.origin[0], shot.origin[1], shot.origin[2]] : undefined
  return (thing) => {
    if (probeGlass && alive.hitGlass?.(thing, hitAt, norm, origin, dir)) return
    alive.hit(thing, hitAt, norm, hitSpeed, hitPush)
  }
}

/** The pane a rifle round would take on a parked street car, from its street pose, applying nothing (#2266). A
 * woken car's own `hitGlass` does the same on its body, so the effect and the later wake agree. */
export function parkedGlassAt(
  c: { x: number; y: number; z: number; heading: number; pitch: number; roll?: number; model: Model },
  hitAt: readonly number[],
  norm: readonly number[],
  origin: readonly number[],
  dir: readonly number[],
): StreetGlassHit | null {
  const m = c.model
  const hit = rayHitVehicleGlass({
    at: [c.x, c.y, c.z],
    rot: turnOf(m, c.heading, c.pitch, c.roll ?? 0),
    size: m.size,
    front: ((m.motor?.front ?? m.front) & 3) as 0 | 1 | 2 | 3,
    manifest: getSculptedCarManifest(m.id),
    paneGeometry: huskStreet()?.paneGeometryFor?.(m.id) ?? null,
    originMode: 'bottom-center',
  }, [hitAt[0], hitAt[1], hitAt[2]], [origin[0], origin[1], origin[2]], [dir[0], dir[1], dir[2]], [norm[0], norm[1], norm[2]])
  return hit ? { paneId: hit.paneId, glassType: hit.glassType, shattered: hit.glassType === 'tempered', hitWorld: hit.hitWorld, normalWorld: hit.normalWorld } : null
}

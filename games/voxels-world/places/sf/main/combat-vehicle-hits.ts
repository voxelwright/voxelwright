// What a shot does to a vehicle: the body dent a weapon leaves, and the rifle's tire and glass probes
// (split out of `combat-spells.ts` to keep it under its line cap, #2266). Tier 2, like its parent.
import type { RayHit, VehicleShotResolution } from '../../../../../engine/page/combat-api.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { ShotWeapon } from '../../../../../engine/page/ragdoll-live.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { rayHitVehicleTire } from '../../../../../engine/page/vehicle-damage-tires.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { SharedFire } from './combat-shared.ts'

export type VehicleWeapon = 'rifle' | 'rocket' | 'laser' | 'cannon'

export interface CombatVehicleHitsDeps {
  readonly alive: Pick<Living, 'things' | 'hit' | 'hitGlass'>
  readonly moving: ReadonlyMap<number, Piece>
  readonly mover: { postMessage(ask: Ask): void }
  readonly far: unknown
  /** Set in a shared world: what a shot does to a car is told to it, by the car's record. */
  readonly shared: Pick<SharedFire, 'tyre' | 'dent'> | null
  readonly getStreetLife: () => Pick<Street, 'snapshot' | 'hitCar' | 'glassAt'> | null
  readonly getPoliceFeat: () => Pick<PoliceFeature, 'onVehicleHit'> | null
  readonly isResetInProgress: () => boolean
  readonly blockIfShielded: () => boolean
  readonly wakeBodies: () => void
  /** Sim-clock milliseconds. */
  readonly nowMs: () => number
  /** A hit's marker, paced for the laser (shared with the parent's own pacing). */
  readonly markShot: (weapon: ShotWeapon, headshot: boolean) => void
  readonly triggerHitmarker: (headshot?: boolean) => void
}

export function createCombatVehicleHits(deps: CombatVehicleHitsDeps) {
  const { alive, moving, mover, far, shared, getStreetLife, getPoliceFeat, isResetInProgress, blockIfShielded, wakeBodies, nowMs, markShot, triggerHitmarker } = deps
  const livingLaserAt = new WeakMap<Thing, number>()
  const driven = (bodyId: number | undefined): Thing | null => {
    if (!bodyId) return null
    const th = alive.things.find((t) => t.id === bodyId)
    return th && (th.controls ?? 'drive') === 'drive' ? th : null
  }

  /** `origin` and `shot` (rifle only) carry the round's start and what the vehicle probes already did with it (#2266). */
  const hitVehicleBody = (hit: RayHit, dir: readonly number[], weapon: VehicleWeapon, origin?: readonly number[], shot?: VehicleShotResolution) => {
    const round = weapon === 'rifle' ? shot : undefined
    const streetLife = getStreetLife()
    const policeFeat = getPoliceFeat()
    if (hit.car) {
      const isPoliceCar = hit.car.emergency === 'police' || (streetLife?.snapshot(hit.pos[0], hit.pos[2], 90).some((c) => c.id === hit.car!.id && c.emergency === 'police') ?? false)
      streetLife?.hitCar(hit.car.id, hit.pos, dir, weapon, hit.normal, weapon === 'rifle' ? { origin, ...round } : undefined)
      policeFeat?.onVehicleHit(hit.car.id, isPoliceCar, weapon, hit.pos)
      markShot(weapon === 'laser' ? 'laser' : 'rifle', false)
      return true
    }
    if (!hit.bodyId) return false
    const th = driven(hit.bodyId)
    if (!th) return false
    if (th.spared) return true // A passive player's car takes no dent, nor one from them: it is the server that says so.
    if (round?.tire === 'hit' || round?.glass === 'hit') {
      triggerHitmarker(false)
      return true
    }
    if (weapon === 'laser') {
      const tNow = nowMs()
      if (tNow - (livingLaserAt.get(th) ?? -9999) < 160) return true
      livingLaserAt.set(th, tNow)
      markShot('laser', false)
    } else {
      triggerHitmarker(false)
    }
    const speed = weapon === 'rocket' ? 115 : weapon === 'cannon' ? 105 : weapon === 'rifle' ? 38 : 32
    const push = weapon === 'rocket' ? 11000 : weapon === 'cannon' ? 9500 : weapon === 'rifle' ? 2400 : 1800
    alive.hit(th, hit.pos, hit.normal, speed, push)
    if (shared && th.ref) shared.dent(th.ref, hit.pos, hit.normal, speed, push)
    return true
  }

  const probeVehicleTire = (hit: RayHit, origin: readonly [number, number, number], dir: readonly [number, number, number]) => {
    if (isResetInProgress() || blockIfShielded() || !hit.bodyId) return null
    const th = driven(hit.bodyId)
    if (!th || th.spared || !th.motor?.feet?.length) return null
    const piece = moving.get(hit.bodyId)
    if (!piece) return null
    const tirePunctured = th.tireState?.punctured ?? th.durableDamage?.tire_punctured ?? 0
    const tireShredded = th.tireState?.shredded ?? th.durableDamage?.tire_shredded ?? 0
    const tireHit = rayHitVehicleTire({
      pos: piece.pos,
      rot: piece.rot,
      com: piece.born.com,
      front: th.motor.front,
      feet: th.motor.feet,
      steerRad: th.state?.frame?.[0],
      detachedWheels: th.state?.detachedWheels,
      tirePunctured,
      tireShredded,
      wheelProfile: th.wheelProfile ?? th.ownWheels ?? th.hero?.wheels,
      rimRatio: th.motor.wheels?.size,
      cells: th.cells,
      size: th.size,
    }, hit.pos, origin, dir, hit.normal)
    if (!tireHit) return null
    const nextPunctured = (tirePunctured | (1 << tireHit.footIndex)) & 0x0f
    th.tireState = {
      pressure: th.tireState ? [...th.tireState.pressure] : [1, 1, 1, 1],
      punctured: nextPunctured,
      shredded: tireShredded,
    }
    if (shared) { if (th.ref) shared.tyre(th.ref, tireHit.footIndex); return tireHit }
    mover.postMessage({ punctureTire: { id: hit.bodyId, wheel: tireHit.footIndex } } satisfies Ask)
    wakeBodies()
    return tireHit
  }

  const probeVehicleGlass = (hit: RayHit, origin: readonly [number, number, number], dir: readonly [number, number, number]) => {
    if (isResetInProgress() || blockIfShielded()) return null
    // A parked car has no body yet (the shot wakes it): read its panes from its street pose so this shot's effect
    // is glass, and leave the pane itself to the wake's one `hitGlass` along the same ray.
    if (!hit.bodyId) {
      if (far) return null // Shared play skips the local wake. Live bodies send their own glass request below.
      const pane = hit.car ? getStreetLife()?.glassAt?.(hit.car.id, hit.pos, hit.normal, origin, dir) : null
      return pane ? { ...pane, deferred: true } : null
    }
    const th = driven(hit.bodyId)
    if (!th || th.spared) return null
    return alive.hitGlass?.(th, hit.pos, hit.normal, origin, dir) ?? null
  }

  return { hitVehicleBody, probeVehicleTire, probeVehicleGlass }
}

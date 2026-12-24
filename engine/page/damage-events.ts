import { STRUCK_FIGURE_MASK, type Struck } from './told.ts'

// One life for the local player, whether on foot or in a vehicle. Damage sources
// report contacts in world cells. Recovery restores health after a safe placement.
export const PLAYER_MAX_HEALTH = 100

export interface DamageOrigin { readonly x: number; readonly z: number }
export type ImpactKind = 'collision' | 'weapon' | 'hazard'
export type PlayerDamage =
  | { kind: 'police'; amount: number }
  /** `rolls`: it goes on over its shoulder, which takes some of the blow. */
  | { kind: 'fall'; speed: number; jumpSpeed?: number; rolls?: boolean }
  | { kind: 'collision'; speed: number; inVehicle?: boolean }
  | { kind: 'weapon' | 'hazard'; speed: number }
  /** A blow in a jump out of a moving car: the change of speed (cells a second), and the hardest one already paid for. */
  | { kind: 'bailout'; speed: number; had: number }
  | { kind: 'explosion'; radius: number; distance: number }
  /** Under water with no breath left (swim.ts), for so many seconds since it last hurt. */
  | { kind: 'drowning'; seconds: number }

export interface PlayerDeath {
  readonly cause: PlayerDamage['kind']
  readonly from: DamageOrigin
}

/** A blast reaches the same distance as the world's existing close-range knockdown. */
export const blastReach = (radius: number) => 2.5 * radius + 10

export interface PlayerHealth {
  readonly health: number
  readonly hitFlash: number
  damage(hit: PlayerDamage, from: DamageOrigin): boolean
  step(dt: number): void
  restore(): void
}

/** A solver answer may describe one crash through several contacts. Feet hitting the ground
 * are handled separately by the landing event, which knows the pre-impact descent speed. In a car it is what the car lost,
 * not how fast the two closed (#2017): clipping a parked car is no head-on. `felt` false: how fast they closed, as before. */
export function playerImpactSpeed(contacts: readonly Struck[], riderId: number, personId: number, felt = true): number {
  let speed = 0
  if (!riderId && !personId) return speed
  for (const hit of contacts) {
    const riderHit = riderId !== 0 && (hit.a === riderId || hit.b === riderId) && !(hit.flags & STRUCK_FIGURE_MASK)
    const personHit = !riderId && personId !== 0 && hit.a !== 0 && hit.b !== 0 && (hit.a === personId || hit.b === personId)
    if (riderHit) speed = Math.max(speed, felt ? Math.min(hit.speed, hit.took[hit.a === riderId ? 0 : 1]) : hit.speed)
    else if (personHit) speed = Math.max(speed, hit.speed)
  }
  return speed
}

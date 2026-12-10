import { STRUCK_FIGURE_MASK, type Struck } from './told.ts'

// One life for the local player, whether on foot or in a vehicle. Damage sources
// report contacts in world cells. Recovery restores health after a safe placement.
export const PLAYER_MAX_HEALTH = 100
export const HEALTH_REGEN_DELAY_S = 6
const HEALTH_REGEN_RATE = 14 // HP per simulation second.

export interface DamageOrigin { readonly x: number; readonly z: number }
export type ImpactKind = 'collision' | 'weapon' | 'hazard'
export type PlayerDamage =
  | { kind: 'police'; amount: number }
  | { kind: 'fall'; speed: number; jumpSpeed?: number }
  | { kind: 'collision'; speed: number; inVehicle?: boolean }
  | { kind: 'weapon' | 'hazard'; speed: number }
  | { kind: 'explosion'; radius: number; distance: number }

export interface PlayerDeath {
  readonly cause: PlayerDamage['kind']
  readonly from: DamageOrigin
}

/** A blast reaches the same distance as the world's existing close-range knockdown. */
export const blastReach = (radius: number) => 2.5 * radius + 10

const VEHICLE_COLLISION_THRESHOLD = 180 // cells/s (~18 m/s ≈ 40 mph); crumple absorbs ordinary hits
const VEHICLE_COLLISION_SPAN = 240      // reaches cap at ~420 cells/s (~94 mph)
const VEHICLE_COLLISION_MAX_HP = 28     // a single car crash never instant-kills a healthy driver (#1280)

function damageAmount(hit: PlayerDamage): number {
  switch (hit.kind) {
    case 'police': return hit.amount
    // Ignore jumps, parachute landings and ordinary road contact. Speeds are in cells/s.
    case 'fall': return (hit.speed - Math.max(80, (hit.jumpSpeed ?? 0) + 5)) * (100 / 140)
    case 'collision':
      if (hit.inVehicle) {
        if (hit.speed <= VEHICLE_COLLISION_THRESHOLD) return 0
        return Math.min(VEHICLE_COLLISION_MAX_HP, (hit.speed - VEHICLE_COLLISION_THRESHOLD) * (VEHICLE_COLLISION_MAX_HP / VEHICLE_COLLISION_SPAN))
      }
      return (hit.speed - 85) * (100 / 175)
    // Held objects leave the hand at 130 cells/s. Faster cannon shots and rule throws hit harder.
    case 'weapon':
    case 'hazard': return (hit.speed - 45) * (100 / 255)
    case 'explosion':
      if (!(hit.radius > 0 && hit.distance >= 0)) return 0
      return 10 * hit.radius * (1 - hit.distance / blastReach(hit.radius))
  }
}

export class PlayerHealth {
  private hp = PLAYER_MAX_HEALTH
  private sinceHit = HEALTH_REGEN_DELAY_S
  private collisionCooldown = 0
  private flash = 0

  private readonly onDeath: (event: PlayerDeath) => void
  private readonly blocked: () => boolean

  constructor(onDeath: (event: PlayerDeath) => void, blocked: () => boolean) {
    this.onDeath = onDeath
    this.blocked = blocked
  }

  get health() { return this.hp }
  get hitFlash() { return this.flash }

  damage(hit: PlayerDamage, from: DamageOrigin): boolean {
    if (this.hp === 0 || this.blocked()) return false
    const amount = damageAmount(hit)
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(from.x) || !Number.isFinite(from.z)) return false
    // A hard crash has several solver contacts, sometimes across several frames.
    if (hit.kind === 'collision') {
      if (this.collisionCooldown > 0) return false
      this.collisionCooldown = hit.inVehicle ? 0.85 : 0.35
    }
    this.hp = Math.max(0, this.hp - amount)
    this.sinceHit = 0
    this.flash = Math.min(1, this.flash + 0.65)
    if (this.hp === 0) this.onDeath({ cause: hit.kind, from: { x: from.x, z: from.z } })
    return true
  }

  step(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) return
    this.flash = Math.max(0, this.flash - dt * 2.8)
    this.collisionCooldown = Math.max(0, this.collisionCooldown - dt)
    if (this.hp === 0 || this.blocked()) return
    const previous = this.sinceHit
    this.sinceHit = Math.min(HEALTH_REGEN_DELAY_S, previous + dt)
    const healingTime = Math.max(0, dt - (HEALTH_REGEN_DELAY_S - previous))
    this.hp = Math.min(PLAYER_MAX_HEALTH, this.hp + healingTime * HEALTH_REGEN_RATE)
  }

  restore(): void {
    this.hp = PLAYER_MAX_HEALTH
    this.sinceHit = HEALTH_REGEN_DELAY_S
    this.collisionCooldown = 0
    this.flash = 0
  }
}

/** A solver answer may describe one crash through several contacts. Feet hitting the ground
 * are handled separately by the landing event, which knows the pre-impact descent speed. */
export function playerImpactSpeed(contacts: readonly Struck[], riderId: number, personId: number): number {
  let speed = 0
  if (!riderId && !personId) return speed
  for (const hit of contacts) {
    const riderHit = riderId !== 0 && (hit.a === riderId || hit.b === riderId) && !(hit.flags & STRUCK_FIGURE_MASK)
    const personHit = !riderId && personId !== 0 && hit.a !== 0 && hit.b !== 0 && (hit.a === personId || hit.b === personId)
    if (riderHit || personHit) speed = Math.max(speed, hit.speed)
  }
  return speed
}

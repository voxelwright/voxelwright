import { blastReach, PLAYER_MAX_HEALTH, type PlayerDamage, type DamageOrigin, type PlayerDeath } from '../../engine/page/damage-events.ts'
export { blastReach, PLAYER_MAX_HEALTH, playerImpactSpeed, type PlayerDamage, type PlayerDeath, type DamageOrigin, type ImpactKind } from '../../engine/page/damage-events.ts'

export const HEALTH_REGEN_DELAY_S = 6
const HEALTH_REGEN_RATE = 14 // HP per simulation second.

const VEHICLE_COLLISION_THRESHOLD = 180 // cells/s (~18 m/s ≈ 40 mph); crumple absorbs ordinary hits
const VEHICLE_COLLISION_SPAN = 240      // reaches cap at ~420 cells/s (~94 mph)
const VEHICLE_COLLISION_MAX_HP = 28     // a single car crash never instant-kills a healthy driver (#1280)

// Jumping out of a car hurts by the hardest blow on the way: nothing for a clean roll, this much into a wall at 100 km/h.
const BAILOUT_THRESHOLD = 70
const BAILOUT_MAX_HP = 35
const bailoutAmount = (speed: number): number => Math.min(BAILOUT_MAX_HP, Math.max(0, speed - BAILOUT_THRESHOLD) * (BAILOUT_MAX_HP / 210))

// A fall in cells/s: harmless below the first (a storey), deadly from the second. A roll takes a drop of two storeys, and no more of a deadly one.
const FALL_FROM = 80, FALL_ROLLED = 115, FALL_KILLS = 220

/** What no air costs, in health a second: a healthy player has ten seconds from their last breath. */
const DROWNING_RATE = 10

function damageAmount(hit: PlayerDamage): number {
  switch (hit.kind) {
    case 'police': return hit.amount
    case 'bailout': return bailoutAmount(hit.speed) - bailoutAmount(hit.had)
    // Ignore jumps, parachute landings and ordinary road contact. Speeds are in cells/s.
    case 'fall': {
      const from = Math.max(FALL_FROM, (hit.jumpSpeed ?? 0) + 5), blow = (hit.speed - from) * (PLAYER_MAX_HEALTH / (FALL_KILLS - FALL_FROM))
      return hit.rolls ? Math.min(blow, (hit.speed - Math.max(from, FALL_ROLLED)) * (PLAYER_MAX_HEALTH / (FALL_KILLS - FALL_ROLLED))) : blow
    }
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
    case 'drowning': return hit.seconds * DROWNING_RATE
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
    // The jump by itself never kills: it is the player's own way out.
    this.hp = Math.max(hit.kind === 'bailout' ? Math.min(this.hp, 1) : 0, this.hp - amount)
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

// Slipstream drafting and nitrous for whatever car the player drives (racing module). Pure numbers in, pure numbers
// out: nothing here touches the page, the window or the sound, so Node tests it as it is (test/racing-abilities.mjs)
// and a feature (feature-registry.ts) wires it.
//
// Units: metres, metres a second and km/h, y up. The page keeps positions in cells (10 a metre, feature-registry.ts
// `EngineFrame`), so the adapter divides positions and velocities by 10 on the way in and multiplies Roar's `deltaV`
// and `impulse` (m/s, kg·m/s) by 10 on the way out, at its edge and nowhere else.
// Time: every `dt` here is REAL seconds (EngineFrame `dt`), never world time. The Zone slows the world, not the
// timers of the things that slow it: a 2.5 s nitrous and a 4 s Zone last 2.5 s and 4 s on the clock.
//
// Every ease is either a function of elapsed time (the nitrous envelope, the draft burst) or an exact one-pole
// (`ease`), so 30, 60 and 120 frames a second arrive at the same numbers. Outputs are rewritten in place each step
// (one object per instance, no allocation in a quiet frame): read them before the next step.
import type { Racing } from '../sound/mixer.ts'

export type Vec3 = readonly [number, number, number]

/** A car on the road. */
export interface RacingBody {
  readonly id: number | string
  /** Centre, metres. */
  readonly at: Vec3
  /** Velocity, metres a second. */
  readonly vel: Vec3
  /** Where the nose points (any length). Used when the car is too slow for its velocity to say. */
  readonly forward?: Vec3
  /** Half the car's width, metres (0.95 if not told). */
  readonly halfWidth?: number
}

/** The flags of the racing mix (sound/mixer.ts) this module can raise. Pulses are true for the one step they happen. */
export type MixerFlags = Pick<Racing, 'zoneSlowMo' | 'nearMiss' | 'pursuitBreakerSmash'>

/** A push for the physics to give a body (`impulse`, kg·m/s, which is `mass × deltaV`). */
export interface RacingImpulse {
  readonly id: number | string
  readonly kind: RacingTargetKind
  /** kg·m/s, world axes. */
  readonly impulse: Vec3
  /** m/s, world axes: the same push as a change of velocity. */
  readonly deltaV: Vec3
  /** 0..1, how much of the full push this body got (distance and angle). */
  readonly strength: number
  /** A support, barricade or loose voxel piece pushed hard enough to come away. */
  readonly breaks: boolean
}
export type RacingTargetKind = 'traffic' | 'rival' | 'debris' | 'support'

/**
 * What a racing system asks of the frame. Both nitro.ts and abilities.ts answer in this shape, and `mergeRacing`
 * folds them into one: the feature hands the result to the car, the camera, the look and the mixer.
 */
export interface RacingOutput {
  /** Multiplies the world's pace (EngineFrame `worldRate`). 1 is untouched. */
  timeScale: number
  /** Extra drive force, as a share of the car's own (0.8 is 80% more). */
  accelBoost: number
  /** Extra top speed, as a share of the car's own. */
  topSpeedBoost: number
  /** Multiplies the player's steering authority. 1 is untouched. */
  steeringBoost: number
  /** Degrees added to the chase camera's field of view. */
  fovDelta: number
  /** Added to the player's motion blur strength (pacing.ts, 0..1 before clamping). */
  motionBlurDelta: number
  /** Pushes to hand to bodies this step (Roar). Empty most frames. */
  impulses: RacingImpulse[]
  mixerFlags: MixerFlags
}

export function emptyRacing(): RacingOutput {
  return { timeScale: 1, accelBoost: 0, topSpeedBoost: 0, steeringBoost: 1, fovDelta: 0, motionBlurDelta: 0, impulses: [], mixerFlags: { zoneSlowMo: false, nearMiss: false, pursuitBreakerSmash: false } }
}

/** Folds racing outputs into `out`: scales multiply, boosts and deltas add, impulses join, flags OR. */
export function mergeRacing(out: RacingOutput, ...parts: readonly RacingOutput[]): RacingOutput {
  out.timeScale = 1; out.accelBoost = 0; out.topSpeedBoost = 0; out.steeringBoost = 1; out.fovDelta = 0; out.motionBlurDelta = 0
  out.impulses.length = 0
  out.mixerFlags.zoneSlowMo = false; out.mixerFlags.nearMiss = false; out.mixerFlags.pursuitBreakerSmash = false
  for (const p of parts) {
    out.timeScale *= p.timeScale
    out.accelBoost += p.accelBoost
    out.topSpeedBoost += p.topSpeedBoost
    out.steeringBoost *= p.steeringBoost
    out.fovDelta += p.fovDelta
    out.motionBlurDelta += p.motionBlurDelta
    for (const i of p.impulses) out.impulses.push(i)
    out.mixerFlags.zoneSlowMo ||= p.mixerFlags.zoneSlowMo
    out.mixerFlags.nearMiss ||= p.mixerFlags.nearMiss
    out.mixerFlags.pursuitBreakerSmash ||= p.mixerFlags.pursuitBreakerSmash
  }
  return out
}

// ── Shared numerics ──────────────────────────────────────────────────────────

/** A usable real-time step: NaN, negative and infinite are 0; a long hitch counts as a quarter second. */
export const safeDt = (dt: number): number => (Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0)

/** One-pole toward `target` with time constant `tau` seconds, exact for any step (so any frame rate). */
export const ease = (from: number, target: number, tau: number, dt: number): number =>
  tau <= 0 ? target : target + (from - target) * Math.exp(-dt / tau)

const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x)
/** 0..1 with zero slope at both ends. */
export const smooth = (x: number): number => { const t = clamp01(x); return t * t * (3 - 2 * t) }

/** A rise over `attack` and a fall over the last `release` of a `length`-second window, at `t` seconds in. */
export const envelope = (t: number, length: number, attack: number, release: number): number =>
  t < 0 || t >= length ? 0 : smooth(attack > 0 ? t / attack : 1) * smooth(release > 0 ? (length - t) / release : 1)

const heading = new Float64Array(2)
/** The car's horizontal heading into `heading`: its velocity's above 1 m/s, else its nose's. False if neither says. */
function headingOf(b: RacingBody): boolean {
  const vx = b.vel[0], vz = b.vel[2], v = Math.hypot(vx, vz)
  if (v > 1) { heading[0] = vx / v; heading[1] = vz / v; return true }
  const f = b.forward
  if (!f) return false
  const n = Math.hypot(f[0], f[2])
  if (!(n > 1e-6)) return false
  heading[0] = f[0] / n; heading[1] = f[2] / n
  return true
}

/** Horizontal speed, km/h. */
export const kmhOf = (b: RacingBody): number => Math.hypot(b.vel[0], b.vel[2]) * 3.6

// ── Slipstream ───────────────────────────────────────────────────────────────

/**
 * The trailing cone behind a car. A follower is in it when it is `near`..`far` metres behind along the leader's
 * heading, inside a wedge that starts a car's width wide (`baseHalfWidth`) and opens at `halfAngleDeg`, within
 * `maxRise` metres of height, pointing the same way (`alignDeg`), and both are fast enough to make a wake.
 */
export const DRAFT = {
  near: 3, far: 28, halfAngleDeg: 8, baseHalfWidth: 1.1, maxRise: 3, alignDeg: 25,
  /** The follower's speed, km/h, above which the wake helps; the leader must make one (half that). */
  minKmh: 60,
  /** Charge a second at full strength (right behind); strength falls to `farStrength` at the cone's end. */
  fill: 1 / 2.5, farStrength: 0.5,
  /** Charge a second lost out of the cone, below `releaseMin`. */
  drain: 0.6,
  /** Leaving the cone with at least this much charge (or filling it) fires the burst. */
  releaseMin: 0.25,
  /** The burst: seconds, extra drive at full charge, field of view, blur. */
  burstSeconds: 1.4, burstAttack: 0.12, burstAccel: 0.55, burstTopSpeed: 0.08, burstFov: 7, burstBlur: 0.2,
} as const

const TAN_DRAFT = Math.tan((DRAFT.halfAngleDeg * Math.PI) / 180)
const COS_ALIGN = Math.cos((DRAFT.alignDeg * Math.PI) / 180)

export interface DraftHit {
  inside: boolean
  /** Metres behind the leader, along its heading (negative: ahead of it). */
  behind: number
  /** Metres off the leader's line. */
  lateral: number
  /** 0..1: how much wake this spot gets (0 outside). */
  strength: number
}

/** Where `follower` sits in `leader`'s trailing cone. Pure. */
export function draftCone(follower: RacingBody, leader: RacingBody, out: DraftHit = { inside: false, behind: 0, lateral: 0, strength: 0 }): DraftHit {
  out.inside = false; out.behind = 0; out.lateral = 0; out.strength = 0
  if (!headingOf(follower)) return out
  const fx = heading[0], fz = heading[1]
  if (!headingOf(leader)) return out
  const hx = heading[0], hz = heading[1]
  const dx = follower.at[0] - leader.at[0], dz = follower.at[2] - leader.at[2]
  const behind = -(dx * hx + dz * hz)
  // What is left of the offset once its along-the-heading part is taken out.
  const px = dx + behind * hx, pz = dz + behind * hz
  const lateral = Math.hypot(px, pz)
  out.behind = behind; out.lateral = lateral
  if (behind < DRAFT.near || behind > DRAFT.far) return out
  if (lateral > DRAFT.baseHalfWidth + behind * TAN_DRAFT) return out
  if (Math.abs(follower.at[1] - leader.at[1]) > DRAFT.maxRise) return out
  if (fx * hx + fz * hz < COS_ALIGN) return out
  if (kmhOf(follower) < DRAFT.minKmh || kmhOf(leader) < DRAFT.minKmh * 0.5) return out
  out.inside = true
  out.strength = 1 - (1 - DRAFT.farStrength) * ((behind - DRAFT.near) / (DRAFT.far - DRAFT.near))
  return out
}

// ── Near misses ──────────────────────────────────────────────────────────────

/** Passing traffic this close (surface to surface, metres) at this speed counts; closer than `contact` is a touch. */
export const NEAR_MISS = { gap: 2.5, contact: 0.1, minKmh: 90, minPassSpeed: 3, cooldown: 3, halfWidth: 0.95, maxRise: 3 } as const

/**
 * Whether `other` went past `self` during the last `dt` seconds, and how close: the gap at the closest approach
 * of the two straight paths over the step, or -1 if the closest approach was not in this step. Because it fires on
 * the step the pair stops closing, a pass is seen once, whatever the frame rate. Pure.
 */
export function passGap(self: RacingBody, other: RacingBody, dt: number): number {
  const rvx = other.vel[0] - self.vel[0], rvz = other.vel[2] - self.vel[2]
  const rv2 = rvx * rvx + rvz * rvz
  if (rv2 < NEAR_MISS.minPassSpeed * NEAR_MISS.minPassSpeed || !(dt > 0)) return -1
  // A car on the road above or below (a bridge, a ramp) is not passed, however close it looks from above.
  if (Math.abs(other.at[1] - self.at[1]) > NEAR_MISS.maxRise) return -1
  const px = other.at[0] - self.at[0], pz = other.at[2] - self.at[2]
  // Closing at the step's start, opening (or level) at its end: the closest point was inside the step.
  const nowDot = px * rvx + pz * rvz
  const thenDot = nowDot - rv2 * dt
  if (!(thenDot < 0 && nowDot >= 0)) return -1
  const t = -nowDot / rv2 // in [-dt, 0]
  const cx = px + rvx * t, cz = pz + rvz * t
  return Math.hypot(cx, cz) - (self.halfWidth ?? NEAR_MISS.halfWidth) - (other.halfWidth ?? NEAR_MISS.halfWidth)
}

// ── Nitrous ──────────────────────────────────────────────────────────────────

/** Three charges; one is 2.5 s of extra drive and top speed. Refills come in shares of a charge. */
export const NITRO = {
  charges: 3, seconds: 2.5, attack: 0.18, release: 0.45,
  accel: 0.85, topSpeed: 0.2, fov: 12, blur: 0.5,
  /** Share of a charge for a near miss, a pursuit-breaker smash, and each second of a clean drift. */
  nearMiss: 0.34, smash: 1, driftPerSecond: 0.3,
  /** A drift shorter than this earns nothing; one longer is capped at `driftMax`. */
  driftMinSeconds: 0.6, driftMax: 1,
} as const

export type RefillSource = 'drift' | 'near-miss' | 'smash'

export type NitroEvent =
  | { kind: 'nitro-start'; charges: number }
  | { kind: 'nitro-end' }
  | { kind: 'draft-burst'; power: number }
  | { kind: 'near-miss'; id: number | string; gap: number; kmh: number }
  | { kind: 'refill'; source: RefillSource; amount: number }
  | { kind: 'charge-gained'; charges: number }

export interface NitroInput {
  /** Real seconds since the last step. */
  dt: number
  /** The player's car. */
  self: RacingBody
  /** Every other car near enough to matter (traffic, rivals). Passes of these count here; don't also count the street's. */
  others: readonly RacingBody[]
  /** The nitrous button went down this step. */
  boost?: boolean
  /** The tyres are sliding in a drift this step (living.ts telemetry `drifting`). */
  drifting?: boolean
  /** A hard hit this step: it spoils the drift in progress. */
  crashed?: boolean
  /** Pursuit breakers smashed this step (features/racing-mix.ts `crash`). */
  smashes?: number
}

export interface NitroOutput extends RacingOutput {
  /** Full charges, 0..3. */
  charges: number
  /** Progress toward the next charge, 0..1. */
  refill: number
  /** The nitrous envelope, 0..1. */
  nitro: number
  /** Seconds left of the nitrous in use (0 when none is). */
  nitroLeft: number
  draft: {
    /** 0..1, built behind a car, spent in a burst. */
    charge: number
    /** The car being drafted, or null. */
    leader: number | string | null
    /** 0..1, how much wake the player is in now (0 outside every cone): an audio hook for the rushing air. */
    strength: number
    /** 0..1, the burst under way. */
    burst: number
  }
  /** Near misses this step. */
  nearMisses: number
  /** What happened this step, for sound, HUD and the stunt chain. Cleared each step. */
  events: NitroEvent[]
}

export interface Nitro {
  readonly out: NitroOutput
  step(input: NitroInput): NitroOutput
  /** Adds a share of a charge from outside (a stunt bonus). */
  refill(amount: number, source: RefillSource): void
  /** Back to full charges and nothing running (the car is left or replaced). */
  reset(): void
}

export function createNitro(): Nitro {
  const out: NitroOutput = {
    ...emptyRacing(),
    charges: NITRO.charges, refill: 0, nitro: 0, nitroLeft: 0,
    draft: { charge: 0, leader: null, strength: 0, burst: 0 },
    nearMisses: 0, events: [],
  }
  let active = -1 // seconds into the nitrous, or -1
  let burstT = -1, burstPower = 0
  let driftT = 0, driftDirty = false
  let clock = 0
  const missAt = new Map<number | string, number>()
  const hit: DraftHit = { inside: false, behind: 0, lateral: 0, strength: 0 }

  const refill = (amount: number, source: RefillSource) => {
    if (!(amount > 0)) return
    out.events.push({ kind: 'refill', source, amount })
    if (out.charges >= NITRO.charges) { out.refill = 0; return }
    out.refill += amount
    while (out.refill >= 1 - 1e-9 && out.charges < NITRO.charges) {
      out.refill = Math.max(0, out.refill - 1)
      out.charges++
      out.events.push({ kind: 'charge-gained', charges: out.charges })
    }
    if (out.charges >= NITRO.charges) out.refill = 0
  }

  const startBurst = (power: number) => {
    burstT = 0; burstPower = power
    out.draft.charge = 0
    out.events.push({ kind: 'draft-burst', power })
  }

  return {
    out,
    refill,
    reset() {
      out.charges = NITRO.charges; out.refill = 0; out.nitro = 0; out.nitroLeft = 0
      out.draft.charge = 0; out.draft.leader = null; out.draft.strength = 0; out.draft.burst = 0
      out.nearMisses = 0; out.events.length = 0
      out.accelBoost = 0; out.topSpeedBoost = 0; out.fovDelta = 0; out.motionBlurDelta = 0
      out.mixerFlags.nearMiss = false; out.mixerFlags.pursuitBreakerSmash = false
      active = -1; burstT = -1; burstPower = 0; driftT = 0; driftDirty = false
      missAt.clear()
    },
    step(input: NitroInput): NitroOutput {
      const dt = safeDt(input.dt)
      clock += dt
      out.events.length = 0
      out.nearMisses = 0
      out.mixerFlags.nearMiss = false
      out.mixerFlags.pursuitBreakerSmash = false
      const self = input.self
      const kmh = kmhOf(self)

      // Nitrous: a press starts one charge if none is running; it runs out on its own clock, which counts the press's
      // own step (as abilities.ts does), so it burns exactly `NITRO.seconds` at any frame rate.
      if (input.boost && active < 0 && out.charges >= 1) {
        out.charges--
        active = 0
        out.events.push({ kind: 'nitro-start', charges: out.charges })
      }
      if (active >= 0) {
        active += dt
        if (active >= NITRO.seconds - 1e-9) { active = -1; out.events.push({ kind: 'nitro-end' }) }
      }
      out.nitro = active >= 0 ? envelope(active, NITRO.seconds, NITRO.attack, NITRO.release) : 0
      out.nitroLeft = active >= 0 ? NITRO.seconds - active : 0

      // Slipstream: the strongest wake among the cars ahead.
      let best = 0, leader: number | string | null = null
      for (const o of input.others) {
        if (o.id === self.id) continue
        draftCone(self, o, hit)
        if (hit.inside && hit.strength > best) { best = hit.strength; leader = o.id }
      }
      out.draft.strength = best
      out.draft.leader = leader
      if (leader !== null) {
        out.draft.charge = Math.min(1, out.draft.charge + DRAFT.fill * best * dt)
        if (out.draft.charge >= 1) startBurst(1)
      } else if (out.draft.charge >= DRAFT.releaseMin) {
        startBurst(out.draft.charge)
      } else {
        out.draft.charge = Math.max(0, out.draft.charge - DRAFT.drain * dt)
      }
      // The burst rises over `burstAttack` and fades over the rest of its length: a function of its age (its first step
      // counted, as the nitrous's is), so any frame rate agrees.
      out.draft.burst = 0
      if (burstT >= 0) {
        burstT += dt
        out.draft.burst = burstPower * envelope(burstT, DRAFT.burstSeconds, DRAFT.burstAttack, DRAFT.burstSeconds)
        if (burstT >= DRAFT.burstSeconds - 1e-9) burstT = -1
      }

      // Near misses: each car once a pass, and not again for `cooldown` seconds.
      if (kmh > NEAR_MISS.minKmh && dt > 0) {
        for (const o of input.others) {
          if (o.id === self.id) continue
          const gap = passGap(self, o, dt)
          if (gap < NEAR_MISS.contact || gap >= NEAR_MISS.gap) continue
          const last = missAt.get(o.id)
          if (last !== undefined && clock - last < NEAR_MISS.cooldown) continue
          missAt.set(o.id, clock)
          out.nearMisses++
          out.mixerFlags.nearMiss = true
          out.events.push({ kind: 'near-miss', id: o.id, gap, kmh })
          refill(NITRO.nearMiss, 'near-miss')
        }
        if (missAt.size > 64) for (const [id, t] of missAt) if (clock - t > NEAR_MISS.cooldown) missAt.delete(id)
      }

      // Drifts: a clean one pays when it ends; a crash during it pays nothing.
      if (input.crashed) driftDirty = true
      if (input.drifting) driftT += dt
      else if (driftT > 0) {
        if (!driftDirty && driftT >= NITRO.driftMinSeconds) refill(Math.min(NITRO.driftMax, driftT * NITRO.driftPerSecond), 'drift')
        driftT = 0; driftDirty = false
      } else driftDirty = false

      const smashes = input.smashes ?? 0
      if (smashes > 0) {
        out.mixerFlags.pursuitBreakerSmash = true
        refill(NITRO.smash * smashes, 'smash')
      }

      out.accelBoost = NITRO.accel * out.nitro + DRAFT.burstAccel * out.draft.burst
      out.topSpeedBoost = NITRO.topSpeed * out.nitro + DRAFT.burstTopSpeed * out.draft.burst
      // The view follows the envelopes, which are already smooth: no filter of its own, so no lag and no frame-rate drift.
      out.fovDelta = NITRO.fov * out.nitro + DRAFT.burstFov * out.draft.burst
      out.motionBlurDelta = NITRO.blur * out.nitro + DRAFT.burstBlur * out.draft.burst
      return out
    },
  }
}

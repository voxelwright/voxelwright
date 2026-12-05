// The three special abilities (racing module): Zone slows the world, Roar pushes everything in front away, Agro
// makes the car heavy enough to go through traffic and barricades. One meter, 0..100, fills from the wake of the car
// ahead, drifts, near misses and air over the hills; a full meter buys one ability. Pure numbers in and out, like
// nitro.ts (whose units, real-time rule and in-place outputs hold here too), so Node tests it as it is.
//
// The meter does not detect anything itself: the wake comes from nitro.ts's answer (`draft.strength`) and the near
// misses from the street, their one detector (street.ts `onNearMiss`), as nitro.ts passes them on (`nearMisses`).
// The Zone's `timeScale` is folded into the world's one pace on the page (main.ts `worldPace`), and the racing mix
// hears the Zone from that pace alone (features/racing-mix.ts), so nothing here tells the mixer.
import {
  emptyRacing, ease, envelope, safeDt,
  type RacingBody, type RacingImpulse, type RacingOutput, type RacingTargetKind, type Vec3,
} from './nitro.ts'

export type AbilityKind = 'zone' | 'roar' | 'agro'
/** The abilities in the order the menu offers them, and the name each goes by on the HUD and in the menu. */
export const ABILITY_KINDS = ['zone', 'roar', 'agro'] as const satisfies readonly AbilityKind[]
export const ABILITY_NAMES: Readonly<Record<AbilityKind, string>> = { zone: 'ZONE', roar: 'ROAR', agro: 'AGRO' }

/** Summed float steps fall short of a whole length by this much; a window ends on its last step at any frame rate. */
const TIME_EPS = 1e-9

/** The meter and what fills it. */
export const METER = {
  max: 100,
  /** A second at full wake, drifting, and in the air (above `airMinKmh`); and each near miss. */
  draftPerSecond: 8, driftPerSecond: 10, airPerSecond: 18, nearMiss: 12,
  airMinKmh: 30,
} as const

/** Bullet time: the world at `timeScale`, the player's steering sharper. Drains a full meter in `seconds`. */
export const ZONE = {
  timeScale: 0.35, seconds: 4,
  /** Time constants of the slow-down and the return, real seconds. */
  tauIn: 0.22, tauOut: 0.3,
  /** Extra steering authority at full Zone (0.6 is 60% more), and a narrower view. */
  steering: 0.6, fov: -5,
} as const

/** A shockwave: everything within `radius` metres is pushed away, hardest in front and up close. */
export const ROAR = {
  radius: 18,
  /** Velocity given at the car's nose (m/s), and the share of it behind and beside. */
  deltaV: 16, rear: 0.25,
  /** How much the push lifts (added to the horizontal direction before it is normalised). */
  lift: 0.3,
  /** A support or barricade given at least this much velocity comes away. */
  breakDeltaV: 5,
  /** The kick to the view, degrees and blur, fading over `kickSeconds`. */
  fov: 9, blur: 0.25, kickSeconds: 0.6, kickAttack: 0.06,
} as const

/** The ram: the car counts `massScale` times its mass and loses `damping` of what a hit would take. */
export const AGRO = {
  seconds: 5, attack: 0.15, release: 0.35,
  massScale: 8, damping: 0.85,
  fov: 3, blur: 0.15,
} as const

/** Something the Roar can push: a car, a rival, a loose piece of the world, or what holds one up. */
export interface RacingTarget extends RacingBody {
  readonly kind: RacingTargetKind
  /** kg. */
  readonly mass: number
}

export type AbilityEvent =
  | { kind: 'meter-full' }
  | { kind: 'ability-start'; ability: AbilityKind }
  | { kind: 'ability-end'; ability: AbilityKind }
  | { kind: 'roar'; pushed: number }

export interface AbilityContext {
  /** Real seconds since the last step (EngineFrame `dt`), never world time. */
  dt: number
  /** The player's car. */
  self: RacingBody
  /** What the Roar may push. Read only on the step a Roar goes off. */
  targets?: readonly RacingTarget[]
  /** The ability button went down this step, and which ability it asks for (the car's own). Again ends a Zone. */
  press?: AbilityKind | null
  /** 0..1, the wake the player is in (nitro.ts `out.draft.strength`). */
  draft?: number
  drifting?: boolean
  /** All four wheels off the ground. */
  airborne?: boolean
  /** Near misses this step: nitro.ts `out.nearMisses` (the street's, passed on). */
  nearMisses?: number
}

export interface AbilityOutput extends RacingOutput {
  /** 0..100. */
  meter: number
  /** The ability running, or null. */
  active: AbilityKind | null
  /** 0..1: how far into the Zone the world is. */
  zone: number
  /** Multiply the player's mass by this in contacts (1 outside Agro). */
  massScale: number
  /** 0..1: the share of the player's speed loss a hit takes away (0 outside Agro). See `ramImpact`. */
  impactDamping: number
  /** Agro is on enough to go through destructible barricades rather than stop at them. */
  smashThrough: boolean
  /** What happened this step. Cleared each step. */
  events: AbilityEvent[]
}

export interface Abilities {
  readonly out: AbilityOutput
  step(ctx: AbilityContext): AbilityOutput
  /** Adds to the meter from outside (a stunt bonus). Nothing while Zone or Agro runs: the meter is their clock then. */
  add(amount: number): void
  /** Empty meter, nothing running, world at full pace. */
  reset(): void
}

/**
 * The Roar's pushes on `targets` from a car at `at` facing `forward`, into `out`. The push falls off as
 * `(1 - d / radius)²`, so it is full at the car, smooth to zero at the edge and exactly zero beyond; in front it is
 * full, behind and beside `ROAR.rear` of that. Pure.
 */
export function roarImpulses(at: Vec3, forward: Vec3, targets: readonly RacingTarget[], out: RacingImpulse[] = []): RacingImpulse[] {
  let fx = forward[0], fz = forward[2]
  const fl = Math.hypot(fx, fz)
  if (fl > 1e-6) { fx /= fl; fz /= fl } else { fx = 0; fz = 1 }
  for (const t of targets) {
    const dx = t.at[0] - at[0], dz = t.at[2] - at[2]
    const d = Math.hypot(dx, dz, t.at[1] - at[1])
    if (!(d < ROAR.radius)) continue
    const h = Math.hypot(dx, dz)
    // Right on top of the car, a target has no direction of its own: it goes the way the car faces.
    const ux = h > 1e-3 ? dx / h : fx, uz = h > 1e-3 ? dz / h : fz
    const falloff = (1 - d / ROAR.radius) ** 2
    const aim = ROAR.rear + (1 - ROAR.rear) * Math.max(0, ux * fx + uz * fz)
    const strength = falloff * aim
    const n = Math.hypot(1, ROAR.lift)
    const dv = ROAR.deltaV * strength
    const deltaV: Vec3 = [(ux / n) * dv, (ROAR.lift / n) * dv, (uz / n) * dv]
    const m = Number.isFinite(t.mass) && t.mass > 0 ? t.mass : 0
    out.push({
      id: t.id, kind: t.kind, strength, deltaV,
      impulse: [deltaV[0] * m, deltaV[1] * m, deltaV[2] * m],
      breaks: (t.kind === 'support' || t.kind === 'debris') && dv >= ROAR.breakDeltaV,
    })
  }
  return out
}

/**
 * A head-on hit, perfectly plastic along the line of closing: how much speed the player loses and how much the
 * other body gains, m/s. Agro's `massScale` makes the player heavier and its `impactDamping` takes away that share
 * of what the player would still lose. Pure.
 */
export function ramImpact(selfMass: number, otherMass: number, closingSpeed: number, massScale = 1, impactDamping = 0): { selfSpeedLoss: number; otherDeltaV: number } {
  const m1 = Math.max(1e-6, selfMass * Math.max(1, massScale)), m2 = Math.max(0, otherMass)
  const v = Math.max(0, closingSpeed)
  const total = m1 + m2
  return {
    selfSpeedLoss: v * (m2 / total) * (1 - Math.min(1, Math.max(0, impactDamping))),
    otherDeltaV: v * (m1 / total),
  }
}

export function createAbilities(): Abilities {
  const out: AbilityOutput = {
    ...emptyRacing(),
    meter: 0, active: null, zone: 0, massScale: 1, impactDamping: 0, smashThrough: false, events: [],
  }
  let t = 0 // seconds into the ability running
  let kick = -1 // seconds into the Roar's kick, or -1
  let wasFull = false

  const fill = (amount: number) => {
    if (!(amount > 0) || out.active) return
    out.meter = Math.min(METER.max, out.meter + amount)
  }

  const end = () => {
    if (!out.active) return
    out.events.push({ kind: 'ability-end', ability: out.active })
    out.active = null
    t = 0
  }

  return {
    out,
    add(amount: number) { if (amount > 0 && !out.active) out.meter = Math.min(METER.max, out.meter + amount) },
    reset() {
      out.meter = 0; out.active = null; out.zone = 0; out.massScale = 1; out.impactDamping = 0; out.smashThrough = false
      out.events.length = 0; out.impulses.length = 0
      out.timeScale = 1; out.steeringBoost = 1; out.fovDelta = 0; out.motionBlurDelta = 0
      t = 0; kick = -1; wasFull = false
    },
    step(ctx: AbilityContext): AbilityOutput {
      const dt = safeDt(ctx.dt)
      out.events.length = 0
      out.impulses.length = 0

      // A press: a full meter starts the ability asked for; pressing during a Zone ends it early (what is left stays).
      // The press's own step counts toward the ability's time, so after n steps of `dt` it has run n × dt.
      if (ctx.press) {
        if (out.active === 'zone' && ctx.press === 'zone') end()
        else if (!out.active && out.meter >= METER.max - 1e-9) {
          out.events.push({ kind: 'ability-start', ability: ctx.press })
          if (ctx.press === 'roar') {
            out.meter = 0
            roarImpulses(ctx.self.at, forwardOf(ctx.self), ctx.targets ?? [], out.impulses)
            out.events.push({ kind: 'roar', pushed: out.impulses.length })
            out.events.push({ kind: 'ability-end', ability: 'roar' })
            kick = 0
          } else {
            out.active = ctx.press
            t = 0
          }
        }
      }
      if (out.active) {
        t += dt
        const length = out.active === 'zone' ? ZONE.seconds : AGRO.seconds
        out.meter = Math.max(0, METER.max * (1 - t / length))
      }

      // The meter fills only while nothing runs.
      if (!out.active) {
        fill(METER.draftPerSecond * Math.max(0, Math.min(1, ctx.draft ?? 0)) * dt)
        if (ctx.drifting) fill(METER.driftPerSecond * dt)
        if (ctx.airborne && Math.hypot(ctx.self.vel[0], ctx.self.vel[2]) * 3.6 >= METER.airMinKmh) fill(METER.airPerSecond * dt)
        fill(METER.nearMiss * Math.max(0, ctx.nearMisses ?? 0))
      }
      const full = out.meter >= METER.max - 1e-9
      if (full && !wasFull && !out.active) out.events.push({ kind: 'meter-full' })
      wasFull = full

      // Zone: an exact one-pole toward 1 while it runs and back to 0 after, so 30, 60 and 120 fps agree.
      out.zone = ease(out.zone, out.active === 'zone' ? 1 : 0, out.active === 'zone' ? ZONE.tauIn : ZONE.tauOut, dt)
      if (out.zone < 1e-4 && out.active !== 'zone') out.zone = 0
      out.timeScale = 1 - (1 - ZONE.timeScale) * out.zone
      out.steeringBoost = 1 + ZONE.steering * out.zone

      // Agro: a window of its own length with a quick rise and fall.
      const agro = out.active === 'agro' ? envelope(t, AGRO.seconds, AGRO.attack, AGRO.release) : 0
      // One that has run its length ends once this step's outputs are taken (the Zone then eases back from the next).
      if (out.active && t >= (out.active === 'zone' ? ZONE.seconds : AGRO.seconds) - TIME_EPS) { out.meter = 0; end() }
      out.massScale = 1 + (AGRO.massScale - 1) * agro
      out.impactDamping = AGRO.damping * agro
      out.smashThrough = agro > 0.5

      // Roar's kick: a snap up over `kickAttack` and a fade over the rest, by its age (its own step counted).
      let roar = 0
      if (kick >= 0) {
        kick += dt
        roar = envelope(kick, ROAR.kickSeconds, ROAR.kickAttack, ROAR.kickSeconds)
        if (kick >= ROAR.kickSeconds - TIME_EPS) kick = -1
      }

      out.fovDelta = ZONE.fov * out.zone + AGRO.fov * agro + ROAR.fov * roar
      out.motionBlurDelta = AGRO.blur * agro + ROAR.blur * roar
      return out
    },
  }
}

/** The car's horizontal facing: its velocity's when moving, else its nose's, else +z. */
function forwardOf(b: RacingBody): Vec3 {
  const v = Math.hypot(b.vel[0], b.vel[2])
  if (v > 1) return b.vel
  return b.forward ?? [0, 0, 1]
}

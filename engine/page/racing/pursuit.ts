// The police pursuit director: how hot the player is, what the cops do about it, and what the city hears and sees.
//
// Heat is a meter from 0 to just under 4; its whole part is the heat level, 0 to 3. Cops raise it when they see the
// player speeding for a while, crash into things or into them, or bring down a pursuit breaker. Level 1 starts a
// chase; every level puts more units on the road (`UNITS_FOR_HEAT`) and lets them see further.
//
//   IDLE      no chase. Heat left over from an escape drains slowly; a cop who sees a player still wanted chases.
//   CHASE     a cop sees the player. Speeding keeps adding heat.
//   EVADE     no cop has seen the player for a moment; after EVADE_SECONDS of not being seen, the cops lose them.
//   COOLDOWN  the cops search where they last saw the player; after COOLDOWN_SECONDS unseen the player escapes and
//             heat drops a level. Seen again in EVADE or COOLDOWN: back to CHASE, heat kept.
//   BUSTED    the player sat under 5 km/h within BUST_RADIUS of a working cop for BUST_SECONDS. Ends the chase.
//
// The units drive by race-ai.ts: `InterceptPlanner` gives each a front, flank or chase role and a macro route, which
// `macroHandoff` and the street's local driving follow. A pursuit breaker that comes down on cops wrecks those inside
// its radius and disables those at its edge for a while; each takedown adds heat, a bounty and nitrous.
//
// The game writes the inputs (the suspect's slots, each unit's pose, road and whether it can see the player: sight
// lines are the game's raycasts, not this file's) and calls `step` once a frame with the integer millisecond clock.
// Outputs are typed arrays and plain flags: unit states and roles, roof light bars for `lights.ts`, and the pursuit's
// sound state for `sound/mixer.ts`. Positions are cells (10 cells = 1 m), speeds m/s. This file allocates nothing
// once built (engine/test/racing-ai.mjs counts it). The pincer planner it calls twice a second (race-ai.ts) boxes a
// few numbers a plan until V8 has fully optimised it, a few minutes into play.
import { CLASS_SPEED, type JunctionRouter } from '../junction-graph.ts'
import { InterceptPlanner, ROLE_NONE, createPoliceUnit, type PlayerTrack, type PoliceUnit } from '../race-ai.ts'
import type { LocalLightSink } from '../lights.ts'
import type { Mixer } from '../sound/mixer.ts'

// ── States ──
export const PURSUIT_IDLE = 0
export const PURSUIT_CHASE = 1
export const PURSUIT_EVADE = 2
export const PURSUIT_COOLDOWN = 3
export const PURSUIT_BUSTED = 4

export const UNIT_EMPTY = 0
/** On the road, not chasing. */
export const UNIT_PATROL = 1
export const UNIT_PURSUE = 2
/** Searching where the player was last seen (COOLDOWN). */
export const UNIT_SEARCH = 3
/** Knocked out for DISABLE_MS by the edge of a breaker; comes back. */
export const UNIT_DISABLED = 4
/** Wrecked: out of the chase until the game removes it. */
export const UNIT_WRECKED = 5

/** A unit's role while searching (race-ai's roles are 0..3). */
export const ROLE_SEARCH = 4

// ── Tuning ──
export const MAX_UNITS = 6
export const HEAT_MAX = 3
/** Units the director wants on the road at each heat level. */
export const UNITS_FOR_HEAT: readonly number[] = [1, 2, 4, 6]
/** How far (cells) a unit can see the player at each heat level, when the game says nothing is in the way. */
export const SIGHT_RANGE: readonly number[] = [800, 1200, 1600, 2000]
/** Seconds unseen before the cops lose the player, and then searching before the player escapes, by level. */
export const EVADE_SECONDS: readonly number[] = [0, 6, 8, 10]
export const COOLDOWN_SECONDS: readonly number[] = [0, 10, 15, 20]
/** Speeding: over the road's speed times this plus the margin (m/s). */
export const SPEED_TOLERANCE = 1.25
export const SPEED_MARGIN = 3
/** Seconds of seen speeding that start a chase. */
export const SPEEDING_GRACE = 2.5
/** Heat per second of speeding in a chase; per crash into traffic; per crash into a cop. */
export const HEAT_SPEEDING = 0.025
export const HEAT_CRASH = 0.1
export const HEAT_COP_CRASH = 0.3
/** Heat for bringing a breaker down, for each cop it wrecks and each it disables. */
export const HEAT_BREAKER = 0.5
export const HEAT_TAKEDOWN = 0.35
export const HEAT_DISABLE = 0.15
/** Heat lost per second while IDLE. */
export const HEAT_DRAIN = 0.02
/** Nitrous (tank fraction) and bounty for each cop wrecked and each disabled. The bounty scales with level + 1. */
export const NITRO_TAKEDOWN = 0.25
export const NITRO_DISABLE = 0.1
export const BOUNTY_TAKEDOWN = 1000
export const BOUNTY_DISABLE = 250
/** A breaker disables cops out to this many times its radius. */
export const DISABLE_REACH = 1.5
export const DISABLE_MS = 8000
/** Busted: under this speed (m/s; 5 km/h), within this many cells of a working cop, for this many seconds. */
export const BUST_SPEED = 5 / 3.6
export const BUST_RADIUS = 150
export const BUST_SECONDS = 4
/** Milliseconds between pincer plans (an event plans at once). */
export const PLAN_MS = 500
/** Cells within which a siren is heard at all. */
export const SIREN_HEAR = 3000
/** Light bar strobe rate, Hz, by heat level. */
export const STROBE_HZ: readonly number[] = [2.4, 2.6, 3.2, 4]
/** Cells above a unit's base its light bar sits, and either side of its middle each lamp sits. */
export const BAR_HEIGHT = 16
export const BAR_SIDE = 4.2
/** Longest frame (s) any timer counts: a hitch must not bust, evade or heat anyone. */
export const MAX_DT = 0.1

// ── Suspect (the player) input slots ──
export const SUSPECT_X = 0
export const SUSPECT_Y = 1
export const SUSPECT_Z = 2
export const SUSPECT_SPEED = 3
/** Macro edge the player is on (`router.nearest` with its heading), -1 off the graph. */
export const SUSPECT_EDGE = 4
/** Fraction along it. */
export const SUSPECT_T = 5
const SUSPECT_FIELDS = 6

// ── Light bar output: two lamps a unit, LIGHT_FIELDS floats a lamp ──
export const LIGHT_X = 0
export const LIGHT_Y = 1
export const LIGHT_Z = 2
export const LIGHT_R = 3
export const LIGHT_G = 4
export const LIGHT_B = 5
export const LIGHT_FIELDS = 6
/** Reach, falloff, specular and priority of a lamp, as `emitEmergencyFlashers` (traffic-ai.ts) uses them. */
export const LAMP_RANGE = 245
export const LAMP_HALF = 58
export const LAMP_SPEC = 1.5
export const LAMP_PRIORITY = 250

/** Collision kinds for `collision`. */
export const CRASH_TRAFFIC = 0
export const CRASH_COP = 1

/** What the pursuit sounds like now; `applyPursuitAudio` hands the event to the racing mix. */
export interface PursuitAudio {
  /** A chase is on (CHASE, EVADE or COOLDOWN). */
  pursuit: boolean
  /** A working unit with its lights on is within SIREN_HEAR. */
  siren: boolean
  evading: boolean
  cooldown: boolean
  busted: boolean
  /** True for the one frame after a breaker came down: pulse `pursuitBreakerSmash`. */
  breakerSmash: boolean
  heat: number
}

/** Indices into `PursuitDirector.audioLevel`. */
export const AUDIO_SIREN = 0
export const AUDIO_INTENSITY = 1

/** Pulses the racing mix's breaker duck on the frame a breaker came down. */
export function applyPursuitAudio(audio: Readonly<PursuitAudio>, mix: Pick<Mixer, 'pulse'>): void {
  if (audio.breakerSmash) mix.pulse('pursuitBreakerSmash')
}

export class PursuitDirector {
  readonly router: JunctionRouter
  readonly planner: InterceptPlanner
  /** The units' routes and roles (race-ai.ts), slot for slot with the columns below. */
  readonly units: readonly PoliceUnit[]

  // ── Inputs ──
  readonly suspect = new Float64Array(SUSPECT_FIELDS)
  readonly ux = new Float64Array(MAX_UNITS)
  readonly uy = new Float64Array(MAX_UNITS)
  readonly uz = new Float64Array(MAX_UNITS)
  /** Unit forward direction on the ground (unit length). */
  readonly ufx = new Float64Array(MAX_UNITS)
  readonly ufz = new Float64Array(MAX_UNITS)
  /** Macro edge each unit drives, -1 off the graph. */
  readonly uedge = new Int32Array(MAX_UNITS).fill(-1)
  /** 1 when nothing stands between the unit and the player (the game's raycast); range is checked here. */
  readonly sees = new Uint8Array(MAX_UNITS).fill(1)

  // ── Outputs ──
  state = PURSUIT_IDLE
  /** Heat meter, 0 .. HEAT_MAX + 1 (exclusive); `level` is its whole part. */
  readonly heatMeter = new Float64Array(1)
  level = 0
  readonly unitState = new Uint8Array(MAX_UNITS)
  /** Units to add (positive) or take away (negative) to match the heat level. */
  wanted = 1
  /** Seconds into the evade, cooldown and bust timers. */
  readonly timers = new Float64Array(3)
  takedowns = 0
  disables = 0
  bounty = 0
  /** Two lamps a unit: LIGHT_FIELDS floats each; an unlit lamp is black. */
  readonly lightSpec = new Float32Array(MAX_UNITS * 2 * LIGHT_FIELDS)
  readonly audio: PursuitAudio = { pursuit: false, siren: false, evading: false, cooldown: false, busted: false, breakerSmash: false, heat: 0 }
  /** AUDIO_SIREN: nearness of the nearest siren, 0..1; AUDIO_INTENSITY: how hot the chase sounds, 0..1. */
  readonly audioLevel = new Float32Array(2)
  /** Whether a unit saw the player on the last step. */
  seen = false

  private readonly disabledUntil = new Float64Array(MAX_UNITS)
  /** Scalars kept in a typed array so they never box (a double passed to a call that is not inlined is allocated):
   * 0 dt, 1 seconds of seen speeding, 2 nitrous earned and not yet taken, 3 squared cells to the nearest working cop. */
  private readonly f = new Float64Array(4)
  private readonly track: PlayerTrack = { edge: -1, t: 0, speed: 0 }
  private lastMs = -1
  private planAt = 0
  private planNow = false
  private smashPending = false
  private readonly breakerIds = new Float64Array(16).fill(NaN)
  private breakerNext = 0

  constructor(router: JunctionRouter) {
    this.router = router
    this.planner = new InterceptPlanner(router, MAX_UNITS, 64, 30)
    this.units = Array.from({ length: MAX_UNITS }, (_, i) => createPoliceUnit(i))
    this.suspect[SUSPECT_EDGE] = -1
  }

  get heat(): number { return this.heatMeter[0] }

  /** Back to no chase and no heat; working and disabled units go back on patrol, wrecks stay until removed. */
  reset(): void {
    this.state = PURSUIT_IDLE
    this.heatMeter[0] = 0
    this.level = 0
    this.timers.fill(0)
    this.f.fill(0)
    this.takedowns = this.disables = this.bounty = 0
    this.lastMs = -1
    this.planNow = false
    this.smashPending = false
    for (let u = 0; u < MAX_UNITS; u++) {
      const st = this.unitState[u]
      if (st !== UNIT_EMPTY && st !== UNIT_WRECKED) this.setUnit(u, UNIT_PATROL)
    }
  }

  /** Puts a unit on the road; the game then writes its pose. Returns its slot, or -1 when all are taken. */
  addUnit(): number {
    for (let u = 0; u < MAX_UNITS; u++) {
      if (this.unitState[u] !== UNIT_EMPTY) continue
      this.setUnit(u, this.chasing() ? (this.state === PURSUIT_COOLDOWN ? UNIT_SEARCH : UNIT_PURSUE) : UNIT_PATROL)
      this.planNow = true
      return u
    }
    return -1
  }

  /** Takes a unit off the road (despawned, or a wreck cleared). */
  removeUnit(u: number): void {
    if (u >= 0 && u < MAX_UNITS) this.setUnit(u, UNIT_EMPTY)
  }

  /** The player crashed into traffic or property (`CRASH_TRAFFIC`) or into a cop (`CRASH_COP`). */
  collision(kind: number): void {
    if (this.state === PURSUIT_BUSTED) return
    if (kind === CRASH_COP) {
      this.addHeat(HEAT_COP_CRASH)
      if (this.heatMeter[0] < 1) this.heatMeter[0] = 1
      this.enter(PURSUIT_CHASE)
    } else if (this.seen || this.chasing()) {
      this.addHeat(HEAT_CRASH)
    }
  }

  /**
   * A pursuit breaker `id` came down at (x, z) cells with impact radius `radius` cells. Cops inside it are wrecked,
   * cops within DISABLE_REACH of it disabled. Each counts once, however often the same breaker is reported. Returns
   * how many cops it took out (wrecked and disabled).
   */
  breakerCollapse(id: number, x: number, z: number, radius: number, nowMs: number): number {
    for (let k = 0; k < this.breakerIds.length; k++) if (this.breakerIds[k] === id) return 0
    this.breakerIds[this.breakerNext] = id
    this.breakerNext = (this.breakerNext + 1) % this.breakerIds.length
    if (this.state === PURSUIT_BUSTED) return 0
    let wrecked = 0, disabled = 0
    const r2 = radius * radius, d2max = r2 * DISABLE_REACH * DISABLE_REACH
    for (let u = 0; u < MAX_UNITS; u++) {
      const s = this.unitState[u]
      if (s === UNIT_EMPTY || s === UNIT_WRECKED) continue
      const dx = this.ux[u] - x, dz = this.uz[u] - z, d2 = dx * dx + dz * dz
      if (d2 <= r2) { this.setUnit(u, UNIT_WRECKED); wrecked++ }
      else if (d2 <= d2max && s !== UNIT_DISABLED) { this.setUnit(u, UNIT_DISABLED); this.disabledUntil[u] = nowMs + DISABLE_MS; disabled++ }
    }
    const out = wrecked + disabled
    const level = this.level
    this.smashPending = true
    if (out > 0 || this.seen || this.chasing()) {
      this.addHeat(HEAT_BREAKER + HEAT_TAKEDOWN * wrecked + HEAT_DISABLE * disabled)
      if (out > 0 && this.heatMeter[0] < 1) this.heatMeter[0] = 1
    }
    if (out > 0) {
      this.takedowns += wrecked
      this.disables += disabled
      this.bounty += (BOUNTY_TAKEDOWN * wrecked + BOUNTY_DISABLE * disabled) * (level + 1)
      this.f[2] += NITRO_TAKEDOWN * wrecked + NITRO_DISABLE * disabled
      if (!this.chasing()) this.enter(PURSUIT_CHASE)
      this.planNow = true
    }
    return out
  }

  /** Nitrous earned from takedowns since the last call (tank fraction); the game adds it to the player's tank. */
  takeNitroBonus(): number {
    const n = this.f[2]
    this.f[2] = 0
    return n
  }

  /** One frame. `nowMs` is the game clock in integer milliseconds. */
  step(nowMs: number): void {
    const f = this.f, s = this.suspect, timers = this.timers
    f[0] = this.lastMs < 0 ? 0 : Math.min(MAX_DT, Math.max(0, (nowMs - this.lastMs) / 1000))
    this.lastMs = nowMs
    const dt = f[0]
    this.audio.breakerSmash = this.smashPending
    this.smashPending = false

    // Disabled units come back.
    for (let u = 0; u < MAX_UNITS; u++) {
      if (this.unitState[u] === UNIT_DISABLED && nowMs >= this.disabledUntil[u]) {
        this.setUnit(u, this.chasing() ? (this.state === PURSUIT_COOLDOWN ? UNIT_SEARCH : UNIT_PURSUE) : UNIT_PATROL)
        this.planNow = true
      }
    }

    // Who sees the player, and how close the nearest working cop is.
    const px = s[SUSPECT_X], pz = s[SUSPECT_Z]
    const sight = SIGHT_RANGE[this.level]
    let seen = false, near2 = Infinity
    for (let u = 0; u < MAX_UNITS; u++) {
      if (!this.working(u)) continue
      const dx = this.ux[u] - px, dz = this.uz[u] - pz, d2 = dx * dx + dz * dz
      if (d2 < near2) near2 = d2
      if (this.sees[u] && d2 <= sight * sight) seen = true
    }
    this.seen = seen
    f[3] = near2

    // Speeding: over the road's speed, for long enough, where a cop can see it.
    const e = s[SUSPECT_EDGE] | 0
    const limit = (e >= 0 ? CLASS_SPEED[this.router.graph.edgeCls[e]] : 14) * SPEED_TOLERANCE + SPEED_MARGIN
    const speeding = s[SUSPECT_SPEED] > limit
    f[1] = speeding && seen ? f[1] + dt : Math.max(0, f[1] - 2 * dt)

    // The state machine.
    if (this.state !== PURSUIT_BUSTED) {
      if (this.state === PURSUIT_IDLE) {
        if (seen && (f[1] >= SPEEDING_GRACE || this.heatMeter[0] >= 1)) {
          if (this.heatMeter[0] < 1) this.heatMeter[0] = 1
          this.enter(PURSUIT_CHASE)
        } else {
          this.heatMeter[0] = Math.max(0, this.heatMeter[0] - HEAT_DRAIN * dt)
        }
      } else if (seen) {
        if (this.state !== PURSUIT_CHASE) this.enter(PURSUIT_CHASE)
        if (speeding) { this.heatMeter[0] += HEAT_SPEEDING * dt; this.settleHeat() }
      } else if (this.state === PURSUIT_CHASE) {
        this.enter(PURSUIT_EVADE)
      } else if (this.state === PURSUIT_EVADE) {
        timers[0] += dt
        if (timers[0] >= EVADE_SECONDS[this.level]) this.enter(PURSUIT_COOLDOWN)
      } else if (this.state === PURSUIT_COOLDOWN) {
        timers[1] += dt
        if (timers[1] >= COOLDOWN_SECONDS[this.level]) {
          // Escaped: a level lower, at the top of that level, so it drains over 1 / HEAT_DRAIN seconds before the next.
          this.heatMeter[0] = this.level > 1 ? this.level - 0.01 : 0
          this.enter(PURSUIT_IDLE)
        }
      }
      this.updateLevel()

      // Busted: pinned near a working cop during a chase.
      if (this.chasing() && s[SUSPECT_SPEED] < BUST_SPEED && near2 <= BUST_RADIUS * BUST_RADIUS) {
        timers[2] += dt
        if (timers[2] >= BUST_SECONDS) this.enter(PURSUIT_BUSTED)
      } else timers[2] = 0
    }

    // Units wanted for this level, against the units on the road that can still drive.
    let live = 0
    for (let u = 0; u < MAX_UNITS; u++) if (this.unitState[u] !== UNIT_EMPTY && this.unitState[u] !== UNIT_WRECKED) live++
    this.wanted = UNITS_FOR_HEAT[this.level] - live

    // Plan the pincer while the player is seen (on its live track) or being looked for (on where it was last seen).
    if (seen && e >= 0) { this.track.edge = e; this.track.t = s[SUSPECT_T]; this.track.speed = s[SUSPECT_SPEED] }
    if (this.chasing() && this.track.edge >= 0 && (this.planNow || nowMs >= this.planAt)) {
      this.plan()
      this.planAt = nowMs + PLAN_MS
      this.planNow = false
    }

    this.writeLights(nowMs)
  }

  private plan(): void {
    const searching = this.state === PURSUIT_COOLDOWN
    for (let u = 0; u < MAX_UNITS; u++) {
      const unit = this.units[u]
      const st = this.unitState[u]
      unit.edge = st === UNIT_PURSUE || st === UNIT_SEARCH ? this.uedge[u] : -1
      if (unit.edge < 0) { unit.role = ROLE_NONE; unit.length = 0 }
    }
    this.planner.plan(this.track, this.units)
    if (searching) for (let u = 0; u < MAX_UNITS; u++) if (this.units[u].role !== ROLE_NONE) this.units[u].role = ROLE_SEARCH
  }

  private writeLights(nowMs: number): void {
    const spec = this.lightSpec, on = this.chasing() || this.state === PURSUIT_BUSTED
    const hz = STROBE_HZ[this.level]
    let lit = false
    for (let u = 0; u < MAX_UNITS; u++) {
      const o = u * 2 * LIGHT_FIELDS
      if (!on || !this.working(u)) {
        spec[o + LIGHT_R] = spec[o + LIGHT_G] = spec[o + LIGHT_B] = 0
        spec[o + LIGHT_FIELDS + LIGHT_R] = spec[o + LIGHT_FIELDS + LIGHT_G] = spec[o + LIGHT_FIELDS + LIGHT_B] = 0
        continue
      }
      lit = true
      const phase = ((nowMs * hz) / 1000 + u * 0.37) % 1
      // Two quick flashes red, then two blue (as emitEmergencyFlashers), with a glow between.
      const red = phase < 0.45 ? (phase < 0.16 || (phase > 0.24 && phase < 0.42) ? 1 : 0.22) : 0.06
      const blue = phase >= 0.5 ? (phase < 0.68 || (phase > 0.76 && phase < 0.94) ? 1 : 0.22) : 0.06
      // Right of travel is (-fz, fx) (x east, z south, y up); red sits on the left, blue on the right.
      const rx = -this.ufz[u], rz = this.ufx[u], y = this.uy[u] + BAR_HEIGHT
      spec[o + LIGHT_X] = this.ux[u] - rx * BAR_SIDE; spec[o + LIGHT_Y] = y; spec[o + LIGHT_Z] = this.uz[u] - rz * BAR_SIDE
      spec[o + LIGHT_R] = 3.8 * red; spec[o + LIGHT_G] = 0.3 * red; spec[o + LIGHT_B] = 0.23 * red
      const b = o + LIGHT_FIELDS
      spec[b + LIGHT_X] = this.ux[u] + rx * BAR_SIDE; spec[b + LIGHT_Y] = y; spec[b + LIGHT_Z] = this.uz[u] + rz * BAR_SIDE
      spec[b + LIGHT_R] = 0.36 * blue; spec[b + LIGHT_G] = 1.3 * blue; spec[b + LIGHT_B] = 3.6 * blue
    }
    const a = this.audio
    a.pursuit = this.chasing()
    a.evading = this.state === PURSUIT_EVADE
    a.cooldown = this.state === PURSUIT_COOLDOWN
    a.busted = this.state === PURSUIT_BUSTED
    a.heat = this.level
    const near = Math.sqrt(this.f[3])
    a.siren = lit && near < SIREN_HEAR
    this.audioLevel[AUDIO_SIREN] = a.siren ? 1 - near / SIREN_HEAR : 0
    this.audioLevel[AUDIO_INTENSITY] = a.pursuit ? (this.level / HEAT_MAX) * (a.evading ? 0.7 : a.cooldown ? 0.45 : 1) : 0
  }

  /** Hands the lit lamps to a `lights.ts` sink (`LocalLights` in the page) as point lights. */
  emitLights(sink: LocalLightSink): void {
    const spec = this.lightSpec
    for (let o = 0; o < spec.length; o += LIGHT_FIELDS) {
      const r = spec[o + LIGHT_R], g = spec[o + LIGHT_G], b = spec[o + LIGHT_B]
      if (r + g + b < 0.5) continue
      sink.addPoint(spec[o + LIGHT_X], spec[o + LIGHT_Y], spec[o + LIGHT_Z], r, g, b, LAMP_RANGE, LAMP_HALF, LAMP_SPEC, LAMP_PRIORITY, 0)
    }
  }

  private chasing(): boolean {
    return this.state === PURSUIT_CHASE || this.state === PURSUIT_EVADE || this.state === PURSUIT_COOLDOWN
  }

  /** A unit that can drive and see: on the road, not disabled or wrecked. */
  private working(u: number): boolean {
    const s = this.unitState[u]
    return s === UNIT_PATROL || s === UNIT_PURSUE || s === UNIT_SEARCH
  }

  /** For events only: the per-frame path adds to `heatMeter` itself and calls `settleHeat`. */
  private addHeat(h: number): void {
    this.heatMeter[0] += h
    this.settleHeat()
  }

  private settleHeat(): void {
    if (this.heatMeter[0] > HEAT_MAX + 0.999) this.heatMeter[0] = HEAT_MAX + 0.999
    this.updateLevel()
  }

  private updateLevel(): void {
    const lvl = Math.min(HEAT_MAX, Math.floor(this.heatMeter[0]))
    if (lvl !== this.level) { this.level = lvl; this.planNow = true }
  }

  private enter(state: number): void {
    if (state === this.state) return
    this.state = state
    this.timers[0] = this.timers[1] = 0
    // Busted: the units stay where they are, lights on, and nothing more is planned.
    if (state === PURSUIT_BUSTED) return
    this.timers[2] = 0
    const to = state === PURSUIT_CHASE || state === PURSUIT_EVADE ? UNIT_PURSUE : state === PURSUIT_COOLDOWN ? UNIT_SEARCH : UNIT_PATROL
    for (let u = 0; u < MAX_UNITS; u++) if (this.working(u)) this.setUnit(u, to)
    this.updateLevel()
    this.planNow = true
  }

  private setUnit(u: number, state: number): void {
    this.unitState[u] = state
    if (state === UNIT_PATROL || state === UNIT_EMPTY || state === UNIT_WRECKED || state === UNIT_DISABLED) {
      const unit = this.units[u]
      unit.edge = -1
      unit.role = ROLE_NONE
      unit.length = 0
      unit.index = 0
    }
  }
}

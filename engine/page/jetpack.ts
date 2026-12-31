// How a jetpack flies (#2451): from the keys, the look and what the core says the body did, the velocity the body is to
// have next. Pure: no page, no clock of its own. person.ts asks it each frame and tells the core's flying motor
// (living/flyer.rs), which moves the body and keeps it out of what stands; `felt` hears back how fast it really went.
//
// Units: cells (10 cm), seconds, radians. Clock: the body's own time, so a pause or slow motion holds the flight too.
//
// States, and how each is left:
//   off      `ignite()` lights it, unless it is stalled.
//   flying   `cut()` (the key, riding, dying, a teleport), a landing (feet down, slow, not climbing), or a crash.
//   stalled  off, and cannot be lit until STALL seconds have gone. Only a crash leaves it here.
// Hover and cruise are one state: how fast it goes decides how it handles.

export type V3 = [number, number, number]

/**
 * - `hover`: forward, back and aside with nothing held long (12 m/s): slow enough to set down on a balcony.
 * - `cruise`: what holding forward comes to, 57 m/s (205 km/h). `boost`: 78 m/s (281 km/h), for `boostSeconds`,
 *   back again in `boostBack` seconds of not using it. Not lit under `boostLeast` of it, and once run dry not until the
 *   key has been let go: held down it does not stutter at empty.
 * - `climb`: straight up and down (14 m/s), on top of where the look takes it.
 * - `thrust`, `boostThrust`, `brake`, `nimble`: cells a second, a second. Cruise is 2.4 s away and a stop from it 1.5 s
 *   and 43 m; `nimble` is what it has while slow.
 * - `turn`, `boostTurn`: how fast its way comes round to the look (radians a second): a half turn at cruise is 1.3 s.
 * - `ceiling`: the height over the sea it climbs no higher than, 1200 m, thinning over the last `thin`.
 */
export const JET = {
  hover: 120, cruise: 570, boost: 780, climb: 140,
  thrust: 240, boostThrust: 480, brake: 380, nimble: 340,
  turn: 2.4, boostTurn: 1.8,
  boostSeconds: 4, boostBack: 6, boostLeast: 0.2,
  ceiling: 12_000, thin: 2_000,
} as const
/** Slower than this it is flown as a hover, faster by its look alone, and between them some of both (cells a second). */
const SLOW = 90, FAST = 240
/** The speed lost at once along the way it means to go (cells a second) that is a crash, and that is a scrape. */
export const CRASH = 160, SCRAPE = 40
/** How long a crash leaves it out (seconds). */
export const STALL = 1.1
/** How fast the speed it had is forgotten (cells a second, a second): over the brake, so braking is no crash, and slow enough that a blow the core takes a few answers over is still one. */
const REMEMBERS = 900
/** No further than this from how fast the body really goes is it asked to be (cells a second): held at a wall it winds nothing up. */
const LEADS = 260
/** The core's motor comes to the climb it is told in this long (seconds, 1/6: flyer.rs `h * 6.0`): it is told that much early. */
const CLIMB_LAG = 1 / 6
/** Fast and this near the ground (cells) it is kept from sinking into it; held down (C) and slow, it lands. */
const SKIM = 30, SKIM_LEAST = 9
/** Slow and near the ground it is let down no faster than this, and this much more for each cell under it (cells a second): it touches at 2.5 m/s. */
const FLARE = 25, FLARES = 5
/** Told to sink this fast or faster (cells a second) and held where it is for this long (seconds), it is down: on a curb's or a roof's edge no foot stands, and it would hang there. */
const SINKS = 10, HELD_UP = 0.4
/** The first moments off the ground (seconds) it lifts by itself, and how fast. */
const LIFTS = 0.45, LIFT = 70

export interface Flown {
  /** Which way the eye looks (`Pose`: 0 is north, up is positive). */
  readonly yaw: number
  readonly pitch: number
  /** The keys, or a stick's share of them: -1 to 1. */
  readonly forward: number
  readonly side: number
  readonly rise: number
  readonly boost: boolean
  /** How far under the feet, and under where they will be in a moment, something stands (cells); null for nothing near. */
  readonly clearance: number | null
  /** The height of the feet over the sea (cells). */
  readonly height: number
  /** Whether a foot is on something, or it hangs from a parachute. */
  readonly touching: boolean
}

export type JetEvent = 'lit' | 'landed' | 'cut' | 'crashed' | 'scraped'

export interface Jetpack {
  readonly on: boolean
  /** The velocity asked for. */
  readonly velocity: Readonly<V3>
  /** What the core's motor is to be told so that its climb is `velocity`'s. */
  readonly climbAsked: number
  readonly speed: number
  /** 0 hovering to 1 at cruise. */
  readonly cruising: number
  /** 0 to 1: how much of the boost is in use, and how much is left. */
  readonly boosting: number
  readonly charge: number
  /** 0 idling to 1 flat out: what the flame and the sound go by. */
  readonly throttle: number
  /** How the body lies (radians): forward from upright, and to the right. */
  readonly lean: number
  readonly bank: number
  /** Seconds until it can be lit again after a crash. */
  readonly stalled: number
  /** Lights it, going as fast as the body goes. False while stalled or already lit. */
  ignite(velocity: Readonly<V3>): boolean
  cut(): void
  step(dt: number, by: Flown): JetEvent | null
  /** How fast the core moved the body in its last answer. */
  felt(velocity: Readonly<V3>, dt: number): JetEvent | null
}

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v))
const smooth = (v: number) => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t) }

export function createJetpack(): Jetpack {
  const v: V3 = [0, 0, 0], want: V3 = [0, 0, 0]
  let on = false, aired = 0, stalled = 0, charge = 1, boosting = 0, spent = false, lights = false, throttle = 0, lean = 0, bank = 0
  let climbAsked = 0, had = 0, held = 0
  /** After a crash: how it lay, and how long ago. It goes over backwards once while the pack is stalled, fast and then slower. */
  let thrown: { lean: number; bank: number; ago: number } | null = null
  const speedOf = () => Math.hypot(v[0], v[1], v[2])
  const cruisingAt = (speed: number) => smooth((speed - SLOW) / (JET.cruise - SLOW))
  const stop = () => { on = false; boosting = 0; throttle = 0; had = 0; held = 0; climbAsked = 0 }
  return {
    get on() { return on },
    get velocity() { return v },
    get climbAsked() { return climbAsked },
    get speed() { return on ? speedOf() : 0 },
    get cruising() { return on ? cruisingAt(speedOf()) : 0 },
    get boosting() { return boosting },
    get charge() { return charge },
    get throttle() { return throttle },
    get lean() { return lean },
    get bank() { return bank },
    get stalled() { return stalled },
    ignite(velocity) {
      if (on || stalled > 0) return false
      on = true; aired = 0; had = 0; held = 0; spent = lights = false; thrown = null
      for (let a = 0; a < 3; a++) v[a] = velocity[a]
      climbAsked = Math.max(1, v[1])
      return true
    },
    cut() { stop() },
    step(dt, by) {
      stalled = Math.max(0, stalled - dt)
      if (!on || !(dt > 0)) {
        if (on) return null
        charge = Math.min(1, charge + dt / JET.boostBack)
        if (thrown && !by.touching && thrown.ago + dt < STALL) {
          thrown.ago += dt
          const k = thrown.ago / STALL, gone = 1 - (1 - k) * (1 - k)
          lean = thrown.lean + (-Math.PI * 2 - thrown.lean) * gone
          bank = thrown.bank * (1 - k) + Math.sin(k * Math.PI) * 0.6
          return null
        }
        if (thrown) { thrown = null; lean = Math.atan2(Math.sin(lean), Math.cos(lean)) }
        lean *= Math.exp(-dt * 8); bank *= Math.exp(-dt * 8)
        return null
      }
      aired += dt
      const speed = speedOf(), level = Math.hypot(v[0], v[2])
      // Slow, forward is along the ground whatever the look; fast, it goes where it looks.
      const follows = smooth((speed - SLOW) / (FAST - SLOW)), pitch = by.pitch * follows, cp = Math.cos(pitch)
      const fx = Math.sin(by.yaw), fz = -Math.cos(by.yaw)
      // The boost: only going forward.
      if (charge <= 0) spent = true
      if (!by.boost) spent = false
      const boosts = lights = by.boost && by.forward > 0.1 && !spent && charge >= (lights ? Number.EPSILON : JET.boostLeast)
      charge = clamp(charge + (boosts ? -dt / JET.boostSeconds : dt / JET.boostBack), 0, 1)
      boosting += ((boosts ? 1 : 0) - boosting) * (1 - Math.exp(-dt * 7))
      const ahead = by.forward > 0 ? by.forward * (boosts ? JET.boost : JET.cruise) : by.forward * JET.hover
      want[0] = fx * cp * ahead - fz * by.side * JET.hover
      want[1] = Math.sin(pitch) * ahead + by.rise * JET.climb
      want[2] = fz * cp * ahead + fx * by.side * JET.hover
      if (aired < LIFTS && by.rise >= 0) want[1] = Math.max(want[1], LIFT)
      const wants = Math.hypot(want[0], want[1], want[2])
      const wasX = v[0], wasY = v[1], wasZ = v[2]
      if (speed > SLOW && wants > SLOW) {
        // Its way comes round at a rate, its speed changes along it: at cruise a sideways thrust alone would let it slide for seconds.
        const dot = clamp((v[0] * want[0] + v[1] * want[1] + v[2] * want[2]) / (speed * wants), -1, 1), off = Math.acos(dot)
        const rate = JET.turn + (JET.boostTurn - JET.turn) * boosting, by1 = Math.min(off, Math.min(rate, off * 7) * dt)
        if (off > 1e-4) {
          // (Round about: with no plane to turn in, it turns level.)
          let ox = want[0] / wants - (v[0] / speed) * dot, oy = want[1] / wants - (v[1] / speed) * dot, oz = want[2] / wants - (v[2] / speed) * dot
          let long = Math.hypot(ox, oy, oz)
          if (long < 1e-3) { ox = -v[2]; oy = 0; oz = v[0]; long = Math.hypot(ox, oz) || 1 }
          const c = Math.cos(by1), s = Math.sin(by1)
          for (let a = 0; a < 3; a++) v[a] = v[a] * c + ((a === 0 ? ox : a === 1 ? oy : oz) / long) * speed * s
        }
        // (Asked to go back the way it came it brakes into the turn.)
        const goal = wants * Math.max(0.25, Math.cos(Math.min(off, Math.PI / 2)))
        const next = goal > speed ? Math.min(goal, speed + (boosts ? JET.boostThrust : JET.thrust) * dt) : Math.max(goal, speed - JET.brake * dt)
        for (let a = 0; a < 3; a++) v[a] *= next / speed
      } else {
        const dx = want[0] - v[0], dy = want[1] - v[1], dz = want[2] - v[2], long = Math.hypot(dx, dy, dz)
        const most = (speed > FAST ? JET.brake : JET.nimble) * dt, k = long > most ? most / long : 1
        v[0] += dx * k; v[1] += dy * k; v[2] += dz * k
      }
      // Fast and low it skims: a road that rises under it lifts it. Slow, or held down slow, it is let down.
      if (by.clearance !== null && by.clearance < SKIM && level > FAST) v[1] = Math.max(v[1], (SKIM_LEAST - by.clearance) * 9)
      else if (by.clearance !== null && level <= FAST) v[1] = Math.max(v[1], -FLARE - Math.max(0, by.clearance) * FLARES)
      const thin = clamp((JET.ceiling - by.height) / JET.thin, 0, 1)
      if (v[1] > 0) v[1] = Math.min(v[1], JET.boost * thin)
      climbAsked = clamp(v[1] + ((v[1] - wasY) / dt) * CLIMB_LAG, -JET.boost, JET.boost)

      const now = speedOf(), cruising = cruisingAt(now), flat = Math.hypot(v[0], v[2])
      const turned = flat > 30 && Math.hypot(wasX, wasZ) > 30 ? Math.atan2(wasZ * -v[0] + wasX * v[2], wasX * v[0] + wasZ * v[2]) / dt : 0
      // Hovering it leans the way it goes; at cruise it lies along its way, head first.
      const drift = (v[0] * fx + v[2] * fz) / JET.hover, along = Math.PI / 2 - Math.atan2(v[1], Math.max(1, flat))
      const leans = clamp(drift, -1, 1) * 0.3 * (1 - cruising) + along * 0.86 * cruising
      const banks = clamp(turned * 0.42, -1, 1) * cruising * 1.05 + clamp((-v[0] * fz + v[2] * fx) / JET.hover, -1, 1) * 0.28 * (1 - cruising)
      lean += (leans - lean) * (1 - Math.exp(-dt * 6)); bank += (banks - bank) * (1 - Math.exp(-dt * 5))
      const works = clamp(0.32 + 0.2 * Math.max(0, by.rise) + 0.48 * Math.max(0, by.forward) + 0.2 * Math.abs(by.side) - 0.16 * Math.max(0, -by.rise), 0.12, 1)
      throttle += (works - throttle) * (1 - Math.exp(-dt * 9))

      if (by.touching && aired > LIFTS && by.rise <= 0 && level < JET.hover + 20 && v[1] <= 5) { stop(); return 'landed' }
      return null
    },
    felt(velocity, dt) {
      if (!on || !(dt > 0)) return null
      // Held against the way it means to go, and not against the way it went: a turn loses nothing.
      const means = speedOf(), goes = means > 1 ? (velocity[0] * v[0] + velocity[1] * v[1] + velocity[2] * v[2]) / means : 0
      const lost = means > 1 ? Math.min(had, means + LEADS) - goes : 0
      if (lost > CRASH) {
        stop(); stalled = STALL; thrown = { lean, bank, ago: 0 }
        for (let a = 0; a < 3; a++) v[a] = velocity[a]
        return 'crashed'
      }
      had = Math.max(Math.hypot(velocity[0], velocity[1], velocity[2]), had - REMEMBERS * dt)
      held = v[1] <= -SINKS && Math.hypot(velocity[0], velocity[1], velocity[2]) < SINKS / 3 ? held + dt : 0
      if (held >= HELD_UP) { stop(); return 'landed' }
      // (A scrape is one: what it lost is not lost again in the next answer.)
      const ox = v[0] - velocity[0], oy = v[1] - velocity[1], oz = v[2] - velocity[2], leads = Math.hypot(ox, oy, oz)
      const scraped = lost > SCRAPE
      const most = scraped ? SCRAPE : LEADS
      if (scraped) had = Math.max(0, goes)
      if (leads > most) { const s = most / leads; v[0] = velocity[0] + ox * s; v[1] = velocity[1] + oy * s; v[2] = velocity[2] + oz * s }
      return scraped ? 'scraped' : null
    },
  }
}

/** The turn (x, y, z, w) from upright to how someone lies who faces `heading` (their front at cos, 0, sin): leant forward, then banked to the right about their way. */
export function lies(heading: number, lean: number, bank: number, out: [number, number, number, number] = [0, 0, 0, 1]): [number, number, number, number] {
  const c = Math.cos(heading), s = Math.sin(heading)
  // Up goes over to the front about (up x front), and to the right about (up x right).
  const sl = Math.sin(lean / 2), cl = Math.cos(lean / 2), sb = Math.sin(bank / 2), cb = Math.cos(bank / 2)
  const lx = s * sl, lz = -c * sl, bx = c * sb, bz = s * sb
  // bank * lean
  out[0] = cb * lx + bx * cl
  out[1] = bz * lx - bx * lz
  out[2] = cb * lz + bz * cl
  out[3] = cb * cl - bx * lx - bz * lz
  return out
}

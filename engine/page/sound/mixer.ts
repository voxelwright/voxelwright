// The racing mix: a priority ducking matrix in the manner of RAGE's, driven by what the race is doing.
//
// Four tiers, highest first: the PLAYER (engine, turbo, tyre scrub and road beds, the vehicle's own foley, horns and
// sirens, crashes and pass-bys), the WORLD's destructibles (blasts, breaks, rubble), the RADIO, and the city's
// AMBIENCE (weather, sea, fire, far traffic). A higher tier is never ducked by a lower one; each lower tier is brought
// down, and made duller, by what the race is doing:
//
//   zoneSlowMo           time has slowed (the Zone): the world goes thick, the radio and the city sink
//   inTunnel             under a roof of concrete: the weather is outside, the radio stays; the room is NOT touched
//   nearMiss             a car went by close: a quick dip so the whoosh reads
//   pursuitBreakerSmash  a breaker is smashed: the impact has the mix for a second and a bit
//   highSpeed            fast: the wind and the road have the ears, the city drops back
//
// This file is the one owner of the matrix and of its ballistics (attack and release). It holds no state but numbers in
// typed arrays made once, and allocates nothing in `step`, so the page runs it every frame and a check runs it with
// the synthesiser in Node (`ears/race-mix.mjs`). Its answer is a gain and a low-pass per tier; `sound.ts` hands the
// answer to the synthesiser (`DUCK`, which ducks before the room: the room signature of `acoustics.rs` is never
// touched, so a tunnel keeps its reverb and a crash keeps its early reflections) and to the sample layer.
import { TIER } from './dsp.ts'

export { TIER }

/** What the race is doing, as far as sound is concerned. */
export interface Racing {
  zoneSlowMo: boolean
  inTunnel: boolean
  nearMiss: boolean
  pursuitBreakerSmash: boolean
  highSpeed: boolean
}
export type RacingFlag = keyof Racing

/** The flags, in the order the matrix keeps them. */
export const FLAGS: readonly RacingFlag[] = ['zoneSlowMo', 'inTunnel', 'nearMiss', 'pursuitBreakerSmash', 'highSpeed']

/** The open sky of the low-pass: nothing is dulled at or above this. */
export const OPEN_HZ = 20000
/** However many flags are on, no tier is brought down by more than this (dB). */
export const FLOOR_DB = -30

/**
 * One row of the matrix. `depth` is how far each lower tier is brought down (dB, negative) and `cut` the Hz it is
 * dulled to, both at full effect, for the world, the radio and the ambience in that order. The player is not in the
 * matrix: it is never ducked. `attack` and `release` are the seconds the flag's effect takes to travel 90% of the way
 * in and out. `hold` is how long a flag that is told once (an event, not a state) stays on.
 */
export interface Row {
  depth: readonly [number, number, number]
  cut: readonly [number, number, number]
  attack: number
  release: number
  hold: number
}

/**
 * The matrix. Depths are chosen so the player's tier always stands at least 6 dB over whatever it ducks, and so the
 * radio, which people want to hear, comes back first and the weather last. The world's own dulling is mild: debris is
 * what the player has just done, and wants to be heard under the crash.
 */
export const MATRIX: Readonly<Record<RacingFlag, Row>> = {
  zoneSlowMo: { depth: [-4, -10, -14], cut: [5000, 1800, 1400], attack: 0.12, release: 0.9, hold: 0 },
  inTunnel: { depth: [0, -2, -12], cut: [OPEN_HZ, OPEN_HZ, 2500], attack: 0.25, release: 0.7, hold: 0 },
  nearMiss: { depth: [-2, -6, -6], cut: [OPEN_HZ, 5000, OPEN_HZ], attack: 0.03, release: 0.5, hold: 0.6 },
  pursuitBreakerSmash: { depth: [-3, -16, -18], cut: [OPEN_HZ, 1200, 1000], attack: 0.015, release: 1.1, hold: 1.4 },
  highSpeed: { depth: [0, -2, -6], cut: [OPEN_HZ, OPEN_HZ, 8000], attack: 0.5, release: 1.2, hold: 0 },
}

/** Speeds (km/h) a car is going fast above and stops going fast below: a gap so that one speed does not flutter the flag. */
export const FAST_ON = 130, FAST_OFF = 110
/** What the room must be to count as a tunnel, and what it must fall to before it stops counting. */
export const TUNNEL_ON = { enclosure: 0.6, rt60: 0.9 }, TUNNEL_OFF = { enclosure: 0.45, rt60: 0.7 }

/** Whether a car going `kmh` is going fast, given whether it was. */
export const fast = (was: boolean, kmh: number): boolean => (was ? kmh > FAST_OFF : kmh >= FAST_ON)
/** Whether the ears are in a tunnel, from the room signature `acoustics.rs` measured, given whether they were. */
export const tunnel = (was: boolean, room: { enclosure: number; rt60: number } | null): boolean =>
  room === null ? false : was ? room.enclosure >= TUNNEL_OFF.enclosure && room.rt60 >= TUNNEL_OFF.rt60 : room.enclosure >= TUNNEL_ON.enclosure && room.rt60 >= TUNNEL_ON.rt60

const NF = FLAGS.length
const LN_OPEN = Math.log(OPEN_HZ)
/** Seconds to cover 90% of a way, as the time constant of a one-pole. */
const tau = (t90: number) => Math.max(1e-3, t90) / Math.LN10

/** The mixer: set flags, `step` it once a frame, read `gain` and `cutoff` by `TIER`. */
export interface Mixer {
  /** What the race is doing now (written by `set`, `pulse` and `step`; read-only for everyone else). */
  readonly racing: Readonly<Racing>
  /** Linear gain for each tier (`TIER`): 1 is no duck. The player's is always 1. */
  readonly gain: Float32Array
  /** Hz each tier is dulled to: `OPEN_HZ` is not at all. */
  readonly cutoff: Float32Array
  /** How far into each flag the mix is, 0 (out) to 1 (all the way in). For a check. */
  readonly level: Float32Array
  /** Puts a flag on or off as a state (what a tunnel or a Zone is). */
  set(flag: RacingFlag, on: boolean): void
  /** Puts an event's flag on for its row's `hold` seconds (or `seconds`), and again if told again. */
  pulse(flag: RacingFlag, seconds?: number): void
  /** Moves the mix `dt` seconds on. Returns whether anything is ducked now. */
  step(dt: number): boolean
  /** Whether every tier is at full level and fully open. */
  readonly neutral: boolean
  /**
   * How far the matrix is applied, 0 to 2 (the Race Tuner's Audio ducking, race-tuner.ts `duckGain`): every depth is
   * multiplied by it and every dulling goes that much of its way (up to all of it). 1 is the matrix as written, 0 never
   * ducks. The floor (`FLOOR_DB`) holds whatever it is.
   */
  scale: number
}

export function mixer(matrix: Readonly<Record<RacingFlag, Row>> = MATRIX): Mixer {
  const racing: Racing = { zoneSlowMo: false, inTunnel: false, nearMiss: false, pursuitBreakerSmash: false, highSpeed: false }
  const gain = new Float32Array(4).fill(1), cutoff = new Float32Array(4).fill(OPEN_HZ), level = new Float32Array(NF)
  const held = new Float32Array(NF), state = new Uint8Array(NF)
  const index: Record<RacingFlag, number> = { zoneSlowMo: 0, inTunnel: 1, nearMiss: 2, pursuitBreakerSmash: 3, highSpeed: 4 }
  const rows: Row[] = FLAGS.map((f) => matrix[f])
  const atk = Float32Array.from(rows, (r) => tau(r.attack)), rel = Float32Array.from(rows, (r) => tau(r.release))
  // The row's numbers once, as the log of the cutoff, so a step is multiplies and one exp each.
  const lnCut = Float64Array.from(rows.flatMap((r) => r.cut.map((c) => Math.log(Math.max(40, Math.min(OPEN_HZ, c))))))
  const dB = Float64Array.from(rows.flatMap((r) => [...r.depth]))
  let neutral = true, scale = 1
  return {
    racing, gain, cutoff, level,
    get neutral() { return neutral },
    get scale() { return scale },
    set scale(v: number) { scale = Number.isFinite(v) ? Math.max(0, Math.min(2, v)) : 1 },
    set(flag, on) { const k = index[flag]; state[k] = on ? 1 : 0; held[k] = 0; racing[flag] = on },
    pulse(flag, seconds) { const k = index[flag]; held[k] = Math.max(held[k], seconds ?? rows[k].hold); racing[flag] = true },
    step(dt) {
      const d = Number.isFinite(dt) ? Math.min(0.25, Math.max(0, dt)) : 0
      let ducked = false
      for (let k = 0; k < NF; k++) {
        if (held[k] > 0) { held[k] = Math.max(0, held[k] - d); if (held[k] === 0 && !state[k]) racing[FLAGS[k]] = false }
        const on = state[k] === 1 || held[k] > 0, a = level[k]
        // A one-pole toward 1 (attack) or 0 (release); written as exp so a long frame lands where many short ones would.
        level[k] = a + ((on ? 1 : 0) - a) * (1 - Math.exp(-d / (on ? atk[k] : rel[k])))
        if (level[k] < 1e-4 && !on) level[k] = 0
        if (level[k] > 1 - 1e-4 && on) level[k] = 1
      }
      for (let t = 1; t < 4; t++) {
        // Tiers are 1 world, 2 radio, 3 ambience: columns 0 to 2 of each row.
        let db = 0, ln = LN_OPEN
        for (let k = 0; k < NF; k++) {
          const a = level[k]
          if (a === 0) continue
          db += a * scale * dB[k * 3 + t - 1]
          const l = LN_OPEN + Math.min(1, a * scale) * (lnCut[k * 3 + t - 1] - LN_OPEN)
          if (l < ln) ln = l
        }
        db = db < FLOOR_DB ? FLOOR_DB : db
        gain[t] = db === 0 ? 1 : 10 ** (db / 20)
        cutoff[t] = ln === LN_OPEN ? OPEN_HZ : Math.exp(ln)
        if (gain[t] !== 1 || cutoff[t] !== OPEN_HZ) ducked = true
      }
      gain[0] = 1; cutoff[0] = OPEN_HZ
      neutral = !ducked
      return ducked
    },
  }
}

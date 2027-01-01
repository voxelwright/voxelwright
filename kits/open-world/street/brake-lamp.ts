// Whether a street car's brake lamps are lit (#3137). A lamp that follows `speed < 8` flashes the wet street red when a car
// creeps at about that speed: a leader's gait moves the follower's speed by a tenth of a cell a second, and every time it
// crosses 8 the lamp, and the light it casts on the road and the walls, switches. So the lamp follows what the car is doing,
// not where its speed happens to be:
//   - lit when it is standing (under STAND_ON) or slowing down (more than BRAKE_ON cells/s^2 lost, averaged over about 30 ms);
//   - dark again once it rolls (over STAND_OFF) and is no longer slowing (under BRAKE_OFF), after HOLD s, or at once when it
//     is clearly pulling away (PULL cells/s faster than the slowest it was while lit, and gathering speed);
//   - a car that stands still, or brakes hard (over HARD), lights at once; one that brakes from rolling speed (over ROLLING)
//     lights at once too, unless it was lit less than HOLD s ago. Otherwise a lamp lights only HOLD s after the last time, so
//     a car that creeps without standing still lights it once in HOLD s at most, however its speed wobbles.
// All of it runs on the simulation clock `t` it is asked with (slow motion slows the car and this alike), one state per car,
// and a second read at the same `t` is the first one's answer. Where the street steps its cars only in some frames
// (between-steps.ts, over 72 frames a second and in slow motion), the speed is looked at only in the frames that stepped it:
// in the others the answer of the last step stands, and the same car has the same lamps at any frame rate.
import type { Car } from './types.ts'

/** Cells a second under which a car is standing, and over which (after it has been lit) it is rolling again. 10 cells are a metre. */
export const STAND_ON = 2.5
export const STAND_OFF = 6
/** Cells a second, each second, lost to braking before a lamp lights, and under which it goes dark again. */
export const BRAKE_ON = 12
export const BRAKE_OFF = 4
/** Braking this hard lights the lamps without waiting out the hold. */
export const HARD = 40
/** A car that barely moves: lit without waiting out the hold. */
export const STILL = 0.5
/** Seconds between one lighting of a lamp and the next (and before it goes dark, unless the car pulls away). */
export const HOLD = 3
/** A car is pulling away once it is this much faster than the slowest it was while lit, and gathers this much speed each second. */
export const PULL = 8
export const GATHER = 6
/** Over this speed a car is rolling: its braking lights at once, if the lamp has not lit for HOLD s. */
export const ROLLING = 14
/** Seconds over which the braking is averaged (a filter on the speed lost between reads, so it is the same at any frame rate), and how long without a read before the car is taken as new. */
export const SPAN = 0.03
export const STALE = 0.5

interface BrakeState {
  on: boolean
  /** When the lamp last lit and last went dark, and when it was last read. */
  lastOn: number
  lastOff: number
  seen: number
  /** The lowest speed since it lit. */
  minV: number
  /** The speed at the last read, and the cells a second each second it has been losing, averaged over SPAN. */
  lastV: number
  slowing: number
}

const states = new WeakMap<Car, BrakeState>()

/** True when `c`'s brake lamps are lit at simulation time `t` (seconds). */
export function brakeLampOn(c: Car, t: number): boolean {
  // (A reversing car is as fast as one that drives. A speed or a time that is no number changes nothing, whatever it meets.)
  const v = Math.abs(c.v)
  let s = states.get(c)
  if (!(Number.isFinite(v) && Number.isFinite(t))) return s?.on ?? false
  const fresh = !s || t < s.seen || t - s.seen > STALE
  // A frame that did not step the car says nothing new. A car not known yet is taken for what it does, and begins at its next step.
  if (c.step?.between) return fresh ? v < STAND_OFF : s!.on
  if (!s || fresh) {
    // A new car, time that went back, or nobody looked for a while: begin from what it does now.
    if (!s) states.set(c, s = { on: false, lastOn: 0, lastOff: 0, seen: t, minV: v, lastV: v, slowing: 0 })
    s.on = v < STAND_OFF; s.lastOn = s.lastOff = -Infinity; s.minV = s.lastV = v; s.slowing = 0; s.seen = t
    return s.on
  }
  if (t === s.seen) return s.on
  const dt = t - s.seen
  s.seen = t
  s.slowing += ((s.lastV - v) / dt - s.slowing) * (1 - Math.exp(-dt / SPAN))
  s.lastV = v
  if (s.on) {
    if (v < s.minV) s.minV = v
    if (v > STAND_OFF && s.slowing < BRAKE_OFF && (t - s.lastOn >= HOLD || (v - s.minV >= PULL && s.slowing < -GATHER))) { s.on = false; s.lastOff = t }
  } else if (
    v < STILL || s.slowing > HARD ||
    (t - s.lastOn >= HOLD && ((t - s.lastOff >= HOLD && (v < STAND_ON || s.slowing > BRAKE_ON)) || (v > ROLLING && s.slowing > BRAKE_ON)))
  ) {
    s.on = true; s.lastOn = t; s.minV = v
  }
  return s.on
}

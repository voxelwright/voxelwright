// Whether a street car's brake lamps are lit (#3137). A lamp that follows `speed < 8` flashes the wet street red when a car
// creeps at about that speed: a leader's gait moves the follower's speed by a tenth of a cell a second, and every time it
// crosses 8 the lamp, and the light it casts on the road and the walls, switches. So the lamp follows what the car is doing,
// not where its speed happens to be:
//   - lit when it is standing (under STAND_ON) or slowing down (more than BRAKE_ON cells/s^2 lost, averaged over about 30 ms);
//   - dark again once it rolls (over STAND_OFF) and is no longer slowing (under BRAKE_OFF);
//   - between those points nothing changes, and after any change the lamp keeps its state for HOLD s, whatever the speed
//     does. Only a car that stands still, or brakes hard (over HARD), lights at once: nobody should ever wait for that.
// All of it runs on the simulation clock `t` it is asked with (slow motion slows the car and this alike), one state per car,
// and a second read at the same `t` is the first one's answer.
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
const STILL = 0.5
/** Seconds a lamp keeps its state after a change. */
export const HOLD = 3
/** Seconds over which the braking is averaged (a filter on the speed lost between reads, so it is the same at any frame rate), and how long without a read before the car is taken as new. */
export const SPAN = 0.03
const STALE = 0.5

interface BrakeState {
  on: boolean
  /** When the lamp last changed, and when it was last read. */
  changed: number
  seen: number
  /** The speed at the last read, and the cells a second each second it has been losing, averaged over SPAN. */
  lastV: number
  slowing: number
}

const states = new WeakMap<Car, BrakeState>()

/** True when `c`'s brake lamps are lit at simulation time `t` (seconds). */
export function brakeLampOn(c: Car, t: number): boolean {
  const v = c.v
  let s = states.get(c)
  if (!s) {
    s = { on: v < STAND_OFF, changed: -Infinity, seen: t, lastV: v, slowing: 0 }
    states.set(c, s)
    return s.on
  }
  if (t === s.seen) return s.on
  if (t < s.seen || t - s.seen > STALE) {
    // Time went back, or nobody looked for a while: begin again from what it does now.
    s.on = v < STAND_OFF; s.changed = -Infinity; s.lastV = v; s.slowing = 0; s.seen = t
    return s.on
  }
  const dt = t - s.seen
  s.seen = t
  s.slowing += ((s.lastV - v) / dt - s.slowing) * (1 - Math.exp(-dt / SPAN))
  s.lastV = v
  const free = t - s.changed >= HOLD
  if (s.on) {
    if (free && v > STAND_OFF && s.slowing < BRAKE_OFF) { s.on = false; s.changed = t }
  } else if ((free && (v < STAND_ON || s.slowing > BRAKE_ON)) || v < STILL || s.slowing > HARD) {
    s.on = true; s.changed = t
  }
  return s.on
}

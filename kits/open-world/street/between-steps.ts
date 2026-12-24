import type { Person } from '../../../engine/page/people.ts'
import type { Car } from './types.ts'

// The street's cars and walkers think and step 40 to 75 times a second, in turns (engine/page/turns.ts): drawn at 82 or 165
// frames a second they took more of the shorter frame than anything else on the page's thread, 1.5 ms each (#2590). In the
// frames between two steps they go on the way they were going: a car at 50 km/h by 17 cm, somebody on foot by 2. What they
// were stepped to is put back before the next step, so nothing is worked out from a place that was only shown.

/** Faster than this (cells a second) nobody drove or walked there: they were put there, and do not go on that way. */
const PUT_CAR = 1200, PUT_WALKER = 150
/** Longer than this after the step nothing goes on (seconds): the frames have stopped coming. */
const GO_ON_S = 0.05
const HALF_TURN = Math.PI, TURN = Math.PI * 2
const round = (by: number, whole: number) => by - Math.round(by / whole) * whole

/** Where a car's last step put it and how fast that went. */
export interface CarStep {
  x: number; y: number; z: number; heading: number; pitch: number; roll: number
  vx: number; vy: number; vz: number; vHeading: number; vPitch: number; vRoll: number
  /** Where it is shown between two steps. */
  shownX: number; shownZ: number; between: boolean
}

export interface CarsBetween {
  /** The cars are about to be stepped: back to where the last step put them. */
  before(cars: readonly Car[]): void
  /** They have been, by `dt` seconds. */
  after(cars: readonly Car[], dt: number): void
  /** No step in this frame, `since` seconds after the last one. */
  goOn(cars: readonly Car[], since: number): void
}
export function createCarsBetween(moved: (c: Car) => void): CarsBetween {
  const put = (c: Car, s: CarStep, t: number) => {
    c.x = s.x + s.vx * t; c.y = s.y + s.vy * t; c.z = s.z + s.vz * t
    c.heading = s.heading + s.vHeading * t; c.pitch = s.pitch + s.vPitch * t; c.roll = s.roll + s.vRoll * t
    moved(c)
  }
  return {
    before(cars) {
      for (const c of cars) {
        const s = c.step
        if (!s) continue
        // (Not one that something else has moved meanwhile.)
        if (s.between && c.x === s.shownX && c.z === s.shownZ) put(c, s, 0)
        s.between = false
        s.x = c.x; s.y = c.y; s.z = c.z; s.heading = c.heading; s.pitch = c.pitch; s.roll = c.roll ?? 0
      }
    },
    after(cars, dt) {
      for (const c of cars) {
        const roll = c.roll ?? 0
        const s = c.step ??= { x: c.x, y: c.y, z: c.z, heading: c.heading, pitch: c.pitch, roll, vx: 0, vy: 0, vz: 0, vHeading: 0, vPitch: 0, vRoll: 0, shownX: 0, shownZ: 0, between: false }
        const by = dt > 0 ? 1 / dt : 0
        s.vx = (c.x - s.x) * by; s.vy = (c.y - s.y) * by; s.vz = (c.z - s.z) * by
        s.vHeading = round(c.heading - s.heading, TURN) * by; s.vPitch = (c.pitch - s.pitch) * by; s.vRoll = (roll - s.roll) * by
        if (Math.hypot(s.vx, s.vz) > PUT_CAR || Math.abs(s.vy) > PUT_CAR || Math.abs(s.vHeading) > 2 * HALF_TURN) s.vx = s.vy = s.vz = s.vHeading = s.vPitch = s.vRoll = 0
        s.x = c.x; s.y = c.y; s.z = c.z; s.heading = c.heading; s.pitch = c.pitch; s.roll = roll
      }
    },
    goOn(cars, since) {
      if (!(since > 0)) return
      const t = Math.min(GO_ON_S, since)
      for (const c of cars) {
        const s = c.step
        if (!s || (!s.vx && !s.vz && !s.vHeading) || (!s.between && (c.x !== s.x || c.z !== s.z))) continue
        put(c, s, t)
        s.shownX = c.x; s.shownZ = c.z; s.between = true
      }
    },
  }
}

interface WalkerStep { x: number; y: number; z: number; yaw: number; stride: number; vx: number; vy: number; vz: number; vYaw: number; vStride: number; moveT: number; pass: number }
type Shown = { -readonly [K in keyof Person]: Person[K] }

export interface WalkersBetween {
  /** The first `count` of `shown` have been stepped, by `dt` seconds. */
  after(shown: readonly Person[], count: number, dt: number): void
  /**
   * No step in this frame, `since` seconds after the last one: moves the walkers on, and to the end of them those who have
   * been taken over by something else meanwhile (`taken`: a body that falls). Returns how many are left.
   */
  goOn(shown: Person[], since: number, taken: { has(seed: number): boolean } | undefined): number
  reset(): void
}
export function createWalkersBetween(): WalkersBetween {
  const steps = new Map<number, WalkerStep>()
  let pass = 0, count = 0
  return {
    after(shown, n, dt) {
      pass++; count = n
      const by = dt > 0 ? 1 / dt : 0
      for (let i = 0; i < n; i++) {
        const p = shown[i], [x, y, z] = p.at, stride = p.stride ?? 0
        let s = steps.get(p.seed)
        if (!s) { s = { x, y, z, yaw: p.yaw, stride, vx: 0, vy: 0, vz: 0, vYaw: 0, vStride: 0, moveT: 0, pass: 0 }; steps.set(p.seed, s) }
        const fresh = s.pass !== pass - 1
        s.vx = (x - s.x) * by; s.vy = (y - s.y) * by; s.vz = (z - s.z) * by; s.vYaw = round(p.yaw - s.yaw, TURN) * by; s.vStride = round(stride - s.stride, 1) * by
        if (fresh || Math.hypot(s.vx, s.vy, s.vz) > PUT_WALKER) s.vx = s.vy = s.vz = s.vYaw = s.vStride = 0
        s.x = x; s.y = y; s.z = z; s.yaw = p.yaw; s.stride = stride; s.moveT = p.move?.t ?? 0; s.pass = pass
      }
      if (steps.size > 2 * n + 64) for (const [seed, s] of steps) if (s.pass !== pass) steps.delete(seed)
    },
    goOn(shown, since, taken) {
      const t = Math.min(GO_ON_S, since)
      for (let i = 0; i < count; i++) {
        const p = shown[i] as Shown
        if (taken?.has(p.seed)) { count--; shown[i] = shown[count]; shown[count] = p; i--; continue }
        const s = steps.get(p.seed)
        if (!s) continue
        const at = p.at as [number, number, number]
        at[0] = s.x + s.vx * t; at[1] = s.y + s.vy * t; at[2] = s.z + s.vz * t
        p.yaw = s.yaw + s.vYaw * t
        p.stride = s.stride + s.vStride * t
        if (p.move) p.move = { ...p.move, t: s.moveT + since }
      }
      return count
    },
    reset() { steps.clear(); pass = count = 0 },
  }
}

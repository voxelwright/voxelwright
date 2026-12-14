// Putting a car back on its wheels (#1738): a car that rests upside down or on its side is rolled upright with a short
// lift-and-roll, never a jump into whatever is there. Pure TypeScript with no DOM, so `engine/test/flip-back.mjs`
// drives it with a made world. living.ts reads it each frame for the ridden car (a hold of F or the Flip button) and
// for every other car (a few seconds at rest, by themselves).
//
// Quaternions are [x, y, z, w]; cells are 10 cm; `upY` is the y of the car's own up in the world (1 upright, -1 over).

export type Quat = readonly [number, number, number, number]
export type Vec3 = readonly [number, number, number]

/** Lying over: the car's up is more than ~72 degrees from the world's. */
export const FLIP_UPY = 0.3
/** At rest: slower than this (metres a second). */
export const FLIP_SPEED = 1
/** How long it must have lain so before it is offered or righted (s). */
export const FLIP_DWELL = 1.5
/** How long F or the button is held to flip (s). */
export const FLIP_HOLD = 0.5
/** How long a car no one holds waits before it rights itself (s, counted from lying over). */
export const FLIP_AUTO = 4
/** The roll itself (s). */
export const FLIP_TIME = 0.9
/** Where the car is set down over where it lay (cells): physics lets it fall the rest. */
const SET_DOWN = 4
/** Extra heights tried when the first roll would touch something (cells). */
const EXTRA_LIFTS = [0, 6, 12, 24]
const M = 10

export const upYOf = (q: Quat): number => 1 - 2 * (q[0] * q[0] + q[2] * q[2])

const mul = (a: Quat, b: Quat): [number, number, number, number] => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
]
const norm = (q: Quat): [number, number, number, number] => { const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1; return [q[0] / n, q[1] / n, q[2] / n, q[3] / n] }
const turn = (q: Quat, v: Vec3): [number, number, number] => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}
const axisAngle = (ax: Vec3, a: number): [number, number, number, number] => { const s = Math.sin(a / 2); return [ax[0] * s, ax[1] * s, ax[2] * s, Math.cos(a / 2)] }

/** The car's front along the ground in its own frame: 0 +x, 1 -x, 2 +z, 3 -z (living.ts `FRONTS`). */
const FRONT_AXES: readonly Vec3[] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]

/**
 * The pose with the same heading and the car's own up turned to the world's: the shortest roll, and when it is fully over
 * the roll about its own long axis (the way someone would heave it). Where `rot` is already upright it is returned as it is.
 */
export function rightedRot(rot: Quat, front: number): [number, number, number, number] {
  const q = norm(rot)
  const up = turn(q, [0, 1, 0])
  if (up[1] > 0.9999) return q
  let ax: [number, number, number]
  let angle: number
  if (up[1] < -0.98) {
    const f = turn(q, FRONT_AXES[front] ?? FRONT_AXES[0])
    const h = Math.hypot(f[0], f[2]) || 1
    ax = [f[0] / h, 0, f[2] / h]
    angle = Math.PI
  } else {
    // up x world-up: the axis that swings the car's up to the world's.
    ax = [-up[2], 0, up[0]]
    const h = Math.hypot(ax[0], ax[2]) || 1
    ax = [ax[0] / h, 0, ax[2] / h]
    angle = Math.acos(Math.max(-1, Math.min(1, up[1])))
  }
  return norm(mul(axisAngle(ax, angle), q))
}

const slerp = (a: Quat, b: Quat, t: number): [number, number, number, number] => {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  const s: Quat = d < 0 ? [-b[0], -b[1], -b[2], -b[3]] : b
  d = Math.abs(d)
  if (d > 0.9995) return norm([a[0] + (s[0] - a[0]) * t, a[1] + (s[1] - a[1]) * t, a[2] + (s[2] - a[2]) * t, a[3] + (s[3] - a[3]) * t])
  const th = Math.acos(d), sn = Math.sin(th), wa = Math.sin((1 - t) * th) / sn, wb = Math.sin(t * th) / sn
  return [a[0] * wa + s[0] * wb, a[1] * wa + s[1] * wb, a[2] * wa + s[2] * wb, a[3] * wa + s[3] * wb]
}

export interface Pose { at: [number, number, number]; rot: [number, number, number, number] }

/** The roll at progress `s` (0..1): a smooth turn, lifted by a half sine, ending `SET_DOWN` cells over where it lay. */
export function flipPose(from: Pose, to: Quat, s: number, peak: number, extra = 0): Pose {
  const e = s * s * (3 - 2 * s)
  return {
    rot: slerp(from.rot, to, e),
    at: [from.at[0], from.at[1] + (SET_DOWN + extra) * e + peak * Math.sin(Math.PI * e), from.at[2]],
  }
}

/** Whether a box (a car's, `size` its own cells) set at `at` turned by `rot` is clear of solid cells. The underside is left out: it ends on the ground. */
export function clearOf(solid: (x: number, y: number, z: number) => boolean, at: Vec3, rot: Quat, size: Vec3): boolean {
  const hx = size[0] / 2 * 0.9, hy = size[1] / 2, hz = size[2] / 2 * 0.9
  const nx = Math.max(2, Math.ceil(hx * 2 / 3)), ny = 3, nz = Math.max(2, Math.ceil(hz * 2 / 3))
  for (let i = 0; i <= nx; i++) for (let j = 0; j <= ny; j++) for (let k = 0; k <= nz; k++) {
    const p = turn(rot, [-hx + 2 * hx * i / nx, -hy * 0.5 + hy * 1.45 * j / ny, -hz + 2 * hz * k / nz])
    if (solid(Math.floor(at[0] + p[0]), Math.floor(at[1] + p[1]), Math.floor(at[2] + p[2]))) return false
  }
  return true
}

export interface FlipView { at: Vec3; rot: Quat; size: Vec3; front: number }
export interface FlipOptions {
  /** What a cell of the world is made of (0: nothing). */
  solid: (x: number, y: number, z: number) => boolean
}
export interface FlipStep {
  /** Lying over long enough to be offered the flip. */
  offer: boolean
  /** No room to flip it here. */
  blocked: boolean
  /** How far the hold has got (0..1), for the button's fill. */
  hold: number
  /** Whether a roll is on. */
  righting: boolean
  /** The pose to place the car at this frame, when a roll is on. */
  place?: Pose
}

/** One car's watch: has it lain over, is the flip held, and the roll through its frames. */
export class FlipWatch {
  private lain = 0
  private held = 0
  private last: Vec3 | null = null
  private roll: { from: Pose; to: [number, number, number, number]; peak: number; extra: number; t: number } | null = null
  private readonly o: FlipOptions
  constructor(o: FlipOptions) { this.o = o }

  /** Whether a roll is on. */
  get righting(): boolean { return this.roll !== null }

  /**
   * One frame. `held`: whoever drives it holds the flip. `auto`: no one drives it, so it rights itself after `FLIP_AUTO` s.
   */
  step(dt: number, car: FlipView, held: boolean, auto: boolean): FlipStep {
    if (this.roll) return this.advance(dt, car)
    const speed = this.last && dt > 0 ? Math.hypot(car.at[0] - this.last[0], car.at[1] - this.last[1], car.at[2] - this.last[2]) / dt / M : Infinity
    this.last = [car.at[0], car.at[1], car.at[2]]
    const over = upYOf(car.rot) < FLIP_UPY && speed < FLIP_SPEED
    if (over) this.lain += dt
    else { this.lain = 0; this.held = 0 }
    const offer = this.lain >= FLIP_DWELL
    if (!offer) return { offer: false, blocked: false, hold: 0, righting: false }
    this.held = held ? this.held + dt : 0
    const go = held ? this.held >= FLIP_HOLD : auto && this.lain >= FLIP_AUTO
    if (go) {
      const start = this.start(car)
      if (start) { this.roll = start; return this.advance(0, car) }
      return { offer: true, blocked: true, hold: 1, righting: false }
    }
    return { offer: true, blocked: false, hold: Math.min(1, this.held / FLIP_HOLD), righting: false }
  }

  /** Plans the roll: the lowest lift at which the car, half way round and at the end, touches nothing. */
  private start(car: FlipView): { from: Pose; to: [number, number, number, number]; peak: number; extra: number; t: number } | null {
    const from: Pose = { at: [car.at[0], car.at[1], car.at[2]], rot: [car.rot[0], car.rot[1], car.rot[2], car.rot[3]] }
    const to = rightedRot(car.rot, car.front)
    const peak = 0.22 * Math.max(car.size[0], car.size[2])
    for (const extra of EXTRA_LIFTS) {
      let ok = true
      for (const s of [0.25, 0.5, 0.75, 1]) {
        const p = flipPose(from, to, s, peak, extra)
        if (!clearOf(this.o.solid, p.at, p.rot, car.size)) { ok = false; break }
      }
      if (ok) return { from, to, peak, extra, t: 0 }
    }
    return null
  }

  private advance(dt: number, car: FlipView): FlipStep {
    const r = this.roll!
    r.t = Math.min(1, r.t + dt / FLIP_TIME)
    const place = flipPose(r.from, r.to, r.t, r.peak, r.extra)
    if (r.t >= 1) { this.roll = null; this.lain = 0; this.held = 0; this.last = null; return { offer: false, blocked: false, hold: 0, righting: false, place } }
    void car
    return { offer: true, blocked: false, hold: 1, righting: true, place }
  }
}

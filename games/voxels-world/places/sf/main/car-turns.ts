// The turning of a driven car between and past the answers of the solver, for physics-bridge.ts: the sums and what they are held to.
import type { Placed } from '../../../../../engine/page/told.ts'
import type { V3 } from './physics-bridge-contract.ts'

/** How far (radians) a driven car is drawn turned past what every other body is (`extrapolatePose`), about: 150 degrees a second for 75 ms. */
export const TURN_ON = 0.2

/** Writes the turn from `from` to `to`, gone on past `to` by `k` times as much, with the way past the common guard held to `TURN_ON`. */
export const turnOn = (from: Placed['rot'], to: Placed['rot'], guarded: number, k: number, out: [number, number, number, number]): void => {
  if (k <= guarded) return
  const dot = from[0] * to[0] + from[1] * to[1] + from[2] * to[2] + from[3] * to[3], near = dot < 0 ? -1 : 1
  const half = Math.acos(Math.min(1, Math.abs(dot)))
  if (half < 1e-4) return
  const by = Math.min(k, guarded + TURN_ON / (2 * half)), a = Math.sin((1 + by) * half) / Math.sin(half), b = -near * Math.sin(by * half) / Math.sin(half)
  for (let i = 0; i < 4; i++) out[i] = to[i] * a + from[i] * b
}

/** How fast (seconds) a driven car's drawn turn closes on where the latest step says it heads, when the two disagree. */
export const TURN_EASE = 0.12
/** The part of that (radians, 0.3 degrees) taken up in any one frame, so that small corrections leave no lag. */
export const TURN_STEP = 0.0052
/** Further apart than this (radians, about 30 degrees) the car was knocked round or set down: drawn there at once. */
export const TURN_FAR = 0.5
/** A touch that changes how fast the car turns by more than this (radians a second) is a knock, not a rub or a kerb. */
export const KNOCK_SPIN = 3

/** The rate (radians a second, about the world's axes) that turns `from` into `to` in `took` seconds. */
export const spinOf = (from: Placed['rot'], to: Placed['rot'], took: number, out: V3): void => {
  const [ax, ay, az, aw] = from, [bx, by, bz, bw] = to
  // `to` times the inverse of `from`, the short way round.
  const x = bx * aw - bw * ax - by * az + bz * ay, y = by * aw - bw * ay - bz * ax + bx * az, z = bz * aw - bw * az - bx * ay + by * ax
  const w = bw * aw + bx * ax + by * ay + bz * az, sin = Math.hypot(x, y, z)
  const per = sin < 1e-9 ? 0 : (2 * Math.atan2(sin, Math.abs(w)) * (w < 0 ? -1 : 1)) / (sin * took)
  out[0] = x * per; out[1] = y * per; out[2] = z * per
}

/** Turns `rot` on by `spin` for `dt` seconds, in place. */
export const spinOn = (rot: [number, number, number, number], spin: V3, dt: number): void => {
  const rate = Math.hypot(spin[0], spin[1], spin[2]), half = (rate * dt) / 2
  if (Math.abs(half) < 1e-9) return
  const s = Math.sin(half) / rate, w = Math.cos(half), x = spin[0] * s, y = spin[1] * s, z = spin[2] * s
  const [bx, by, bz, bw] = rot
  rot[0] = w * bx + x * bw + y * bz - z * by; rot[1] = w * by - x * bz + y * bw + z * bx
  rot[2] = w * bz + x * by - y * bx + z * bw; rot[3] = w * bw - x * bx - y * by - z * bz
}

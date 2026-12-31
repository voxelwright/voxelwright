// The one light the hardware is lit by (#2305, #2414). It stands above the picture and a little to the left, where the
// CSS keeps it (kit/css/hardware-light.css), and in the open it leans with the sun, or at night the moon: the highlight on
// every bevel the pass draws comes from the side of the picture the sun is on. Only its side changes. How high it stands
// and how much it leans over never do, so a flat face keeps its level and nothing is ever lit from below.

/** Where the light stands at rest: the direction the shaders had as constants. */
const REST = [-0.36, -0.58, 0.73] as const
const LENGTH = Math.hypot(...REST), ACROSS = Math.hypot(REST[0], REST[1])
/** Its angle from straight up at rest, radians, clockwise. */
export const KEY_REST = Math.atan2(REST[0], -REST[1])
/** The farthest it leans to either side. */
export const KEY_LEAN = (65 * Math.PI) / 180
/** The step the retained HUD takes it in: a bake for every fraction of a degree would be a bake a frame. */
export const KEY_STEP = (6 * Math.PI) / 180

/** Which way the light stands for a sun `right` across the picture and `up` it (its direction in the view's own axes). */
export function keyAngle(right: number, up: number): number {
  if (!Number.isFinite(right) || !Number.isFinite(up)) return KEY_REST
  return KEY_LEAN * (right / (Math.max(up, 0) + Math.abs(right) + 0.2))
}

/** Where a scene's light stands in a view, as `keyAngle` takes it: how far right of the picture's middle it is and how far up. Written into `out`. */
export function lightInView(light: readonly number[], right: readonly number[], up: readonly number[], out: [number, number]): readonly [number, number] {
  const len = Math.hypot(light[0], light[1], light[2]) || 1
  out[0] = (light[0] * right[0] + light[1] * right[1] + light[2] * right[2]) / len
  out[1] = (light[0] * up[0] + light[1] * up[1] + light[2] * up[2]) / len
  return out
}

/** One frame's move toward `to`: about half a second, so a hand turning the view turns the highlight and never snaps it. */
export function easeKey(now: number, to: number, dt: number): number {
  const next = now + (to - now) * (1 - Math.exp(-Math.max(0, Math.min(dt, 0.25)) * 7))
  return Math.abs(next - to) < 0.002 ? to : next
}

/** Writes the light's direction and the half vector to the viewer, each with its spare fourth word, into the frame's uniform. */
export function writeKey(angle: number, out: Float32Array, at: number): void {
  const across = ACROSS / LENGTH, z = REST[2] / LENGTH
  const x = Math.sin(angle) * across, y = -Math.cos(angle) * across, half = Math.hypot(x, y, z + 1)
  out[at] = x; out[at + 1] = y; out[at + 2] = z; out[at + 3] = 1 / across
  out[at + 4] = x / half; out[at + 5] = y / half; out[at + 6] = (z + 1) / half; out[at + 7] = 0
}

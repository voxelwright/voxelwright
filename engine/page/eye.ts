// The eye that rides behind someone, on foot (person.ts) or in a seat (living.ts), is kept out of what stands (#264, #367).

/** How near what stands the eye comes (cells). */
const CLEAR = 3

/** Fast single-call camera clearance ray (`core.world_clear_way`), matching `clearWay` in one Wasm call. */
export type ClearWayFast = (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number

export type StandsFn = ((x: number, y: number, z: number) => boolean) & {
  readonly clearWayFast?: ClearWayFast
}

/** What the eye cannot be in or see through: all that stands but water and leaves. */
export const standsBy = (
  kind: ((x: number, y: number, z: number) => number) | undefined,
  clearWayFast?: ClearWayFast,
): StandsFn => {
  const fn = ((x: number, y: number, z: number) => {
    const k = (kind?.(Math.floor(x), Math.floor(y), Math.floor(z)) ?? 0) & 15
    return k !== 0 && k !== 5 && k !== 13
  }) as StandsFn & { clearWayFast?: ClearWayFast }
  if (clearWayFast) fn.clearWayFast = clearWayFast
  return fn
}
/**
 * How much of the way from a head out to where the eye would ride is clear (0 to 1): the eye on foot and the eye
 * that rides are both kept out of what stands by this. From the head out to where the eye would be (and a little
 * past, for the picture's near edge), the first thing that stands is as far as it goes, less that little; and
 * nothing stands close beside where that leaves it (a wall met at a slant was a cell from the eye, and the
 * picture's near edge cut into it). With no room at all it is 0: the eye is at the head.
 */
export function clearWay(stands: StandsFn, head: readonly number[], off: readonly number[]): number {
  const fast = stands.clearWayFast
  if (fast) {
    const res = fast(head[0], head[1], head[2], off[0], off[1], off[2])
    if (res >= 0) return res
  }
  const hx = head[0], hy = head[1], hz = head[2]
  const ox = off[0], oy = off[1], oz = off[2]
  const far = Math.hypot(ox, oy, oz)
  let free = 1
  if (far > 0) {
    const invFar = 1 / far
    const ux = ox * invFar, uy = oy * invFar, uz = oz * invFar
    let lastX = 1e9, lastY = 1e9, lastZ = 1e9
    for (let s = 1; s <= far + CLEAR; s += 0.85) {
      const ix = Math.floor(hx + ux * s), iy = Math.floor(hy + uy * s), iz = Math.floor(hz + uz * s)
      if (ix === lastX && iy === lastY && iz === lastZ) continue
      lastX = ix; lastY = iy; lastZ = iz
      if (stands(ix, iy, iz)) { free = Math.max(0, s - CLEAR) * invFar; break }
    }
    while (free > 0) {
      const x = hx + ox * free, y = hy + oy * free, z = hz + oz * free
      if (!(stands(x + 2, y, z) || stands(x - 2, y, z) || stands(x, y + 2, z) || stands(x, y - 2, z) || stands(x, y, z + 2) || stands(x, y, z - 2))) break
      free = Math.max(0, free - invFar)
    }
  }
  return free
}

/**
 * How much of the way back the eye is this frame, from how much it was: `free` is what is clear now and `ahead` what
 * will be clear where the head is going to be in a third of a second. What is in the way now brings it in at once;
 * what is about to be brings it in over that third of a second, so that walking in at a doorway the eye is already
 * near the head as the lintel passes over (it came in 2.2 m in one frame); and it goes out again over most of a second.
 */
export function roomAfter(room: number, free: number, ahead: number, dt: number): number {
  if (free < room) room = free
  const to = Math.min(free, ahead)
  return to < room ? room + (to - room) * (1 - Math.exp(-dt * 10)) : Math.min(to, room + dt * 1.5)
}
/** How far ahead the eye looks for what will be in its way (seconds). */
export const AHEAD = 0.33

/** Wraps an angle in radians to [-π, π] in O(1); returns 0 for non-finite inputs so NaN/±Infinity never hang or poison yaw. */
export const wrap = (a: number): number => (Number.isFinite(a) ? a - 2 * Math.PI * Math.round(a / (2 * Math.PI)) : 0)

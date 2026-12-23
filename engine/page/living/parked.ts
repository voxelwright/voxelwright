// Where a car's middle of mass is, and how it is turned, when it stands parked at a place: the one sum behind a car
// brought out for someone alone (summon.ts) and one the shared world brings out (rules/valet.mjs). On a hill it lies
// along the road, all its wheels down (#2496).
import type { Motor } from './types.ts'

/** The road under a parked car: its height at the car's middle (a top solid cell, and parts of one), and how much it rises a cell, along x and along z. */
export interface Road { y: number; rise: readonly [number, number] }
/** A place to park: the top solid cell under the car's middle (on a hill the highest under it), the way its front points (radians: front at cos, 0, sin), and the road there where it is no level one. */
export interface Spot { x: number; y: number; z: number; heading: number; road?: Road }

/** The steepest street a car is brought to: the city's steepest rise two in five. */
export const STEEPEST = 0.42
/** A road that rises less than this is level: a car stands on it as on a floor. */
const LEVEL = 0.03

const yawOf = (front: Motor['front'], heading: number) => [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] - heading

/**
 * The road under a car of this size that is to stand at `spot`, by what is `solid` there: a plane laid through the tops
 * of 49 columns under it. Nothing where it is level, or is no plane (a wall, a crest): it stands level there.
 */
export function roadUnder(solid: (x: number, y: number, z: number) => boolean, size: readonly number[], front: Motor['front'], spot: Spot): Road | undefined {
  const yaw = yawOf(front, spot.heading), cos = Math.cos(yaw), sin = Math.sin(yaw), long = Math.max(size[0], size[2]) / 2
  const tops: [number, number, number][] = []
  let sum = 0, alongU = 0, alongW = 0, uu = 0, ww = 0
  for (let i = -3; i <= 3; i++) for (let k = -3; k <= 3; k++) {
    const u = (i / 3) * size[0] * 0.4, w = (k / 3) * size[2] * 0.4, x = Math.round(spot.x + u * cos + w * sin), z = Math.round(spot.z - u * sin + w * cos)
    // (`spot.y` may be the road's height anywhere under the car: the search is as deep as the steepest street is from end to end.)
    const from = Math.round(spot.y + 3 + STEEPEST * long), to = from - 6 - Math.ceil(STEEPEST * long * 3)
    let y = from
    while (y >= to && !solid(x, y, z)) y--
    if (y === from || y < to) return undefined
    tops.push([u, w, y])
    sum += y; alongU += u * y; alongW += w * y; uu += u * u; ww += w * w
  }
  // How far a column may be off that plane: a long car's road bends a little under it, and its wheels take that up.
  const y = sum / tops.length, bends = Math.max(3, long / 12), byU = alongU / uu, byW = alongW / ww
  if (Math.hypot(byU, byW) < LEVEL || tops.some(([u, w, top]) => Math.abs(top - y - byU * u - byW * w) > bends)) return undefined
  return { y, rise: [byU * cos + byW * sin, byW * cos - byU * sin] }
}

/** `com` is the middle of mass in the car's own cells, from its low corner. It stands on its wheels at rest, nothing sunk in the road. */
export function parked(size: readonly number[], com: readonly number[], motor: Pick<Motor, 'front' | 'feet'>, spot: Spot): { at: [number, number, number]; rot: [number, number, number, number] } {
  const yaw = yawOf(motor.front, spot.heading), cos = Math.cos(yaw), sin = Math.sin(yaw)
  const feet = motor.feet, ride = feet.length ? Math.max(0, feet.reduce((sum, f) => sum + 0.6 * f.reach - f.at[1], 0) / feet.length) : 0
  const dx = com[0] - size[0] / 2, dz = com[2] - size[2] / 2
  // From the road under its middle to its middle of mass, and its turn, on a level road.
  const x = dx * cos + dz * sin, y = com[1] + ride, z = dz * cos - dx * sin, s = Math.sin(yaw / 2), c = Math.cos(yaw / 2)
  if (!spot.road) return { at: [spot.x + x, spot.y + 1 + y, spot.z + z], rot: [0, s, 0, c] }
  // Then both leaned over with the road, the shortest way: about a level line, so its front still points where it was to.
  const [riseX, riseZ] = spot.road.rise, over = Math.hypot(riseX, 1, riseZ), up = [-riseX / over, 1 / over, -riseZ / over]
  const half = Math.sqrt((1 + up[1]) / 2), qx = up[2] / (2 * half), qz = -up[0] / (2 * half)
  const tx = -2 * qz * y, ty = 2 * (qz * x - qx * z), tz = 2 * qx * y
  return {
    at: [spot.x + x + half * tx - qz * ty, spot.road.y + 1 + y + half * ty + qz * tx - qx * tz, spot.z + z + half * tz + qx * ty],
    rot: [qx * c - qz * s, half * s, qx * s + qz * c, half * c],
  }
}

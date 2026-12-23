// Where a car's middle of mass is, and how it is turned, when it stands parked at a place: the one sum behind a car
// brought out for someone alone (summon.ts) and one the shared world brings out (rules/valet.mjs).
import type { Motor } from './types.ts'

/** A place to park: the top solid cell under the car's middle, and the way its front points (radians: front at cos, 0, sin). */
export interface Spot { x: number; y: number; z: number; heading: number }

/** `com` is the middle of mass in the car's own cells, from its low corner. It stands on its wheels at rest, nothing sunk in the road. */
export function parked(size: readonly number[], com: readonly number[], motor: Pick<Motor, 'front' | 'feet'>, spot: Spot): { at: [number, number, number]; rot: [number, number, number, number] } {
  const yaw = [0, Math.PI, -Math.PI / 2, Math.PI / 2][motor.front] - spot.heading, cos = Math.cos(yaw), sin = Math.sin(yaw)
  const feet = motor.feet, ride = feet.length ? Math.max(0, feet.reduce((sum, f) => sum + 0.6 * f.reach - f.at[1], 0) / feet.length) : 0
  const dx = com[0] - size[0] / 2, dz = com[2] - size[2] / 2
  return { at: [spot.x + dx * cos + dz * sin, spot.y + 1 + com[1] + ride, spot.z - dx * sin + dz * cos], rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] }
}

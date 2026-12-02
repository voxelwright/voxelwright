// A driven vehicle and a standing pedestrian, in 10 cm world cells.
import { quatToAxes, type Quat, type Vec3 } from './ragdoll-bridge.ts'
import type { Person } from './people.ts'
import { AHEAD_SPEED, type Born } from './told.ts'

interface Motion {
  fromPos: Vec3
  fromRot: Quat
  toPos: Vec3
  toRot: Quat
}

const RADIUS = 3, MID_HEIGHT = 9 // 60 cm across, 1.8 m tall
export const VEHICLE_IMPACT_SPEED = 9 // cells/s; suspension jitter and a parked car cannot knock someone over

/** Clip the path of the pedestrian's centre in the moving car's local frame against its three slabs.
 * Expand each slab by the projection of an upright pedestrian capsule onto that axis. */
function touches(at: Person['at'], body: Pick<Born, 'com' | 'size'>, motion: Motion, axes0: Vec3[], axes1: Vec3[]): boolean {
  const x0 = at[0] - motion.fromPos[0], y0 = at[1] + MID_HEIGHT - motion.fromPos[1], z0 = at[2] - motion.fromPos[2]
  const x1 = at[0] - motion.toPos[0], y1 = at[1] + MID_HEIGHT - motion.toPos[1], z1 = at[2] - motion.toPos[2]
  let enter = 0, leave = 1
  for (let i = 0; i < 3; i++) {
    const a = axes0[i], b = axes1[i]
    const from = body.com[i] + x0 * a[0] + y0 * a[1] + z0 * a[2]
    const to = body.com[i] + x1 * b[0] + y1 * b[1] + z1 * b[2]
    const pad = RADIUS + (MID_HEIGHT - RADIUS) * Math.max(Math.abs(a[1]), Math.abs(b[1]))
    const lo = -pad, hi = body.size[i] + pad
    if (Math.max(from, to) < lo || Math.min(from, to) > hi) return false
    if (to === from) continue
    const t0 = (lo - from) / (to - from), t1 = (hi - from) / (to - from)
    enter = Math.max(enter, Math.min(t0, t1))
    leave = Math.min(leave, Math.max(t0, t1))
    if (enter > leave) return false
  }
  return true
}

export function strikePedestrians(body: Pick<Born, 'com' | 'size'>, motion: Motion, seconds: number,
  people: Iterable<Person>, hit: (person: Person, impulse: Vec3) => void): void {
  if (!(seconds > 0)) return
  const dx = motion.toPos[0] - motion.fromPos[0], dy = motion.toPos[1] - motion.fromPos[1], dz = motion.toPos[2] - motion.fromPos[2]
  const distance = Math.hypot(dx, dz), speed = distance / seconds
  if (speed < VEHICLE_IMPACT_SPEED || Math.hypot(distance, dy) > AHEAD_SPEED * seconds) return
  const start = quatToAxes(motion.fromRot), end = quatToAxes(motion.toRot)
  const axes0 = [start.right, start.up, start.back], axes1 = [end.right, end.up, end.back]
  // Transfer 55 kg at the car's road speed, capped at 6 m/s; even a slow hit exceeds the solver's knockdown impulse.
  const push = 55 * Math.min(speed, 60)
  const impulse: Vec3 = [push * dx / distance, push * 0.15, push * dz / distance]
  for (const p of people) {
    if (!p.inCar && touches(p.at, body, motion, axes0, axes1)) hit(p, impulse)
  }
}

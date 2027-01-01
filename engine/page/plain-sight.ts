// Whether somebody close is in plain sight of the eye: past a lamp post, and not behind a wall or a car (#2061).
import { appendDeckOccluder, rayObbHit, type DynamicOccluder } from './camera-occluders.ts'
import type { Deck, DecksNear } from './decks.ts'
import type { StandsFn } from './eye.ts'

/** How high up them is looked at, how far to either side of their middle, how far this side of them it ends, and how far apart it looks (cells). */
const CHEST = 11, SIDE = 2, SHORT = 3, STRIDE = 0.85

/** Two of three looks at the chest have to be clear: something as slim as a lamp post is in the way of one. */
export function plainSight(stands: StandsFn, cars: DecksNear): (eye: readonly [number, number, number], feet: readonly [number, number, number]) => boolean {
  const decks: Deck[] = [], boxes: DynamicOccluder[] = [], to: [number, number, number] = [0, 0, 0]
  return (eye, feet) => {
    const dx = feet[0] - eye[0], dy = feet[1] + CHEST - eye[1], dz = feet[2] - eye[2], far = Math.hypot(dx, dy, dz), flat = Math.hypot(dx, dz)
    if (!(far > SHORT) || flat < 1e-3) return false
    const near = cars((eye[0] + feet[0]) / 2, (eye[2] + feet[2]) / 2, far / 2, decks), part = 1 - SHORT / far
    let count = 0, open = 0
    for (let i = 0; i < near; i++) count = appendDeckOccluder(decks[i]!, boxes, count)
    for (let side = -SIDE; side <= SIDE; side += SIDE) {
      const wx = (dx - dz / flat * side) * part, wy = dy * part, wz = (dz + dx / flat * side) * part, long = Math.hypot(wx, wy, wz)
      let hit = false
      for (let d = 1; d < long && !hit; d += STRIDE) hit = stands(eye[0] + wx / long * d, eye[1] + wy / long * d, eye[2] + wz / long * d)
      to[0] = eye[0] + wx; to[1] = eye[1] + wy; to[2] = eye[2] + wz
      for (let i = 0; i < count && !hit; i++) hit = rayObbHit(eye, to, boxes[i]!, 0) >= 0
      if (!hit) open++
    }
    return open >= 2
  }
}

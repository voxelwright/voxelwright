// Whether somebody close is in plain sight of the eye: past a lamp post, and not behind a wall or a car (#2061).
import { appendDeckOccluder, rayObbHit, type DynamicOccluder } from './camera-occluders.ts'
import type { Deck, DecksNear } from './decks.ts'
import type { StandsFn } from './eye.ts'

/** How high up them is looked at, and how far to either side of their middle (cells). A look goes on to there: nothing of theirs is a cell that stands, and of a wall they have a shoulder in only one look ends. */
const CHEST = 11, SIDE = 2

/** Whether anything stands in a cell that the line from `a` to `b` goes through: every one of them, from side to side (Amanatides and Woo). */
function stopped(stands: StandsFn, a: readonly [number, number, number], b: readonly [number, number, number]): boolean {
  let x = Math.floor(a[0]), y = Math.floor(a[1]), z = Math.floor(a[2])
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], sx = Math.sign(dx), sy = Math.sign(dy), sz = Math.sign(dz)
  // How much of the line is behind at the next side each way, and how much there is from one side to the next.
  const ex = Math.abs(1 / dx), ey = Math.abs(1 / dy), ez = Math.abs(1 / dz)
  let tx = sx ? (sx > 0 ? x + 1 - a[0] : a[0] - x) * ex : Infinity, ty = sy ? (sy > 0 ? y + 1 - a[1] : a[1] - y) * ey : Infinity, tz = sz ? (sz > 0 ? z + 1 - a[2] : a[2] - z) * ez : Infinity
  for (;;) {
    if (stands(x, y, z)) return true
    // (The last one by name: rounding may put its side just past the end.)
    if (!(Math.min(tx, ty, tz) <= 1)) return stands(Math.floor(b[0]), Math.floor(b[1]), Math.floor(b[2]))
    if (tx <= ty && tx <= tz) { x += sx; tx += ex } else if (ty <= tz) { y += sy; ty += ey } else { z += sz; tz += ez }
  }
}

/** Two of three looks at the chest have to be clear: something as slim as a lamp post is in the way of one. */
export function plainSight(stands: StandsFn, cars: DecksNear): (eye: readonly [number, number, number], feet: readonly [number, number, number]) => boolean {
  const decks: Deck[] = [], boxes: DynamicOccluder[] = [], to: [number, number, number] = [0, 0, 0]
  return (eye, feet) => {
    const dx = feet[0] - eye[0], dy = feet[1] + CHEST - eye[1], dz = feet[2] - eye[2], far = Math.hypot(dx, dy, dz), flat = Math.hypot(dx, dz)
    if (flat < 1e-3) return false
    const near = cars((eye[0] + feet[0]) / 2, (eye[2] + feet[2]) / 2, far / 2, decks)
    let count = 0, open = 0
    for (let i = 0; i < near; i++) count = appendDeckOccluder(decks[i]!, boxes, count)
    for (let side = -SIDE; side <= SIDE; side += SIDE) {
      to[0] = feet[0] - dz / flat * side; to[1] = feet[1] + CHEST; to[2] = feet[2] + dx / flat * side
      let hit = stopped(stands, eye, to)
      for (let i = 0; i < count && !hit; i++) hit = rayObbHit(eye, to, boxes[i]!, 0) >= 0
      if (!hit) open++
    }
    return open >= 2
  }
}

// The built-in hand-written car preset (#1500): a coarse 10 cm drivable body. Its procedural 2.5 cm coupe look was
// retired with the other procedural car sculptors (#2239); drawn cars come from the sculpted-car pipeline.
import { CURB } from "./motor.ts"
import type { Bare, Foot, Making } from "./types.ts"

const kind = (m: number, c = 0) => m + 256 * c

const STEEL = 12, GLASS = 11, LAMP = 15, hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)

/** The hand-written car's coarse physics body (10 cm cells). */
function carBody(low: [number, number, number]): Making {
  const size: [number, number, number] = [42, 10, 18], cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x: number, y: number, z: number, k: number) => { cells[x + size[0] * (z + size[2] * y)] = k }
  const paint = kind(STEEL, hue(0, 4)), dark = kind(STEEL, 13), glass = kind(GLASS)
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6, inX = cabin ? x >= 10 && x < 31 : true
    if (!inX) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    const shell = x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1
    if (!shell) continue
    // A cabin's walls are glass under a steel roof; the floor of the cabin is the body's top.
    set(x, y, z, cabin && y < 9 && y > 6 ? glass : paint)
  }
  // Lamps in front, and four wheels that stand a cell proud of the body.
  for (const z of [3, 4, 13, 14]) for (const y of [3, 4]) set(41, y, z, kind(LAMP))
  for (const x0 of [4, 32]) for (const z of [0, 17]) for (let x = x0; x < x0 + 6; x++) for (let y = 0; y < 6; y++) {
    const round = (x === x0 || x === x0 + 5) && (y === 0 || y === 5)
    if (!round) set(x, y, z, dark)
  }
  const foot = (x: number, z: number, front: boolean): Foot => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
  return {
    name: 'car', cells, size, low, controls: 'drive',
    motor: { front: 0, grip: 1.3, power: 60, top: 200, steer: 0.55, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 120, mass: { mass: CURB.coupe.mass }, feet: [foot(7, 1, false), foot(7, 17, false), foot(35, 1, true), foot(35, 17, true)] },
  }
}

/**
 * The hand-written car (#245, #61): a coarse 4.2 m by 1 m by 1.8 m body on four feet, with seats and the driver's eye
 * (V from the seat). It no longer wears a fine look (#2239): every car it stands for on the street is a sculpted car.
 */
export function car(low: [number, number, number]): Making {
  const body = carBody(low)
  // The driver's eye over the left front seat, in the body's cells: 1 m over the ground, a little behind the wheel. A seat is where a
  // sitting rider's feet are drawn: low, 22 cm under the tyres' line (the feet are in the footwell, under the floor's paint).
  const seats: [number, number, number][] = [[19.5, -2.2, 5.5], [19.5, -2.2, 12.5]]
  const eye: [number, number, number] = [19, 10, 5.5]
  // Cut, it is drawn as `carBody`'s own cells, 3 cells lower: its riders and the eye go down with it (#332).
  const bare: Bare = { seats: seats.map(([x, y, z]) => [x, y - 3, z]), eye: [eye[0], eye[1] - 3, eye[2]] }
  return { ...body, name: 'car', seats, eye, bare }
}

/** Alias kept for callers and `?living=finecar`. */
export const fineCar = car

// A +X-facing light helicopter. Coordinates are in 10 cm cells from the body's low corner.
import type { Making } from '../../../../../engine/page/living.ts'

export const HELICOPTER_ID = 'sf_kestrel'
export const ROTOR = { hub: [44.5, 25.5, 9.5], blades: 2, root: 2, radius: 50 } as const
export const SKIDS = { rear: 30, front: 58, left: 1, right: 17 } as const

const white = 12 | (2 << 8), orange = 12 | (40 << 8), graphite = 12 | (13 << 8)
const glass = 11, lamp = 15

/** The spinning blades are separate. sweep.rs finds their hub from the top layer alone. */
export function helicopter(low: Making['low']): Making {
  const size: Making['size'] = [63, 25, 19]
  const [width, height, depth] = size
  const cells = new Int32Array(width * height * depth)
  const set = (x: number, y: number, z: number, kind: number) => {
    cells[x + width * (z + depth * y)] = kind
  }

  // A hollow, chamfered cabin with a raked windscreen, door pillars and a wraparound stripe.
  for (let y = 5; y <= 19; y++) {
    const bevel = Math.max(0, Math.abs(y - 12) - 4)
    const rear = 26 + bevel, nose = 62 - Math.max(0, y - 13, 9 - y)
    for (let x = rear; x <= nose; x++) {
      const half = 8 - bevel - Math.max(0, rear + 3 - x, x - nose + 4)
      for (let side = -half; side <= half; side++) {
        if (y > 5 && y < 19 && x > rear + 1 && x < nose - 1 && Math.abs(side) < half - 1) continue
        const window = y >= 10 && y <= 16 && x > 31 && x !== 43 && x !== 56 && (x < nose || side !== 0)
        set(x, y, 9 + side, window ? glass : y < 7 ? graphite : y <= 9 ? orange : white)
      }
    }
  }
  for (const z of [7, 11]) set(62, 9, z, lamp)

  // Tapered boom, striped fin and horizontal stabilizer.
  for (let x = 0; x <= 29; x++) {
    const half = x < 18 ? 1 : 2
    for (let z = 9 - half; z <= 9 + half; z++) {
      for (let y = 13 - half; y <= 13 + half; y++) set(x, y, z, x < 9 ? orange : white)
    }
    if (x < 6) for (let y = 10; y <= 22 - x; y++) set(x, y, 9, y === 19 ? white : orange)
    if (x >= 6 && x <= 9) for (let z = 0; z < depth; z++) set(x, 14, z, graphite)
  }
  set(0, 22, 9, lamp)

  // Only the runners touch y=0. landing.rs probes their four outer ends.
  for (const z of [SKIDS.left, SKIDS.right]) {
    for (let x = SKIDS.rear; x <= SKIDS.front; x++) set(x, 0, z, graphite)
    for (const x of [35, 52]) {
      for (let y = 1; y <= 4; y++) set(x, y, z, graphite)
    }
  }
  for (const x of [35, 52]) for (let z = 2; z <= 16; z++) set(x, 4, z, graphite)
  for (let x = 35; x <= 48; x++) for (let z = 6; z <= 12; z++) set(x, 20, z, orange)
  for (let y = 21; y < height; y++) set(44, y, 9, graphite)

  return {
    name: 'Kestrel', modelId: HELICOPTER_ID, controls: 'fly', size, cells, low,
    seats: [[48.5, 6, 9.5]], eye: [49.5, 16.5, 9.5],
    motor: {
      front: 0, grip: 1, power: 120, top: 150, steer: 0, hover: 0, lift: 40,
      upright: 20, turns: 1.5, jump: 0, tough: 150, feet: [],
    },
  }
}

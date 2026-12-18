// Fremont Street's straight, where the downtown ramp lands, as the set pieces measure it: `s` metres from the ramp's
// end toward Market Street, `t` metres right of the route's line. Howard crosses at s 99, Mission at 293, Market at 405.
import { boxes, type Edit } from '../../../../../engine/page/edits.ts'
import { M } from './chase.ts'

/** The ramp's end (cells: the last point of chase-route.ts `downtown`) and the street's way from there. */
const X = 533259, Z = 674673
export const AX = -0.7066123, AZ = -0.7076009

/** Cells of a place on the straight. */
export const placeOf = (s: number, t: number): [number, number] => [X + (s * AX - t * AZ) * M, Z + (s * AZ + t * AX) * M]
export const alongOf = (x: number, z: number): number => ((x - X) * AX + (z - Z) * AZ) / M
export const rightOf = (x: number, z: number): number => ((z - Z) * AX - (x - X) * AZ) / M

/**
 * Boxes for a rectangle of the street, turned with it: every world cell whose middle lies in [s0, s1) by [t0, t1)
 * metres is asked what it holds from y0 to y1 (the road's height is the caller's), and equal neighbours in a row are one
 * box. Asking the world's cells, not stamping the piece's own, leaves no hole at the street's 45 degrees.
 */
export function turned(s0: number, s1: number, t0: number, t1: number,
  column: (s: number, t: number, x: number, z: number, put: (y0: number, y1: number, kind: number) => void) => void): number[] {
  const at = [placeOf(s0, t0), placeOf(s0, t1), placeOf(s1, t0), placeOf(s1, t1)]
  const x0 = Math.floor(Math.min(...at.map((p) => p[0]))) - 1, x1 = Math.ceil(Math.max(...at.map((p) => p[0]))) + 1
  const z0 = Math.floor(Math.min(...at.map((p) => p[1]))) - 1, z1 = Math.ceil(Math.max(...at.map((p) => p[1]))) + 1
  const out: number[] = []
  for (let z = z0; z < z1; z++) {
    let open = new Map<string, number>()
    for (let x = x0; x < x1; x++) {
      const s = alongOf(x + 0.5, z + 0.5), t = rightOf(x + 0.5, z + 0.5), next = new Map<string, number>()
      if (s >= s0 && s < s1 && t >= t0 && t < t1) column(s, t, x, z, (y0, y1, kind) => {
        if (y1 <= y0) return
        const key = `${y0},${y1},${kind}`, was = open.get(key)
        if (was !== undefined) { out[was + 1] = x + 1; next.set(key, was); return }
        next.set(key, out.length)
        out.push(x, x + 1, y0, y1, z, z + 1, kind)
      })
      open = next
    }
  }
  return out
}

/** The edit for boxes of seven numbers (`kind` 0 for all of them: the same cells taken out again). */
export function editOf(list: ArrayLike<number>, kind?: number): Edit {
  const data = Int32Array.from(list), b: [number, number, number, number, number, number] = [1 << 30, 1 << 30, 1 << 30, -(1 << 30), -(1 << 30), -(1 << 30)]
  for (let i = 0; i < data.length; i += 7) {
    if (kind !== undefined) data[i + 6] = kind
    for (let a = 0; a < 3; a++) { b[a] = Math.min(b[a], data[i + 2 * a]); b[a + 3] = Math.max(b[a + 3], data[i + 2 * a + 1]) }
  }
  return boxes(data, b)
}

// The core's kinds (kinds.rs): a material in the low four bits, a colour in the high byte, 16 for loose.
export const WOOD = 10, STEEL = 12, BRICK = 8, CONCRETE = 7, LAMP = 15, LOOSE = 16
export const grey = (step: number) => 1 + step
export const hue = (h: number, tone: number) => 16 + h * 10 + tone
export const kindOf = (material: number, colour: number) => material | (colour << 8)

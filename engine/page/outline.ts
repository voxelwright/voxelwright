// The outline of a solid body on the page: at each height, the rectangle round its cells, as the solver's hull has it
// (core/src/bodies/hull.rs). A car's cells are a shell round a hollow cabin, so what is in the cabin is in no cell.
import type { Born } from './told.ts'

export type Outlined = Pick<Born, 'size' | 'com' | 'faces'>

const known = new WeakMap<Uint32Array, Int16Array>()

/** Four numbers a height: the least and the greatest x, then z (the greatest one past its last cell). Read from its faces once. */
export function outlineOf(born: Outlined): Int16Array {
  let of = known.get(born.faces)
  if (of) return of
  const [, high] = born.size, faces = born.faces
  of = new Int16Array(high * 4)
  for (let y = 0; y < high; y++) { of[y * 4] = of[y * 4 + 2] = 32767; of[y * 4 + 1] = of[y * 4 + 3] = -1 }
  for (let i = 0; i + 1 < faces.length; i += 2) {
    const a = faces[i], b = faces[i + 1], y = (a >>> 10) & 1023, o = y * 4
    if (!(b >>> 16) || y >= high) continue
    const x = a & 1023, z = a >>> 20 & 1023, long = (b & 255) || 1, alongZ = ((b >>> 8) & 3) === 0
    of[o] = Math.min(of[o], x)
    of[o + 1] = Math.max(of[o + 1], x + (alongZ ? 1 : long))
    of[o + 2] = Math.min(of[o + 2], z)
    of[o + 3] = Math.max(of[o + 3], z + (alongZ ? long : 1))
  }
  known.set(born.faces, of)
  return of
}

/** How far into a body a point is, by the nearest way out of it (cells; 0 outside). The point is in its own frame, counted from its middle of mass. */
export function within(born: Outlined, px: number, py: number, pz: number): number {
  const of = outlineOf(born), x = px + born.com[0], y = py + born.com[1], z = pz + born.com[2], row = Math.floor(y), high = born.size[1]
  const has = (r: number) => x > of[r * 4] && x < of[r * 4 + 1] && z > of[r * 4 + 2] && z < of[r * 4 + 3]
  if (row < 0 || row >= high || !has(row)) return 0
  const o = row * 4
  let top = row, low = row
  while (top + 1 < high && has(top + 1)) top++
  while (low > 0 && has(low - 1)) low--
  return Math.min(x - of[o], of[o + 1] - x, z - of[o + 2], of[o + 3] - z, top + 1 - y, y - low)
}

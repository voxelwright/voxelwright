// Boxes of the world's cells, [x0, y0, z0, x1, y1, z1], the high corner not included: what mending the shared city
// (#2447: mends.mjs, put-back.mjs, serve/mended.ts) works out by them.

import type { Box } from './serve/asks.ts'

const SIDE = 64

export const meets = (a: Box, b: Box) => a[0] < b[3] && b[0] < a[3] && a[1] < b[4] && b[1] < a[4] && a[2] < b[5] && b[2] < a[5]
export const contains = (a: Box, b: Box) => a[0] <= b[0] && a[1] <= b[1] && a[2] <= b[2] && a[3] >= b[3] && a[4] >= b[4] && a[5] >= b[5]
export const wider = (b: Box, by: number): Box => [b[0] - by, b[1] - by, b[2] - by, b[3] + by, b[4] + by, b[5] + by]
export const none = (): Box => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
/** A box grown to take in another. */
export const grow = (b: Box, o: Box): Box => { for (let a = 0; a < 3; a++) { if (o[a] < b[a]) b[a] = o[a]; if (o[a + 3] > b[a + 3]) b[a + 3] = o[a + 3] } return b }
/** Whether a place is this near a box, across the ground. */
export const near = (b: Box, at: readonly number[], by: number) => at[0] > b[0] - by && at[0] < b[3] + by && at[2] > b[2] - by && at[2] < b[5] + by

/** The 64³ sectors a box lies in, by key, each with what of the box is in it. */
export function* sectorsOf(b: Box): Generator<[key: string, sub: Box]> {
  for (let x = b[0] >> 6; x <= (b[3] - 1) >> 6; x++) for (let y = b[1] >> 6; y <= (b[4] - 1) >> 6; y++) for (let z = b[2] >> 6; z <= (b[5] - 1) >> 6; z++) {
    yield [`${x},${y},${z}`, [Math.max(b[0], x * SIDE), Math.max(b[1], y * SIDE), Math.max(b[2], z * SIDE), Math.min(b[3], (x + 1) * SIDE), Math.min(b[4], (y + 1) * SIDE), Math.min(b[5], (z + 1) * SIDE)]]
  }
}

/** What of a box is in another, or null. */
export function within(a: Box, b: Box): Box | null {
  return meets(a, b) ? [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2]), Math.min(a[3], b[3]), Math.min(a[4], b[4]), Math.min(a[5], b[5])] : null
}

/** What of a box is not in another, as boxes: a row less a box is rows. */
export function without(b: Box, o: Box): Box[] {
  if (!meets(b, o)) return [b]
  const out: Box[] = [], left = [...b]
  for (const a of [0, 2, 1]) {
    if (left[a] < o[a]) { const p = [...left]; p[a + 3] = o[a]; out.push(p); left[a] = o[a] }
    if (left[a + 3] > o[a + 3]) { const p = [...left]; p[a] = o[a + 3]; out.push(p); left[a + 3] = o[a + 3] }
  }
  return out
}

/** The box a ball may change cells in (page/edits.ts `reachOf`, and one over for where a cell is measured from). */
export function ballBox(x: number, y: number, z: number, radius: number, kind = 0): Box {
  const r = (kind === 0 ? Math.ceil((radius * 44) / 16) + 1 : radius) + 1
  return [x - r, y - r, z - r, x + r + 1, y + r + 1, z + r + 1]
}

/** The boxes of an edit in the core's own form (page/edits.ts), each with its kind: a ball's reach, a row, a box. */
export function* boxesOfEdit(w: ArrayLike<number>): Generator<[box: Box, kind: number]> {
  for (let i = 0; i + 1 < w.length;) {
    if (w[i] === 0) { yield [ballBox(w[i + 1], w[i + 2], w[i + 3], w[i + 4], w[i + 5]), w[i + 5]]; i += 6; continue }
    // (Rows of types 3 and 4 count cells 4 and 8 to one of the world's; type 5 is boxes.)
    const stride = w[i] === 5 ? 7 : 5, per = w[i] === 3 ? 4 : w[i] === 4 ? 8 : 1, end = i + 2 + w[i + 1] * stride
    for (let k = i + 2; k < end; k += stride) {
      if (stride === 7) yield [[w[k], w[k + 2], w[k + 4], w[k + 1], w[k + 3], w[k + 5]], w[k + 6]]
      else { const y = Math.floor(w[k + 2] / per), z = Math.floor(w[k + 3] / per); yield [[Math.floor(w[k] / per), y, z, Math.floor((w[k + 1] - 1) / per) + 1, y + 1, z + 1], w[k + 4]] }
    }
    i = end
  }
}

/**
 * What an edit changes, as few boxes as follow its shape: what of it lies in each block of 16³ cells, and blocks side by
 * side with the same ends as one. Between four pillars there is nothing of it.
 */
export function shapeOf(w: ArrayLike<number>): Box[] {
  const at = new Map<number, Box>()
  // (There is no box until the first block, and `last` is NaN until then, which no key is: so there is one wherever it is read.)
  let last = NaN, box: Box = null!
  for (const [b] of boxesOfEdit(w)) for (let x = b[0] >> 4; x <= (b[3] - 1) >> 4; x++) for (let y = b[1] >> 4; y <= (b[4] - 1) >> 4; y++) for (let z = b[2] >> 4; z <= (b[5] - 1) >> 4; z++) {
    // (A world is 2^21 cells wide at the most, and 2^16 high: a number holds a block's place.)
    const key = ((x + 65536) * 4096 + y + 2048) * 131072 + z + 65536
    const x0 = Math.max(b[0], x << 4), y0 = Math.max(b[1], y << 4), z0 = Math.max(b[2], z << 4), x1 = Math.min(b[3], (x + 1) << 4), y1 = Math.min(b[4], (y + 1) << 4), z1 = Math.min(b[5], (z + 1) << 4)
    if (key !== last) { last = key; box = at.get(key)!; if (!box) at.set(key, box = [x0, y0, z0, x1, y1, z1]) }
    if (x0 < box[0]) box[0] = x0; if (y0 < box[1]) box[1] = y0; if (z0 < box[2]) box[2] = z0
    if (x1 > box[3]) box[3] = x1; if (y1 > box[4]) box[4] = y1; if (z1 > box[5]) box[5] = z1
  }
  let boxes = [...at.values()]
  for (const a of [0, 2, 1]) {
    const lines = new Map<string, Box[]>()
    for (const b of boxes) { const key = b.filter((_, i) => i % 3 !== a).join(), has = lines.get(key); if (has) has.push(b); else lines.set(key, [b]) }
    boxes = []
    for (const line of lines.values()) {
      let end: Box | null = null
      for (const b of line.sort((p, q) => p[a] - q[a])) if (end && end[a + 3] === b[a]) end[a + 3] = b[a + 3]; else boxes.push(end = b)
    }
  }
  return boxes
}

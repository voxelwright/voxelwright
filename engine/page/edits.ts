// What has been done to the world (#140), as the page, its workers and the core all read it:
// whole numbers, in order. A ball filled with a kind; a blast (a ball of kind 0), which empties
// each material as far as that material gives; rows of cells set or emptied, which is how a
// piece that fell is taken from where it was and put where it landed (the core's `read_edits`).

/** One thing done: the numbers that tell it, and the box of the finest cells it can change (high corner exclusive). */
export interface Edit {
  words: Int32Array
  box: readonly [number, number, number, number, number, number]
}

/** How far from its centre a ball can change a cell. A blast reaches glass 44 sixteenths of its radius away (kinds.rs). */
export const reachOf = (radius: number, kind: number) => (kind === 0 ? Math.ceil((radius * 44) / 16) + 1 : radius)

export function ball(x: number, y: number, z: number, radius: number, kind: number): Edit {
  const r = reachOf(radius, kind)
  return { words: Int32Array.of(0, x, y, z, radius, kind), box: [x - r, y - r, z - r, x + r + 1, y + r + 1, z + r + 1] }
}

/** Rows of cells (x0, x1, y, z, kind each, sorted by y, then z, then x), moved `down` cells and all set to `kind` when one is given. */
export function rows(runs: Int32Array, box: readonly [number, number, number, number, number, number], down = 0, kind?: number): Edit {
  const words = new Int32Array(2 + runs.length)
  words[0] = 1
  words[1] = runs.length / 5
  words.set(runs, 2)
  if (down !== 0 || kind !== undefined) {
    for (let i = 2; i < words.length; i += 5) {
      words[i + 2] -= down
      if (kind !== undefined) words[i + 4] = kind
    }
  }
  return { words, box: [box[0], box[1] - down, box[2], box[3], box[4] - down, box[5]] }
}

/** Edits one after another, as the core reads them. */
export function stream(edits: readonly Edit[]): Int32Array {
  const out = new Int32Array(edits.reduce((n, e) => n + e.words.length, 0))
  let at = 0
  for (const e of edits) { out.set(e.words, at); at += e.words.length }
  return out
}

/** Axis-aligned 3D boxes of cells set or emptied (`x0, x1, y0, y1, z0, z1, kind` each; wire tag `5`). */
export function boxes(data: Int32Array, box: readonly [number, number, number, number, number, number]): Edit {
  const words = new Int32Array(2 + data.length)
  words[0] = 5
  words[1] = data.length / 7
  words.set(data, 2)
  return { words, box }
}

/** Rows of cells finer than the world's (#259, an experiment; the core's `Edit::Fine`): x0, x1, y, z count cells of which `grain` (4 or 8) lie along one of the world's, the box is in the world's cells. */
export function fineRows(runs: Int32Array, box: readonly [number, number, number, number, number, number], grain = 4): Edit {
  const words = new Int32Array(2 + runs.length)
  words[0] = grain === 8 ? 4 : 3
  words[1] = runs.length / 5
  words.set(runs, 2)
  return { words, box }
}

/**
 * Spatially clusters settling rubble edits so distant debris does not merge into one huge union AABB
 * that dirties untouched intervening columns, sun tiles, and far-model tiles (#330).
 */
export function clusterBoxes<T extends { box: readonly [number, number, number, number, number, number] }>(
  items: readonly T[],
  maxGap = 64,
  maxSpan = 256,
): { items: T[]; box: [number, number, number, number, number, number] }[] {
  const clusters: { items: T[]; box: [number, number, number, number, number, number] }[] = []
  for (const item of items) {
    const b = item.box
    // Clusters are applied in order, so an item joins none before the last one it overlaps (#330): there it would be
    // applied before an earlier edit to the same cells, and the page's world would differ from the mover's.
    let first = 0
    for (let i = clusters.length - 1; i >= 0; i--) {
      const cb = clusters[i].box
      if (b[0] < cb[3] && cb[0] < b[3] && b[1] < cb[4] && cb[1] < b[4] && b[2] < cb[5] && cb[2] < b[5]) { first = i; break }
    }
    let best: (typeof clusters)[number] | null = null
    for (let i = first; i < clusters.length; i++) {
      const c = clusters[i], cb = c.box
      const gx = Math.max(0, b[0] - cb[3], cb[0] - b[3])
      const gz = Math.max(0, b[2] - cb[5], cb[2] - b[5])
      if (gx > maxGap || gz > maxGap) continue
      const ux0 = Math.min(cb[0], b[0]), ux1 = Math.max(cb[3], b[3])
      const uz0 = Math.min(cb[2], b[2]), uz1 = Math.max(cb[5], b[5])
      if (ux1 - ux0 > maxSpan || uz1 - uz0 > maxSpan) continue
      best = c
      break
    }
    if (best) {
      best.items.push(item)
      const cb = best.box
      cb[0] = Math.min(cb[0], b[0]); cb[1] = Math.min(cb[1], b[1]); cb[2] = Math.min(cb[2], b[2])
      cb[3] = Math.max(cb[3], b[3]); cb[4] = Math.max(cb[4], b[4]); cb[5] = Math.max(cb[5], b[5])
    } else {
      clusters.push({ items: [item], box: [b[0], b[1], b[2], b[3], b[4], b[5]] })
    }
  }
  return clusters
}

import type { Vec3 } from './shapes.ts'

/** Along, up, how far in from its side, and how far in the side itself is there. */
export type StandingCell = [x: number, y: number, inward: number, side: number]

/**
 * What stands out from a car's sides at its windows' height, well clear of where the side is before and behind it:
 * its wing mirrors and whatever hangs beside them. For each side (the low-z one, then the other) a list of
 * [x, y, how far in from that side, how far in the side itself is there].
 */
export function standingOut(kinds: ArrayLike<number>, [w, h, d]: Readonly<Vec3>): StandingCell[][] {
  const at = (x: number, y: number, z: number) => x + w * (z + d * y), found: StandingCell[][] = []
  // Where the car's side is, row by row, seen from the low-z side and from the other: the first cell met going in.
  const first = (x: number, y: number, low: boolean) => { for (let t = 0; t < d / 2; t++) if (kinds[at(x, y, low ? t : d - 1 - t)]) return t; return d }
  for (const low of [true, false]) {
    const cells: StandingCell[] = []
    for (let y = Math.floor(h * 0.5); y < Math.floor(h * 0.85); y++) {
      const edge = new Float32Array(w)
      for (let x = 0; x < w; x++) edge[x] = first(x, y, low)
      for (let x = Math.floor(w * 0.45); x < Math.floor(w * 0.85); x++) {
        // The side here as it would be with nothing on it: the middle of where it is for a hand's width before and behind.
        const near: number[] = []
        for (let a = -18; a <= 18; a++) if (x + a >= 0 && x + a < w && edge[x + a] < d) near.push(edge[x + a])
        if (near.length < 8) continue
        near.sort((p, q) => p - q)
        const side = near[near.length >> 1]
        for (let t = 0; t < side - 2 && t < d / 2; t++) if (kinds[at(x, y, low ? t : d - 1 - t)]) cells.push([x, y, t, side])
      }
    }
    found.push(cells)
  }
  return found
}

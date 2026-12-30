// What of a place stays as it is while the rest of it is put back (#2447, put-back.ts). A place may be hundreds of
// sectors, a street burnt from end to end, and one car or one crate in it is no reason to leave all of it: only the 64³
// sectors that are in the way stay, and with them what would hang in the air without them. They are tried again later.
//
// A part is one sector's: `rows`, what would put it back, each [x0, x1, y, z, kind]; `why` it stays, or nothing.

import { near } from './cell-boxes.ts'
import type { Box } from './serve/asks.ts'
import type { Row } from './serve/protocol.ts'

/** What of one 64³ sector is to be put back. */
export interface Part {
  /** The box that was asked for. */ b: Box
  /** The box round its rows. */ box: Box
  rows: Row[]
  /** Whether something was cut out of the rows for what people built there, and that is a hole still. */ open: boolean
  /** Why it stays as it is, or ''. */ why: string
  /** Its rows by line, once something asked for them. */ cells?: Cells
}
/** A living thing of the world's where it stands (cells): its middle, how far it reaches from there, half as wide as it is, how tall, and how high its top is. */
export interface Standing { at: readonly number[]; reach: number; wide: number; tall: number; top: number }

/** How far a car has to get to be out (cells), in what strides that is looked for, and how many of them are enough to say so wherever it is. */
const OUT = 240, STRIDE = 6, MANY = 4000
/** What a car gets over and up in a stride, how far down it is still ground, and how far under its middle its own is (cells). */
const OVER = 5, UP = 4, DOWN = 24, UNDER = 60
const LEAVES = 13
/** The key of a cell's sector. (A box says its lowest corner first, so it can be given whole.) */
const keyOf: (...at: number[]) => string = (x, y, z) => `${x >> 6},${y >> 6},${z >> 6}`

const NONE: Row[] = []
/** The cells of some rows, by the line they lie in. */
class Cells {
  #lines = new Map<number, Row[]>()
  constructor(rows: Row[]) { for (const r of rows) { const key = r[2] * 4_194_304 + r[3], has = this.#lines.get(key); if (has) has.push(r); else this.#lines.set(key, [r]) } }
  /** The kind a cell would be, or undefined if no row says. */
  kind(x: number, y: number, z: number) { for (const r of this.line(y, z)) if (x >= r[0] && x < r[1]) return r[4] }
  line(y: number, z: number) { return this.#lines.get(y * 4_194_304 + z) ?? NONE }
}

/** `kind(x, y, z)`: a cell of the world as it is now. `breathe()`: waits if this has taken a while. */
export function sparing(parts: Part[], { kind, breathe }: { kind: (x: number, y: number, z: number) => number; breathe: () => Promise<void> }) {
  const by = new Map(parts.map((p) => [keyOf(...p.box), p]))
  const cellsOf = (p: Part) => p.cells ??= new Cells(p.rows)

  /**
   * Whether a car gets away from where it stands, over ground and through gaps as wide and high as it is. `back`: once all
   * that does not stay is put back, and then `shut` is given the parts that are in its way.
   */
  async function getsOut({ at, wide, tall }: Pick<Standing, 'at' | 'wide' | 'tall'>, back: boolean, shut = new Set<Part>()) {
    /** The part whose row was the last thing met, if it was one's. */
    let last: Part | false | null | undefined = null
    const solid = (x: number, y: number, z: number) => {
      const p = back && by.get(keyOf(x, y, z)), to = p && !p.why ? cellsOf(p).kind(x, y, z) : undefined, k = to ?? kind(x, y, z)
      if (!k || (k & 15) === LEAVES) return false
      last = to === undefined ? null : p
      return true
    }
    /** The lowest free cell on the ground of a column, near a height: null if there is a wall, undefined if there is no ground. */
    const floor = (x: number, z: number, y: number, up: number, down: number) => { for (let k = up; k >= -down; k--) if (solid(x, y + k, z)) return k === up ? null : y + k + 1 }
    // (A cross as wide as it is: from stride to stride its arms leave no wall out.)
    const free = (x: number, y: number, z: number) => { for (let h = OVER; h < tall; h += 2) for (let k = -wide; k <= wide; k++) if (solid(x + k, y + h, z) || solid(x, y + h, z + k)) return false; return true }
    const [x0, y0, z0] = at.map(Math.floor), first = floor(x0, z0, y0, 0, UNDER)
    if (first == null) return true
    // Whatever is farthest is gone on from first: in the open that is a straight line.
    const seen = new Set(['0,0']), rings = [[[0, 0, first]]]
    for (let ring = 0, n = 0; ring >= 0;) {
      const next = rings[ring]?.pop()
      if (!next) { ring--; continue }
      if (++n > MANY) return true
      await breathe()
      for (const [di, dk] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const i = next[0] + di, k = next[1] + dk, key = `${i},${k}`, x = x0 + i * STRIDE, z = z0 + k * STRIDE
        if (seen.has(key)) continue
        seen.add(key)
        const y = floor(x, z, next[2], UP, DOWN)
        // (No ground: a drop, or a part of the city that is not held here.)
        if (y === undefined) return true
        if (y === null || !free(x, y, z)) { if (last) shut.add(last); continue }
        const far = Math.floor(Math.hypot(i, k))
        if (far * STRIDE >= OUT) return true
        ;(rings[far] ??= []).push([i, k, y])
        ring = Math.max(ring, far)
      }
    }
    return false
  }

  /** A car that came in by a hole is not shut in: what would be in its way out stays. One that has no way out now has none taken from it. */
  async function cars(lives: Standing[]) {
    for (const car of lives) {
      const round = parts.filter((p) => !p.why && near(p.box, car.at, car.reach + OUT))
      if (!round.length) continue
      let shut = new Set<Part>()
      if (await getsOut(car, true, shut) || !await getsOut(car, false)) continue
      do {
        for (const p of shut.size ? shut : round) p.why ||= 'a car would be shut in'
        shut = new Set()
      } while (!await getsOut(car, true, shut) && round.some((p) => !p.why))
    }
  }

  /**
   * What a run of cells would touch once it is back: [part, runs of it] for others that go back, and `null` for a cell that
   * stands there and stays.
   */
  function* touching([x0, x1, y, z]: Row): Generator<[part: Part, runs: Row[]] | null, void> {
    const beside = (a: number, b: number, y: number, z: number): [part: Part, runs: Row[]] | null => {
      const q = by.get(keyOf(a, y, z)), runs = q && !q.why ? cellsOf(q).line(y, z).filter((r) => r[0] < b && r[1] > a) : NONE
      for (let x = a; x < b; x++) if (!runs.some((r) => x >= r[0] && x < r[1]) && kind(x, y, z)) return null
      // (Where there is no part there are no runs either, and who reads this takes the part of a run.)
      return [q!, runs]
    }
    yield beside(x0, x1, y - 1, z)
    yield beside(x0 - 1, x0, y, z)
    yield beside(x1, x1 + 1, y, z)
    yield beside(x0, x1, y, z - 1)
    yield beside(x0, x1, y, z + 1)
    yield beside(x0, x1, y + 1, z)
  }

  /** What would stand on nothing but what stays away stays as well: the crown of a tree whose foot is left as it is. */
  async function hung() {
    const away = parts.filter((p) => p.why), stands = new Set<Row>()
    for (const p of away) for (const gap of p.rows) {
      // (Burnt ground is ground.)
      if (!gap[4] || kind(gap[0], gap[2], gap[3])) continue
      await breathe()
      for (const met of touching(gap)) for (const first of met?.[1] ?? NONE) {
        // (There is something met wherever there is a run of it.)
        if (met![0].why || !first[4] || stands.has(first)) continue
        // All that is joined to it, until something of that stands.
        const all = new Map([[first, met![0]]])
        let held = false
        for (const run of all.keys()) {
          await breathe()
          for (const next of touching(run)) {
            if (next === null) { held = true; break }
            for (const r of next[1]) if (r[4]) { if (stands.has(r)) held = true; else all.set(r, next[0]) }
          }
          if (held) break
        }
        if (held) { for (const run of all.keys()) stands.add(run); continue }
        for (const q of new Set(all.values())) { q.why = p.why; away.push(q) }
        stands.clear()
      }
    }
  }
  return { cars, hung }
}

// @ts-nocheck
// Puts a place back as it was made (#2447). One call, `putBack(boxes, …)`: whoever makes it says where and when (the
// clock and the empty street of mends.ts today); this knows what the place was and does the work, a few milliseconds
// a step and slowly enough for the slowest line, or says why not.
//
// Nothing is remembered of what a cell was: the ground is made again from its tiles (or the town's rules), a 64³
// sector at a time, and what differs from it is put back (core bodies/mend.rs). What may stand in the way of that is
// asked again before every step: people build, drive and walk while a place is being put back. What people built and
// cars that stand there keep the sectors they are in as they are, and no more than that (spared.ts).

import { grow, meets, near, none, wider, without } from './cell-boxes.ts'
import type { Box } from './serve/asks.ts'
import type { Box } from './serve/asks.ts'
import type { Box } from './serve/asks.ts'
import type { Box } from './serve/asks.ts'
import type { Box } from './serve/asks.ts'
import { sparing } from './spared.ts'

/** How long is spent reading at a time, and putting cells back at a time (ms, by the clock); and the least pause between two. */
const SLICE = 1, STEP = 5, PAUSE = 30
/** What a page is told of cells put back, all of a world's places together, in bytes a second: nobody waits for it, and a slow line has other things to carry. No more rows at once than are a quarter second of that. */
const BYTES = 150_000, ROWS = 1500
/** A tile of the ground takes a while to be taken in (ms of it hold the world): one a second, and nothing else of this within so long of it. */
const TILES_APART = 1000, ALONE = 100
/** Cells round a car that are kept as they are, and how far round a place what lies loose goes with it. */
const ROOM = 10, LITTER = 100
/** Round someone's feet, and how high they are; and how near a fire a place waits for it to be out. */
const ROUND = 3, TALL = 18, FIRE = 16

/**
 * What it is given: `core()`; `post(m)` to the server; `edit(words)` and `told(n, released)` of the world's process;
 * `lives()`, where its living things are ({at, reach, top, tall}, and `wide`, half as wide as they are), and `feet()`, where people stand; `tiles(box)`, the tiles of the ground there
 * that are not held now, and `hold(tile, pins)` that asks for one (null, or why not) with `free(pins)`.
 */
export function puttingBack({ core, post, edit, told, lives, feet = () => [], tiles = () => [], hold = async () => null, free = () => {} }) {
  const spent = { cells: 0, bytes: 0, longestMs: 0, readMs: 0, read: 0, tiles: 0 }
  /** When this step began, when the next cells may go back and the next tile be asked for, and how many rows are a step's work. */
  let began = 0, sayAt = 0, tileAt = 0, much = 200
  const pause = async (ms = PAUSE) => {
    spent.longestMs = Math.max(spent.longestMs, performance.now() - began)
    await new Promise((r) => setTimeout(r, ms))
    began = performance.now()
  }

  /**
   * The rows that would put one sector's box back, less what of them lies in what someone built; `open`: whether any of
   * that is a hole; `why` it stays as it is, if it does. Or null, if it is as it was.
   */
  function read(b: Box, built) {
    const c = core(), t0 = performance.now(), n = c.world_mend_rows(...b)
    spent.readMs += performance.now() - t0; spent.read++
    if (!n) return null
    const all = new Int32Array(c.memory.buffer, c.world_mend_words(), n).slice(), about = wider(b, 1), theirs = built.filter((m: Box) => meets(m, about)), rows: number[][] = [], box = none()
    let at = NaN, here = [], round = [], open = false, why = ''
    for (let k = 0; k < n; k += 5) {
      const x0 = all[k], x1 = all[k + 1], y = all[k + 2], z = all[k + 3], row = [x0, y, z, x1, y + 1, z + 1]
      // (Bottom up: those at one height are asked about once.)
      if (y !== at) { at = y; round = theirs.map((m: Box) => wider(m, 1)).filter((m: number[]) => m[1] <= y && m[4] > y); here = theirs.filter((m: number[]) => m[1] <= y && m[4] > y) }
      let left = [row]
      for (const m of here) left = left.flatMap((r) => without(r, m))
      if (!open && (left.length !== 1 || left[0] !== row)) open = [x0, (x0 + x1) >> 1, x1 - 1].some((x) => !c.world_kind(x, y, z))
      for (const r of left) {
        // The hole goes up to what someone built, or on into it: closed, it might wall up a way in, or stand theirs in a wall.
        if (!why && round.some((m: Box) => meets(m, r))) why = 'it reaches what someone built'
        rows.push([r[0], r[3], y, z, all[k + 4]])
        grow(box, r)
      }
    }
    return { b, box, rows, open, why }
  }

  /** Whether somebody stands in the way of the rows, as text, or nothing. */
  function someone({ box, rows }: { b?: Box; box: Box | number[]; rows: number[][]; open?: boolean; why?: string }) {
    for (const [x, y, z] of feet()) {
      if (near(box, [x, y, z], ROUND) && rows.some((r: number[]) => r[0] < x + ROUND && r[1] > x - ROUND && Math.abs(r[3] + 0.5 - z) < ROUND && r[2] >= y - 1 && r[2] < y + TALL)) return 'someone stands in it'
    }
    return ''
  }
  /** Whether anything else does. */
  function something({ box, rows }: { b?: Box; box: Box | number[]; rows: number[][]; open?: boolean; why?: string }) {
    for (const l of lives()) {
      const far = l.reach + ROOM, low = 2 * l.at[1] - l.top - ROOM, high = l.top + ROOM
      if (!near(box, l.at, far) || box[1] > high || box[4] < low) continue
      if (rows.some(([x0, x1, y, z]) => x0 < l.at[0] + far && x1 > l.at[0] - far && Math.abs(z - l.at[2]) < far && y > low && y < high)) return 'a car is in it'
    }
    return core().world_bodies_in(...wider(box, 1)) ? 'something is in it' : ''
  }
  const breathe = async () => { if (performance.now() - began > SLICE) await pause() }
  /** What is put back into a fire burns again. */
  const burns = (place: Box) => (core().bodies_burning() && core().world_burning_in(...wider(place, FIRE)) ? 'it burns there' : '')

  /** Puts back some rows, each [x0, x1, y, z, kind]: an ask of the world's own, told to every page and kept as any edit is. */
  function lay({ box, rows }: { rows: number[][]; box: import('./serve/asks.ts').Box }) {
    const t0 = performance.now()
    for (const [x0, x1] of rows) spent.cells += x1 - x0
    // (Bottom up: the core looks for a sector's rows in an edit by their heights, scratch.rs `runs`.)
    const words = [1, rows.length, ...rows.sort((a, b) => a[2] - b[2]).flat()], echo = { by: 'the world', edit: words, box, heal: 'ground' }
    post({ echo })
    edit(words)
    // A page counts an answer for each edit it is told of, as for one the world lays itself.
    told(core().bodies_flush(), true)
    const bytes = JSON.stringify(echo).length, now = performance.now()
    spent.bytes += bytes
    much = Math.max(20, Math.min(ROWS, 2 * much, Math.ceil((rows.length * STEP) / Math.max(0.1, now - t0))))
    sayAt = Math.max(sayAt, t0) + (bytes / BYTES) * 1000
  }

  /**
   * Puts the cells of these boxes (each within one 64³ sector) back as the ground was made. `built`: the boxes of what
   * people have built near there, which stay. `may()` is asked before every step: text says why it may not go on.
   * `gone()`: the world is no longer to be changed at all. Answers {why, left, stays}: `why` it was not done, or '' (what
   * went back before that stays, and the rest is there to be put back later); `left`: those boxes that are as they were,
   * or have a hole still, and why (`stays`): what someone built, or a car.
   */
  async function putBack(boxes, { built = [], may = () => '', gone = () => false } = {}) {
    const place = boxes.reduce(grow, none()), parts: { b: Box; box: Box; rows: number[][]; open: boolean; why: string }[] = [], pins = [], left: Box[] = []
    const stops = () => (gone() ? 'the world was changed over' : may() || burns(place))
    const ground = async (b) => {
      const want = tiles(b)
      if (want.length) free(pins)
      for (const t of want) {
        await pause(Math.max(ALONE, tileAt - performance.now()))
        if (stops()) return false
        const why = await hold(t, pins)
        spent.tiles++
        began = performance.now(); tileAt = began + TILES_APART
        if (why) return false
        await pause(ALONE)
      }
      return !gone() && (!want.length || !tiles(b).length)
    }
    const NONE = 'the ground there did not come'
    began = performance.now()
    try {
      let why = stops()
      if (why) return { why, left }
      for (const b of boxes) {
        if (!await ground(b)) return { why: stops() || NONE, left }
        const part = read(b, built)
        if (part?.rows.length) parts.push(part); else if (part?.open) left.push(b)
        await breathe()
        if ((why = stops())) return { why, left: [] }
      }
      // (What the core has still to say of cells changed is said first: a piece may have been put down here just now.)
      told(core().bodies_flush(), false)
      for (const part of parts) {
        if ((why = stops() || someone(part))) return { why, left: [] }
        part.why ||= something(part)
        await breathe()
      }
      const spare = sparing(parts, { kind: (x, y, z) => core().world_kind(x, y, z), breathe })
      await spare.cars(lives())
      await spare.hung()
      if ((why = stops())) return { why, left: [] }
      const goes = parts.filter((p) => !p.why)
      for (const p of parts) if (p.why || p.open) left.push(p.b)
      const stays = left.length ? parts.find((p) => p.why)?.why || 'it lies in what someone built' : ''
      if (!goes.length) return { why: stays, left, stays }
      const back = goes.map((p) => p.b).reduce(grow, none())
      let first = true
      for (let part = 0, row = 0; part < goes.length; first = false) {
        if (!first || performance.now() < sayAt) await pause(Math.max(PAUSE, sayAt - performance.now()))
        // What comes meanwhile stops it: what someone builds or breaks there, and whoever drives or walks into it. (Asked
        // sector by sector: the box round all of a step reaches over cars that stand where nothing is put back.)
        const some: { rows: number[][]; box: number[] }[] = []
        for (let n = 0; n < much && part < goes.length;) {
          const of = goes[part].rows, rows = of.slice(row, row + much - n)
          some.push({ rows, box: rows.reduce((box, r) => grow(box, [r[0], r[2], r[3], r[1], r[2] + 1, r[3] + 1]), none()) })
          n += rows.length; row += rows.length
          if (row === of.length) { part++; row = 0 }
        }
        why = stops()
        for (const piece of some) why ||= someone(piece) || something(piece)
        if (why) return { why, left }
        // What came down and lies there at rest goes with the hole.
        if (first) told(core().world_clear_ruins(...wider(back, LITTER)), false)
        lay({ rows: some.flatMap((piece) => piece.rows), box: some.reduce((box, piece) => grow(box, piece.box), none()) })
      }
      return { why: '', left, stays }
    } finally { free(pins); spent.longestMs = Math.max(spent.longestMs, performance.now() - began) }
  }
  return { putBack, spent }
}

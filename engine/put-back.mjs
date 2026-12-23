// Puts a place back as it was made (#2447). One call, `putBack(boxes, …)`: whoever makes it says where and when (the
// clock and the empty street of mends.mjs today); this knows what the place was and does the work, a few milliseconds
// a step, or says why not.
//
// Nothing is remembered of what a cell was: the ground is made again from its tiles (or the town's rules), a 64³
// sector at a time, and what differs from it is put back (core bodies/mend.rs). A place is put back whole or left.

import { grow, meets, near, none, wider, without } from './cell-boxes.mjs'

/** A step's work (ms) and the pause between two; the rows put back in one step. */
const SLICE = 3, PAUSE = 30, ROWS = 2500
/** Cells round a car that are kept as they are, how near one is looked at for a roof over it and how high that may be, and how far round a place what lies loose goes with it. */
const ROOM = 10, SHUT = 100, ROOF = 400, LITTER = 100

/**
 * What it is given: `core()`; `post(m)` to the server; `edit(words)` and `told(n, released)` of the world's
 * process; `lives()`, where its living things are; `held(box)`, whether the ground there is held now, and `hold(box,
 * pins)` that asks for it (null, or why not) with `free(pins)`.
 */
export function puttingBack({ core, post, edit, told, lives, held, hold, free }) {
  const spent = { cells: 0, longestMs: 0, readMs: 0, read: 0 }
  let began = 0
  const pause = async () => {
    spent.longestMs = Math.max(spent.longestMs, performance.now() - began)
    await new Promise((r) => setTimeout(r, PAUSE))
    began = performance.now()
  }

  /** Whether a car may have come in by the hole: it stands under a roof. */
  function roofed(car) {
    const [x, , z] = car.at.map(Math.floor), top = Math.ceil(car.top)
    for (let k = 1; k < ROOF; k++) if (core().world_kind(x, top + k, z)) return true
    return false
  }

  /** The rows that would put one sector's box back, less what of them lies in what someone built; or why it stays, as text. */
  function read(b, built) {
    const c = core(), t0 = performance.now(), n = c.world_mend_rows(...b)
    spent.readMs += performance.now() - t0; spent.read++
    if (!n) return null
    const all = new Int32Array(c.memory.buffer, c.world_mend_words(), n), theirs = built.filter((m) => meets(wider(m, 1), b)), rows = [], box = none()
    for (let k = 0; k < n; k += 5) {
      const y = all[k + 2], z = all[k + 3]
      let left = [[all[k], y, z, all[k + 1], y + 1, z + 1]]
      for (const m of theirs) left = left.flatMap((r) => without(r, m))
      for (const r of left) {
        // The hole goes up to what someone built, or on into it: closed, it might wall up a way in, or stand theirs in a wall.
        if (theirs.some((m) => meets(wider(m, 1), r))) return 'it reaches what someone built'
        rows.push([r[0], r[3], y, z, all[k + 4]])
        grow(box, r)
      }
    }
    return rows.length ? { box, rows } : null
  }

  /** What stands in the way of the rows, as text, or nothing. */
  function inTheWay(place, parts) {
    const cars = lives().filter((l) => near(place, l.at, l.reach + ROOM))
    for (const { box, rows } of parts) {
      for (const l of cars) {
        const far = l.reach + ROOM, low = 2 * l.at[1] - l.top - ROOM, high = l.top + ROOM
        if (!near(box, l.at, far) || box[1] > high || box[4] < low) continue
        if (rows.some(([x0, x1, y, z]) => x0 < l.at[0] + far && x1 > l.at[0] - far && Math.abs(z - l.at[2]) < far && y > low && y < high)) return 'a car is in it'
      }
      if (core().world_bodies_in(...wider(box, 1))) return 'something is in it'
    }
    return ''
  }

  /** Puts back some rows, each [x0, x1, y, z, kind]: an ask of the world's own, told to every page and kept as any edit is. */
  function lay(rows) {
    const box = none()
    for (const [x0, x1, y, z] of rows) { grow(box, [x0, y, z, x1, y + 1, z + 1]); spent.cells += x1 - x0 }
    // (Bottom up: the core looks for a sector's rows in an edit by their heights, scratch.rs `runs`.)
    const words = [1, rows.length, ...rows.sort((a, b) => a[2] - b[2]).flat()]
    post({ echo: { by: 'the world', edit: words, box, heal: 'ground' } })
    edit(words)
    // A page counts an answer for each edit it is told of, as for one the world lays itself.
    told(core().bodies_flush(), true)
  }

  /**
   * Puts the cells of these boxes (each within one 64³ sector) back as the ground was made, all or none. `built`: the
   * boxes of what people have built near there, which stay. `may()` is asked at every step up to the first cell:
   * text says why it may not go on, and nothing has changed. `gone()`: the world is no longer to be changed at all.
   * `hurry()`: the rest is wanted at once. Answers '' when the place is as it was made, or why it was left.
   */
  async function putBack(boxes, { built = [], may = () => '', gone = () => false, hurry = () => false } = {}) {
    const place = boxes.reduce(grow, none()), parts = [], pins = []
    const ground = async (b) => {
      if (held(b)) return true
      free(pins)
      const why = await hold(b, pins)
      began = performance.now()
      return !why && !gone() && held(b)
    }
    began = performance.now()
    try {
      for (const car of lives().filter((l) => near(place, l.at, l.reach + SHUT))) {
        const [x, y, z] = car.at.map(Math.floor)
        if (!await ground([x, y, z, x + 1, y + 1, z + 1])) return 'the ground there did not come'
        if (roofed(car)) return 'a car would be shut in'
      }
      for (const b of boxes) {
        if (!await ground(b)) return 'the ground there did not come'
        const part = read(b, built)
        if (typeof part === 'string') return part
        if (part) parts.push(part)
        if (performance.now() - began > SLICE) { await pause(); const why = may(); if (why) return why }
      }
      // (What the core has still to say of cells changed is said first: a piece may have been put down here just now.)
      told(core().bodies_flush(), false)
      const why = may() || inTheWay(place, parts)
      if (why || !parts.length) return why
      // What came down and lies there at rest goes with the hole.
      told(core().world_clear_ruins(...wider(place, LITTER)), false)
      for (let part = 0, row = 0; part < parts.length;) {
        const rows = []
        while (rows.length < ROWS && part < parts.length) {
          const of = parts[part].rows, end = Math.min(of.length, row + ROWS - rows.length)
          for (; row < end; row++) rows.push(of[row])
          if (row === of.length) { part++; row = 0 }
        }
        lay(rows)
        if (part < parts.length && !hurry()) { await pause(); if (gone()) return 'the world was changed over' }
      }
      return ''
    } finally { free(pins); spent.longestMs = Math.max(spent.longestMs, performance.now() - began) }
  }
  return { putBack, spent }
}

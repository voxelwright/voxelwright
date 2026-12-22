// A landmark's faces for the far model, from its rule in the core (core/src/landmarks.rs `faces`): what the release's far
// tiles are packed from (heroes.mjs) and what a landmark that ships its own far tile is baked from (own.mjs).
import { place } from '../../page/bay.ts'
import { materials, palette } from '../../page/march.ts'
import { FAR_LAMP } from '../../page/far.ts'
import { landmarkPaint } from '../landmarks.mjs'

const colours = palette(), stuff = materials()
const LAMP = 15
const byte = (linear) => Math.max(0, Math.min(255, Math.round(255 * linear ** (1 / 2.2))))
/** A block of a landmark is at most this many metres a side (a face's place in a block is 11 bits of cells). */
const BLOCK = 409.6

/** What every face of a landmark says it is of, past every building's number: for measuring and for its windows. */
export const landmarkId = (sort) => 900100 + sort

const rgb = (kind) => {
  const c = landmarkPaint(kind)
  const from = c ? colours.subarray(c * 4, c * 4 + 3) : stuff.subarray((kind & 15) * 8, (kind & 15) * 8 + 3)
  return [byte(from[0]), byte(from[1]), byte(from[2])]
}

/** Where a listed landmark stands in the world (10 cm cells) and which way it is turned. */
export function stand(hero) {
  const at = place(hero.at[0], hero.at[1]), toward = place(hero.toward[0], hero.toward[1])
  const turn = Math.atan2(toward.z - at.z, toward.x - at.x)
  return { at, turn, cos: Math.cos(turn), sin: Math.sin(turn) }
}

/**
 * The blocks of a landmark's faces in cells of `step` (10 cm), five words a face (page/far.ts), or null where the core has
 * no rule for it. `under: false` leaves out what looks down: the far model draws every level face from above. `side` is
 * how long a block may be, whole cells of `step`.
 */
export function landmarkBlocks(core, hero, { step = hero.step ?? 8, under = true, side = BLOCK } = {}) {
  const s = step / 10
  const box = [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(hero.sort, i))
  if (box.some(Number.isNaN)) return null
  const { at, cos, sin } = stand(hero), id = landmarkId(hero.sort), blocks = []
  const low = [0, 1, 2].map((a) => Math.floor(box[a] / s) * s)
  for (let w = low[2]; w < box[5]; w += side) for (let u = low[0]; u < box[3]; u += side) {
    const size = [Math.min(side, box[3] - u), box[4] - low[1], Math.min(side, box[5] - w)]
    const from = [u, low[1], w].map((v) => Math.round(v / s)), cells = size.map((v) => Math.min(1023, Math.ceil(v / s - 1e-6)))
    const words = core.hero_faces(hero.sort, step, ...from, ...cells)
    const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), words).slice()
    if (!two.length) continue
    // A landmark's face is a row of cells one cell high (pieces.ts); a wall's rows that stand one on another are
    // drawn as one face as tall as they are, so that a tower is as big to the far model as it looks (its sizes of
    // detail, pack.mjs `sizeOf`), and the far model's is five words (matte.py `pack`).
    const rows = new Map(), flat = []
    for (let i = 0; i < two.length; i += 2) {
      const a = two[i], b = two[i + 1]
      const f = { x: a & 1023, y: (a >> 10) & 1023, z: (a >> 20) & 1023, long: b & 255, axis: (b >> 8) & 3, side: (b >> 10) & 1, kind: b >>> 16, top: 0 }
      f.top = f.y
      if (f.axis === 1) { if (under || f.side) flat.push(f); continue }
      const key = `${f.axis} ${f.side} ${f.x} ${f.z} ${f.long} ${f.kind}`
      if (!rows.has(key)) rows.set(key, [])
      rows.get(key).push(f)
    }
    const merged = [...flat]
    for (const list of rows.values()) {
      list.sort((p, q) => p.y - q.y)
      let run = list[0]
      for (const f of list.slice(1)) { if (f.y === run.top + 1) run.top = f.y; else { merged.push(run); run = f } }
      merged.push(run)
    }
    const five = new Uint32Array(merged.length * 5)
    let top = 0
    for (const [n, f] of merged.entries()) {
      const { x, y, z, long, axis, side, kind } = f
      const [r, g, bl] = rgb(kind), mirror = stuff[(kind & 15) * 8 + 5] > 0, lamp = (kind & 15) === LAMP
      // Its windows by the far model's rule where it is glass a building would have (no style: a landmark draws its own).
      const o = n * 5
      let lu = 1, lw = 1, y0, y1, shade = 0
      if (axis === 1) { lu = long; y0 = y1 = (y + side) * step; if (!side) shade = 65535 }
      else if (axis === 2) { lu = long; y0 = y * step; y1 = (f.top + 1) * step }
      else { lw = long; y0 = y * step; y1 = (f.top + 1) * step }
      const way = axis === 1 ? 0 : axis === 2 ? 2 : 1
      five[o] = (x | (z << 11) | (lu << 22)) >>> 0
      five[o + 1] = (y0 | (y1 << 16)) >>> 0
      five[o + 2] = (lw | (way << 10) | (side << 12) | (shade << 13)) >>> 0
      five[o + 3] = ((r << 16) | (g << 8) | bl | ((lamp ? FAR_LAMP : mirror ? 15 : 0) << 24)) >>> 0
      five[o + 4] = id
      top = Math.max(top, y1)
    }
    blocks.push({ words: five, faces: merged.length, cell: step,
      pos: [at.x + (u * cos - w * sin) * 10, (hero.foot + low[1]) * 10, at.z + (u * sin + w * cos) * 10],
      size: [cells[0], top + 1, cells[2]], c0: [cos, 0, sin], c2: [-sin, 0, cos] })
  }
  return blocks
}

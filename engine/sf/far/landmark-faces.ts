// A landmark's faces for the far model, from its rule in the core (core/src/landmarks.rs `faces`): what the release's far
// tiles are packed from (heroes.ts) and what a landmark that ships its own far tile is baked from (own.ts).
import { place } from '../../page/bay.ts'
import { materials, palette } from '../../page/march.ts'
import { FAR_LAMP } from '../../page/far.ts'
import type { OfflineCore } from '../houses.ts'
import type { CityLandmark } from '../landmark-tiles.ts'
import { landmarkPaint } from '../landmarks.mjs'
import type { Vec3 } from '../shapes.ts'

/** What of a core gives a landmark's faces, and the box they lie in. */
export type FacesCore = Pick<OfflineCore, 'memory' | 'hero_reach' | 'hero_faces' | 'hero_faces_at'>
/** A block of a landmark's faces: `words` has five a face (page/far.ts), and `cell` is in 10 cm. Its corner `pos` is in the world's cells, its `size` in its own. */
export interface LandmarkBlock {
  words: Uint32Array<ArrayBuffer>
  faces: number
  cell: number
  pos: Vec3
  size: Vec3
  /** The ways its x and z run in the world. */
  c0: Vec3
  c2: Vec3
}
/** A row of `long` cells one cell high, as the core gives it. `top` is its highest cell, once rows that stand on it are one with it. `side` is 1 where it looks along its axis (0 x, 1 up, 2 z), 0 against it. */
interface FaceRow { x: number; y: number; z: number; long: number; axis: number; side: number; kind: number; top: number }
/** The low and high end of a level's walls along x, then along z. */
type LevelBounds = [x0: number, x1: number, z0: number, z1: number]

const colours = palette(), stuff = materials()
const LAMP = 15
const byte = (linear: number) => Math.max(0, Math.min(255, Math.round(255 * linear ** (1 / 2.2))))
/** A block of a landmark is at most this many metres a side (a face's place in a block is 11 bits of cells). */
const BLOCK = 409.6

/** What every face of a landmark says it is of, past every building's number: for measuring and for its windows. */
export const landmarkId = (sort: number) => 900100 + sort

const rgb = (kind: number) => {
  const c = landmarkPaint(kind)
  const from = c ? colours.subarray(c * 4, c * 4 + 3) : stuff.subarray((kind & 15) * 8, (kind & 15) * 8 + 3)
  return [byte(from[0]), byte(from[1]), byte(from[2])]
}

/** Where a listed landmark stands in the world (10 cm cells) and which way it is turned. */
export function stand(hero: Pick<CityLandmark, 'at' | 'toward'>) {
  const at = place(hero.at[0], hero.at[1]), toward = place(hero.toward[0], hero.toward[1])
  const turn = Math.atan2(toward.z - at.z, toward.x - at.x)
  return { at, turn, cos: Math.cos(turn), sin: Math.sin(turn) }
}

/**
 * The blocks of a landmark's faces in cells of `step` (10 cm), five words a face (page/far.ts), or null where the core has
 * no rule for it. `under: false` leaves out what looks down: the far model draws every level face from above. `side` is
 * how long a block may be, whole cells of `step`.
 */
export function landmarkBlocks(
  core: FacesCore,
  hero: Pick<CityLandmark, 'sort' | 'at' | 'toward' | 'foot' | 'step'>,
  { step = hero.step ?? 8, under = true, side = BLOCK, smoothNormals = false }: { step?: number; under?: boolean; side?: number; smoothNormals?: boolean } = {},
): LandmarkBlock[] | null {
  const s = step / 10
  const box = [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(hero.sort, i))
  if (box.some(Number.isNaN)) return null
  const { at, cos, sin } = stand(hero), id = landmarkId(hero.sort), blocks: LandmarkBlock[] = []
  const low = [0, 1, 2].map((a) => Math.floor(box[a] / s) * s)
  for (let w = low[2]; w < box[5]; w += side) for (let u = low[0]; u < box[3]; u += side) {
    const size = [Math.min(side, box[3] - u), box[4] - low[1], Math.min(side, box[5] - w)]
    const from = [u, low[1], w].map((v) => Math.round(v / s)) as Vec3, cells = size.map((v) => Math.min(1023, Math.ceil(v / s - 1e-6))) as Vec3
    const words = core.hero_faces(hero.sort, step, ...from, ...cells)
    const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), words).slice()
    if (!two.length) continue
    // A landmark's face is a row of cells one cell high (pieces.ts); a wall's rows that stand one on another are
    // drawn as one face as tall as they are, so that a tower is as big to the far model as it looks (its sizes of
    // detail, pack.ts `sizeOf`), and the far model's is five words (matte.py `pack`).
    // (`rawVert`, `rowBounds` and `rowCells` are there together, and `smoothCode` is called only then.)
    const rows = new Map<string, FaceRow[]>(), flat: FaceRow[] = [], rawVert: FaceRow[] | null = smoothNormals ? [] : null, rowBounds = smoothNormals ? new Map<number, LevelBounds>() : null
    for (let i = 0; i < two.length; i += 2) {
      const a = two[i], b = two[i + 1]
      const f = { x: a & 1023, y: (a >> 10) & 1023, z: (a >> 20) & 1023, long: b & 255, axis: (b >> 8) & 3, side: (b >> 10) & 1, kind: b >>> 16, top: 0 }
      f.top = f.y
      if (f.axis === 1) { if (under || f.side) flat.push(f); continue }
      if (rawVert) {
        rawVert.push(f)
        let rb = rowBounds!.get(f.y)
        if (!rb) { rb = [Infinity, -Infinity, Infinity, -Infinity]; rowBounds!.set(f.y, rb) }
        const u0 = f.axis === 0 ? f.x + f.side : f.x, u1 = f.axis === 0 ? f.x + f.side : f.x + f.long
        const w0 = f.axis === 2 ? f.z + f.side : f.z, w1 = f.axis === 2 ? f.z + f.side : f.z + f.long
        if (u0 < rb[0]) rb[0] = u0; if (u1 > rb[1]) rb[1] = u1
        if (w0 < rb[2]) rb[2] = w0; if (w1 > rb[3]) rb[3] = w1
      }
      const key = `${f.axis} ${f.side} ${f.x} ${f.z} ${f.long} ${f.kind}`
      if (!rows.has(key)) rows.set(key, [])
      rows.get(key)!.push(f)
    }
    /** By level, four numbers for each cell of a wall that looks out: its middle along x and z, and the way it looks. */
    const rowCells = smoothNormals ? new Map<number, number[]>() : null
    if (rowCells) {
      for (const f of rawVert!) {
        const rb = rowBounds!.get(f.y)!
        const ou = (rb[0] + rb[1]) * 0.5, ow = (rb[2] + rb[3]) * 0.5
        const nu = f.axis === 0 ? (f.side ? 1 : -1) : 0
        const nw = f.axis === 2 ? (f.side ? 1 : -1) : 0
        const mu = f.axis === 0 ? f.x + f.side : f.x + f.long * 0.5
        const mw = f.axis === 2 ? f.z + f.side : f.z + f.long * 0.5
        // Keep only outward exterior perimeter faces so hollow interior cavities never contaminate outer normals.
        if ((mu - ou) * nu + (mw - ow) * nw <= 0) continue
        let list = rowCells.get(f.y)
        if (!list) { list = []; rowCells.set(f.y, list) }
        for (let k = 0; k < f.long; k++) {
          const cu = f.axis === 0 ? f.x + f.side : f.x + k + 0.5
          const cw = f.axis === 2 ? f.z + f.side : f.z + k + 0.5
          list.push(cu, cw, nu, nw)
        }
      }
    }
    const merged = [...flat]
    for (const list of rows.values()) {
      list.sort((p, q) => p.y - q.y)
      let run = list[0]
      for (const f of list.slice(1)) { if (f.y === run.top + 1) run.top = f.y; else { merged.push(run); run = f } }
      merged.push(run)
    }
    // For coated landmarks (#2580), bake a single axis-independent smooth horizontal normal field from outward
    // exterior boundary cells into `w2` bits 13..22 (10-bit azimuth `1..=1023`, unused `shade` on `sun: null` faces)
    // so adjacent rounded-corner stair steps reflect one continuous sky instead of 90-degree alternating normals.
    const smoothCode = (f: FaceRow) => {
      const fnu = f.axis === 0 ? (f.side ? 1 : -1) : 0
      const fnw = f.axis === 2 ? (f.side ? 1 : -1) : 0
      const mu = f.axis === 0 ? f.x + f.side : f.x + f.long * 0.5
      const mw = f.axis === 2 ? f.z + f.side : f.z + f.long * 0.5
      const my = Math.round((f.y + f.top) * 0.5)
      const rb = rowBounds!.get(my) ?? rowBounds!.get(f.y)
      let su = fnu, sw = fnw
      if (rb && (mu - (rb[0] + rb[1]) * 0.5) * fnu + (mw - (rb[2] + rb[3]) * 0.5) * fnw > 0) {
        su = 0; sw = 0
        const R2 = 36, inv2s2 = 1 / (2 * 3.0 * 3.0)
        for (let dy = -2; dy <= 2; dy++) {
          const list = rowCells!.get(my + dy)
          if (!list) continue
          const wy = 1 / (1 + Math.abs(dy))
          for (let j = 0; j < list.length; j += 4) {
            const du = list[j] - mu, dw = list[j + 1] - mw, d2 = du * du + dw * dw
            if (d2 > R2) continue
            const wt = wy * Math.exp(-d2 * inv2s2)
            su += list[j + 2] * wt
            sw += list[j + 3] * wt
          }
        }
        if (su * su + sw * sw < 1e-6) { su = fnu; sw = fnw }
      }
      const ang = Math.atan2(sw, su)
      return 1 + (((Math.round((ang / (2 * Math.PI)) * 1023) % 1023) + 1023) % 1023)
    }
    const five = new Uint32Array(merged.length * 5)
    let top = 0
    for (const [n, f] of merged.entries()) {
      const { x, y, z, long, axis, side, kind } = f
      const [r, g, bl] = rgb(kind), mirror = stuff[(kind & 15) * 8 + 5] > 0, lamp = (kind & 15) === LAMP
      // Its windows by the far model's rule where it is glass a building would have (no style: a landmark draws its own).
      const o = n * 5
      let lu = 1, lw = 1, y0: number, y1: number, shade = 0
      if (axis === 1) { lu = long; y0 = y1 = (y + side) * step; if (!side) shade = 65535 }
      else if (axis === 2) { lu = long; y0 = y * step; y1 = (f.top + 1) * step; if (smoothNormals) shade = smoothCode(f) }
      else { lw = long; y0 = y * step; y1 = (f.top + 1) * step; if (smoothNormals) shade = smoothCode(f) }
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

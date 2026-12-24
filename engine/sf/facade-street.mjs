// A street of building fronts made by the core alone (#2580), with no page and no city: for the picture that
// facade-bench.mjs draws and for the check that every architectural form passes (test/facade-forms.mjs).
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { SCHEMES, FORMS, encodeArchitecture } from './architecture.mjs'
import { encodePlaceRules, SF_PLACE_RULES, rulesFile } from './place-rules.mjs'

const PLASTER = 9
const ROAD = 0, PAVEMENT = 1
/** The street's own measures, in cells: the ground, a storey, how deep a lot is, and where the fronts stand (they look south). */
export const GROUND = 10, STOREY = 36, DEPTH = 160, FRONT = 1200
/** A house with a garage, a corner shop with flats, a narrow, a wide and a tall one. */
export const LOTS = '76x3g 76x3s 52x2 150x3s 76x4e'

export function openCore(path) {
  const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)), {})
  core.bay_begin()
  core.bay_style(1)
  core.fine_cells(1)
  return core
}

export const give = (core, bytes, take, name) => {
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
  if (take() < 0) throw new Error(`the core refused ${name}`)
}

/** `width x storeys`, then s for shops, g for a garage, e for a fire escape, c where nobody lives. */
export const readLots = (text) => text.split(/[ ,]+/).map((t) => {
  const m = /^(\d+)x(\d+)([a-z]*)$/.exec(t)
  if (!m) throw new Error(`${t} is not width x storeys`)
  const has = (c) => m[3].includes(c)
  return { wide: Number(m[1]), storeys: Number(m[2]), shop: has('s'), garage: has('g'), escape: has('e'), home: !has('c') }
})

/**
 * Loads a flat street of lots side by side. `forms` and `schemes` go round the lots; with `plain` the fronts are what
 * they were without any architecture. `slope` is how far the street climbs for each cell along it. Returns each lot with
 * its bounds and the lowest ground along it.
 */
export function madeUpStreet(core, { forms, schemes, lots = LOTS, plain = false, programme, slope = 0 }) {
  const kinds = forms.map((f) => {
    if (!FORMS.includes(f)) throw new Error(`no form ${f}: one of ${FORMS.join(', ')}`)
    const own = [...SCHEMES.keys()].filter((i) => SCHEMES[i].for?.includes(f))
    return { form: FORMS.indexOf(f), schemes: schemes ?? (own.length ? own : [...SCHEMES.keys()]) }
  })
  const gw = 257, tw = 513
  const climb = (x) => GROUND + Math.round(Math.max(0, x) * slope)
  const ground = Int16Array.from({ length: gw * gw }, (_, i) => climb(i % gw * 10)), top = new Int16Array(tw * tw).fill(-32768)
  const cls = new Uint8Array(tw * tw), tint = new Uint8Array(tw * tw).fill(5)
  for (let j = 0; j < tw; j++) for (let i = 0; i < tw; i++) cls[j * tw + i] = j * 5 > FRONT + 40 && j * 5 < FRONT + 160 ? ROAD : PAVEMENT
  const rows = [], verts = [], records = [], made = readLots(lots)
  let x = Math.round(1280 - made.reduce((n, l) => n + l.wide + 1, 0) / 2)
  made.forEach((l, i) => {
    // Surveyed roof lines rarely fall on a whole number of storeys.
    const base = climb(x), eave = base + l.storeys * STOREY + [6, 13, -7, 2, 17][i % 5], z = FRONT - DEPTH, kind = kinds[i % kinds.length]
    const flags = (l.home ? 1 : 0) | 2 | (l.garage ? 4 : 0) | (l.home && !l.shop ? 8 : 0) | (l.shop ? 16 : 0) | (l.escape ? 32 : 0)
    const looks = (street) => (street ? 3 | flags << 24 : 0) | 128 | (eave & 65535) << 8
    const ring = [[x, z, 0], [x + l.wide, z, 0], [x + l.wide, FRONT, 1], [x, FRONT, 0]]
    // Without a scheme: one of the old pastels.
    const wall = 16 + [3, 14, 2, 9, 1][i % 5] * 10 + 1
    rows.push([verts.length, 4, PLASTER | wall << 8, PLASTER | 1 << 8, STOREY | 26 << 8 | (l.home ? 1 << 16 : 0) | (l.shop ? 1 : l.garage ? 2 : 0) << 20 | (i * 37 % 256) << 24, base])
    ring.forEach(([vx, vz, s], n) => verts.push([vx, vz, looks(s) | (n === 3 ? 4 : 0)]))
    for (let j = Math.ceil(z / 5); j * 5 < FRONT; j++) for (let k = Math.ceil(x / 5); k * 5 < x + l.wide; k++) top[j * tw + k] = eave
    records.push({ low: [x, z], high: [x + l.wide, FRONT], form: kind.form, scheme: kind.schemes[i % kind.schemes.length], programme: programme ?? (l.shop ? 1 : 0), variant: i * 5 % 16, age: i % 3 })
    Object.assign(l, { x0: x, x1: x + l.wide, eave, base })
    x += l.wide + 1
  })
  const head = Int32Array.from([0x31594142, 0, 0, 0, 10, gw, 0, 0, 5, tw, 0, 0, rows.length, verts.length, 0, 0])
  const tile = Buffer.concat([head, ground, top, cls, tint, Int32Array.from(rows.flat()), Int32Array.from(verts.flat())].map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)))
  give(core, Buffer.concat([encodePlaceRules(SF_PLACE_RULES), plain ? Buffer.alloc(0) : encodeArchitecture(records)]), core.world_rules_load, 'the rules')
  give(core, tile, core.bay_load, 'the tile')
  return made
}

/** Loads the tiles of a built city round one place in metres, with the rules it ships and an architecture pack after them. */
export function realStreet(core, { dist, at, pack }) {
  const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const manifest = join(dist, 'sf', pointer.manifest)
  const tiles = JSON.parse(readFileSync(manifest, 'utf8')).levels.find((l) => l.level === 0).tiles
  const [x, z] = at.map((v) => Math.round(v * 10))
  for (const [name, take] of [['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]]) {
    if (existsSync(join(dist, 'bay', name))) give(core, readFileSync(join(dist, 'bay', name)), take, name)
  }
  const rules = join(dist, 'bay', rulesFile(pointer))
  give(core, Buffer.concat([readFileSync(existsSync(rules) ? rules : join(dist, 'bay/rules.bin')), pack ?? Buffer.alloc(0)]), core.world_rules_load, 'the rules')
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const t = tiles[`${Math.floor(x / 2500) + i}_${Math.floor(z / 2500) + j}`]
    if (t) give(core, readFileSync(join(manifest, '..', t.path)), core.bay_load, t.path)
  }
  return { x, z, feet: core.feet_at(x, z) }
}

// ── The world as the game draws it: sectors of 64 cells made by the core, their trees written out, with the finer cells ──
const SIDE = 64, UNIFORM = 0x80000000, FINE = 64
const EMPTY = { cells: null }
const ones = (v) => { v -= v >>> 1 & 0x55555555; v = (v & 0x33333333) + (v >>> 2 & 0x33333333); return Math.imul(v + (v >>> 4) & 0x0f0f0f0f, 0x01010101) >>> 24 }

export function world(core) {
  const sectors = new Map(), spans = new Map()
  let made = 0
  const at = (sx, sy, sz) => {
    const key = (sx + 32768) * 4294967296 + (sz + 32768) * 65536 + sy + 32768
    let s = sectors.get(key)
    if (s) return s
    let span = spans.get(sx * 65536 + sz)
    if (!span) spans.set(sx * 65536 + sz, span = [...new Int32Array(core.memory.buffer, core.sector_span(sx, sz, 0), 2)])
    s = sy < span[0] || sy > span[1] ? EMPTY : make(sx, sy, sz)
    sectors.set(key, s)
    return s
  }
  const make = (sx, sy, sz) => {
    const words = core.make_sector(sx, sy, sz, 0)
    if (!words) return EMPTY
    made++
    return decode(new Uint32Array(core.memory.buffer, core.tree_words(), words).slice())
  }
  const kindAt = (x, y, z) => {
    const s = at(x >> 6, y >> 6, z >> 6)
    return s.cells ? s.cells[(x & 63) + SIDE * ((z & 63) + SIDE * (y & 63))] : 0
  }
  return { at, kindAt, made: () => made }
}

/** A sector's cells, those with finer cells, and which leaves (4 cells a side) and mids (16) hold anything (tree.rs). */
function decode(tree) {
  const cells = new Uint16Array(SIDE ** 3), fine = new Map(), leaves = new Uint8Array(4096), mids = new Uint8Array(64)
  if (tree.length === 1) return { cells: cells.fill(tree[0]), fine, leaves: leaves.fill(1), mids: mids.fill(1) }
  const fill = (x, y, z, n, kind) => {
    for (let j = y; j < y + n; j++) for (let k = z; k < z + n; k++) cells.fill(kind, x + SIDE * (k + SIDE * j), x + n + SIDE * (k + SIDE * j))
    for (let j = y; j < y + n; j += 4) for (let k = z; k < z + n; k += 4) for (let i = x; i < x + n; i += 4) {
      leaves[(i >> 2) + 16 * ((k >> 2) + 16 * (j >> 2))] = 1
      mids[(i >> 4) + 4 * ((k >> 4) + 4 * (j >> 4))] = 1
    }
  }
  const walk = (node, size, x, y, z) => {
    const info = tree[node + 3]
    if (info & UNIFORM) return fill(x, y, z, size, info & 65535)
    const n = ones(tree[node]) + ones(tree[node + 1]), step = size / 4, at = tree[node + 2] & 0xfffff
    for (let c = 0, i = 0; c < 64; c++) {
      if (!(tree[node + (c >> 5)] >>> (c & 31) & 1)) continue
      const cx = x + (c & 3) * step, cz = z + (c >> 2 & 3) * step, cy = y + (c >> 4) * step
      if (step > 1) walk(at + 4 * i, step, cx, cy, cz)
      else {
        const kind = tree[at + (i >> 1)] >>> 16 * (i & 1) & 65535, word = kind & FINE ? tree[at + (n + 1 >> 1) + i] : 0
        fill(cx, cy, cz, 1, kind & ~FINE)
        if (word) fine.set(cx + SIDE * (cz + SIDE * cy), block(tree, word))
      }
      i++
    }
  }
  walk(0, SIDE, 0, 0, 0)
  return { cells, fine, leaves, mids }
}

/** A cell's finer cells: how many a side, and their kinds. */
function block(tree, word) {
  const at = word & 0x7fffffff, side = word >>> 31 ? 8 : 4, n = side ** 3, words = n / 32, cells = new Uint16Array(n), one = tree[at + words]
  for (let c = 0, i = 0; c < n; c++) if (tree[at + (c >> 5)] >>> (c & 31) & 1) { cells[c] = one & UNIFORM ? one & 65535 : tree[at + words + 1 + (i >> 1)] >>> 16 * (i & 1) & 65535; i++ }
  return { side, cells }
}

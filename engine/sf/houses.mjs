// Buildings that are made whole, inside and out, from a style's rules (#2580): the section `HSE1` behind the place rules.
// core/src/houses reads it, and says what a record holds.
//
//   node engine/sf/houses.mjs measure <built city> <records>   reads the pavement round each lot and writes it to the records
//   node engine/sf/houses.mjs write <file> <records>           writes the section, for core/examples/house.rs
//   node engine/sf/build.mjs --houses <records>                builds a city with them
//
// A file of records is a JSON list, one for each building: the survey's outline it stands in for (`replaces`: low x, z, high
// x, z), the lot's front corner and the other end of its front, in cells, how deep the lot is, and what is built on it. `a`
// runs from `corner` to `toward`, and the lot lies on its right hand. test/house-lamps.mjs has one written out. The lots are
// the city's own (DataSF, "Parcels - Active and Retired", public domain).
//
// There is no such list in the repository, and no release has a building of this kind: which real building gets which rules is
// to come from photographs and the city's records of that very building.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { rulesFile } from './place-rules.mjs'

export const STYLES = ['Edwardian']
export const TRADES = ['grocery', 'garages']
export const SIDES = ['front', 'left', 'right', 'back']
const KNOTS = 9
const HOUSE_BYTES = 40 + 2 * 4 * KNOTS

/** An outline's bounds as `houses::record::key` has them. */
function key([x0, z0, x1, z1]) {
  const corner = (v) => BigInt(v + (1 << 20)), size = (a, b) => BigInt(Math.min(2047, b - a))
  return corner(x0) << 43n | corner(z0) << 22n | size(x0, x1) << 11n | size(z0, z1)
}

const frame = (r) => {
  const along = [r.toward[0] - r.corner[0], r.toward[1] - r.corner[1]], width = Math.hypot(...along)
  return { width, c: along[0] / width, s: along[1] / width }
}

export function encodeHouses(records) {
  const out = Buffer.alloc(8 + records.length * HOUSE_BYTES)
  out.write('HSE1', 'latin1')
  out.writeUInt32LE(records.length, 4)
  records.forEach((r, i) => {
    const at = 8 + i * HOUSE_BYTES, { width, c, s } = frame(r)
    const [style, trade] = [STYLES.indexOf(r.style), TRADES.indexOf(r.trade)]
    if (style < 0 || trade < 0 || !r.ground) throw new Error(`${r.id}: no such style or trade, or its ground was not measured`)
    out.writeBigUInt64LE(key(r.replaces), at)
    r.corner.forEach((v, j) => out.writeInt32LE(Math.round(v * 10), at + 8 + j * 4))
    out.writeInt32LE(Math.round(Math.atan2(s, c) * 1e6), at + 16)
    out.writeInt32LE(r.foot, at + 20)
    out.writeUInt16LE(Math.round(width * 10), at + 24)
    out.writeUInt16LE(Math.round(r.depth * 10), at + 26)
    out.writeUInt8(style, at + 28)
    out.writeUInt8(r.floors, at + 29)
    out.writeUInt8(r.streets.reduce((bits, side) => bits | 1 << SIDES.indexOf(side), 0), at + 30)
    out.writeUInt8(trade, at + 31)
    out.writeUInt8(r.scheme ?? 255, at + 32)
    out.writeUInt32LE(r.seed, at + 36)
    SIDES.forEach((side, j) => r.ground[side].forEach((v, k) => out.writeInt16LE(v, at + 40 + 2 * (j * KNOTS + k))))
  })
  return out
}

export const readHouses = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** The core by itself, with Style C and the finer cells on. */
export function openCore(path) {
  const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)), {})
  core.bay_begin()
  core.bay_style(1)
  core.fine_cells(1)
  return core
}

export function give(core, bytes, take, name) {
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
  if (take() < 0) throw new Error(`the core refused ${name}`)
}

/** Loads the tiles of a built city round a place, in cells, with the rules it ships. */
function loadCity(core, dist, [x, z]) {
  const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const manifest = join(dist, 'sf', pointer.manifest)
  const { tiles } = JSON.parse(readFileSync(manifest, 'utf8')).levels.find((l) => l.level === 0)
  for (const [name, take] of [['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]]) {
    if (existsSync(join(dist, 'bay', name))) give(core, readFileSync(join(dist, 'bay', name)), take, name)
  }
  const rules = join(dist, 'bay', rulesFile(pointer))
  give(core, readFileSync(existsSync(rules) ? rules : join(dist, 'bay/rules.bin')), core.world_rules_load, 'the rules')
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const t = tiles[`${Math.floor(x / 2500) + i}_${Math.floor(z / 2500) + j}`]
    if (t) give(core, readFileSync(join(manifest, '..', t.path)), core.bay_load, t.path)
  }
}

/** The pavement along each side of a lot, cm over the lowest of it: read past what the survey has standing on the line. */
export function measure(record, feet) {
  const { width, c, s } = frame(record), long = [width, record.depth, record.depth, width]
  const at = (a, o) => [record.corner[0] + a * c - o * s, record.corner[1] + a * s + o * c]
  const out = 26
  const place = [(t) => at(t, -out), (t) => at(-out, t), (t) => at(width + out, t), (t) => at(t, record.depth + out)]
  const heights = SIDES.map((side, i) => record.streets.includes(side) && Array.from({ length: KNOTS }, (_, k) => {
    // The middle of a few, for a single step of the survey is not the street's own.
    const near = [-8, -4, 0, 4, 8].map((d) => place[i](Math.min(long[i], Math.max(0, long[i] * k / (KNOTS - 1) + d)))).map(([x, z]) => feet(Math.round(x), Math.round(z))).sort((a, b) => a - b)
    return near[2]
  }))
  // Beside a neighbour there is no pavement to read: the ground there is taken to climb as it does along the other side.
  const [front, left] = [heights[0], heights[1] || Array(KNOTS).fill(heights[0][0])]
  heights[1] = left
  heights[2] ||= left.map((v) => v - left[0] + front[KNOTS - 1])
  heights[3] ||= front.map((v) => v - front[0] + left[KNOTS - 1])
  const foot = Math.min(...heights.flat()) - 4
  return { foot, ground: Object.fromEntries(SIDES.map((side, i) => [side, heights[i].map((v) => (v - foot) * 10)])) }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [what, where, file] = process.argv.slice(2)
  if (!where || !file || !['measure', 'write'].includes(what)) throw new Error('measure <built city> <records> | write <file> <records>')
  const records = readHouses(file)
  if (what === 'write') writeFileSync(where, encodeHouses(records))
  else {
    for (const r of records) {
      const core = openCore(new URL('../page/core.wasm', import.meta.url).pathname)
      loadCity(core, where, r.corner)
      Object.assign(r, measure(r, core.feet_at))
      console.log(r.id, JSON.stringify(r.ground), r.foot)
    }
    writeFileSync(file, JSON.stringify(records, null, 1).replace(/\[\s+([-\d.,\s]+?)\s+\]/g, (_, v) => `[${v.split(/,\s*/).join(', ')}]`) + '\n')
  }
}

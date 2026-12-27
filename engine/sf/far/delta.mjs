// The far tiles that go with a building selection (#2580): the skyline of the same measured towers the cells are built
// from. `towers.py` bakes them, and `sf/build.mjs --buildings` merges them into its private release through here.
//
// A delta says nothing about shapes. It names the release and the exact `TWR1` and `CRN1` sections it was baked from,
// every band it replaces with the digest of what stood there, and what became of each tower of those sections. A tower
// is its survey key in all of them, whichever section gives its roofs:
//
//   { version: 1, source: <release sha256>, towers: <TWR1 sha256>, crowns: <CRN1 sha256>,   each only where selected
//     numbers: { <key>: <the building number its faces carry> },
//     tiles: { <x_z>: { towers: [<key>], bands: [null | { was, path, bytes, sha256 }, ...] } },   null: the band stays
//     same: [<key>],             the lidar already has these heights
//     kept: { <key>: <why> } }   its old skyline stays
//
// Reading one proves all of that against the release and the sections, then decodes both sides of every band. Only faces
// of the lidar's buildings (layer `far`) that carry a named tower's number and stand at it may differ. The number is
// not taken on trust: in the release's own faces, and again in the new ones, it must be the one building that fills the
// box of the tower's survey key. Nor is a header: its bounds and LOD counts are worked out again from the faces, since a
// wrong one would hide a neighbour whose faces are all there. Any other section keeps every word.
//
//   node sf/far/delta.mjs survey <release folder> <packed folder> <numbers>   why each tower's faces cannot be changed
//   node sf/far/delta.mjs make <release folder> <selection> <before> <after> <draft> <out>   (both called by towers.py)
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeApart } from '../release-files.mjs'
import { BANDS, LODS, SIZE, measure, packFaces, readFaces } from './codec.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const sorted = (list) => [...list].sort()
const DIGEST = /^[0-9a-f]{64}$/
/** The layer of the lidar's buildings (bake.py), and all the layers a tile of the lidar's alone may hold. */
const BUILDINGS = 'far', SURVEY = new Set([BUILDINGS, 'far-crown0', 'ground', 'ground-inland'])
/** How far past its outline a tower's own columns can reach (bake.py `beside`, 3 m) and a wall past its column, cells. */
const BESIDE = 40
/** How far short of its outline a tower's columns can stop: a corner may hold no column's middle, cells. */
const SHORT = 20
/** What every face keeps of its building's number: a roof has no room for more (matte.py `faces`). */
export const NUMBER = 0x7ffff
/** The parts of a selection that give a tower its roofs, and the sections they are. A building is in one of them. */
export const ROOFS = [['towers', 'TWR1'], ['crowns', 'CRN1']]

/**
 * The survey keys of a section's rows. Only the core judges a row (`decode_towers`, `decode_crowns`). Its counts are read
 * here to get from one key to the next, and they have to end where the section does.
 */
export function keysOf(section, magic) {
  if (section.toString('latin1', 0, 4) !== magic) throw new Error(`expected a ${magic} section`)
  const keys = [], u8 = (o) => section.readUInt8(at + o), u16 = (o) => section.readUInt16LE(at + o)
  let at = 8
  try {
    for (let left = section.readUInt32LE(4); left; left--) {
      keys.push(section.readBigUInt64LE(at).toString(16).padStart(16, '0'))
      let more = magic === 'TWR1' ? u8(12) : u16(23)
      at += magic === 'TWR1' ? 13 + 4 * u16(10) : 25 + 4 * u16(10) + 6 * u8(20) + 3 * u16(21)
      // Each tier's corners, or each chain's points.
      for (; more; more--) at += 4 + 4 * (magic === 'TWR1' ? u8(1) : u16(2))
    }
  } catch { at = NaN }
  if (at !== section.length) throw new Error(`unsound ${magic} section`)
  return keys
}

/** Where a survey key says its building stands (core/src/houses/record.rs `key`), in cells. */
export function boxOf(id) {
  const key = BigInt(`0x${id}`), field = (shift, bits) => Number(key >> BigInt(shift) & (1n << BigInt(bits)) - 1n)
  const x = field(43, 21) - (1 << 20), z = field(22, 21) - (1 << 20)
  return [x, z, x + field(11, 11), z + field(0, 11)]
}

/** The tiles a tower's faces can lie in: its box and a cell round it. */
export function tilesOf(id) {
  const [x0, z0, x1, z1] = boxOf(id).map((v, i) => Math.floor((v + (i < 2 ? -10 : 10)) / SIZE)), out = []
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) out.push(`${x}_${z}`)
  return out
}

const nameOf = (s) => `${s.layer}@${s.pos}/${s.cell}`
const wordsOf = (tile, s) => tile.words.subarray(s.start * 5, (s.start + s.count) * 5)
/** A section wherever its faces lie in the file. */
const loose = (s) => ({ ...s, start: 0, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start })) })
const same = (a, s, b, t) => isDeepStrictEqual(loose(s), loose(t)) && Buffer.from(wordsOf(a, s).slice().buffer).equals(Buffer.from(wordsOf(b, t).slice().buffer))
const building = (tile) => new Map((tile?.head.sections ?? []).filter((s) => s.layer === BUILDINGS).map((s) => [nameOf(s), s]))

/** A band with some of its sections taken from another packing. With none, the same bytes. */
export function splice(tile, fresh = new Map()) {
  const sections = [], chunks = []
  let start = 0
  for (const s of tile.head.sections) {
    const [from, t] = fresh.get(nameOf(s)) ?? [tile, s]
    const at = start
    sections.push({ ...t, start: at, runs: t.runs.map((r) => ({ ...r, start: r.start - t.start + at })) })
    chunks.push(wordsOf(from, t))
    start += t.count
  }
  const flat = new Uint32Array(start * 5)
  let at = 0
  for (const c of chunks) { flat.set(c, at); at += c.length }
  const { delta, ...head } = tile.head
  return packFaces({ ...head, sections }, new Uint8Array(flat.buffer), !!delta)
}

/** Why a tile's bands are not the lidar's as packed again from its archives (beside landmarks' own faces), or null. */
export function notSurvey(release, packed) {
  for (const [band, bytes] of release.entries()) {
    const old = bytes && readFaces(bytes), made = packed[band] && readFaces(packed[band])
    const left = new Set(old?.head.sections ?? [])
    // A photograph's faces can share the tile: then none of it is touched.
    if ([...left].some((s) => s.layer !== 'hero' && !SURVEY.has(s.layer))) return 'photographed tile'
    for (const s of made?.head.sections ?? []) {
      const twin = [...left].find((t) => nameOf(t) === nameOf(s))
      if (!twin || !same(old, twin, made, s)) return 'release tile differs from its survey'
      left.delete(twin)
    }
    if ([...left].some((s) => s.layer !== 'hero')) return 'release tile differs from its survey'
    if (old && !splice(old).equals(Buffer.from(bytes))) return 'release tile has another layout'
  }
  return null
}

/** What a face covers on the ground, in cells. */
function ground(s, w, i) {
  const x = w[i] & 0x7ff, z = (w[i] >>> 11) & 0x7ff, axis = (w[i + 2] >>> 10) & 3
  const u = axis === 1 ? 1 : w[i] >>> 22, d = axis === 2 ? 1 : w[i + 2] & 0x3ff
  return [s.pos[0] + x * s.cell, s.pos[2] + z * s.cell, s.pos[0] + (x + u) * s.cell, s.pos[2] + (z + d) * s.cell]
}

/** What the roofs of each building number of a tile's bands cover: number to [x0, z0, x1, z1], in cells. */
export function roofsOf(bands) {
  const out = new Map()
  for (const bytes of bands) {
    if (!bytes) continue
    const tile = readFaces(bytes)
    for (const s of tile.head.sections) {
      if (s.layer !== BUILDINGS) continue
      const w = wordsOf(tile, s)
      for (let f = 0; f < w.length; f += 5) {
        const n = w[f + 4] & NUMBER
        if (n && !(w[f + 2] >>> 10 & 3)) widen(out, n, ground(s, w, f))
      }
    }
  }
  return out
}
function widen(boxes, n, at) {
  const box = boxes.get(n)
  if (box) for (let i = 0; i < 4; i++) box[i] = i < 2 ? Math.min(box[i], at[i]) : Math.max(box[i], at[i])
  else boxes.set(n, [...at])
}

/** The one building number whose roofs fill a tower's box in the release's own tiles (`roofsOf` of each), or null. */
export function numberAt(id, tiles) {
  const all = new Map(), box = boxOf(id)
  for (const roofs of tiles) for (const [n, at] of roofs) widen(all, n, at)
  const fits = [...all].filter(([, at]) => at.every((v, i) => { const out = i < 2 ? box[i] - v : v - box[i]; return out >= -SHORT && out <= BESIDE }))
  return fits.length === 1 ? fits[0][0] : null
}

/** Whether a section's header is what its faces make it, and each face is of its band's size. */
function honest(tile, s, band) {
  const made = measure(wordsOf(tile, s), s, s.start)
  if (!made || !isDeepStrictEqual(made, { runs: s.runs, lo: s.lo, hi: s.hi })) return false
  const down = (least) => made.runs.reduce((n, r) => n + (least ? r.lods[LODS.indexOf(least)] : r.count), 0)
  return down(BANDS[band]) === s.count && !(band && down(BANDS[band - 1]))
}

/**
 * The named towers whose faces differ between a tile's old and new bands. Throws where anything else does: another
 * section, the header, or a building face that is not one of theirs. `numbers` is each tower's own, by key.
 */
export function changedTowers(was, now, numbers) {
  const count = new Map()
  for (const [band, bytes] of now.entries()) {
    if (!bytes) continue
    if (!was[band]) throw new Error('a far band without a surveyed band to replace')
    const a = readFaces(was[band]), b = readFaces(bytes)
    if (!isDeepStrictEqual({ ...a.head, sections: a.head.sections.map(nameOf) }, { ...b.head, sections: b.head.sections.map(nameOf) })) throw new Error('far tile header changed')
    if (a.head.sections.some((s) => s.layer !== 'hero' && !SURVEY.has(s.layer))) throw new Error('photographed far tile')
    let end = 0
    for (const [i, t] of b.head.sections.entries()) {
      const s = a.head.sections[i]
      if (t.start !== end) throw new Error('far sections out of order')
      end += t.count
      if (s.layer !== BUILDINGS) {
        if (!same(a, s, b, t)) throw new Error(`far layer ${s.layer} changed`)
        continue
      }
      const { count: _, runs: _r, lo: _l, hi: _h, start: _s, ...frame } = s
      const { count: __, runs: __r, lo: __l, hi: __h, start: __s, ...framed } = t
      if (!isDeepStrictEqual(frame, framed) || !isDeepStrictEqual([s.c0, s.c2], [[1, 0, 0], [0, 0, 1]])) throw new Error('far section moved')
      if (!honest(b, t, band)) throw new Error('far section header does not fit its faces')
      for (const [tile, part, sign] of [[a, s, -1], [b, t, 1]]) {
        const w = wordsOf(tile, part)
        for (let f = 0; f < w.length; f += 5) {
          const key = `${nameOf(part)} ${w[f]} ${w[f + 1]} ${w[f + 2]} ${w[f + 3]} ${w[f + 4]}`, had = count.get(key)
          if (had) had.n += sign
          else count.set(key, { n: sign, at: ground(part, w, f), of: w[f + 4] & NUMBER })
        }
      }
    }
    if (end !== b.n) throw new Error('far faces outside their sections')
  }
  const boxes = Object.entries(numbers).map(([id, n]) => [id, boxOf(id), n]), seen = new Set()
  for (const { n, at, of } of count.values()) {
    if (!n) continue
    // A neighbour can stand well inside a turned tower's box, so the number decides and the box confines.
    const within = boxes.filter(([, box, number]) => of === number && at[0] >= box[0] - BESIDE && at[1] >= box[1] - BESIDE && at[2] <= box[2] + BESIDE && at[3] <= box[3] + BESIDE)
    if (!within.length) throw new Error('far faces changed outside the selected towers')
    for (const [id] of within) seen.add(id)
  }
  return sorted(seen)
}

const only = (numbers, ids) => Object.fromEntries(ids.map((id) => [id, numbers[id]]))

/** A release folder's far bands, each checked against its record, and its tiles' roofs, each read once. */
function released(folder, far) {
  const held = new Map()
  const band = (rec) => {
    const bytes = readFileSync(join(folder, rec.path))
    if (bytes.length !== rec.bytes || sha(bytes) !== rec.sha256) throw new Error(`changed source far tile ${rec.path}`)
    return bytes
  }
  const roofs = (key) => {
    if (!held.has(key)) held.set(key, roofsOf((far.tiles[key] ?? []).map((rec) => rec && band(rec))))
    return held.get(key)
  }
  return { band, roofs }
}

const inside = (file) => typeof file === 'string' && /^[\w-]+(\.[\w-]+)*(\/[\w-]+(\.[\w-]+)*)*$/.test(file)

/**
 * The selection's skyline, proven against the release folder it will replace bands of, or null where it names none.
 * `manifest` is that release's own, parsed. Only the baker and fast trials can leave a handover to review.
 */
export function readFarDelta(selection, folder, manifest, { requireMatch = false } = {}) {
  const plan = json(selection)
  if (plan.far === undefined) {
    if (requireMatch && ROOFS.some(([name]) => plan[name])) throw new Error('a release with measured roofs requires a matching skyline')
    return null
  }
  if (!plan.far?.file || typeof plan.far.file !== 'string') throw new Error('missing far file')
  const roofs = ROOFS.filter(([name]) => plan[name])
  if (!roofs.length) throw new Error('a far delta needs the towers it was baked from')
  const file = resolve(dirname(selection), plan.far.file), bytes = readFileSync(file)
  if (sha(bytes) !== plan.far.sha256) throw new Error('far delta changed since selection')
  const delta = JSON.parse(bytes)
  if (delta.version !== 1 || delta.source !== plan.source) throw new Error('far delta belongs to another survey')
  // One with crowns the selection lacks, or without those it has, would draw another city past the handover.
  for (const [name] of ROOFS) if (delta[name] !== plan[name]?.sha256) throw new Error(`far delta was baked from other ${name}`)
  const held = roofs.flatMap(([name, magic]) => {
    const section = readFileSync(resolve(dirname(selection), plan[name].file))
    if (sha(section) !== plan[name].sha256) throw new Error(`${name} changed since selection`)
    return keysOf(section, magic)
  })
  if (new Set(held).size !== held.length) throw new Error('a building is selected twice')
  // Every tower of the sections is accounted for once.
  const changed = new Set(Object.values(delta.tiles).flatMap((t) => t.towers))
  if (!isDeepStrictEqual(sorted([...changed, ...delta.same, ...Object.keys(delta.kept)]), sorted(held))) throw new Error('far delta does not account for every selected tower')
  const kept = Object.keys(delta.kept).length
  if (requireMatch && kept) throw new Error(`${kept} selected ${kept === 1 ? 'roof still uses' : 'roofs still use'} the survey skyline. Leave those buildings out and bake again.`)
  if (!changed.size) throw new Error('far delta changes nothing')
  const { far } = manifest, tiles = {}, files = [], fresh = new Map()
  const { numbers } = delta, source = released(folder, far)
  if (!isDeepStrictEqual(sorted(Object.keys(numbers ?? {})), sorted(changed))) throw new Error('far delta does not number its towers')
  for (const id of changed) {
    if (!Number.isInteger(numbers[id]) || numberAt(id, tilesOf(id).map(source.roofs)) !== numbers[id]) throw new Error(`building ${numbers[id]} is not the release's tower ${id}`)
  }
  for (const [key, { towers, bands }] of Object.entries(delta.tiles)) {
    const listed = far?.tiles?.[key]
    if (!listed || !far.ground?.includes(key) || far.landmarks?.includes(key)) throw new Error(`far tile ${key} is not a surveyed tile of the release`)
    if (far.landing?.tiles?.[key]) throw new Error(`far tile ${key} is in the first view`)
    if (!towers.length || bands.length !== listed.length || !bands.some(Boolean)) throw new Error(`far tile ${key} has no reason to change`)
    const was = [], now = []
    tiles[key] = bands.map((rec, band) => {
      const old = listed[band]
      if (!rec) { was.push(null); now.push(null); return old }
      if (!old || rec.was !== old.sha256) throw new Error(`far tile ${key} was made for another release`)
      if (rec.path !== old.path || !inside(rec.path) || !DIGEST.test(rec.sha256) || rec.sha256 === old.sha256) throw new Error(`far tile ${key} has an unusable record`)
      const before = source.band(old), after = readFileSync(join(dirname(file), rec.path))
      if (after.length !== rec.bytes || sha(after) !== rec.sha256) throw new Error(`far tile ${key} changed since it was baked`)
      was.push(before)
      now.push(after)
      files.push([rec.path, after])
      const { was: _, ...record } = rec
      return record
    })
    if (!isDeepStrictEqual(changedTowers(was, now, only(numbers, towers)), sorted(towers))) throw new Error(`far tile ${key} names a tower it does not change`)
    fresh.set(key, roofsOf(listed.map((rec, band) => now[band] ?? (rec && source.band(rec)))))
  }
  // The tower's numbered faces still span its surveyed bounds. The bake checks the individual columns.
  for (const id of changed) if (numberAt(id, tilesOf(id).map((key) => fresh.get(key) ?? source.roofs(key))) !== numbers[id]) throw new Error(`tower ${id} no longer fills its outline`)
  return { sha256: plan.far.sha256, tiles, files, towers: changed.size, same: delta.same.length, kept: delta.kept }
}

/** The release's `far` listing with the delta's records in it. */
export const mergedFar = (far, delta) => ({ ...far, tiles: { ...far.tiles, ...delta.tiles } })

/**
 * Writes the replaced bands into a build's own release folder. A quick build links whole folders of the staged release,
 * so each folder on the way becomes one of links to its files first: nothing is ever written through a link.
 */
export function placeFarDelta(folder, delta) {
  for (const [path, bytes] of delta.files) {
    const parts = dirname(path).split('/')
    for (let i = 1; i <= parts.length; i++) {
      const dir = join(folder, ...parts.slice(0, i))
      if (!lstatSync(dir).isSymbolicLink()) continue
      const from = realpathSync(dir)
      rmSync(dir)
      mkdirSync(dir)
      for (const entry of readdirSync(from)) symlinkSync(join(from, entry), join(dir, entry))
    }
    writeApart(join(folder, path), bytes)
    // The old band's Brotli copy lies beside it under the same name.
    rmSync(join(folder, `${path}.br`), { force: true })
  }
}

/** Splices the changed building sections of `after` into the release's tiles and writes a selection that names them. */
function make(folder, selection, before, after, draft, out) {
  const { tiles: wanted, numbers, same: unchanged, kept } = json(draft), plan = json(selection)
  const { far } = json(join(folder, 'manifest.json')), listings = [before, after].map((dir) => json(join(dir, 'far.json')).tiles)
  const tiles = {}, files = [], done = new Set()
  for (const key of sorted(Object.keys(wanted))) {
    const was = [], now = []
    const bands = far.tiles[key].map((rec, band) => {
      const [a, b] = [before, after].map((dir, i) => { const r = listings[i][key]?.[band]; return r ? readFaces(readFileSync(join(dir, r.path))) : null })
      const old = building(a), fresh = building(b)
      if (!isDeepStrictEqual([...old.keys()], [...fresh.keys()])) throw new Error(`${key}: a tower added or removed a whole far section`)
      const swap = new Map([...fresh].filter(([name, s]) => !same(a, old.get(name), b, s)).map(([name, s]) => [name, [b, s]]))
      const bytes = rec && readFileSync(join(folder, rec.path))
      if (!swap.size) { was.push(null); now.push(null); return null }
      const body = splice(readFaces(bytes), swap)
      was.push(bytes)
      now.push(body)
      files.push([rec.path, body])
      return { was: rec.sha256, path: rec.path, bytes: body.length, sha256: sha(body) }
    })
    if (!bands.some(Boolean)) continue
    const towers = changedTowers(was, now, only(numbers, wanted[key]))
    for (const id of towers) done.add(id)
    tiles[key] = { towers, bands }
  }
  const lost = Object.values(wanted).flat().filter((id) => !done.has(id))
  if (lost.length) throw new Error(`no far face changed for ${lost.join(', ')}`)
  const from = Object.fromEntries(ROOFS.filter(([name]) => plan[name]).map(([name]) => [name, plan[name].sha256]))
  const delta = JSON.stringify({ version: 1, source: plan.source, ...from, numbers, tiles, same: unchanged, kept }) + '\n'
  mkdirSync(out, { mode: 0o700 })
  for (const [path, bytes] of files) { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), bytes) }
  writeFileSync(join(out, 'far.json'), delta)
  const placed = { ...plan }
  for (const name of [...ROOFS.map(([name]) => name), 'plans']) {
    if (!plan[name]) continue
    const file = basename(plan[name].file)
    if (existsSync(join(out, file))) throw new Error(`two files named ${file}`)
    copyFileSync(resolve(dirname(selection), plan[name].file), join(out, file))
    placed[name] = { ...plan[name], file }
  }
  writeFileSync(join(out, 'buildings.json'), JSON.stringify({ ...placed, far: { file: 'far.json', sha256: sha(delta) } }, null, 2) + '\n')
  // What a build will do with it, on the release it was made for.
  const read = readFarDelta(join(out, 'buildings.json'), folder, { far })
  console.log(`${read.towers} towers in ${files.length} bands of ${Object.keys(tiles).length} tiles, ${files.reduce((n, [, b]) => n + b.length, 0)} bytes; ${read.same} as surveyed; ${Object.keys(kept).length} kept`)
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  const [mode, folder, ...rest] = process.argv.slice(2)
  if (mode === 'make' && rest.length === 5) make(folder, ...rest)
  else if (mode === 'survey' && rest.length === 2) {
    const [packed, asked] = rest, numbers = json(asked), { far } = json(join(folder, 'manifest.json')), made = json(join(packed, 'far.json')).tiles
    const read = (dir, recs) => [0, 1, 2].map((band) => {
      const rec = recs?.[band]
      if (!rec) return null
      const bytes = readFileSync(join(dir, rec.path))
      if (sha(bytes) !== rec.sha256) throw new Error(`${rec.path} is not what its listing says`)
      return bytes
    })
    const source = released(folder, far), proof = new Map()
    const why = (key) => { if (!proof.has(key)) proof.set(key, notSurvey(read(folder, far.tiles[key]), read(packed, made[key]))); return proof.get(key) }
    // A tower its archive has no outline of comes without a number: only its tiles are judged.
    console.log(JSON.stringify(Object.fromEntries(Object.entries(numbers).map(([id, n]) => {
      const tiles = tilesOf(id), bad = tiles.map(why).find(Boolean)
      return [id, bad ?? (n === null || numberAt(id, tiles.map(source.roofs)) === n ? null : 'release faces do not single out the building')]
    }))))
  } else {
    console.error('usage: delta.mjs survey <release folder> <packed folder> <numbers> | make <release folder> <selection> <before> <after> <draft> <out>')
    process.exit(1)
  }
}

// Are the trees the game draws the trees the city recorded? (#1867)
//
//   node engine/sf/check-trees.mjs --release <built-sf>/releases/<sha> --trees <trees.geojson> --tiles 203_283,203_284
//
// Loads each level-0 tile into this checkout's core (`npm run core`), as the page does, reads every trunk it would
// draw with `bay_street_probe`, and compares them with the DataSF Street Tree Inventory (a square's `trees.geojson`).
// Fails when it matched no recorded tree, on (a) a palm with no palm in the record beside it and on (b) a recorded
// palm drawn as a broadleaf. It reports
// (c) recorded trees with a trunk in the pack that the game does not draw (fails on them too with `--strict`: a
// trunk against a wall, a narrow crown taken for a pole, or no pavement within reach), heights by trunk diameter, and
// how wide each recorded tree's crown is drawn (a note: a box on a post shows as a narrow side of under a metre or
// two, but so does a crown cut at the wall it stands against).
// A record the survey gave no trunk and no crown is not a fault of these tiles: it takes a rebake.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { place } from '../runtime/utm.ts'
import { bay1Trunks } from './wires.mjs'

const { values } = parseArgs({ options: { release: { type: 'string' }, trees: { type: 'string' }, tiles: { type: 'string' }, core: { type: 'string' }, strict: { type: 'boolean' } } })
if (!values.release || !values.trees || !values.tiles) throw Error('usage: check-trees.mjs --release <dir> --trees <trees.geojson> --tiles <tx_tz,...>')
const here = new URL('..', import.meta.url).pathname
const manifest = JSON.parse(readFileSync(join(values.release, 'manifest.json'), 'utf8'))
const level = manifest.levels.find((l) => l.level === 0)

// Genera of `street_detail_sources.palm_kind`; its odd names ("Dracena Palm" is no palm) are left out by the genus.
const PALMS = /^(washingtonia|trachycarpus|chamaerops|brahea|livistona|sabal|bismarckia|phoenix|syagrus|arecastrum|archontophoenix|howea|dypsis|rhopalostylis|jubaea|butia|caryota|wodyetia|ravenea|chamaedorea|roystonea|cocos|parajubaea)\b|palm (spp|\(unknown)|arecaceae/i
const records = JSON.parse(readFileSync(values.trees, 'utf8')).features.flatMap((f) => {
  const p = f.properties ?? {}, species = (p.species ?? '').trim()
  if (String(p.planttype).toLowerCase() !== 'tree' || !p.longitude || !p.latitude || /^(planting|potential) site/i.test(species)) return []
  const { x, z } = place(+p.latitude, +p.longitude)
  return [{ x, z, species, palm: PALMS.test(species), dbh: +p.mapdbh || 0 }]
})

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(values.core ?? join(here, 'page', 'core.wasm'))))).exports
if (!api.bay_street_probe) throw Error('core.wasm has no bay_street_probe: npm run core')
const give = (bytes, call) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error('a file this core does not read')
}
api.bay_begin()
const bay = join(values.release, '..', '..', '..', 'bay')
for (const [file, call] of [['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]])
  if (existsSync(join(bay, file))) give(readFileSync(join(bay, file)), call)

const nearest = (list, x, z) => list.reduce((best, p) => Math.min(best, Math.hypot(p.x - x, p.z - z)), Infinity)
const faults = { falsePalm: [], palmAsBroadleaf: [], notDrawn: [] }, heights = {}
let checked = 0, drawn = 0
const crowns = []
for (const key of values.tiles.split(',')) {
  const bytes = readFileSync(join(values.release, level.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  const [tx, tz] = key.split('_').map(Number), x0 = tx * level.size, z0 = tz * level.size, size = level.size
  // The trunk words as baked, four a trunk.
  const rows = bay1Trunks(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (!rows || rows.end > bytes.byteLength) throw Error(`tile ${key}: not a BAY1 tile`)
  const { at } = rows
  const baked = Array.from({ length: rows.count }, (_, i) => ({ x: bytes.readInt32LE(at + 16 * i), z: bytes.readInt32LE(at + 16 * i + 4), known: !!(bytes.readInt32LE(at + 16 * i + 12) & 1 << 17), flags: bytes.readInt32LE(at + 16 * i + 12) }))
  give(bytes, api.bay_load)
  // Every column that holds a trunk, one in two each way: a trunk is at least three cells across.
  const trunks = []
  for (let z = z0; z < z0 + size; z += 2) for (let x = x0; x < x0 + size; x += 2) {
    const v = new Int32Array(api.memory.buffer, api.bay_street_probe(x, z), 8)
    if ((v[3] !== 3 && v[3] !== 4) || !v[5]) continue
    trunks.push({ x, z, palm: v[3] === 4, high: (v[4] - v[2]) / 10 })
  }
  // Crown columns within 6.4 m of each recorded trunk that are nearer to it than to any other: not a palm (bit 16)
  // nor a stand-in (bit 22).
  for (const own of baked) {
    if (!own.known || own.flags & (1 << 16 | 1 << 22)) continue
    let x1 = Infinity, x2 = -Infinity, z1 = Infinity, z2 = -Infinity
    for (let dz = -64; dz <= 64; dz += 2) for (let dx = -64; dx <= 64; dx += 2) {
      const v = new Int32Array(api.memory.buffer, api.bay_street_probe(own.x + dx, own.z + dz), 8)
      if (v[3] !== 3 || v[4] - v[2] < 28) continue
      if (baked.some((t) => (t.x - own.x - dx) ** 2 + (t.z - own.z - dz) ** 2 < dx * dx + dz * dz)) continue
      x1 = Math.min(x1, dx); x2 = Math.max(x2, dx); z1 = Math.min(z1, dz); z2 = Math.max(z2, dz)
    }
    if (x2 >= x1) crowns.push(Math.min(x2 - x1, z2 - z1) / 10)
  }
  // One spot for each palm: its columns are 3 cells across and lean.
  const palms = []
  for (const t of trunks) if (t.palm && nearest(palms, t.x, t.z) > 15) palms.push(t)
  for (const p of palms) if (nearest(records.filter((r) => r.palm), p.x, p.z) > 40) faults.falsePalm.push(p)
  for (const r of records) {
    // Its neighbours' records reach no farther than this, so a tree at the seam is judged by its own tile.
    if (r.x < x0 + 40 || r.x >= x0 + size - 40 || r.z < z0 + 40 || r.z >= z0 + size - 40) continue
    const stem = baked.filter((t) => t.known && Math.hypot(t.x - r.x, t.z - r.z) <= 35)
    if (!stem.length) continue
    checked++
    // Beside the record, or beside its baked trunk: the loader stands one that fell on the road up to 2.5 m aside.
    const own = trunks.filter((t) => Math.hypot(t.x - r.x, t.z - r.z) <= 40 || stem.some((s) => Math.hypot(t.x - s.x, t.z - s.z) <= 28)).sort((a, b) => Math.hypot(a.x - r.x, a.z - r.z) - Math.hypot(b.x - r.x, b.z - r.z))[0]
    if (!own) { faults.notDrawn.push(r); continue }
    drawn++
    if (r.palm && !own.palm && !trunks.some((t) => t.palm && Math.hypot(t.x - r.x, t.z - r.z) <= 40)) faults.palmAsBroadleaf.push(r)
    const size_ = r.dbh <= 4 ? 'to 4 in' : r.dbh <= 10 ? '5-10 in' : r.dbh <= 18 ? '11-18 in' : 'over 18 in'
    ;(heights[size_] ??= []).push(own.high)
  }
  api.bay_drop(h[6], h[7], h[4])
}
console.log(`${records.length} recorded trees read; ${checked} with a trunk in these tiles, ${drawn} drawn`)
for (const [size, list] of Object.entries(heights).sort()) {
  list.sort((a, b) => a - b)
  console.log(`  trunk ${size}: ${list.length} trees, median height ${list[list.length >> 1].toFixed(1)} m`)
}
crowns.sort((a, b) => a - b)
if (crowns.length) console.log(`note crowns: ${crowns.length} recorded trees, median narrow side ${crowns[crowns.length >> 1].toFixed(1)} m, ${crowns.filter((w) => w < 3).length} under 3 m`)
// No record matched means nothing was checked, not that the trees are right.
let failed = checked ? 0 : 1
if (!checked) console.log('FAIL no recorded tree has a trunk in these tiles: nothing was checked')
for (const [name, list] of Object.entries(faults)) {
  const gates = name !== 'notDrawn' || values.strict
  if (gates) failed += list.length
  console.log(`${!list.length ? 'pass' : gates ? 'FAIL' : 'note'} ${name}: ${list.length}${list.length ? ' e.g. ' + list.slice(0, 4).map((p) => `${p.x},${p.z}`).join(' ') : ''}`)
}
process.exitCode = failed ? 1 : 0

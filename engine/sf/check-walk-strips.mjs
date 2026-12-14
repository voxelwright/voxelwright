// Strips of sidewalk left lying on the roadway (#1740), read from the drawn land cover itself:
//
//   node sf/check-walk-strips.mjs [--dist dist-sf] [--core page/core.wasm] [--max 4312] [--tiles 207_264,208_264,207_265,208_265,207_266] [--list 10]
//
// On Columbus Ave in North Beach a surveyed curb (bay/kerbs.bin) lay 2 to 3 m inside the bake's walk. Its 1.8 m band
// turned only part of the walk into road, so the sidewalk narrowed to 2 m and a strip of paving, 1 m wide, was left
// on the roadway between the band and the bake's own curb. This loads the release's level-0 tiles and the kerbs into
// page/core.wasm, as a streaming worker does (cooked), and reads the class each 50 cm sample is drawn with
// (`bay_street_probe`). A drawn PAVEMENT sample with drawn ROAD on both sides within 1 m, across x, z or a diagonal,
// is a strip no curb survey or bake meant: a walk is wider than 2 m, and a real median or island is wider still.
// The default tiles are North Beach (Columbus Ave, Stockton St, Green St, Washington Square). Needs a built realm
// (sf/build.mjs, or --fast --out) and `npm run core`.
//
// Second, the walk rule must turn no carriageway to pavement. Along every through street on the ground in the release's
// graphs (the lane geometry of sf/check-carriageway.mjs (d): the axis and 0.6 of the lanes' half width either side, a
// sample a metre), a sample the curb survey alone (`bay_street_survey`) draws as road and the core draws as pavement is
// a flip. One paved sample 1.9 m past a surveyed curb was taken as proof the survey was wrong and laid a 20 cm strip of
// paving across Broadway (cell 518845, 665174) and Bannam Place among 57,857 carriageway samples; none may flip now.
// It fails too if a tile is missing from the release or nothing was read.
//
// A ratchet: it fails above --max strips. 4530 over these five tiles with no walk kept past a curb, 4028 with the rule, on
// the release before 97b6418b9d4b; 4312 on 97b6418b9d4b, which moved curb rasters elsewhere (0 carriageway flips on
// both). The rest are other curb/raster disagreements (a curb band laid mid-road on Columbus near 51870, 66130 m among
// them). Lower MAX as each is fixed; raise it only when a new release moves the count, naming that release here.
const MAX = 4312
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, here } from '../test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const tiles = arg('tiles', '207_264,208_264,207_265,208_265,207_266').split(',').filter(Boolean)
const list = Number(arg('list', '10')), max = Number(arg('max', String(MAX)))
const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(resolve(here, arg('core', 'page/core.wasm')))))).exports
if (!api.bay_street_probe || !api.bay_street_survey) throw Error('page/core.wasm has no bay_street_probe / bay_street_survey: npm run core')
api.bay_begin()
api.bay_style(1)
const load = (method, file) => {
  const bytes = readFileSync(file)
  const ptr = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  if (method === 'bay_load') {
    const length = api.bay_cook(0)
    if (length < 0) throw Error('Could not cook ' + file)
    const dest = api.bay_room(length)
    new Uint8Array(api.memory.buffer, dest, length).set(new Uint8Array(api.memory.buffer, api.bay_cooked(), length))
  }
  if (api[method]() < 0) throw Error('Rejected ' + file)
}
load('bay_kerbs', join(dist, 'bay/kerbs.bin'))
const manifest = join(dist, 'sf', JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8')).manifest)
const release = JSON.parse(readFileSync(manifest, 'utf8'))
const level = release.levels.find((l) => l.level === 0)
const near = new Set()
for (const key of tiles) {
  const [i, j] = key.split('_').map(Number)
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) near.add(`${i + di}_${j + dj}`)
}
// A tile the release lacks is a hole the check would read as off the map: fail, never skip it.
const missing = [...near].filter((key) => !level.tiles[key])
if (missing.length) {
  console.log(`FAIL the release has no level-0 tile for ${missing.join(', ')}`)
  process.exit(1)
}
for (const key of near) load('bay_load', join(dirname(manifest), level.tiles[key].path))

const ROAD = 0, PAVEMENT = 1, BUILT = 16, STEP = 5
const size = level.size
const found = []
let paved = 0
for (const key of tiles) {
  const [ti, tj] = key.split('_').map(Number)
  const x0 = ti * size, z0 = tj * size, n = size / STEP, pad = 2
  const w = n + 2 * pad
  // Drawn class of every 50 cm sample with a 1 m collar: -1 off the map, else the low three bits (BUILT as 7).
  const drawn = new Int8Array(w * w)
  for (let b = 0; b < w; b++) for (let a = 0; a < w; a++) {
    const p = new Int32Array(api.memory.buffer, api.bay_street_probe(x0 + (a - pad) * STEP + 2, z0 + (b - pad) * STEP + 2), 8)
    drawn[b * w + a] = p[0] < 0 ? -1 : p[1] & BUILT ? 7 : p[1] & 7
  }
  const at = (a, b) => drawn[b * w + a]
  for (let b = pad; b < pad + n; b++) for (let a = pad; a < pad + n; a++) {
    if (at(a, b) !== PAVEMENT) continue
    paved++
    // Road within 1 m (two samples) on both sides along one axis or diagonal.
    const hit = [[1, 0], [0, 1], [1, 1], [1, -1]].some(([dx, dz]) => {
      const side = (s) => [1, 2].some((k) => at(a + s * dx * k, b + s * dz * k) === ROAD)
      return side(1) && side(-1)
    })
    if (hit) found.push([x0 + (a - pad) * STEP + 2, z0 + (b - pad) * STEP + 2])
  }
}
if (!paved) {
  console.log(`FAIL no paved sample was read in ${tiles.join(', ')}: the check read nothing`)
  process.exit(1)
}
console.log(`walk strips: ${found.length} paved samples with road on both sides within 1 m, of ${paved} paved samples in ${tiles.length} tiles`)
for (const [x, z] of found.slice(0, list)) console.log(`  at cell ${x}, ${z} (${(x / 10).toFixed(1)} m, ${(z / 10).toFixed(1)} m)`)

// ── The rule must not turn a carriageway to pavement. Lane geometry as sf/check-carriageway.mjs (d) reads it: along
// every through street on the ground in the release's graphs, every metre, at the axis and 0.6 of the lanes' half width
// either side. A sample the survey alone draws as road and the core draws as pavement is a flip.
const THROUGH = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(residential|unclassified)$/
const roads = new Map()
for (const name of Object.keys(release.graph)) {
  const graph = JSON.parse(readFileSync(join(dirname(manifest), release.graph[name].path), 'utf8'))
  for (const r of graph.roads) {
    if (![r.tunnel, r.bridge].every((v) => v == null || v === 'no') || !THROUGH.test(r.highway ?? '')) continue
    const ends = r.nodes[0] < r.nodes[1] ? [0, 1] : [1, 0]
    const key = `${r.id.split('/')[0]}/${r.nodes[ends[0]]}/${r.nodes[ends[1]]}`
    if (!roads.has(key)) roads.set(key, { a: r.line[ends[0]], b: r.line[ends[1]], lanes: r.lanes, name: r.name })
  }
}
const loaded = new Set(tiles)
const flips = []
let lane = 0
for (const r of roads.values()) {
  const [ax, az] = r.a, dx = r.b[0] - ax, dz = r.b[1] - az, len = Math.hypot(dx, dz)
  const end = Math.max(70, 17.5 * r.lanes + 35), side = 0.6 * 17.5 * r.lanes
  if (len <= 2 * end) continue
  const [ux, uz] = [dx / len, dz / len]
  for (let s = end; s <= len - end; s += 10) {
    for (const o of [-side, 0, side]) {
      const x = Math.round(ax + ux * s - uz * o), z = Math.round(az + uz * s + ux * o)
      if (!loaded.has(`${Math.floor(x / size)}_${Math.floor(z / size)}`)) continue
      const survey = api.bay_street_survey(x, z)
      if (survey < 0) continue
      lane++
      const now = new Int32Array(api.memory.buffer, api.bay_street_probe(x, z), 8)[1]
      if ((survey & 7) === ROAD && !(survey & BUILT) && (now & 7) === PAVEMENT) flips.push([x, z, r.name || '(no name)'])
    }
  }
}
console.log(`carriageway samples (through streets, ${lane} read): ${flips.length} drawn as pavement where the curb survey alone has road`)
for (const [x, z, name] of flips.slice(0, list)) console.log(`  at cell ${x}, ${z} (${(x / 10).toFixed(1)} m, ${(z / 10).toFixed(1)} m), ${name}`)
if (!lane) {
  console.log('FAIL no carriageway sample was read: the check read nothing')
  process.exit(1)
}
if (flips.length) {
  console.log('FAIL the walk rule laid paving on a carriageway the survey has as road')
  process.exit(1)
}
if (found.length > max) {
  console.log(`FAIL more sidewalk paving lies on the roadway than the ratchet allows (${found.length} > ${max})`)
  process.exit(1)
}
console.log(`ok   ${found.length} of at most ${max} strip samples${found.length < max ? ': lower MAX in sf/check-walk-strips.mjs' : ''}`)

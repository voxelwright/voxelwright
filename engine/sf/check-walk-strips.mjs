// Strips of sidewalk left lying on the roadway (#1740), read from the drawn land cover itself:
//
//   node sf/check-walk-strips.mjs [--dist dist-sf] [--core page/core.wasm] [--max 3381] [--tiles 207_264,208_264,207_265,208_265] [--list 10]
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
// A ratchet: it fails above --max strips. 3882 on the core before #1740, 3381 with the curb fix; the rest are other
// curb/raster disagreements (a curb band laid mid-road on Columbus near 51870, 66130 m among them). Lower MAX as each
// is fixed, never raise it.
const MAX = 3381
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, here } from '../test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const tiles = arg('tiles', '207_264,208_264,207_265,208_265').split(',').filter(Boolean)
const list = Number(arg('list', '10')), max = Number(arg('max', String(MAX)))
const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(resolve(here, arg('core', 'page/core.wasm')))))).exports
if (!api.bay_street_probe) throw Error('page/core.wasm has no bay_street_probe: npm run core')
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
const level = JSON.parse(readFileSync(manifest, 'utf8')).levels.find((l) => l.level === 0)
const near = new Set()
for (const key of tiles) {
  const [i, j] = key.split('_').map(Number)
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) near.add(`${i + di}_${j + dj}`)
}
for (const key of near) if (level.tiles[key]) load('bay_load', join(dirname(manifest), level.tiles[key].path))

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
console.log(`walk strips: ${found.length} paved samples with road on both sides within 1 m, of ${paved} paved samples in ${tiles.length} tiles`)
for (const [x, z] of found.slice(0, list)) console.log(`  at cell ${x}, ${z} (${(x / 10).toFixed(1)} m, ${(z / 10).toFixed(1)} m)`)
if (found.length > max) {
  console.log(`FAIL more sidewalk paving lies on the roadway than the ratchet allows (${found.length} > ${max})`)
  process.exit(1)
}
console.log(`ok   ${found.length} of at most ${max} strip samples${found.length < max ? ': lower MAX in sf/check-walk-strips.mjs' : ''}`)

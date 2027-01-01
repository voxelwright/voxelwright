// The road of the opening's drive, as the built core makes it on the city's own tiles and landmarks (#1972): is the deck
// there in every size of cell the page draws it in, and does a column of it come fast enough for a car at 90 mph?
// Both failed on the Bay Bridge: 1.6 m cells are sampled at their middles and a deck is thinner than one, and a
// column took 181 ms, so the car drove over open water.
//   node games/voxels-world/test/bridge-road.mjs [path/to/core.wasm]      (after npm run core -- --release)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from '../../../engine/test/kit.mjs'
import { place } from '../../../engine/page/bay.ts'
import { downtownRoute } from '../places/sf/intro/act-zero.ts'

const dist = process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), read = (...p) => readFileSync(join(dist, ...p))
const release = join('sf/releases', JSON.parse(read('sf/current.json')).release)
const { instance: { exports: c } } = await WebAssembly.instantiate(readFileSync(process.argv[2] ?? join(here, 'page/core.wasm')), {})
const give = (bytes, load) => {
  const room = c.bay_room(bytes.length) // may grow the memory: the view is made after it
  new Uint8Array(c.memory.buffer, room, bytes.length).set(bytes)
  assert.ok(load() >= 0)
}
// Not openCity (#3229): it has the finest tiles only, and the road is looked for in every size of cell, so each level's tiles are loaded here.
c.bay_begin()
give(read('bay/bridges.bin'), () => c.bay_bridges())
give(read('bay/landmarks.bin'), () => c.world_landmark_load())
for (const h of JSON.parse(read('bay/heroes.json'))) {
  if (h.only === 'night') continue
  const at = place(...h.at), to = place(...h.toward)
  c.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(to.z - at.z, to.x - at.x) * 1e6))
}

const route = downtownRoute()
/** A place on the drive (cells), and its road: the deck of the route's own layer, which is the bridge's upper one. */
const spot = (m) => {
  const s = route.spot(m * 10), x = Math.round(s.x), z = Math.round(s.z)
  return { x, z, road: c.bay_bridge_y(x, z, s.layer), under: c.bay_bridge_y(x, z, 1) }
}
// The bridge has two decks as far as 3.2 km. The core answers with the lower one where the upper is missing.
const FROM = 1800, TO = 3900, TWO_DECKS_TO = 3200, APART = 30
for (const L of JSON.parse(read(release, 'manifest.json')).levels) {
  const held = new Set()
  for (let m = FROM; m <= TO; m += 50) {
    const { x, z } = spot(m), tx = Math.floor(x / L.size), tz = Math.floor(z / L.size)
    for (let i = 0; i < 9; i++) {
      const key = `${tx + i % 3 - 1}_${tz + Math.floor(i / 3) - 1}`
      if (held.has(key) || !L.tiles[key]) continue
      held.add(key)
      give(read(release, L.tiles[key].path), () => c.bay_load())
    }
  }
}

/** The surface nearest the height `y` in a column of cells of `1 << lod`, as far as a sector to each side of it. */
const nearest = (x, z, lod, y) => {
  const size = 64 << lod, sx = Math.floor(x / size), sz = Math.floor(z / size), cx = (x - sx * size) >> lod, cz = (z - sz * size) >> lod
  let best = Infinity
  for (let sy = Math.floor(y / size) + 1; sy >= Math.floor(y / size) - 1; sy--) {
    if (!c.make_sector(sx, sy, sz, lod)) continue
    for (let below = 64; below > 0;) {
      const v = c.sector_top8(cx, cz, 27, below)
      if (!v) break
      const top = sy * size + ((v >>> 16) - 1) / 8 * (1 << lod)
      if (Math.abs(top - y) < Math.abs(best)) best = top - y
      below = Math.floor(((v >>> 16) - 2) / 8)
    }
  }
  return best
}
// The page draws landmarks in cells up to 1.6 m (`landmarks::REALM_MOST`).
const missing = [0, 1, 2, 3, 4].map(() => []), lower = []
let spots = 0
for (let m = FROM; m <= TO; m += 10) {
  const { x, z, road, under } = spot(m)
  if (road < -9999) continue
  spots++
  if (m <= TWO_DECKS_TO && road - under < APART) lower.push(m)
  for (const [lod, gone] of missing.entries()) if (Math.abs(nearest(x, z, lod, road)) > 2 * (1 << lod) + 2) gone.push(m)
}
for (const [lod, gone] of missing.entries()) console.log(`cells of ${0.1 * (1 << lod)} m: the road is there at ${spots - gone.length} of ${spots} places${gone.length ? `, not at ${gone.slice(0, 12).join(', ')} m` : ''}`)

// 40 m/s crosses a 6.4 m sector in 160 ms. The road ahead is five columns wide, four makers share it, and half their time
// is for everything coarser: 160 * 4 / 5 / 2.
const MOST_MS = 64
c.fine_cells(1)
const column = (m) => {
  const { x, z, road } = spot(m), sy = Math.floor(road / 64), t = performance.now()
  for (let k = -4; k < 4; k++) c.paged_make_sector(Math.floor(x / 64), sy + k, Math.floor(z / 64), 0, 0)
  return performance.now() - t
}
column(1890)
const cost = [1900, 2200, 2500, 2900, 3200].map((m) => [m, Math.min(column(m), column(m + 13), column(m + 26))])
console.log(`a 6.4 m column of road: ${cost.map(([m, ms]) => `${ms.toFixed(1)} ms at ${m} m`).join(', ')}`)

assert.ok(spots > 150, `only ${spots} places have a bridge under them`)
assert.ok(!lower.length, `the drive is on the upper deck, and the core gives the lower one for it at ${lower.slice(0, 12).join(', ')} m`)
assert.ok(missing.every((gone) => !gone.length), 'the road is missing in some size of cell')
const slow = cost.filter(([, ms]) => ms > MOST_MS)
assert.ok(!slow.length, `a column of road took ${slow.map(([m, ms]) => `${ms.toFixed(0)} ms at ${m} m`).join(', ')}: more than ${MOST_MS} ms and the car outruns it`)
console.log('bridge-road: the upper deck is there in every size of cell, and comes in time')

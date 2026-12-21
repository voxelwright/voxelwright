// Bridge decks standing as low slabs over ground motorway lanes (#2265).
//
//   node engine/sf/check-deck-slabs.mjs --dist <dist> [--core engine/page/core.wasm] [--tiles 208_291,208_292] [--json out.json]
//
// A freeway is one graded surface. Where an elevated span's deck reaches sideways over a separate ground carriageway
// (a half-width the bridge survey measured off lidar that ran onto the neighbouring road, or a span end that overlaps
// the ground it lands on), the deck stands 0.2-2.5 m over those lanes: too low to drive under, too high to drive
// over. Seen from the road it is a sidewalk-height slab or a stair of dark bands across the left lanes, and traffic
// stops against it. check-highway-grades.mjs never sees it: it skips every lane sample with a deck over it and reads
// only the #1824 corridor.
//
// For each ground motorway way (bridge=no, tunnel=no, layer 0) in the release's street graphs, sample its lanes every
// metre along and at five offsets across, and ask the core for any layer-1..4 deck there (the road rides any layer-0
// deck under it, so that counts as its ground). A deck whose driving
// surface is 2..25 cells (20 cm to 2.5 m) over the ground is a slab sample. A tile fails with SLAB_MIN or more. Lane
// samples within LANDING cells of a bridge way's end are left out, where a ground road meets its own bridge's deck.
import { parseArgs } from 'node:util'
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const here = new URL('..', import.meta.url).pathname
const { values: options } = parseArgs({
  options: { dist: { type: 'string' }, core: { type: 'string' }, tiles: { type: 'string' }, json: { type: 'string' } },
})
const TILE = 2500
const SLAB_LO = 2, SLAB_HI = 25, SLAB_MIN = 20, LANDING = 60

const dist = resolve(options.dist ?? join(here, 'dist-sf'))
const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const l0 = join(release, 'tiles', '0')
const only = options.tiles ? new Set(options.tiles.split(',').map((t) => t.trim())) : null

const { instance } = await WebAssembly.instantiate(readFileSync(resolve(options.core ?? join(here, 'page/core.wasm'))), {})
const api = instance.exports
if (!api.surface4_at || !api.bay_bridge_y) throw Error('core.wasm lacks surface4_at or bay_bridge_y (npm --prefix engine run core)')
const give = (bytes, fn, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (!(fn() > 0)) throw Error(`${what}: rejected by the core`)
}
api.bay_begin()
give(readFileSync(join(dist, 'bay', 'kerbs.bin')), api.bay_kerbs, 'kerbs.bin')
give(readFileSync(join(dist, 'bay', 'bridges.bin')), api.bay_bridges, 'bridges.bin')

// Ground motorway segments, one per (way, node pair); a way split across two squares' graphs is counted once.
const segs = new Map()
const landings = []
for (const f of readdirSync(join(release, 'graph')).filter((f) => f.endsWith('.json'))) {
  const g = JSON.parse(readFileSync(join(release, 'graph', f), 'utf8'))
  for (const r of g.roads ?? []) {
    if (r.bridge === 'yes' && r.line?.length >= 2) landings.push(r.line[0], r.line.at(-1))
    if (!/^motorway(_link)?$/.test(r.highway ?? '') || r.bridge === 'yes' || r.tunnel === 'yes' || Number(r.layer ?? 0) !== 0) continue
    if (!r.line || r.line.length < 2) continue
    const [way, n0, n1] = String(r.id).split('/')
    const key = n0 < n1 ? `${way}/${n0}/${n1}` : `${way}/${n1}/${n0}`
    if (!segs.has(key)) segs.set(key, { way, name: r.name ?? '', lanes: r.lanes || 1, hw: r.highway, line: r.line })
  }
}

// Tiles are loaded lazily, at most HELD at a time, oldest dropped first.
const HELD = 24
const held = new Map()
const tileOf = (x, z) => `${Math.floor(x / TILE)}_${Math.floor(z / TILE)}`
const load = (key) => {
  if (held.has(key)) return true
  const path = join(l0, key + '.bay')
  if (!existsSync(path)) return false
  if (held.size >= HELD) {
    const [k, a] = held.entries().next().value
    api.bay_drop(...a)
    held.delete(k)
  }
  const bytes = readFileSync(path)
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  held.set(key, [h[6], h[7], h[4]])
  return true
}

const perTile = new Map()
let samples = 0
for (const s of segs.values()) {
  for (let i = 0; i + 1 < s.line.length; i++) {
    const [a, b] = [s.line[i], s.line[i + 1]]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (len < 1) continue
    const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len
    const half = Math.max(17, s.lanes * 17.5 * 0.5) - 8
    for (let d = 0; d <= len; d += 10) {
      const cx = a[0] + ux * d, cz = a[1] + uz * d
      if (landings.some(([lx, lz]) => Math.abs(lx - cx) < LANDING && Math.abs(lz - cz) < LANDING && Math.hypot(lx - cx, lz - cz) < LANDING)) continue
      for (const f of [-1, -0.5, 0, 0.5, 1]) {
        const x = Math.round(a[0] + ux * d - uz * half * f)
        const z = Math.round(a[1] + uz * d + ux * half * f)
        const key = tileOf(x, z)
        if (only && !only.has(key)) continue
        if (!load(key)) continue
        // A layer-0 deck under the lane (an untagged overpass or an approach span) is the road the lane rides.
        const own = api.bay_bridge_y(x, z, 0)
        const ground = Math.max(api.surface4_at(x, z) / 4, own > -1e8 ? own : -Infinity)
        if (!Number.isFinite(ground) || ground < -1e6) continue
        samples++
        const t = perTile.get(key) ?? { tile: key, samples: 0, slabs: 0, worst: null }
        t.samples++
        let slab = null
        for (let layer = 1; layer <= 4; layer++) {
          const y = api.bay_bridge_y(x, z, layer)
          if (y < -1e8) continue
          const over = y - ground
          if (over >= SLAB_LO && over <= SLAB_HI && (!slab || over > slab.over)) slab = { over, x, z, way: s.way, name: s.name }
        }
        if (slab) {
          t.slabs++
          if (!t.worst || slab.over > t.worst.over) t.worst = slab
        }
        perTile.set(key, t)
      }
    }
  }
}

const tiles = [...perTile.values()].sort((p, q) => q.slabs - p.slabs)
const failing = tiles.filter((t) => t.slabs >= SLAB_MIN)
console.log(`check-deck-slabs (release ${pointer.release.slice(0, 12)}): ${segs.size} ground motorway segments, ${tiles.length} tiles, ${samples} lane samples`)
for (const t of tiles.filter((t) => t.slabs > 0).slice(0, 25)) {
  const w = t.worst
  console.log(`  ${t.slabs >= SLAB_MIN ? 'FAIL' : 'ok  '} 0/${t.tile}: ${t.slabs}/${t.samples} lane samples under a deck ${SLAB_LO * 10}-${SLAB_HI * 10} cm up; worst ${(w.over * 10).toFixed(0)} cm on way ${w.way} (${w.name})`)
}
if (options.json) writeFileSync(options.json, JSON.stringify({ release: pointer.release, samples, tiles }, null, 2))
console.log(`${failing.length ? 'FAIL' : 'pass'}: ${failing.length} tiles with ${SLAB_MIN}+ slab samples over ground motorway lanes`)
process.exit(failing.length ? 1 : 0)

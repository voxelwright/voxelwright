// City streets as a driver sees them up close: clean kerbs, even asphalt, smooth slopes and true widths (#1114).
//
//   node sf/check-streets.mjs [--dist dist-sf] [--every 24] [--box x0,z0,x1,z1] [--json report.json] [--only a,b,c,d,e]
//                             [--levels 0,1,2,3] [--core page/core.wasm] [--strict-slopes]
//
// It reads a built San Francisco folder through this checkout's core (`npm run core`), as sf/check-carriageway.mjs
// does, over a fixed citywide sample of level-0 tiles: every `--every`th tile (sorted by key) that holds a ground
// through street (or every tile in `--box`). Each tile's streets are read where the core makes their finest cells
// (`top_at`, `surface4_at`). Four measures, each with a bound from what a person sees or from the sources:
//
// (a) Kerbs. Along every surveyed straight kerb (bay/kerbs.bin, sf/kerbs.mjs: the city's surveyed block faces,
//     segments of 4 m or more), every 25 cm, the drawn kerb's rise is found across the kerb, 1.2 m either side. Where
//     the core follows the surveyed line the rise is within a cell and a half (15 cm) of it; where it falls back on the
//     bake's 50 cm raster it zig-zags off it. Bound: under 3% of stations off the line (a 50 cm tooth every few metres
//     is what the owner saw stair-step, 2026-12-09).
// (b) Asphalt. Along every through street's lanes (OSM's lane count, 3.5 m a lane, about the axis), every metre, the
//     asphalt's grey (its colour byte, 1 white to 15 black). A sample a grey or more off the street's own (rounded)
//     mean is a blotch a person sees across the lane: between asphalt's neighbouring greys the palette (page/palette.ts)
//     changes the light the road sends back by 40% (grey 9 against grey 10, linear 0.133 and 0.095). Bound: under 2%,
//     for a manhole or a patch of paint.
// (c) Slopes. Along the same lanes on graded streets (over 3% end to end), every 10 cm, the surface a wheel meets
//     (`surface4_at`, 2.5 cm). A rise of 10 cm or more between neighbouring 10 cm columns is a riser across the lane:
//     a graded road changes at most 3.5 cm in 10 cm even at San Francisco's steepest (35%). Bound: under one riser in
//     a kilometre of graded lane. Release 28814519 has 54 in 33 km of the default sample, 42 of them on one lumpy
//     lidar stretch of Cesar Chavez Street west of x 498118 (47% over 3 m, then down): a fault of the ground, not of
//     grading (#1114). So (c) lists them and fails only with `--strict-slopes`.
// (d) Widths. At the middle of every through street, the drawn carriageway (asphalt from kerb to kerb along the
//     street's normal) against the surveyed kerb-to-kerb width there (bay/kerbs.bin), and the surveyed width against
//     its lanes: San Francisco's lanes are 10 to 12 feet (3.0 to 3.7 m, SFMTA and the Better Streets Plan) with a
//     7 to 8 foot (2.1 to 2.4 m) parking lane each side at most. Bound: drawn within 1 m of surveyed for 90% of
//     streets (a cell's quantising and a kerb's fine carve are a few centimetres; a lane's width off is a metre);
//     the surveyed-vs-lanes share is reported, not failed (OSM's lane counts are guesses on many streets).
//
// (e) Levels of detail, asked for with `--only e` (a sector is made for each sample, so it takes a minute a level): what
//     the page draws at 10, 20, 40 and 80 cm (`--levels`), read back from `make_sector`, for risers on graded lanes.
//     See its own note below. `--core` reads another build of the core (for a before and after).
//
// Exit 1 when (a), (b), (d) or (e) is over its bound, or (c) with `--strict-slopes`. `--only` limits it to some of the measures.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const here = new URL('..', import.meta.url).pathname
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const dist = resolve(here, arg('dist', 'dist-sf'))
const box = arg('box', null)?.split(',').map(Number) ?? null
const every = Number(arg('every', '24'))
const only = new Set((arg('only', 'a,b,c,d')).split(','))
const ASPHALT = 6
const THROUGH = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(residential|unclassified)$/
const BOUND = { kerbOff: 0.03, blotch: 0.02, risersPerKm: 1, widthOff: 0.10 }

const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)
const size = level0.size
const tileKey = (x, z) => `${Math.floor(x / size)}_${Math.floor(z / size)}`

// ── The through streets on the ground: each centreline segment once, with the lanes of both ways.
const segments = new Map()
for (const name of Object.keys(manifest.graph)) {
  const graph = JSON.parse(readFileSync(join(release, manifest.graph[name].path), 'utf8'))
  for (const r of graph.roads) {
    if (!THROUGH.test(r.highway) || ![r.tunnel, r.bridge].every((v) => v == null || v === 'no')) continue
    const way = r.id.split('/')[0], ends = r.nodes[0] < r.nodes[1] ? [0, 1] : [1, 0]
    const key = `${way}/${r.nodes[ends[0]]}/${r.nodes[ends[1]]}`
    const had = segments.get(key)
    if (had) { if (!had.seen.has(r.id)) { had.lanes += r.lanes; had.seen.add(r.id) } continue }
    segments.set(key, { a: r.line[ends[0]], b: r.line[ends[1]], lanes: r.lanes, seen: new Set([r.id]), name: r.name, highway: r.highway })
  }
}

// ── Which tiles: a fixed sample of those with a through street, or all in the box.
const withStreet = new Set()
for (const s of segments.values()) withStreet.add(tileKey((s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2))
const keys = new Set()
if (box) {
  for (let i = Math.floor(box[0] / size); i * size < box[2]; i++) for (let j = Math.floor(box[1] / size); j * size < box[3]; j++) if (level0.tiles[`${i}_${j}`]) keys.add(`${i}_${j}`)
} else {
  [...withStreet].filter((k) => level0.tiles[k]).sort().forEach((k, n) => { if (n % every === 0) keys.add(k) })
}
const inSample = (x, z) => keys.has(tileKey(x, z)) && (!box || (x >= box[0] && z >= box[1] && x < box[2] && z < box[3]))

// ── The surveyed kerbs (sf/kerbs.mjs): polylines in quarter cells, pavement left of travel in (x east, z south).
const kerbSegs = []
{
  const b = readFileSync(join(dist, 'bay', 'kerbs.bin'))
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const n = dv.getInt32(8, true)
  let o = 16
  for (let p = 0; p < n; p++) {
    const fl = dv.getUint32(o, true), m = fl & 0x7fffffff, closed = fl >>> 31
    let x = dv.getInt32(o + 4, true), z = dv.getInt32(o + 8, true)
    o += 12
    const pts = [[x / 4, z / 4]]
    for (let i = 1; i < m; i++) { x += dv.getInt16(o, true); z += dv.getInt16(o + 2, true); o += 4; pts.push([x / 4, z / 4]) }
    if (closed) pts.push(pts[0])
    for (let i = 0; i + 1 < pts.length; i++) kerbSegs.push([pts[i], pts[i + 1]])
  }
}
const KB = 200
const kerbBuckets = new Map()
for (const [n, [a, b]] of kerbSegs.entries())
  for (let i = Math.floor(Math.min(a[0], b[0]) / KB); i <= Math.floor(Math.max(a[0], b[0]) / KB); i++)
    for (let j = Math.floor(Math.min(a[1], b[1]) / KB); j <= Math.floor(Math.max(a[1], b[1]) / KB); j++)
      (kerbBuckets.get(i * 100003 + j) ?? kerbBuckets.set(i * 100003 + j, []).get(i * 100003 + j)).push(n)

// ── The core, holding what every core of the page holds, and the tiles as asked for (as check-carriageway.mjs).
const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(resolve(here, arg('core', 'page/core.wasm')))))).exports
if (!api.surface4_at) throw Error('page/core.wasm has no surface4_at: npm run core')
const give = (bytes, call, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} this core does not read`)
}
api.bay_begin()
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]])
  if (existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
const held = new Map()
const loaded = (x, z) => {
  const key = tileKey(x, z)
  let t = held.get(key)
  if (t) { held.delete(key); held.set(key, t); return true }
  if (!level0.tiles[key]) return false
  if (held.size >= 40) { const [oldest, o] = held.entries().next().value; api.bay_drop(...o); held.delete(oldest) }
  const bytes = readFileSync(join(release, level0.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  held.set(key, [h[6], h[7], h[4]])
  return true
}
const top = (x, z) => (loaded(x, z) ? api.top_at(Math.floor(x), Math.floor(z)) : -1)
const surf = (x, z) => (loaded(x, z) ? api.surface4_at(Math.floor(x), Math.floor(z)) : NaN)
const isAsphalt = (k) => k >= 0 && (k & 15) === ASPHALT

/** Where along u (cells, from `from` to `to`) the surface first rises a kerb (7.5 cm or more within 10 cm), or null. */
const riseAlong = (ox, oz, ux, uz, from, to, stepCells = 0.5) => {
  let prev = surf(ox + ux * from, oz + uz * from)
  for (let d = from + stepCells; d <= to; d += stepCells) {
    const s = surf(ox + ux * d, oz + uz * d)
    if (s - prev >= 3) return d - stepCells / 2
    prev = s
  }
  return null
}
/** Where along u the asphalt ends (the drawn carriageway's edge): the first non-asphalt column, or null. */
const asphaltEnd = (ox, oz, ux, uz, to) => {
  for (let d = 0; d <= to; d += 1) if (!isAsphalt(top(ox + ux * d, oz + uz * d))) return d
  return null
}
const t0 = Date.now()
const report = { release: pointer.release, tiles: keys.size, bound: BOUND }
let failed = false

// ── (a) Kerbs.
if (only.has('a')) {
  let stations = 0, found = 0, off = 0, flush = 0
  const worst = new Map()
  for (const [a, b] of kerbSegs) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (len < 40 || !inSample((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)) continue
    const [tx, tz] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
    const [nx, nz] = [-tz, tx] // pavement side
    for (let s = 5; s <= len - 5; s += 2.5) {
      const [px, pz] = [a[0] + tx * s, a[1] + tz * s]
      // Only where the kerb is between road and pavement in the drawing at all: asphalt 1 m out on the road side.
      if (!isAsphalt(top(px - nx * 10, pz - nz * 10))) continue
      stations++
      const e = riseAlong(px, pz, nx, nz, -12, 12)
      if (e == null) { flush++; continue }
      found++
      if (Math.abs(e) > 1.5) {
        off++
        const k = `${Math.round(px / 100) * 10},${Math.round(pz / 100) * 10}`
        worst.set(k, (worst.get(k) ?? 0) + 1)
      }
    }
  }
  const share = found ? off / found : 0
  const fail = share > BOUND.kerbOff
  failed ||= fail
  report.kerbs = { stations, found, off, flush, share }
  console.log(`(a) kerbs: ${stations} stations on surveyed straight kerbs (every 25 cm), ${found} with a drawn kerb, ${flush} flush; ${off} off the surveyed line by more than 15 cm (${(share * 100).toFixed(1)}%, bound ${BOUND.kerbOff * 100}%) ${fail ? 'FAIL' : 'pass'}`)
  for (const [k, n] of [...worst].sort((p, q) => q[1] - p[1]).slice(0, 8)) console.log(`    ${n} stations near [${k}] (m)`)
}

// ── (b), (c), (d) along the through streets.
const streets = [...segments.values()].filter((s) => inSample((s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2))
if (only.has('b') || only.has('c')) {
  let samples = 0, blotches = 0, own = 0, gradedCells = 0, risers = 0
  const worstB = [], worstC = []
  for (const s of streets) {
    const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1])
    const half = s.lanes * 17.5
    const skip = half + 50
    if (len < 2 * skip + 50) continue
    const [tx, tz] = [(s.b[0] - s.a[0]) / len, (s.b[1] - s.a[1]) / len]
    const [nx, nz] = [-tz, tx]
    const lanes = Array.from({ length: s.lanes }, (_, k) => (-s.lanes / 2 + k + 0.5) * 35)
    if (only.has('b')) {
      const greys = []
      for (const off of lanes) for (let d = skip; d <= len - skip; d += 10) {
        const k = top(s.a[0] + tx * d + nx * off, s.a[1] + tz * d + nz * off)
        if (!isAsphalt(k)) continue
        const c = k >> 8
        if (c === 0) { own++; continue }
        greys.push(c)
      }
      if (greys.length >= 10) {
        const mean = greys.reduce((p, q) => p + q, 0) / greys.length
        const n = greys.filter((g) => g !== Math.round(mean)).length
        samples += greys.length
        blotches += n
        if (n) worstB.push({ n, of: greys.length, name: s.name, at: s.a })
      }
    }
    if (only.has('c')) {
      const rise = Math.abs(surf(s.b[0] - tx * skip, s.b[1] - tz * skip) - surf(s.a[0] + tx * skip, s.a[1] + tz * skip)) / 4 / (len - 2 * skip)
      if (rise < 0.03 || !Number.isFinite(rise)) continue
      let n = 0
      for (const off of lanes) {
        let prev = null
        for (let d = skip; d <= len - skip; d += 1) {
          const [x, z] = [s.a[0] + tx * d + nx * off, s.a[1] + tz * d + nz * off]
          const here = isAsphalt(top(x, z)) ? surf(x, z) : null
          if (here != null && prev != null) { gradedCells++; if (Math.abs(here - prev) >= 4) n++ }
          prev = here
        }
      }
      risers += n
      if (n) worstC.push({ n, name: s.name, at: s.a, grade: rise })
    }
  }
  if (only.has('b')) {
    const share = samples ? blotches / samples : 0
    const fail = share > BOUND.blotch
    failed ||= fail
    report.asphalt = { samples, blotches, own, share }
    console.log(`(b) asphalt: ${samples} lane samples every metre on ${streets.length} streets; ${blotches} a grey or more off their street's mean (${(share * 100).toFixed(1)}%, bound ${BOUND.blotch * 100}%) ${fail ? 'FAIL' : 'pass'}; ${own} in the material's own colour`)
    for (const w of worstB.sort((p, q) => q.n / q.of - p.n / p.of).slice(0, 6)) console.log(`    ${w.n}/${w.of} on ${w.name ?? 'unnamed'} at [${w.at}]`)
  }
  if (only.has('c')) {
    const km = gradedCells / 10000
    const perKm = km ? risers / km : 0
    const fail = perKm > BOUND.risersPerKm
    failed ||= fail && process.argv.includes('--strict-slopes')
    report.slopes = { km, risers, perKm }
    console.log(`(c) slopes: ${km.toFixed(2)} km of graded lane read every 10 cm; ${risers} risers of 10 cm or more (${perKm.toFixed(1)} a km, bound ${BOUND.risersPerKm}) ${fail ? (process.argv.includes('--strict-slopes') ? 'FAIL' : 'over (listed; --strict-slopes fails it)') : 'pass'}`)
    for (const w of worstC.sort((p, q) => q.n - p.n).slice(0, 6)) console.log(`    ${w.n} on ${w.name ?? 'unnamed'} (${(w.grade * 100).toFixed(0)}%) at [${w.at}]`)
  }
}

// ── (e) What each level of detail draws: the measures above read the finest column (`surface4_at`); the page draws
// cells of 20, 40 and 80 cm from 51, 102 and 205 m (a box of 16 sectors of 64 cells round the eye, each level twice
// the last). Along the same graded lanes, every 10 cm, the top a sector of each level draws (`make_sector`, read
// back by `sector_top8` at the sub-column there, its finer cells included), and the same riser as (c): 10 cm or more
// between neighbouring 10 cm columns, which a graded road never is. Bound: as (c), under one riser a km, per level.
const LEVELS = (arg('levels', '0,1,2,3')).split(',').map(Number)
if (only.has('e')) {
  if (!api.sector_top8) throw Error('page/core.wasm has no sector_top8: npm run core')
  api.fine_cells(1)
  const lanesOf = []
  for (const s of streets) {
    const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1])
    const skip = s.lanes * 17.5 + 50
    if (len < 2 * skip + 50) continue
    const rise = Math.abs(surf(s.b[0] - (s.b[0] - s.a[0]) / len * skip, s.b[1] - (s.b[1] - s.a[1]) / len * skip) - surf(s.a[0] + (s.b[0] - s.a[0]) / len * skip, s.a[1] + (s.b[1] - s.a[1]) / len * skip)) / 4 / (len - 2 * skip)
    if (rise < 0.03 || !Number.isFinite(rise)) continue
    const [tx, tz] = [(s.b[0] - s.a[0]) / len, (s.b[1] - s.a[1]) / len]
    for (let k = 0; k < s.lanes; k++) {
      const off = (-s.lanes / 2 + k + 0.5) * 35
      const pts = []
      for (let d = skip; d <= len - skip; d += 1) pts.push([s.a[0] + tx * d - tz * off, s.a[1] + tz * d + tx * off])
      lanesOf.push({ s, rise, pts })
    }
  }
  report.levels = {}
  for (const lod of LEVELS) {
    const size = 1 << lod, span = 64 << lod
    // Every sample's sector, by its finest top; samples grouped by sector so each is made once.
    const bySector = new Map()
    const heights = lanesOf.map((l) => new Float64Array(l.pts.length).fill(NaN))
    lanesOf.forEach((l, li) => l.pts.forEach(([x, z], pi) => {
      const t = top(x, z)
      if (!isAsphalt(t)) return
      const y = surf(x, z) / 4 / size
      const key = `${Math.floor(x / span)},${Math.floor(y / 64)},${Math.floor(z / span)}`
      ;(bySector.get(key) ?? bySector.set(key, []).get(key)).push([li, pi])
    }))
    let made = 0, words = 0
    // Read up to two cells over the finest surface, so a crown or a wire over the lane is not its top.
    const read = (sx, sy, sz, x, z) => {
      const cx = Math.floor(x / size) - sx * 64, cz = Math.floor(z / size) - sz * 64
      const sub = Math.floor(((x / size) % 1) * 8) + 8 * Math.floor(((z / size) % 1) * 8)
      const below = Math.max(0, Math.min(64, Math.floor(surf(x, z) / 4 / size) + 2 - sy * 64))
      const w = api.sector_top8(cx, cz, sub, below)
      return w ? { y: (sy * 64 * 8 + (w >>> 16) - 1) * size / 8, kind: w & 0xffff } : null
    }
    for (const [key, list] of bySector) {
      const [sx, sy0, sz] = key.split(',').map(Number)
      for (const [cx, cz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) loaded(sx * span + cx * (span - 1), sz * span + cz * (span - 1))
      // Down where the sector is all air at a sample, up where its top meets the sector's ceiling.
      let pending = list, sy = sy0, dir = 0
      while (pending.length && Math.abs(sy - sy0) <= 1) {
        words += api.make_sector(sx, sy, sz, lod)
        made++
        const down = [], up = []
        for (const [li, pi] of pending) {
          const [x, z] = lanesOf[li].pts[pi]
          const r = read(sx, sy, sz, x, z)
          if (!r) down.push([li, pi])
          else if (r.y >= (sy + 1) * 64 * size - 1e-6) up.push([li, pi])
          else heights[li][pi] = r.y
        }
        if (dir === 0) { if (down.length && up.length) up.forEach(([li, pi]) => { heights[li][pi] = (sy + 1) * 64 * size }) }
        if (dir <= 0 && down.length) { pending = down; dir = -1; sy-- }
        else if (dir >= 0 && up.length) { pending = up; dir = 1; sy++ }
        else break
      }
    }
    // A riser is an edge the road does not have: the drawn top changes between neighbouring 10 cm columns by more
    // than the true top does (`surface4_at`), by more than a cell (10 cm, as (c)) at level 0, and from level 1 by more than a pixel at
    // the level's nearest distance (51 m, then twice as far each level) on a 1080-line, 60-degree view: 0.97 mrad,
    // 5, 10 and 20 cm. A step under a pixel is not seen as an edge; the 20 cm terraces of level 1 are four pixels.
    // The true top is known to a quarter cell (`surface4_at`), so from level 1 a step must pass the pixel by that too.
    const edge = lod === 0 ? 1 : (51.2 * 2 ** (lod - 1) * (Math.PI / 3 / 1080)) * 10 + 0.25
    let cells = 0, risers = 0
    const worst = new Map()
    lanesOf.forEach((l, li) => {
      const h = heights[li]
      const t = l.pts.map(([x, z]) => surf(x, z) / 4)
      for (let i = 1; i < h.length; i++) {
        if (!Number.isFinite(h[i]) || !Number.isFinite(h[i - 1])) continue
        cells++
        if (Math.abs((h[i] - h[i - 1]) - (t[i] - t[i - 1])) > edge + 1e-6) {
          risers++
          const name = `${l.s.name ?? 'unnamed'} (${(l.rise * 100).toFixed(0)}%) at [${l.s.a.map(Math.round)}]`
          worst.set(name, (worst.get(name) ?? 0) + 1)
        }
      }
    })
    const km = cells / 10000, perKm = km ? risers / km : 0
    const fail = perKm > BOUND.risersPerKm
    failed ||= fail
    report.levels[lod] = { km, risers, perKm, edge: edge / 10, sectors: made, words }
    console.log(`(e) level ${lod} (${size * 10} cm cells): ${km.toFixed(2)} km of graded lane as drawn, every 10 cm; ${risers} risers over ${(edge * 10).toFixed(1)} cm past the true grade (${perKm.toFixed(1)} a km, bound ${BOUND.risersPerKm}) ${fail ? 'FAIL' : 'pass'} (${made} sectors, ${(words * 4 / made / 1024).toFixed(1)} KiB a sector)`)
    for (const [n, c] of [...worst].sort((p, q) => q[1] - p[1]).slice(0, 4)) console.log(`    ${c} on ${n}`)
  }
}

if (only.has('d')) {
  /** The nearest surveyed kerb crossed by the ray from (ox, oz) along u within `reach` cells, as a distance, or null. */
  const kerbAlong = (ox, oz, ux, uz, reach) => {
    let best = null
    const [ex, ez] = [ox + ux * reach, oz + uz * reach]
    const seen = new Set()
    for (let i = Math.floor(Math.min(ox, ex) / KB); i <= Math.floor(Math.max(ox, ex) / KB); i++)
      for (let j = Math.floor(Math.min(oz, ez) / KB); j <= Math.floor(Math.max(oz, ez) / KB); j++)
        for (const n of kerbBuckets.get(i * 100003 + j) ?? []) {
          if (seen.has(n)) continue
          seen.add(n)
          const [[ax, az], [bx, bz]] = kerbSegs[n]
          const [sx, sz] = [bx - ax, bz - az]
          const den = ux * sz - uz * sx
          if (Math.abs(den) < 1e-6) continue
          const t = ((ax - ox) * sz - (az - oz) * sx) / den
          const v = ((ax - ox) * uz - (az - oz) * ux) / den
          if (t >= 0 && t <= reach && v >= 0 && v <= 1 && (best == null || t < best)) best = t
        }
    return best
  }
  let measured = 0, off = 0, plausible = 0, kerbed = 0
  const worst = []
  for (const s of streets) {
    const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1])
    if (len < 200) continue
    const [tx, tz] = [(s.b[0] - s.a[0]) / len, (s.b[1] - s.a[1]) / len]
    const [nx, nz] = [-tz, tx]
    const [mx, mz] = [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2]
    if (!isAsphalt(top(mx, mz))) continue
    const reach = s.lanes * 17.5 + 120
    const [k1, k2] = [kerbAlong(mx, mz, nx, nz, reach), kerbAlong(mx, mz, -nx, -nz, reach)]
    if (k1 == null || k2 == null) continue
    kerbed++
    const surveyed = (k1 + k2) / 10
    const lo = s.lanes * 3.0 - 0.5, hi = s.lanes * 3.7 + 2 * 2.4 + 0.5
    if (surveyed >= lo && surveyed <= hi) plausible++
    const [e1, e2] = [asphaltEnd(mx, mz, nx, nz, reach), asphaltEnd(mx, mz, -nx, -nz, reach)]
    if (e1 == null || e2 == null) continue
    measured++
    const drawn = (e1 + e2) / 10
    if (Math.abs(drawn - surveyed) > 1) { off++; worst.push({ name: s.name, at: [Math.round(mx), Math.round(mz)], drawn, surveyed, lanes: s.lanes }) }
  }
  const share = measured ? off / measured : 0
  const fail = share > BOUND.widthOff
  failed ||= fail
  report.widths = { kerbed, measured, off, share, plausible }
  console.log(`(d) widths: ${kerbed} street middles between surveyed kerbs, ${plausible} of them (${kerbed ? ((plausible / kerbed) * 100).toFixed(0) : 0}%) as wide as their OSM lanes at 3.0-3.7 m plus parking; ${off} of ${measured} drawn more than 1 m off the surveyed width (${(share * 100).toFixed(1)}%, bound ${BOUND.widthOff * 100}%) ${fail ? 'FAIL' : 'pass'}`)
  for (const w of worst.sort((p, q) => Math.abs(q.drawn - q.surveyed) - Math.abs(p.drawn - p.surveyed)).slice(0, 6)) console.log(`    ${w.name ?? 'unnamed'} at [${w.at}]: drawn ${w.drawn.toFixed(1)} m, surveyed ${w.surveyed.toFixed(1)} m, ${w.lanes} lanes`)
}

console.log(`${failed ? 'FAIL' : 'pass'}: release ${pointer.release.slice(0, 12)}, ${keys.size} tiles, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
const out = arg('json', null)
if (out) writeFileSync(out, JSON.stringify(report, null, 2))
process.exit(failed ? 1 : 0)

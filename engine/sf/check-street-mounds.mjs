// Lumps left on streets: lidar returns baked into a road's or a pavement's ground (#1115).
//
//   node sf/check-street-mounds.mjs [--dist dist-sf] [--core page/core.wasm] [--every 24] [--box x0,z0,x1,z1] [--json report.json] [--list 20] [--strict]
//
// It reads a built San Francisco folder through this checkout's core (`npm run core`), as sf/check-streets.mjs does,
// over a fixed citywide sample of level-0 tiles: every `--every`th tile (sorted by key; `--every 1` is the whole city,
// about 15 minutes), or every tile in `--box`. Each tile is read every 50 cm where the core draws it
// (`bay_street_probe`), with 10 m of its neighbours round it so a mound across a seam is read whole: the drawn class
// after the surveyed kerbs, the ground's top, and what stands there. A mound is counted once, in the sampled tile
// holding its peak or else the first sampled tile it reaches into.
//
// The street's surface is fitted from the street itself: the opening of the drawn ground over road and pavement
// samples drawn in asphalt or concrete (no building, no flight of steps, no bank drawn as grass) with a 6.5 m square. A plane or a steady grade is its own opening; a lump
// narrower than the square stands above it. Each lump is fitted again by a least-squares plane through the street
// samples around it, and is a mound where, against that plane:
//   - it rises 30 cm or more (twice a kerb, and over a car's ground clearance of about 15 cm: a car cannot drive it),
//   - over 1 m² or more (larger than any kerb furniture's footprint: a bollard, a hydrant, a sign post),
//   - with a side to the street round it steeper than 35% (the steepest San Francisco street is about 31.5%; no road
//     or ramp rises so). A drop to water, grass or a building is not a side: a pier's edge is not a mound.
// Kerbs (10 cm), medians and islands (pavement at kerb height) stay under 30 cm; bollards, poles and transit stops are
// fixtures, not ground, so none of them is read here.
//
// Each mound is listed with its tile, world position (metres), height, area and steepest side, whether it is on a road
// or a pavement, and whether a surveyed tree (DataSF) stands within its crown's reach (a mound there should become
// that tree, not stay a grey lump). Guard: a mound over a surveyed flight of steps or under a surveyed bridge deck is
// listed as kept (#228, #364) and not counted. A mound over 80 m² is counted and also marked `wide` (more often a
// bank the street's outline overlaps, or a real raised plaza, than a thing left on the street).
//
// Each mound is also given a class by what is round it, so what is left can be told apart:
//   - `street`: it stands on the street, with street or lower ground all round: a thing left there when the
//     survey flew (a parked truck, a crown, a pile). The core lowers these when it loads a pack (bay.rs
//     `level_street_mounds`), so on a current core this class is what that repair missed.
//   - `bank`: it runs on into ground off the street (grass, a yard, a building's plinth) as high as itself: the street's outline overlaps
//     a bank, which cutting would open into a cliff (#1114 owns the street's edge).
//   - `shore`: it meets water: paving rolling down a seawall into the bay.
//
// Bound: no mound on a street (none a driver should meet). It lists the count; exit 1 with `--strict` when over the
// bound (#1115: the bank and shore classes are still to be settled).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const here = new URL('..', import.meta.url).pathname
/** An option's value; an option given with no value after it (the end, or another `--option`) is an error. */
const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  if (at < 0) return fallback
  const v = process.argv[at + 1]
  if (v == null || v.startsWith('--')) throw Error(`--${name} takes a value`)
  return v
}
const dist = resolve(here, arg('dist', 'dist-sf'))
const corePath = resolve(here, arg('core', 'page/core.wasm'))
const boxText = arg('box', null)
if (boxText != null && !/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/.test(boxText)) throw Error('--box takes x0,z0,x1,z1 in cells, x1 > x0 and z1 > z0')
const box = boxText?.split(',').map(Number) ?? null
const every = Number(arg('every', '24'))
const listN = Number(arg('list', '20'))
if (!Number.isInteger(every) || every < 1) throw Error(`--every takes a whole number of 1 or more, not ${arg('every')}`)
if (!Number.isInteger(listN) || listN < 0) throw Error(`--list takes a whole number of 0 or more, not ${arg('list')}`)
if (box && (box.length !== 4 || box.some((v) => !Number.isFinite(v)) || box[2] <= box[0] || box[3] <= box[1])) throw Error('--box takes x0,z0,x1,z1 in cells, x1 > x0 and z1 > z0')
const strict = process.argv.includes('--strict')
const BOUND = { mounds: 0 }
const HIGH = 3 // cells: 30 cm
const AREA = 1 // m²
const STEEP = 0.35
const WIDE = 80 // m²
const S = 5 // 50 cm a sample
const R = 6 // 13 samples: a 6.5 m square
const ROAD = 0, PAVEMENT = 1, WATER = 5, STEPS = 64, BED = -30
const PAVED = new Set([6, 7]) // asphalt, concrete: what a driver reads as street (a bank drawn as grass is not)

const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)
const size = level0.size
const all = Object.keys(level0.tiles).sort()
const keys = box
  ? all.filter((k) => { const [i, j] = k.split('_').map(Number); return (i + 1) * size > box[0] && i * size < box[2] && (j + 1) * size > box[1] && j * size < box[3] })
  : all.filter((_, n) => n % every === 0)
if (!keys.length) throw Error('no level-0 tiles in this sample: nothing would be read')
const sampled = new Set(keys)

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(corePath)))).exports
if (!api.bay_street_probe) throw Error(`${corePath} has no bay_street_probe: npm run core`)
const give = (bytes, call, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} this core does not read`)
}
api.bay_begin()
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]])
  if (existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
// A tile and its eight neighbours held, so the kerbs and crowns at a tile's edge are the page's.
const held = new Map()
const hold = (key) => {
  if (!level0.tiles[key]) return
  const had = held.get(key)
  if (had) { held.delete(key); held.set(key, had); return } // a hit is the newest again, so this tile's nine stay
  if (held.size >= 30) { const [oldest, o] = held.entries().next().value; api.bay_drop(...o); held.delete(oldest) }
  const bytes = readFileSync(join(release, level0.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  held.set(key, [h[6], h[7], h[4]])
}

// A tile is read with a margin of 10 m past each edge (its neighbours are held), so a mound across a seam is one
// mound, fitted with the street on both sides. It is counted once: in the tile that holds its peak when that tile is
// in the sample, else in the first sampled tile it reaches into.
const MARGIN = 20
const T = size / S, W = T + 2 * MARGIN, N = W * W
const g = new Int16Array(N), street = new Uint8Array(N), raw = new Int16Array(N), sort = new Uint8Array(N), stem = new Uint8Array(N), what = new Uint8Array(N)
const tmp = new Int16Array(N), opened = new Int16Array(N), seen = new Uint8Array(N)
const NONE_LO = -32768, NONE_HI = 32767
/** One separable pass of a min (erode) or max (dilate) over street samples, a (2R+1) run along rows or columns. */
const pass = (src, dst, horiz, erode) => {
  const none = erode ? NONE_HI : NONE_LO
  for (let b = 0; b < W; b++) for (let a = 0; a < W; a++) {
    let m = none
    for (let d = -R; d <= R; d++) {
      const aa = horiz ? a + d : a, bb = horiz ? b : b + d
      if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
      const k = bb * W + aa, v = src[k]
      if (!street[k] || v === NONE_HI || v === NONE_LO) continue
      m = erode ? Math.min(m, v) : Math.max(m, v)
    }
    dst[b * W + a] = m
  }
}
const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
const NB = [[1, 0], [-1, 0], [0, 1], [0, -1]]

const t0 = Date.now()
const mounds = [], kept = []
let streetM2 = 0
for (const key of keys) {
  const [ti, tj] = key.split('_').map(Number)
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) hold(`${ti + di}_${tj + dj}`)
  const [x0, z0] = [ti * size - MARGIN * S, tj * size - MARGIN * S]
  for (let b = 0; b < W; b++) for (let a = 0; a < W; a++) {
    const k = b * W + a
    const at = api.bay_street_probe(x0 + a * S, z0 + b * S) // before the view: the call may grow memory
    const p = new Int32Array(api.memory.buffer, at, 8)
    const s = p[1] & 7
    g[k] = p[2]; raw[k] = p[0]; sort[k] = s; stem[k] = p[6]; what[k] = p[3]
    street[k] = p[0] >= 0 && (s === ROAD || s === PAVEMENT) && !(p[1] & 16) && p[3] !== 1 && PAVED.has(p[7] & 15) ? 1 : 0
    const inside = a >= MARGIN && b >= MARGIN && a < MARGIN + T && b < MARGIN + T
    if (inside) streetM2 += street[k] * (S / 10) ** 2
  }
  pass(g, tmp, true, true); pass(tmp, opened, false, true); pass(opened, tmp, true, false); pass(tmp, opened, false, false)
  const lump = (k) => street[k] && opened[k] !== NONE_LO && opened[k] !== NONE_HI && g[k] - opened[k] >= HIGH
  seen.fill(0)
  for (let k0 = 0; k0 < N; k0++) {
    if (seen[k0] || !lump(k0)) continue
    const comp = [], stack = [k0]
    seen[k0] = 1
    while (stack.length) {
      const c = stack.pop()
      comp.push(c)
      const a = c % W, b = (c - a) / W
      for (const [da, db] of NB) {
        const aa = a + da, bb = b + db
        if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
        const nk = bb * W + aa
        if (!seen[nk] && lump(nk)) { seen[nk] = 1; stack.push(nk) }
      }
    }
    // The street round it: a least-squares plane z = c0 + cx a + cy b, and the steepest side.
    let m = 0, sx = 0, sy = 0, sz = 0, sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0, steep = 0
    const inComp = new Set(comp)
    for (const c of comp) {
      const a = c % W, b = (c - a) / W
      for (const [da, db] of NB) {
        const aa = a + da, bb = b + db
        if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
        const nk = bb * W + aa
        if (inComp.has(nk)) continue
        if (!street[nk]) continue
        steep = Math.max(steep, (g[c] - g[nk]) / S)
        const v = g[nk]
        m++; sx += aa; sy += bb; sz += v; sxx += aa * aa; sxy += aa * bb; syy += bb * bb; sxz += aa * v; syz += bb * v
      }
    }
    if (m < 6 || steep < STEEP) continue
    const A = [[m, sx, sy], [sx, sxx, sxy], [sy, sxy, syy]], B = [sz, sxz, syz]
    const D = det3(A)
    if (Math.abs(D) < 1e-6) continue
    const [c0, cx, cy] = [0, 1, 2].map((i) => det3(A.map((row, j) => row.map((v, t) => (t === i ? B[j] : v)))) / D)
    // What is round it off the street: water (a shore), or ground as high as the mound itself (a bank, a yard or a
    // building's raised plinth the street's outline overlaps).
    let shore = false, bank = false
    for (const c of comp) {
      const a = c % W, b = (c - a) / W
      for (const [da, db] of NB) {
        const aa = a + da, bb = b + db
        if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
        const nk = bb * W + aa
        if (inComp.has(nk) || street[nk]) continue
        if ((raw[nk] & 7) === WATER || g[nk] <= BED) shore = true
        else if (g[nk] - (c0 + cx * aa + cy * bb) >= HIGH) bank = true
      }
    }
    let above = 0, top = 0, at = k0, onSteps = false, tree = false, roads = 0
    for (const c of comp) {
      const a = c % W, b = (c - a) / W
      const h = g[c] - (c0 + cx * a + cy * b)
      if (h >= HIGH) { above++; if (sort[c] === ROAD) roads++ }
      if (h > top) { top = h; at = c }
      if ((raw[c] & 7) === PAVEMENT && raw[c] & STEPS) onSteps = true // on a road the bit is rail
      if (stem[c]) tree = true
    }
    const area = above * (S / 10) ** 2
    if (area < AREA) continue
    // Counted once: in the sampled tile that holds its peak, else (its peak's tile not in the sample) in the first
    // sampled tile, by key, that it reaches into.
    const tileOf = (c) => `${ti + Math.floor(((c % W) - MARGIN) / T)}_${tj + Math.floor((Math.floor(c / W) - MARGIN) / T)}`
    const peakTile = tileOf(at)
    if (sampled.has(peakTile)) { if (peakTile !== key) continue }
    else if ([...new Set(comp.map(tileOf))].filter((t) => sampled.has(t)).sort()[0] !== key) continue
    const [x, z] = [x0 + (at % W) * S, z0 + Math.floor(at / W) * S]
    const bridge = api.bay_bridge_y(x, z, 0) > g[at] || api.bay_bridge_y(x, z, 1) > g[at]
    const m1 = {
      tile: key, at: [x / 10, g[at] / 10, z / 10], high: +(top / 10).toFixed(2), area: +area.toFixed(2), steep: +steep.toFixed(2),
      on: roads * 2 >= above ? 'road' : 'pavement', tree, wide: area > WIDE, class: shore ? 'shore' : bank ? 'bank' : 'street',
    }
    if (onSteps || bridge) kept.push({ ...m1, kept: onSteps ? 'steps' : 'bridge' })
    else mounds.push(m1)
  }
}

const count = mounds.length
const km2 = streetM2 / 1e6
const fail = count > BOUND.mounds
const by = (f) => mounds.filter(f).length
console.log(`mounds: ${count} on ${km2.toFixed(2)} km² of street in ${keys.length} tiles (${by((m) => m.on === 'road')} on roads, ${by((m) => m.on === 'pavement')} on pavements; ${by((m) => m.high >= 1)} a metre or more high; ${by((m) => m.tree)} by a surveyed tree; ${by((m) => m.wide)} wider than ${WIDE} m²), bound ${BOUND.mounds} ${fail ? (strict ? 'FAIL' : 'over (listed; --strict fails it)') : 'pass'}`)
console.log(`by class: ${by((m) => m.class === 'street')} on the street (things left there), ${by((m) => m.class === 'bank')} against a bank, ${by((m) => m.class === 'shore')} at the shore`)
console.log(`kept: ${kept.length} over surveyed steps or under a surveyed bridge deck`)
const worst = [...mounds].sort((p, q) => q.high * Math.min(q.area, WIDE) - p.high * Math.min(p.area, WIDE))
for (const m of worst.slice(0, listN))
  console.log(`    ${m.tile} at [${m.at.map((v) => v.toFixed(1))}] m: ${m.high.toFixed(1)} m high over ${m.area.toFixed(1)} m², side ${(m.steep * 100).toFixed(0)}%, on a ${m.on} (${m.class})${m.tree ? ', by a surveyed tree' : ''}${m.wide ? ', wide' : ''}`)
console.log(`${fail && strict ? 'FAIL' : 'pass'}: release ${pointer.release.slice(0, 12)}, ${keys.length} tiles, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
const out = arg('json', null)
if (out) writeFileSync(out, JSON.stringify({ release: pointer.release, tiles: keys.length, streetKm2: km2, bound: BOUND, count, mounds: worst, kept }, null, 2))
process.exit(fail && strict ? 1 : 0)

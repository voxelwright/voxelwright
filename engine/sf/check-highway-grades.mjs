// Highway grade-separation, cross-lane sidewalk, and embankment surface check (#1824).
//
//   node engine/sf/check-highway-grades.mjs --tiles <tilesDir> --graphs <graphDir> --kerbs <kerbs.bin> [--bridges <bridges.bin>] [--core engine/page/core.wasm] [--box x0,z0,x1,z1] [--json out.json]
//   node engine/sf/check-highway-grades.mjs --dist engine/dist-sf [--box x0,z0,x1,z1]
//
// Reads generated L0 tiles + kerbs.bin through engine/page/core.wasm and checks:
//   (1) No concrete/sidewalk strips cutting across active ground motorway lanes.
//   (2) No steep off-grade concrete paving or sheer cliffs on motorway embankments
//       (excluding legitimate mapped OSM sidewalks, stairs, and at-grade local sidewalks).
//   (3) No steep off-grade asphalt bleeding onto motorway embankments across grade separations.
//   (4) Legitimate steep hills and mapped staircases stay intact when their tiles are present.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const here = new URL('..', import.meta.url).pathname
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}

const ASPHALT = 6
const CONCRETE = 7
const TILE_SIZE = 2500
const MOTORWAY_HW = new Set(['motorway', 'motorway_link'])
const isGroundWay = (r) =>
  (!r.bridge || r.bridge === 'no') &&
  (!r.tunnel || r.tunnel === 'no') &&
  !(Number(r.layer) > 0 && MOTORWAY_HW.has(r.highway))

// Resolve inputs from either explicit (--tiles/--graphs/--kerbs) or --dist
let tilesDir = arg('tiles')
let graphDir = arg('graphs')
let kerbsPath = arg('kerbs')
let bridgesPath = arg('bridges')
let label = 'custom'

if (!tilesDir) {
  const dist = resolve(here, arg('dist', 'dist-sf'))
  const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
  const release = join(dist, 'sf', 'releases', pointer.release)
  tilesDir = join(release, 'tiles')
  graphDir = join(release, 'graph')
  kerbsPath ??= join(dist, 'bay', 'kerbs.bin')
  bridgesPath ??= join(dist, 'bay', 'bridges.bin')
  label = `release ${pointer.release.slice(0, 12)}`
} else {
  tilesDir = resolve(tilesDir)
  graphDir = resolve(graphDir)
  kerbsPath = kerbsPath ? resolve(kerbsPath) : null
  bridgesPath = bridgesPath ? resolve(bridgesPath) : null
  label = tilesDir
}

const box = arg('box')?.split(',').map(Number) ?? null
const inBox = (x, z) => !box || (x >= box[0] && z >= box[1] && x < box[2] && z < box[3])

// Discover available L0 tiles
const l0Dir = join(tilesDir, '0')
const tileKeys = new Set(
  readdirSync(l0Dir)
    .filter((f) => f.endsWith('.bay'))
    .map((f) => f.slice(0, -4)),
)
const tileKey = (x, z) => `${Math.floor(x / TILE_SIZE)}_${Math.floor(z / TILE_SIZE)}`

// Load core.wasm
const corePath = resolve(here, arg('core', 'page/core.wasm'))
const { instance } = await WebAssembly.instantiate(readFileSync(corePath), {})
const api = instance.exports
if (!api.surface4_at || !api.top_at) throw Error(`${corePath} missing surface4_at/top_at (run npm --prefix engine run core)`)

const give = (bytes, fn, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (fn() < 0) throw Error(`${what}: core rejected bytes`)
}
api.bay_begin()
if (kerbsPath) {
  if (!existsSync(kerbsPath)) throw Error(`missing kerbs file: ${kerbsPath}`)
  give(readFileSync(kerbsPath), api.bay_kerbs, 'kerbs.bin')
}
if (bridgesPath) {
  if (!existsSync(bridgesPath)) throw Error(`missing bridges file: ${bridgesPath}`)
  give(readFileSync(bridgesPath), api.bay_bridges, 'bridges.bin')
}

const tileMeta = new Map()
const tileClassAt = (x, z) => {
  const key = tileKey(x, z)
  const m = tileMeta.get(key)
  if (!m) return -1
  const ti = Math.floor((x - m.tx0) / m.tstep)
  const tj = Math.floor((z - m.tz0) / m.tstep)
  if (ti < 0 || ti >= m.tw || tj < 0 || tj >= m.tw) return -1
  return m.cls[tj * m.tw + ti]
}

const held = new Map()
const loadTile = (x, z) => {
  const key = tileKey(x, z)
  if (!tileKeys.has(key)) return false
  if (held.has(key)) {
    const v = held.get(key)
    held.delete(key)
    held.set(key, v)
    return true
  }
  if (held.size >= 40) {
    const [oldKey, oldArgs] = held.entries().next().value
    api.bay_drop(...oldArgs)
    held.delete(oldKey)
    tileMeta.delete(oldKey)
  }
  const bytes = readFileSync(join(l0Dir, `${key}.bay`))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  const gw = h[5], tw = h[9]
  const clsOff = 64 + gw * gw * 2 + tw * tw * 2
  tileMeta.set(key, {
    tx0: h[10],
    tz0: h[11],
    tw,
    tstep: h[8],
    cls: new Uint8Array(bytes.buffer, bytes.byteOffset + clsOff, tw * tw),
  })
  give(bytes, api.bay_load, key)
  held.set(key, [h[6], h[7], h[4]])
  return true
}

const topAt = (x, z) => (loadTile(x, z) ? api.top_at(Math.round(x), Math.round(z)) : -1)
const surfAt = (x, z) => (loadTile(x, z) ? api.surface4_at(Math.round(x), Math.round(z)) / 4.0 : NaN)

// Load street graphs
const graphFiles = readdirSync(graphDir).filter((f) => f.endsWith('.json')).sort()
const segs = new Map()
const walkSegs = []
const seenWalk = new Set()

for (const f of graphFiles) {
  const g = JSON.parse(readFileSync(join(graphDir, f), 'utf8'))
  for (const r of [...(g.roads ?? []), ...(g.closed ?? [])]) {
    if (!isGroundWay(r) || !r.line || r.line.length < 2) continue
    const way = String(r.id).split('/')[0]
    const n0 = r.nodes?.[0] ?? 0, n1 = r.nodes?.[1] ?? 1
    const flip = n0 > n1
    const key = flip ? `${way}/${n1}/${n0}` : `${way}/${n0}/${n1}`
    const a = flip ? r.line[1] : r.line[0]
    const b = flip ? r.line[0] : r.line[1]
    const cur = segs.get(key)
    if (cur) {
      if (!cur.seen.has(r.id)) {
        cur.lanes += r.lanes || 1
        cur.seen.add(r.id)
      }
    } else {
      segs.set(key, {
        way,
        a,
        b,
        lanes: r.lanes || 1,
        highway: r.highway || '',
        name: r.name || '',
        isMw: MOTORWAY_HW.has(r.highway),
        seen: new Set([r.id]),
      })
    }
  }
  for (const p of g.pavements ?? []) {
    if (seenWalk.has(p.id) || !isGroundWay(p) || !p.line || p.line.length < 2) continue
    if (!['sidewalk', 'steps', 'pedestrian'].includes(p.kind)) continue
    seenWalk.add(p.id)
    for (let i = 0; i + 1 < p.line.length; i++) walkSegs.push([p.line[i], p.line[i + 1], p.kind])
  }
}

const allRoads = [...segs.values()]
const mwRoads = allRoads.filter((r) => r.isMw)
const localRoads = allRoads.filter((r) => !r.isMw)

const BUCKET = 250
const makeGrid = (list, getAB) => {
  const map = new Map()
  for (const item of list) {
    const [a, b] = getAB(item)
    const x0 = Math.floor((Math.min(a[0], b[0]) - 200) / BUCKET)
    const x1 = Math.floor((Math.max(a[0], b[0]) + 200) / BUCKET)
    const z0 = Math.floor((Math.min(a[1], b[1]) - 200) / BUCKET)
    const z1 = Math.floor((Math.max(a[1], b[1]) + 200) / BUCKET)
    for (let gx = x0; gx <= x1; gx++) for (let gz = z0; gz <= z1; gz++) {
      const k = gx * 100003 + gz
      let arr = map.get(k)
      if (!arr) map.set(k, (arr = []))
      arr.push(item)
    }
  }
  return map
}

const localGrid = makeGrid(localRoads, (r) => [r.a, r.b])
const allGrid = makeGrid(allRoads, (r) => [r.a, r.b])
const walkGrid = makeGrid(walkSegs, (w) => [w[0], w[1]])

const proj = (px, pz, a, b) => {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2)) : 0
  const cx = a[0] + dx * t, cz = a[1] + dz * t
  return { d: Math.hypot(px - cx, pz - cz), cx, cz }
}

const nearestInGrid = (grid, px, pz, getAB) => {
  const list = grid.get(Math.floor(px / BUCKET) * 100003 + Math.floor(pz / BUCKET))
  if (!list) return null
  let best = null
  for (const item of list) {
    const [a, b] = getAB(item)
    const p = proj(px, pz, a, b)
    if (!best || p.d < best.d) best = { ...p, item }
  }
  return best
}

const slopeAt = (x, z, d = 10) => {
  const sx0 = surfAt(x - d, z), sx1 = surfAt(x + d, z)
  const sz0 = surfAt(x, z - d), sz1 = surfAt(x, z + d)
  if (![sx0, sx1, sz0, sz1].every(Number.isFinite)) return 0
  return Math.hypot((sx1 - sx0) / (2 * d), (sz1 - sz0) / (2 * d))
}

const stepMaxAt = (x, z) => {
  const c = surfAt(x, z)
  if (!Number.isFinite(c)) return 0
  let m = 0
  for (const [dx, dz] of [[5, 0], [-5, 0], [0, 5], [0, -5]]) {
    const n = surfAt(x + dx, z + dz)
    if (Number.isFinite(n)) m = Math.max(m, Math.abs(n - c))
  }
  return m
}

// ── (1) Cross-lane concrete/sidewalk strips on active ground motorways
let laneSamples = 0
let laneConcrete = 0
const laneClusters = new Map()

for (const r of mwRoads) {
  const dx = r.b[0] - r.a[0], dz = r.b[1] - r.a[1], len = Math.hypot(dx, dz)
  if (len < 10) continue
  const ux = dx / len, uz = dz / len
  const nx = -uz, nz = ux
  const laneHalf = r.highway === 'motorway' ? Math.max(40, r.lanes * 17.5 * 0.7) : Math.max(10, r.lanes * 17.5 * 0.5)
  const offsets = [-laneHalf, -laneHalf * 0.5, 0, laneHalf * 0.5, laneHalf]
  for (let s = 10; s <= len - 10; s += 15) {
    for (const o of offsets) {
      const x = Math.round(r.a[0] + ux * s + nx * o)
      const z = Math.round(r.a[1] + uz * s + nz * o)
      if (!inBox(x, z) || !tileKeys.has(tileKey(x, z))) continue
      if (api.bay_bridge_y && api.bay_bridge_y(x, z, 1) > -1e8) continue
      laneSamples++
      const k = topAt(x, z)
      const mat = k & 15
      const col = k >> 8
      // Ignore white painted lane markings (col <= 2 on ROAD) and intentional viaduct retaining-wall slopes
      // where tile class is ROAD on a steep bridge-abutment cut (slope > 45%).
      if (mat !== CONCRETE || col <= 2) continue
      const tcls = tileClassAt(x, z)
      if ((tcls & 7) === 0 && (Math.max(slopeAt(x, z, 10), slopeAt(x, z, 5)) > 0.45 || col === 8)) continue
      // Skip if a mapped local street is closer (e.g. off-ramp terminal curb)
      const loc = nearestInGrid(localGrid, x, z, (q) => [q.a, q.b])
      if (loc && loc.d < Math.abs(o) + 20) continue
      laneConcrete++
      const ck = `${Math.floor(x / 400)}_${Math.floor(z / 400)}`
      const c = laneClusters.get(ck) ?? { n: 0, x, z, name: r.name || r.way }
      c.n++
      laneClusters.set(ck, c)
    }
  }
}

// ── (2) & (3) Steep off-grade embankment concrete (including sheer ends) and off-grade asphalt near motorways
let bankSamples = 0
let bankConcrete = 0
let bankSheerConcrete = 0
let bankAsphalt = 0
const bankConcreteClusters = new Map()
const bankAsphaltClusters = new Map()
const visited = new Set()

for (const r of mwRoads) {
  const dx = r.b[0] - r.a[0], dz = r.b[1] - r.a[1], len = Math.hypot(dx, dz)
  if (len < 10) continue
  const ux = dx / len, uz = dz / len
  const nx = -uz, nz = ux
  for (let s = 0; s <= len; s += 20) {
    for (let o = -250; o <= 250; o += 20) {
      const x = Math.round((r.a[0] + ux * s + nx * o) / 20) * 20
      const z = Math.round((r.a[1] + uz * s + nz * o) / 20) * 20
      const vk = `${x}_${z}`
      if (visited.has(vk)) continue
      visited.add(vk)
      if (!inBox(x, z) || !tileKeys.has(tileKey(x, z))) continue
      const k = topAt(x, z)
      if (k < 0) continue
      const mat = k & 15
      if (mat !== CONCRETE && mat !== ASPHALT) continue
      bankSamples++

      const sl = slopeAt(x, z)
      if (sl <= 0.28) continue
      const y = surfAt(x, z)
      if (!Number.isFinite(y)) continue

      // Check elevation gap against ALL ground roads within 18 m (so legitimate steep hills stay at-grade!).
      const nearAll = allGrid.get(Math.floor(x / BUCKET) * 100003 + Math.floor(z / BUCKET)) ?? []
      let minDy = Infinity
      for (const rd of nearAll) {
        const p = proj(x, z, rd.a, rd.b)
        const reach = rd.isMw ? (rd.lanes * 17.5 + 40) : (Math.max(50, rd.lanes * 17.5 + 35) + 55)
        if (p.d > reach) continue
        const ya = surfAt(p.cx, p.cz)
        if (Number.isFinite(ya)) minDy = Math.min(minDy, Math.abs(y - ya))
      }
      if (minDy <= 6.5) continue // at-grade with a road (e.g. steep SF hill or local sidewalk)

      // Skip mapped OSM sidewalks/stairs
      const wk = nearestInGrid(walkGrid, x, z, (w) => [w[0], w[1]])
      if (wk && wk.d <= 35) continue

      const ck = `${Math.floor(x / 400)}_${Math.floor(z / 400)}`
      const tcls = tileClassAt(x, z)
      const tsort = tcls >= 0 ? tcls & 7 : -1
      // Flag steep off-grade embankment sidewalk/pavement concrete (tile PAVEMENT or kerb-overridden ROAD),
      // leaving intentional viaduct YARD retaining walls (query.rs apply_steep_slope) out of sidewalk failures.
      if (mat === CONCRETE && (k >> 8) > 2 && tsort !== 6 && !(tsort === 0 && sl > 0.45)) {
        bankConcrete++
        const sheer = stepMaxAt(x, z) >= 4.5
        if (sheer) bankSheerConcrete++
        const c = bankConcreteClusters.get(ck) ?? { n: 0, sheer: 0, x, z, maxSlope: 0, maxDy: 0 }
        c.n++
        if (sheer) c.sheer++
        c.maxSlope = Math.max(c.maxSlope, sl)
        c.maxDy = Math.max(c.maxDy, minDy)
        bankConcreteClusters.set(ck, c)
      } else if (mat === ASPHALT && sl > 0.30 && minDy > 8.0) {
        bankAsphalt++
        const c = bankAsphaltClusters.get(ck) ?? { n: 0, x, z, maxSlope: 0, maxDy: 0 }
        c.n++
        c.maxSlope = Math.max(c.maxSlope, sl)
        c.maxDy = Math.max(c.maxDy, minDy)
        bankAsphaltClusters.set(ck, c)
      }
    }
  }
}

// ── (4) Legitimate steep hills & staircases preserved (checked whenever their tiles exist)
const CONTROLS = [
  { name: 'Filbert St 31% hill carriageway', line: [525277, 659688, 525563, 659648], wantMat: ASPHALT, minShare: 0.7 },
  { name: 'Telegraph Hill mapped steps (551.7_4183.5)', line: [523452, 662502, 523405, 662198], wantMat: CONCRETE, minShare: 0.5 },
  { name: 'Vermont St approach (22nd & Vermont)', line: [525068, 709864, 525122, 709981], wantMat: ASPHALT, minShare: 0.7 },
  { name: 'San Bruno Ave approach (near Mariposa)', line: [523694, 701963, 523708, 702165], wantMat: ASPHALT, minShare: 0.7 },
]
const controlResults = []
let failedControls = 0
for (const ctrl of CONTROLS) {
  const [ax, az, bx, bz] = ctrl.line
  if (!inBox(ax, az) || !tileKeys.has(tileKey(ax, az)) || !tileKeys.has(tileKey(bx, bz))) continue
  const len = Math.hypot(bx - ax, bz - az)
  let total = 0, ok = 0
  for (let s = 0; s <= len; s += 15) {
    const x = Math.round(ax + ((bx - ax) * s) / len)
    const z = Math.round(az + ((bz - az) * s) / len)
    const mat = topAt(x, z) & 15
    total++
    if (mat === ctrl.wantMat) ok++
  }
  const share = total ? ok / total : 0
  const pass = share >= ctrl.minShare
  if (!pass) failedControls++
  controlResults.push({ name: ctrl.name, ok, total, share: +share.toFixed(2), pass })
}

const failingLane = [...laneClusters.values()].filter((c) => c.n >= 3).sort((a, b) => b.n - a.n)
const failingBankConcrete = [...bankConcreteClusters.values()].filter((c) => c.n >= 4).sort((a, b) => b.n - a.n)
const failingBankAsphalt = [...bankAsphaltClusters.values()].filter((c) => c.n >= 4).sort((a, b) => b.n - a.n)

console.log(`check-highway-grades (${label}): ${tileKeys.size} L0 tiles`)
console.log(`  (1) cross-lane motorway concrete: ${laneConcrete}/${laneSamples} samples, ${failingLane.length} failing clusters (>=3):`)
for (const c of failingLane.slice(0, 15)) console.log(`      ${c.n} at [${c.x}, ${c.z}] (${c.name})`)
console.log(`  (2) steep off-grade motorway embankment concrete: ${bankConcrete} (${bankSheerConcrete} sheer) / ${bankSamples} samples, ${failingBankConcrete.length} failing clusters (>=4):`)
for (const c of failingBankConcrete.slice(0, 15)) console.log(`      ${c.n} (${c.sheer} sheer) at [${c.x}, ${c.z}] maxSlope=${(c.maxSlope * 100).toFixed(0)}% maxDy=${(c.maxDy / 10).toFixed(1)}m`)
console.log(`  (3) steep off-grade motorway embankment asphalt: ${bankAsphalt}/${bankSamples} samples, ${failingBankAsphalt.length} failing clusters (>=4):`)
for (const c of failingBankAsphalt.slice(0, 15)) console.log(`      ${c.n} at [${c.x}, ${c.z}] maxSlope=${(c.maxSlope * 100).toFixed(0)}% maxDy=${(c.maxDy / 10).toFixed(1)}m`)
console.log(`  (4) legitimate controls (${controlResults.length} checked, ${failedControls} failed):`)
for (const c of controlResults) console.log(`      ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}: ${c.ok}/${c.total} (${Math.round(c.share * 100)}%)`)

const outJson = arg('json')
if (outJson) {
  writeFileSync(
    outJson,
    JSON.stringify(
      {
        label,
        tiles: tileKeys.size,
        laneConcrete,
        laneSamples,
        failingLane,
        bankConcrete,
        bankSheerConcrete,
        failingBankConcrete,
        bankAsphalt,
        failingBankAsphalt,
        controlResults,
      },
      null,
      2,
    ),
  )
}

const totalFails = failingLane.length + failingBankConcrete.length + failingBankAsphalt.length + failedControls
console.log(`${totalFails ? 'FAIL' : 'pass'}: ${failingLane.length} cross-lane clusters, ${failingBankConcrete.length} embankment-concrete clusters, ${failingBankAsphalt.length} embankment-asphalt clusters, ${failedControls} failed controls`)
process.exit(totalFails ? 1 : 0)

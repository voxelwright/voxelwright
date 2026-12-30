// Highway grade-separation, cross-lane sidewalk, and embankment surface check (#1824).
//
//   node engine/sf/check-highway-grades.ts --tiles <tilesDir> --graphs <graphDir> --kerbs <kerbs.bin> --bridges <bridges.bin> [--core engine/page/core.wasm] [--box x0,z0,x1,z1] [--json out.json]
//   node engine/sf/check-highway-grades.ts --dist engine/dist-sf [--require-footbridge] [--box x0,z0,x1,z1]
//
// Reads generated L0 tiles + kerbs.bin through engine/page/core.wasm and checks:
//   (1) No concrete/sidewalk strips cutting across active ground motorway lanes.
//   (2) No steep off-grade concrete paving or sheer cliffs on motorway embankments
//       (excluding legitimate mapped OSM sidewalks, stairs, and at-grade local sidewalks).
//   (3) No steep off-grade asphalt bleeding onto motorway embankments across grade separations.
//   (4) Legitimate steep hills and mapped staircases, local approaches, walking routes and surveyed kerbs remain intact.
import { parseArgs } from 'node:util'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CoreFullExports } from '../page/core-abi.d.ts'
import type { ReleasePointer } from './place-rules.ts'
import type { Line, Point } from './road-surface.ts'
import type { ClassGrid, LoadedTile } from './shapes.ts'

const here = new URL('..', import.meta.url).pathname
const { values: options } = parseArgs({
  options: {
    dist: { type: 'string' },
    tiles: { type: 'string' },
    graphs: { type: 'string' },
    kerbs: { type: 'string' },
    bridges: { type: 'string' },
    core: { type: 'string' },
    box: { type: 'string' },
    json: { type: 'string' },
    'require-footbridge': { type: 'boolean' },
  },
})
const arg = <T extends string | null = null>(name: Exclude<keyof typeof options, 'require-footbridge'>, fallback = null as T): string | T => options[name] ?? fallback

const ASPHALT = 6
const CONCRETE = 7
const TILE_SIZE = 2500
/** A way of a street graph with how it lies, in OSM's words. Reading a graph below refuses one that leaves any of these out. */
interface LevelledWay { id: string; bridge: string; tunnel: string; layer: string; /** Of a road. */ highway?: string; line?: Point[] }
interface LevelledRoad extends LevelledWay { nodes?: [from: number, to: number]; lanes?: number; name?: string }
/** One square's graph from a transport survey (bay/street_graph.py `check_transport`). */
interface TransportGraph { transportVersion?: number; roads: LevelledRoad[]; closed: LevelledRoad[]; pavements: (LevelledWay & { kind: string })[]; crossings: LevelledWay[] }
const MOTORWAY_HW = new Set<string | undefined>(['motorway', 'motorway_link'])
const isGroundWay = (r: LevelledWay) =>
  r.bridge === 'no' && r.tunnel === 'no' &&
  !(Number(r.layer) > 0 && MOTORWAY_HW.has(r.highway))

// Resolve inputs from explicit survey and tile paths or --dist
let tilesDir = arg('tiles')
let graphDir = arg('graphs')
let kerbsPath = arg('kerbs')
let bridgesPath = arg('bridges')
let label = 'custom'

if ([tilesDir, graphDir, kerbsPath, bridgesPath].some(v => v !== null)) {
  if (arg('dist') || !tilesDir || !graphDir || !kerbsPath || !bridgesPath)
    throw Error('Use --dist alone or supply --tiles, --graphs, --kerbs and --bridges together')
  label = resolve(tilesDir)
} else {
  const dist = resolve(arg('dist', join(here, 'dist-sf')))
  const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
  const release = join(dist, 'sf', 'releases', pointer.release)
  tilesDir = join(release, 'tiles')
  graphDir = join(release, 'graph')
  kerbsPath = join(dist, 'bay', 'kerbs.bin')
  bridgesPath = join(dist, 'bay', 'bridges.bin')
  label = `release ${pointer.release.slice(0, 12)}`
}

const corridor = [523000, 701500, 526500, 711000]
const box = arg('box')?.split(',').map(Number) ?? corridor
if (box.length !== 4 || !box.every(Number.isSafeInteger) || box[0] > corridor[0] || box[1] > corridor[1] ||
    box[2] < corridor[2] || box[3] < corridor[3] || arg('box')?.split(',').some((v) => !v.trim()))
  throw Error('--box must cover the full Hwy 101 corridor (523000,701500,526500,711000)')
const inBox = (x: number, z: number) => x >= box[0] && z >= box[1] && x < box[2] && z < box[3]

// Discover available L0 tiles
const l0Dir = join(tilesDir, '0')
const tileKeys = new Set(
  readdirSync(l0Dir)
    .filter((f) => f.endsWith('.bay'))
    .map((f) => f.slice(0, -4)),
)
const tileKey = (x: number, z: number) => `${Math.floor(x / TILE_SIZE)}_${Math.floor(z / TILE_SIZE)}`

// Check the whole box, including tiles with no motorway centreline. A partial recut
// once reported a pass while leaving eight clusters in the two missing middle tiles.
for (let i = Math.floor(box[0] / TILE_SIZE); i * TILE_SIZE < box[2]; i++) {
  for (let j = Math.floor(box[1] / TILE_SIZE); j * TILE_SIZE < box[3]; j++) {
    if (!tileKeys.has(`${i}_${j}`)) throw Error(`missing L0 tile ${i}_${j}`)
  }
}

// Load street graphs
const graphFiles = readdirSync(graphDir).filter((f) => f.endsWith('.json')).sort()
for (const square of ['551.7_4178.5', '551.7_4179.5']) {
  if (!graphFiles.includes(square + '.json')) throw Error(`missing corridor graph ${square}`)
}
let viaduct = false, footbridge = false
/** A ground road between two OSM nodes, with the lanes of both ways. */
interface Road { way: string; a: Point; b: Point; lanes: number; highway: string; name: string; isMw: boolean; seen: Set<string> }
const segs = new Map<string, Road>()
const walkSegs: [...ends: Line, kind: string][] = []
const seenWalk = new Set<string>()

for (const f of graphFiles) {
  const g: TransportGraph = JSON.parse(readFileSync(join(graphDir, f), 'utf8'))
  for (const field of ['roads', 'closed', 'pavements', 'crossings'] satisfies (keyof TransportGraph)[]) {
    if (!Array.isArray(g[field])) throw Error(`${f}: missing ${field}`)
    for (const edge of g[field]) {
      if (!edge.bridge || !edge.tunnel || !/^-?\d+$/.test(edge.layer) ||
          ((field === 'roads' || field === 'closed') && !edge.highway))
        throw Error(`${f}: missing transport tags for ${edge.id}, rebuild the graph`)
    }
  }
  if (g.transportVersion !== 1) throw Error(f + ': unverified transport survey')
  // Known surveyed bridges catch stale graphs that wrote 'no' on every way.
  viaduct ||= g.roads.some((r) => r.id.startsWith('8915254/') && r.bridge === 'yes')
  footbridge ||= g.pavements.some((p) => p.id.startsWith('402330361/') && p.bridge === 'yes')
  for (const r of [...g.roads, ...g.closed]) {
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

if (!viaduct || !footbridge) throw Error('missing surveyed motorway viaduct or 22nd Street footbridge')

// Load core.wasm
const corePath = resolve(arg('core', join(here, 'page/core.wasm')))
const { instance } = await WebAssembly.instantiate(readFileSync(corePath), {})
const api = instance.exports as unknown as CoreFullExports /* what core.wasm exports when it is built with every feature, as `npm run core` does; the next line refuses one without its probes */
if (!api.surface4_at || !api.top_at || !api.bay_bridge_y || !api.bay_street_probe || !api.feet_at || !api.world_kind || !api.ground_at)
  throw Error(`${corePath} missing street or bridge probes (run npm --prefix engine run core)`)

const give = (bytes: Uint8Array, fn: () => number, what: string) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (!(fn() > 0)) throw Error(`${what}: empty or rejected by the core`)
}
api.bay_begin()
give(readFileSync(kerbsPath), api.bay_kerbs, 'kerbs.bin')
give(readFileSync(bridgesPath), api.bay_bridges, 'bridges.bin')
if (api.bay_bridge_y(524030, 700000, 1) < 0) throw Error('bridges.bin is missing the Central Freeway viaduct')

const tileMeta = new Map<string, ClassGrid>()
const tileClassAt = (x: number, z: number) => {
  const key = tileKey(x, z)
  const m = tileMeta.get(key)
  if (!m) return -1
  const ti = Math.floor((x - m.tx0) / m.tstep)
  const tj = Math.floor((z - m.tz0) / m.tstep)
  if (ti < 0 || ti >= m.tw || tj < 0 || tj >= m.tw) return -1
  return m.cls[tj * m.tw + ti]
}

const held = new Map<string, LoadedTile>()
const loadTile = (x: number, z: number) => {
  const key = tileKey(x, z)
  if (!tileKeys.has(key)) throw Error(`missing L0 tile ${key} at [${x}, ${z}]`)
  if (held.has(key)) {
    const v = held.get(key)!
    held.delete(key)
    held.set(key, v)
    return
  }
  if (held.size >= 40) {
    const [oldKey, oldArgs] = held.entries().next().value!
    api.bay_drop(...oldArgs)
    held.delete(oldKey)
    tileMeta.delete(oldKey)
  }
  const bytes = readFileSync(join(l0Dir, `${key}.bay`))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  if (h[1] !== Math.floor(x / TILE_SIZE) * TILE_SIZE || h[2] !== Math.floor(z / TILE_SIZE) * TILE_SIZE ||
      h[3] !== TILE_SIZE || h[4] !== 10 || h[8] !== 5) throw Error(`wrong L0 tile header for ${key}`)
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
}

function topAt(x: number, z: number) {
  loadTile(x, z)
  return api.top_at(x, z)
}

function surfAt(x: number, z: number) {
  x = Math.round(x)
  z = Math.round(z)
  loadTile(x, z)
  return api.surface4_at(x, z) / 4
}

const allRoads = [...segs.values()]
const mwRoads = allRoads.filter((r) => r.isMw)
const localRoads = allRoads.filter((r) => !r.isMw)

const BUCKET = 250
/** The two ends of an item of a grid. */
type EndsOf<T> = (item: T) => Line
const makeGrid = <T>(list: readonly T[], getAB: EndsOf<T>) => {
  const map = new Map<number, T[]>()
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

const proj = (px: number, pz: number, a: number[], b: number[]) => {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2)) : 0
  const cx = a[0] + dx * t, cz = a[1] + dz * t
  return { d: Math.hypot(px - cx, pz - cz), cx, cz }
}

const nearestInGrid = <T>(grid: ReadonlyMap<number, T[]>, px: number, pz: number, getAB: EndsOf<T>) => {
  const list = grid.get(Math.floor(px / BUCKET) * 100003 + Math.floor(pz / BUCKET))
  if (!list) return null
  let best: (ReturnType<typeof proj> & { item: T }) | null = null
  for (const item of list) {
    const [a, b] = getAB(item)
    const p = proj(px, pz, a, b)
    if (!best || p.d < best.d) best = { ...p, item }
  }
  return best
}

const slopeAt = (x: number, z: number, d = 10) => {
  const sx0 = surfAt(x - d, z), sx1 = surfAt(x + d, z)
  const sz0 = surfAt(x, z - d), sz1 = surfAt(x, z + d)
  if (![sx0, sx1, sz0, sz1].every(Number.isFinite)) return 0
  return Math.hypot((sx1 - sx0) / (2 * d), (sz1 - sz0) / (2 * d))
}

const stepMaxAt = (x: number, z: number) => {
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
const pins = [[525216, 709943], [525159, 709866], [525372, 709460], [525562, 709776], [524266, 708674], [523821, 702348]]
const axisGaps: number[][] = []
let axisSamples = 0
let laneSamples = 0
let laneConcrete = 0
/** A 40 m square with bad samples: how many, and where the first is. */
interface Cluster { n: number; x: number; z: number }
interface BankCluster extends Cluster { maxSlope: number; maxDy: number }
const laneClusters = new Map<string, Cluster & { name: string }>()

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
      if (!inBox(x, z)) continue
      if (api.bay_bridge_y(x, z, 1) > -1e8) continue
      laneSamples++
      const k = topAt(x, z)
      const mat = k & 15
      if (o === 0) {
        axisSamples++
        if ((tileClassAt(x, z) & 7) !== 0) axisGaps.push([x, z])
      }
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
const yardClusters = new Map<string, BankCluster & { sheer: number }>()
const bankConcreteClusters = new Map<string, BankCluster & { sheer: number }>()
const bankAsphaltClusters = new Map<string, BankCluster>()
const visited = new Set<string>()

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
      if (!inBox(x, z)) continue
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
      if (mat === CONCRETE && (k >> 8) > 2 && !(tsort === 0 && sl > 0.45)) {
        const clusters = tsort === 6 ? yardClusters : bankConcreteClusters
        const sheer = stepMaxAt(x, z) >= 4.5
        if (clusters === bankConcreteClusters) {
          bankConcrete++
          if (sheer) bankSheerConcrete++
        }
        const c = clusters.get(ck) ?? { n: 0, sheer: 0, x, z, maxSlope: 0, maxDy: 0 }
        c.n++
        if (sheer) c.sheer++
        c.maxSlope = Math.max(c.maxSlope, sl)
        c.maxDy = Math.max(c.maxDy, minDy)
        clusters.set(ck, c)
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

// ── (4) Controls are mandatory even with --box. Read drawn surfaces for routes
// and kerbs, raw classes where paint and kerb overrides can hide lost carriageway.
if (!axisSamples || !bankSamples) throw Error('empty motorway or embankment sample')
const pinResults = pins.map(([x, z]) => {
  const nearby = mwRoads.some(r => proj(x, z, r.a, r.b).d <= 250)
  if (!nearby) throw Error(`no mapped ground motorway near pin [${x}, ${z}]`)
  return { x, z, mat: topAt(x, z) & 15, height: surfAt(x, z) }
})
const yard = [...yardClusters.values()].sort((a, b) => b.n - a.n)
const drawnAt = (x: number, z: number) => {
  loadTile(x, z)
  const ptr = api.bay_street_probe(x, z)
  if (!ptr) throw Error(`no street probe at [${x}, ${z}]`)
  const drawn = new Int32Array(api.memory.buffer, ptr, 8)[1]
  if (drawn < 0) throw Error(`no surface at [${x}, ${z}]`)
  return drawn & 7
}
/** A line that has to stay as it is: walked cell by cell (`walk` lists the surfaces it may have), or read for the tile's own class (`raw`) or the drawn material. */
interface Control { name: string; line: number[]; walk?: number[]; raw?: number; wantMat?: number; minShare: number }
const CONTROLS: Control[] = [
  { name: '22nd St west approach', line: [525191, 709951, 525122, 709981], walk: [0, 1], minShare: 1 },
  { name: '22nd St east approach', line: [525711, 709810, 525928, 709787], walk: [1], minShare: 1 },
  { name: '16th St signal crossing', line: [536388, 698830, 536401, 698960], walk: [0, 1, 6], minShare: 1 },
  { name: 'Montgomery St axis', line: [524259, 660399, 524183, 659945], raw: 0, minShare: 1 },
  { name: 'Calhoun Terrace axis', line: [525078, 661383, 524997, 660894], raw: 0, minShare: 1 },
  { name: 'Green St axis', line: [524906, 661873, 524547, 661942], raw: 0, minShare: 1 },
  { name: 'Yard under Central Freeway', line: [524030, 700000, 524035, 700000], raw: 6, minShare: 1 },
  { name: 'San Bruno sidewalk', line: [523637, 702358, 523637, 702338], walk: [1], minShare: 1 },
  { name: '16th St sidewalk west', line: [536361, 698963, 536401, 698960], walk: [1], minShare: 1 },
  { name: '16th St sidewalk bend', line: [536401, 698960, 536440, 698989], walk: [1], minShare: 1 },
  { name: 'Filbert St 31% hill carriageway', line: [525277, 659688, 525563, 659648], wantMat: ASPHALT, minShare: 0.7 },
  { name: 'Telegraph Hill mapped steps (551.7_4183.5)', line: [523452, 662502, 523405, 662198], wantMat: CONCRETE, minShare: 0.5 },
  { name: 'Vermont St approach (22nd & Vermont)', line: [525068, 709864, 525122, 709981], wantMat: ASPHALT, minShare: 0.7 },
  { name: 'San Bruno Ave approach (near Mariposa)', line: [523694, 701963, 523708, 702165], wantMat: ASPHALT, minShare: 0.7 },
]
const controlResults: { name: string; ok: number; total: number; share: number; pass: boolean }[] = []
let failedControls = 0
for (const ctrl of CONTROLS) {
  const [ax, az, bx, bz] = ctrl.line
  const len = Math.hypot(bx - ax, bz - az)
  let total = 0, ok = 0
  let lastY: number | undefined
  for (let s = 0; s <= len; s += ctrl.walk ? 1 : ctrl.raw != null ? 5 : 15) {
    const x = Math.round(ax + ((bx - ax) * s) / len)
    const z = Math.round(az + ((bz - az) * s) / len)
    const mat = topAt(x, z) & 15
    total++
    if (ctrl.walk) {
      const y = surfAt(x, z)
      // Permit one 20 cm stair riser, never a sheer end or a break in the hard surface.
      if (ctrl.walk.includes(drawnAt(x, z)) && (mat === CONCRETE || mat === ASPHALT) &&
          (lastY == null || Math.abs(y - lastY) <= 2)) ok++
      lastY = y
    } else if (ctrl.raw != null ? (tileClassAt(x, z) & 7) === ctrl.raw : mat === ctrl.wantMat) ok++
  }
  const share = total ? ok / total : 0
  const pass = share >= ctrl.minShare
  if (!pass) failedControls++
  controlResults.push({ name: ctrl.name, ok, total, share: +share.toFixed(2), pass })
}

// The road is west of both surveyed north-south kerbs. A lost or reversed
// run moves this boundary even when the underlying tile still has a road.
for (const [name, x, z, dx, dz] of [
  ['Boutwell St', 523799, 733995, 1, 0], ['Powell St', 520553, 673398, 1, 0],
  ['Underpass', 524005, 699973, 0, 1],
] satisfies [name: string, x: number, z: number, dx: number, dz: number][]) {
  const pass = drawnAt(x - dx, z - dz) === 0 && drawnAt(x + dx, z + dz) === 1
  if (!pass) failedControls++
  controlResults.push({ name: name + ' kerb', ok: +pass, total: 1, share: +pass, pass })
}

// A surface probe sees through the post at the south end of the crossing.
// Require room for an 80 cm wide, 1.8 m high walk on at least one side.
let openWidth = 0, widest = 0
for (let x = 536391; x <= 536409; x++) {
  let clear = true, lastFeet: number | undefined
  for (let z = 698935; z <= 698961 && clear; z++) {
    loadTile(x, z)
    const ground = api.ground_at(x, z), feet = api.feet_at(x, z)
    if (lastFeet != null && Math.abs(feet - lastFeet) > 2) clear = false
    lastFeet = feet
    for (let h = 2; h <= 18; h++) {
      if (api.world_kind(x, ground + h, z)) { clear = false; break }
    }
  }
  openWidth = clear ? openWidth + 1 : 0
  widest = Math.max(widest, openWidth)
}
if (widest < 8) failedControls++
controlResults.push({ name: '16th St clear width past post (10 cm strips)', ok: widest, total: 19,
  share: +(widest / 19).toFixed(2), pass: widest >= 8 })

// The approach paths and the graph tag can both pass with no bridge in the
// pack. Follow way 402330361 across both carriageways, clear of the ramps.
const span = { samples: 0, missing: 0, steps: 0 }
let previousDeck: number | undefined
const [westX, westZ, eastX, eastZ] = [525290, 710002, 525540, 709887]
const intervals = Math.ceil(Math.hypot(eastX - westX, eastZ - westZ))
for (let i = 0; i <= intervals; i++) {
  const x = westX + Math.round((eastX - westX) * i / intervals)
  const z = westZ - Math.round((westZ - eastZ) * i / intervals)
  const y = api.bay_bridge_y(x, z, 1)
  span.samples++
  if (y <= surfAt(x, z)) {
    span.missing++
    previousDeck = undefined
  } else {
    if (previousDeck != null && Math.abs(y - previousDeck) > 2) span.steps++
    previousDeck = y
  }
}
const brokenSpan = span.missing > 0 || span.steps > 0
const failSpan = options['require-footbridge'] && brokenSpan

// The mapped crossing touches a yard/pavement seam east of its axis (#1826).
// Report the single-cell rise separately from route continuity and surveyed kerbs.
const crossingStepCm = 10 * (surfAt(536406, 698950) - surfAt(536406, 698949))
const failingLane = [...laneClusters.values()].filter((c) => c.n >= 3).sort((a, b) => b.n - a.n)
const failingBankConcrete = [...bankConcreteClusters.values()].filter((c) => c.n >= 4 || c.sheer > 0).sort((a, b) => b.n - a.n)
const failingBankAsphalt = [...bankAsphaltClusters.values()].filter((c) => c.n >= 4).sort((a, b) => b.n - a.n)

console.log(`check-highway-grades (${label}): ${tileKeys.size} L0 tiles`)
console.log(`  ${pinResults.length} pins, ${axisGaps.length}/${axisSamples} missing motorway axis samples`)
for (const [x, z] of axisGaps.slice(0, 10)) console.log(`    missing road at [${x}, ${z}]`)
console.log(`  (1) cross-lane motorway concrete: ${laneConcrete}/${laneSamples} samples, ${failingLane.length} failing clusters (>=3):`)
for (const c of failingLane.slice(0, 15)) console.log(`      ${c.n} at [${c.x}, ${c.z}] (${c.name})`)
console.log(`  (2) steep off-grade motorway embankment concrete: ${bankConcrete} (${bankSheerConcrete} sheer) / ${bankSamples} samples, ${failingBankConcrete.length} failing clusters (>=4 or any sheer):`)
for (const c of failingBankConcrete.slice(0, 15)) console.log(`      ${c.n} (${c.sheer} sheer) at [${c.x}, ${c.z}] maxSlope=${(c.maxSlope * 100).toFixed(0)}% maxDy=${(c.maxDy / 10).toFixed(1)}m`)
console.log(`  steep yard concrete (diagnostic): ${yard.reduce((n, c) => n + c.n, 0)} samples, ${yard.reduce((n, c) => n + c.sheer, 0)} sheer`)
for (const c of yard.filter(c => c.n >= 4)) console.log(`      ${c.n} (${c.sheer} sheer) at [${c.x}, ${c.z}]`)
console.log(`  (3) steep off-grade motorway embankment asphalt: ${bankAsphalt}/${bankSamples} samples, ${failingBankAsphalt.length} failing clusters (>=4):`)
for (const c of failingBankAsphalt.slice(0, 15)) console.log(`      ${c.n} at [${c.x}, ${c.z}] maxSlope=${(c.maxSlope * 100).toFixed(0)}% maxDy=${(c.maxDy / 10).toFixed(1)}m`)
console.log(`  22nd St footbridge (${failSpan ? 'FAIL' : brokenSpan ? 'missing or broken' : 'ok'}): ${span.missing}/${span.samples} missing deck samples, ${span.steps} steps above 20 cm`)
console.log(`  16th St yard-to-pavement rise at [536406, 698949]: ${crossingStepCm} cm`)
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
        crossingStepCm,
        footbridge: span,
        pinResults,
        axisSamples,
        axisGaps,
        yard,
        laneConcrete,
        laneSamples,
        failingLane,
        bankSamples,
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

const totalFails = axisGaps.length + failingLane.length + failingBankConcrete.length + failingBankAsphalt.length + failedControls + (failSpan ? 1 : 0)
console.log(`${totalFails ? 'FAIL' : 'pass'}: ${failingLane.length} cross-lane clusters, ${failingBankConcrete.length} embankment-concrete clusters, ${failingBankAsphalt.length} embankment-asphalt clusters, ${axisGaps.length} axis gaps, ${failedControls} failed controls${failSpan ? ', broken footbridge' : ''}`)
process.exit(totalFails ? 1 : 0)

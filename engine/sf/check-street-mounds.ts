// Lumps left on streets: lidar returns baked into a road's or a sidewalk's ground (#1115).
//
//   node sf/check-street-mounds.ts [--dist dist-sf] [--every 24] [--box x0,z0,x1,z1] [--json report.json] [--list 20] [--baseline before.json] [--no-regressions] [--strict]
//
// Reads a built San Francisco folder through this checkout's core (`npm run core`) over a citywide sample of
// level-0 tiles: every `--every`th tile (sorted by key; `--every 1` is the whole city), or every tile in `--box`.
// Each tile is sampled every 50 cm via `bay_street_probe` with a 15 m neighbour margin so mounds across tile seams
// are read whole and counted once.
//
// Surface model: surveyed street corridors (OSM ground carriageways from `manifest.graph` + oriented surveyed kerbs
// from `bay/kerbs.bin` + surveyed OSM sidewalks), rather than blind 2D morphological opening:
//   1. Split-level parallel roads (e.g. Market St / Grand View Ave) are segmented by surveyed kerbs and road edges so
//      one road never bleeds into a neighbouring level.
//   2. Along every ground OSM road chain (and every surveyed kerb/sidewalk strip), an asymmetric 1D smoothing spline
//      (Huber/IRLS penalised least squares, max grade <= 32%, bounded cross-slope <= 18%) follows smooth convex hill
//      crests without shaving them while bridging localised upward lumps and resisting potholes.
//   3. Sidewalk-tree blind spot: within the surveyed 3 m sidewalk strip behind a kerb, leafy mounds that aerial NAIP
//      NIR classified as `GRASS` are checked alongside `PAVEMENT` so trees baked into the DEM are never hidden.
//   4. Separation of classes: true street-corridor defects (carriageway + surveyed sidewalk strip, bound = 0) are
//      reported separately from off-corridor `lots == 0` hillside bank overlaps (`banks`) and kept surveyed structures
//      (`kept`: steps, bridges and bridge abutments).
//   5. Regression guard (`--baseline <before.json>`): detects both fresh mounds and fresh potholes against a baseline
//      run so a repair must produce 0 fresh mounds and 0 new potholes (`--no-regressions` or `--strict` exits 1).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CoreFullExports } from '../page/core-abi.d.ts'
import type { ReleasePointer } from './place-rules.ts'
import type { Point } from './road-surface.ts'
import type { CityManifest, CoreFile, LoadedTile, SurveyedGraph, SurveyedWalk, Vec3 } from './shapes.ts'

const here = new URL('..', import.meta.url).pathname
/** An option's value; an option given with no value after it (the end, or another `--option`) is an error. */
const arg = <T extends string | null | undefined>(name: string, fallback?: T): string | T => {
  const at = process.argv.indexOf(`--${name}`)
  if (at < 0) return fallback as T // left out, T may be undefined
  const v = process.argv[at + 1]
  if (v == null || v.startsWith('--')) throw Error(`--${name} takes a value`)
  return v
}
const dist = resolve(here, arg('dist', 'dist-sf'))
const boxText = arg('box', null)
if (boxText != null && !/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/.test(boxText)) throw Error('--box takes x0,z0,x1,z1 in cells, x1 > x0 and z1 > z0')
const box = boxText?.split(',').map(Number) ?? null
const every = Number(arg('every', '24'))
const listN = Number(arg('list', '20'))
const baselinePath = arg('baseline', null)
if (!Number.isInteger(every) || every < 1) throw Error(`--every takes a whole number of 1 or more, not ${arg('every')}`)
if (!Number.isInteger(listN) || listN < 0) throw Error(`--list takes a whole number of 0 or more, not ${arg('list')}`)
if (box && (box.length !== 4 || box.some((v) => !Number.isFinite(v)) || box[2] <= box[0] || box[3] <= box[1])) throw Error('--box takes x0,z0,x1,z1 in cells, x1 > x0 and z1 > z0')
const strict = process.argv.includes('--strict')
const noRegressions = process.argv.includes('--no-regressions')
if (noRegressions && !baselinePath) throw Error('--no-regressions requires --baseline <file.json>')
const BOUND = { mounds: 0, freshMounds: 0, freshPotholes: 0 }
const HIGH = 3 // cells: 30 cm
const POTHOLE_DEPTH = 3 // cells: 30 cm below fitted corridor surface
const AREA = 1 // m²
const STEEP = 0.35 // steepest San Francisco street is ~31.5%
const MAX_CROSS_SLOPE = 0.18 // max realistic cross-slope across carriageway or sidewalk
const WIDE = 80 // m²
const S = 5 // 50 cm a sample
const ROAD = 0, PAVEMENT = 1, GRASS = 2, WATER = 5, CANOPY = 8, BUILT = 16, STEPS = 64
const PAVED = new Set([6, 7]) // asphalt, concrete
const KERB_SIDEWALK_MAX = 30 // cells (3.0 m) behind a surveyed kerb
const BRIDGE_ABUTMENT_REACH = 120 // cells (12 m) around surveyed OSM bridge segments
const REGRESS_MATCH_M = 5.0 // metres tolerance when matching against --baseline

const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest: CityManifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)!
const size = level0.size
const all = Object.keys(level0.tiles).sort()
const keys = box
  ? all.filter((k) => { const [i, j] = k.split('_').map(Number); return (i + 1) * size > box[0] && i * size < box[2] && (j + 1) * size > box[1] && j * size < box[3] })
  : all.filter((_, n) => n % every === 0)
if (!keys.length) throw Error('no level-0 tiles in this sample: nothing would be read')
const sampled = new Set(keys)

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page', 'core.wasm'))))).exports as unknown as CoreFullExports /* what core.wasm exports when it is built with every feature, as `npm run core` does; the next line refuses one without its probes */
if (!api.bay_street_probe) throw Error('page/core.wasm has no bay_street_probe: npm run core')
const give = (bytes: Uint8Array, call: () => number, what: string) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} this core does not read`)
}
api.bay_begin()
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]] satisfies CoreFile[])
  if (existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)

// ── Surveyed kerbs (bay/kerbs.bin): oriented so LEFT of a->b in (x east, z south) is PAVEMENT (sdf >= 0), RIGHT is ROAD (< 0).
const KERB_BUCKET = 512
/** The `si`th piece of kerb `pi`, from a to b, with the unit normal to its pavement side. */
interface KerbSeg { pi: number; si: number; ax: number; az: number; bx: number; bz: number; dx: number; dz: number; len2: number; nx: number; nz: number }
interface KerbPoly { pts: Point[]; closed: boolean; segs: KerbSeg[] }
function loadKerbs(binPath: string): { polys: KerbPoly[]; buckets: Map<number, KerbSeg[]> } {
  if (!existsSync(binPath)) return { polys: [], buckets: new Map() }
  const b = readFileSync(binPath)
  const magic = b.readInt32LE(0), ver = b.readInt32LE(4)
  if (magic !== 0x4252454b || ver !== 1) return { polys: [], buckets: new Map() }
  const nPolys = b.readInt32LE(8)
  const polys: KerbPoly[] = []
  const buckets = new Map<number, KerbSeg[]>()
  const bkey = (bx: number, bz: number) => bx * 100003 + bz
  let off = 16
  for (let pi = 0; pi < nPolys; pi++) {
    const header = b.readUInt32LE(off)
    const closed = (header & 0x80000000) !== 0
    const m = header & 0x7fffffff
    let qx = b.readInt32LE(off + 4), qz = b.readInt32LE(off + 8)
    off += 12
    const pts: Point[] = [[qx * 0.25, qz * 0.25]]
    for (let i = 1; i < m; i++) {
      qx += b.readInt16LE(off); qz += b.readInt16LE(off + 2); off += 4
      pts.push([qx * 0.25, qz * 0.25])
    }
    const segs: KerbSeg[] = []
    const nSegs = closed ? m : m - 1
    for (let si = 0; si < nSegs; si++) {
      const a = pts[si], c = pts[si + 1 < m ? si + 1 : 0]
      const dx = c[0] - a[0], dz = c[1] - a[1], len2 = dx * dx + dz * dz
      if (len2 <= 1e-4) continue
      const inv = 1 / Math.sqrt(len2)
      const seg = { pi, si, ax: a[0], az: a[1], bx: c[0], bz: c[1], dx, dz, len2, nx: -dz * inv, nz: dx * inv }
      segs.push(seg)
      const x0 = Math.floor(Math.min(a[0], c[0]) / KERB_BUCKET), x1 = Math.floor(Math.max(a[0], c[0]) / KERB_BUCKET)
      const z0 = Math.floor(Math.min(a[1], c[1]) / KERB_BUCKET), z1 = Math.floor(Math.max(a[1], c[1]) / KERB_BUCKET)
      for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
        const k = bkey(bx, bz)
        let list = buckets.get(k)
        if (!list) { list = []; buckets.set(k, list) }
        list.push(seg)
      }
    }
    polys.push({ pts, closed, segs })
  }
  return { polys, buckets }
}
const kerbs = loadKerbs(join(dist, 'bay', 'kerbs.bin'))

function kerbQuery(px: number, pz: number, reach: number) {
  const reach2 = reach * reach
  const x0 = Math.floor((px - reach) / KERB_BUCKET), x1 = Math.floor((px + reach) / KERB_BUCKET)
  const z0 = Math.floor((pz - reach) / KERB_BUCKET), z1 = Math.floor((pz + reach) / KERB_BUCKET)
  let bestD2 = reach2, best: { dist: number; signed: number; cx: number; cz: number; nx: number; nz: number; pi: number } | null = null
  for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
    const list = kerbs.buckets.get(bx * 100003 + bz)
    if (!list) continue
    for (let i = 0; i < list.length; i++) {
      const s = list[i]
      if (px < Math.min(s.ax, s.bx) - reach || px > Math.max(s.ax, s.bx) + reach || pz < Math.min(s.az, s.bz) - reach || pz > Math.max(s.az, s.bz) + reach) continue
      const t = Math.max(0, Math.min(1, ((px - s.ax) * s.dx + (pz - s.az) * s.dz) / s.len2))
      const cx = s.ax + s.dx * t, cz = s.az + s.dz * t
      const rx = px - cx, rz = pz - cz, d2 = rx * rx + rz * rz
      if (d2 < bestD2) {
        bestD2 = d2
        const dist = Math.sqrt(d2)
        const signed = (rx * s.nx + rz * s.nz) >= 0 ? dist : -dist
        best = { dist, signed, cx, cz, nx: s.nx, nz: s.nz, pi: s.pi }
      }
    }
  }
  return best
}

/** True if any surveyed kerb segment strictly separates (ax, az) from (bx, bz) (prevents bleeding across split-level roads). */
function kerbCrosses(ax: number, az: number, bx: number, bz: number) {
  const x0 = Math.floor(Math.min(ax, bx) / KERB_BUCKET), x1 = Math.floor(Math.max(ax, bx) / KERB_BUCKET)
  const z0 = Math.floor(Math.min(az, bz) / KERB_BUCKET), z1 = Math.floor(Math.max(az, bz) / KERB_BUCKET)
  const rdx = bx - ax, rdz = bz - az
  for (let bz0 = z0; bz0 <= z1; bz0++) for (let bx0 = x0; bx0 <= x1; bx0++) {
    const list = kerbs.buckets.get(bx0 * 100003 + bz0)
    if (!list) continue
    for (let i = 0; i < list.length; i++) {
      const s = list[i]
      const denom = rdx * s.dz - rdz * s.dx
      if (Math.abs(denom) < 1e-6) continue
      const qx = s.ax - ax, qz = s.az - az
      const t = (qx * s.dz - qz * s.dx) / denom
      if (t <= 0.05 || t >= 0.95) continue
      const u = (qx * rdz - qz * rdx) / denom
      if (u >= 0 && u <= 1) return true
    }
  }
  return false
}

// ── Surveyed OSM road network & pavements from manifest.graph.
const halfWidthCells = (lanes: number) => Math.max(50, 17.5 * lanes + 35)
type Piece = { a: Point; b: Point }
/** A road between two OSM nodes, `nodes` in the order of `a` and `b`, with the lanes of both ways. */
interface RoadSeg extends Piece { way: string; nodes: [number, number]; lanes: number; seen: Set<string>; name: string; highway: string; ground: boolean; isBridge: boolean }
/** With half its width, in cells. */
interface GroundRoad extends RoadSeg { half: number }
const roadSegMap = new Map<string, RoadSeg>()
const bridgeSegs: Piece[] = []
const stepSegs: SurveyedWalk[] = []
const sidewalkSegs: SurveyedWalk[] = []
const seenPave = new Set<string>()
const surveyedBoxes: number[][] = []
for (const [sqKey, ginfo] of Object.entries(manifest.graph || {})) {
  const parts = sqKey.split('_').map(Number)
  if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
    const sx0 = Math.round((parts[0] - 500) * 10000)
    const sz0 = Math.round((4250 - parts[1] - 1) * 10000)
    surveyedBoxes.push([sx0, sz0, sx0 + 10000, sz0 + 10000])
  }
  const graph: SurveyedGraph = JSON.parse(readFileSync(join(release, ginfo.path), 'utf8'))
  for (const r of [...(graph.roads || []), ...(graph.closed || [])]) {
    const way = r.id.split('/')[0]
    const ends = r.nodes[0] < r.nodes[1] ? [0, 1] : [1, 0]
    const key = `${way}/${r.nodes[ends[0]]}/${r.nodes[ends[1]]}`
    const had = roadSegMap.get(key)
    if (had) {
      if (!had.seen.has(r.id)) { had.lanes += r.lanes; had.seen.add(r.id) }
      continue
    }
    const isBridge = r.bridge != null && r.bridge !== 'no'
    const isTunnel = r.tunnel != null && r.tunnel !== 'no'
    const seg: RoadSeg = {
      way, nodes: [r.nodes[ends[0]], r.nodes[ends[1]]],
      a: r.line[ends[0]], b: r.line[ends[1]],
      lanes: r.lanes, seen: new Set([r.id]),
      name: r.name || '', highway: r.highway || '',
      ground: !isBridge && !isTunnel, isBridge,
    }
    roadSegMap.set(key, seg)
    if (isBridge) bridgeSegs.push(seg)
  }
  for (const p of graph.pavements || []) {
    if (seenPave.has(p.id) || !p.line || p.line.length < 2) continue
    seenPave.add(p.id)
    const pBridge = p.bridge != null && p.bridge !== 'no'
    const pTunnel = p.tunnel != null && p.tunnel !== 'no'
    if (pBridge) {
      for (let i = 0; i + 1 < p.line.length; i++) bridgeSegs.push({ a: p.line[i], b: p.line[i + 1] })
      continue
    }
    if (pTunnel) continue
    if (p.kind === 'steps') stepSegs.push(p)
    else if (p.kind === 'sidewalk' || p.kind === 'pedestrian') sidewalkSegs.push(p)
  }
}

// Exact San Francisco city square inventory (excluding intentional outer-county earth.py tiles such as 181_248).
const citySquareBoxes: number[][] = []
const sfSquaresPath = resolve(here, 'bay', 'sf-squares.json')
if (existsSync(sfSquaresPath)) {
  const sfSquares: { lidar?: string[] } = JSON.parse(readFileSync(sfSquaresPath, 'utf8'))
  for (const sqKey of sfSquares.lidar || []) {
    const parts = sqKey.split('_').map(Number)
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      const sx0 = Math.round((parts[0] - 500) * 10000)
      const sz0 = Math.round((4250 - parts[1] - 1) * 10000)
      citySquareBoxes.push([sx0, sz0, sx0 + 10000, sz0 + 10000])
    }
  }
}

const groundRoads = [...roadSegMap.values()].filter((r) => r.ground) as GroundRoad[] // the next line gives each its half
for (const r of groundRoads) r.half = halfWidthCells(r.lanes)

// Chain contiguous ground road segments into 1D longitudinal street corridors (splitting at sharp >45° turns).
interface Box { minX: number; minZ: number; maxX: number; maxZ: number }
/** Road segments as one line. `run` is how far along each point is, `junctions` how far along the crossings of three or more are, in cells. */
interface Chain extends Box { id: number; pts: Point[]; run: Float64Array; junctions: number[]; total: number; half: number; name: string }
function chainRoadSegments(segs: readonly GroundRoad[]) {
  const byNode = new Map<number, number[]>()
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    for (const n of s.nodes) {
      let arr = byNode.get(n)
      if (!arr) { arr = []; byNode.set(n, arr) }
      arr.push(i)
    }
  }
  const used = new Uint8Array(segs.length)
  const chains: Chain[] = []
  const segVec = (s: RoadSeg, fromNode: number) => {
    const [p0, p1] = s.nodes[0] === fromNode ? [s.a, s.b] : [s.b, s.a]
    const dx = p1[0] - p0[0], dz = p1[1] - p0[1], l = Math.hypot(dx, dz) || 1
    return [dx / l, dz / l]
  }
  const extend = (pts: Point[], endNode: number, dirX: number, dirZ: number, way: string, halfSum: number, count: number, prepend: boolean) => {
    let cur = endNode, vx = dirX, vz = dirZ
    while (true) {
      const cands = byNode.get(cur) || []
      let bestIdx = -1, bestScore = 0.707 // cos(45 deg)
      for (const idx of cands) {
        if (used[idx]) continue
        const s = segs[idx]
        const [ux, uz] = segVec(s, cur)
        const dot = vx * ux + vz * uz
        const bonus = s.way === way ? 0.05 : 0
        if (dot > bestScore - bonus) { bestScore = dot + bonus; bestIdx = idx }
      }
      if (bestIdx < 0) break
      used[bestIdx] = 1
      const s = segs[bestIdx]
      const forward = s.nodes[0] === cur
      const nextPt = forward ? s.b : s.a
      const nextNode = forward ? s.nodes[1] : s.nodes[0]
      const [ux, uz] = segVec(s, cur)
      if (prepend) pts.unshift(nextPt)
      else pts.push(nextPt)
      halfSum += s.half; count++
      cur = nextNode; vx = ux; vz = uz
    }
    return [halfSum, count]
  }
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue
    used[i] = 1
    const s = segs[i]
    const pts = [s.a, s.b]
    const nodeIds = [s.nodes[0], s.nodes[1]]
    const [fx, fz] = segVec(s, s.nodes[0])
    let halfSum = s.half, count = 1
    // Extend both ends while tracking nodeIds so intersections (degree >= 3) can relax curvature penalty.
    const extendTracked = (endNode: number, dirX: number, dirZ: number, prepend: boolean) => {
      let cur = endNode, vx = dirX, vz = dirZ
      while (true) {
        const cands = byNode.get(cur) || []
        let bestIdx = -1, bestScore = 0.707
        for (const idx of cands) {
          if (used[idx]) continue
          const seg = segs[idx]
          const [ux, uz] = segVec(seg, cur)
          const dot = vx * ux + vz * uz
          const bonus = seg.way === s.way ? 0.05 : 0
          if (dot > bestScore - bonus) { bestScore = dot + bonus; bestIdx = idx }
        }
        if (bestIdx < 0) break
        used[bestIdx] = 1
        const seg = segs[bestIdx]
        const forward = seg.nodes[0] === cur
        const nextPt = forward ? seg.b : seg.a
        const nextNode = forward ? seg.nodes[1] : seg.nodes[0]
        const [ux, uz] = segVec(seg, cur)
        if (prepend) { pts.unshift(nextPt); nodeIds.unshift(nextNode) }
        else { pts.push(nextPt); nodeIds.push(nextNode) }
        halfSum += seg.half; count++
        cur = nextNode; vx = ux; vz = uz
      }
    }
    extendTracked(s.nodes[1], fx, fz, false)
    extendTracked(s.nodes[0], -fx, -fz, true)
    const run = new Float64Array(pts.length)
    const junctions: number[] = []
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
    for (let k = 0; k < pts.length; k++) {
      minX = Math.min(minX, pts[k][0]); maxX = Math.max(maxX, pts[k][0])
      minZ = Math.min(minZ, pts[k][1]); maxZ = Math.max(maxZ, pts[k][1])
      if (k > 0) run[k] = run[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1])
      if ((byNode.get(nodeIds[k])?.length || 0) >= 3) junctions.push(run[k])
    }
    if (run[pts.length - 1] < 10) continue
    chains.push({ id: chains.length, pts, run, junctions, total: run[pts.length - 1], half: halfSum / count, minX, minZ, maxX, maxZ, name: s.name })
  }
  return chains
}

const roadChains = chainRoadSegments(groundRoads)
const R_BUCKET = 512
const rKey = (bx: number, bz: number) => bx * 100003 + bz
/** Which of the items reach into each square, by `rKey`. */
type Buckets = Map<number, number[]>
function indexBoxes<T extends Box>(items: readonly T[], padFn: (item: T) => number): Buckets {
  const map: Buckets = new Map()
  for (let i = 0; i < items.length; i++) {
    const it = items[i], pad = padFn(it)
    const x0 = Math.floor((it.minX - pad) / R_BUCKET), x1 = Math.floor((it.maxX + pad) / R_BUCKET)
    const z0 = Math.floor((it.minZ - pad) / R_BUCKET), z1 = Math.floor((it.maxZ + pad) / R_BUCKET)
    for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
      const k = rKey(bx, bz)
      let arr = map.get(k)
      if (!arr) { arr = []; map.set(k, arr) }
      arr.push(i)
    }
  }
  return map
}
const chainBuckets = indexBoxes(roadChains, (c) => c.half + 20)

function polyBounds(pts: readonly Point[]): Box {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
  for (const p of pts) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]) }
  return { minX, minZ, maxX, maxZ }
}
interface Polyline extends Box { pts: Point[] }
const bridgeItems = bridgeSegs.map((s): Polyline => ({ pts: [s.a, s.b], ...polyBounds([s.a, s.b]) }))
const bridgeBuckets = indexBoxes(bridgeItems, () => BRIDGE_ABUTMENT_REACH)
const stepItems = stepSegs.map((p): Polyline => ({ pts: p.line, ...polyBounds(p.line) }))
const stepBuckets = indexBoxes(stepItems, () => 25)
const swItems = sidewalkSegs.map((p): Polyline => ({ pts: p.line, ...polyBounds(p.line) }))
const swBuckets = indexBoxes(swItems, () => 25)

function nearPolyline(px: number, pz: number, reach: number, items: readonly Polyline[], buckets: Buckets) {
  const reach2 = reach * reach
  const x0 = Math.floor((px - reach) / R_BUCKET), x1 = Math.floor((px + reach) / R_BUCKET)
  const z0 = Math.floor((pz - reach) / R_BUCKET), z1 = Math.floor((pz + reach) / R_BUCKET)
  for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
    const arr = buckets.get(rKey(bx, bz))
    if (!arr) continue
    for (let i = 0; i < arr.length; i++) {
      const it = items[arr[i]]
      if (px < it.minX - reach || px > it.maxX + reach || pz < it.minZ - reach || pz > it.maxZ + reach) continue
      const pts = it.pts
      for (let k = 0; k + 1 < pts.length; k++) {
        const ax = pts[k][0], az = pts[k][1], dx = pts[k + 1][0] - ax, dz = pts[k + 1][1] - az, l2 = dx * dx + dz * dz
        const t = l2 > 1e-4 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0
        const rx = px - (ax + dx * t), rz = pz - (az + dz * t)
        if (rx * rx + rz * rz <= reach2) return true
      }
    }
  }
  return false
}

// ── 1D asymmetric smoothing spline (pentadiagonal IRLS solver in O(n)).
// Fits a smooth longitudinal profile y[0..n-1] that follows convex hill crests accurately while passing under
// localised upward mounds and resisting downward potholes.
function solvePentadiagonal(d0: Float64Array, d1: Float64Array, d2: Float64Array, rhs: Float64Array) {
  const n = d0.length
  const a0 = Float64Array.from(d0), a1 = Float64Array.from(d1), a2 = Float64Array.from(d2), x = Float64Array.from(rhs)
  // Symmetric LDL^T factorization for pentadiagonal SPD matrix:
  // row i has diagonal a0[i], +1 superdiag a1[i], +2 superdiag a2[i].
  const l1 = new Float64Array(n), l2 = new Float64Array(n), invD = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let di = a0[i]
    if (i >= 1) di -= l1[i - 1] * l1[i - 1] / invD[i - 1]
    if (i >= 2) di -= l2[i - 2] * l2[i - 2] / invD[i - 2]
    invD[i] = 1 / Math.max(di, 1e-9)
    if (i + 1 < n) {
      let s1 = a1[i]
      if (i >= 1) s1 -= l1[i - 1] * l2[i - 1] / invD[i - 1]
      l1[i] = s1 * invD[i]
    }
    if (i + 2 < n) l2[i] = a2[i] * invD[i]
  }
  // Forward substitution L z = rhs
  for (let i = 0; i < n; i++) {
    if (i >= 1) x[i] -= l1[i - 1] * x[i - 1]
    if (i >= 2) x[i] -= l2[i - 2] * x[i - 2]
  }
  // Diagonal scaling
  for (let i = 0; i < n; i++) x[i] *= invD[i]
  // Back substitution L^T y = z
  for (let i = n - 1; i >= 0; i--) {
    if (i + 1 < n) x[i] -= l1[i] * x[i + 1]
    if (i + 2 < n) x[i] -= l2[i] * x[i + 2]
  }
  return x
}

function fitAsymmetricProfile(rawY: Float64Array, validMask: Uint8Array, lambda = 8.0, breakMask: Uint8Array | null = null) {
  const n = rawY.length
  if (n < 3) return Float64Array.from(rawY)
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = validMask[i] ? 1.0 : 0.0
  let y = new Float64Array(n)
  let last = -1
  for (let i = 0; i < n; i++) {
    if (!validMask[i]) continue
    if (last < 0) { for (let j = 0; j <= i; j++) y[j] = rawY[i] }
    else {
      const span = i - last
      for (let j = last + 1; j <= i; j++) y[j] = rawY[last] + (rawY[i] - rawY[last]) * ((j - last) / span)
    }
    last = i
  }
  if (last >= 0) for (let j = last + 1; j < n; j++) y[j] = rawY[last]
  const d0 = new Float64Array(n), d1 = new Float64Array(n), d2 = new Float64Array(n), rhs = new Float64Array(n)
  for (let iter = 0; iter < 8; iter++) {
    const curLam = iter < 2 ? lambda * 2.5 : lambda
    d0.fill(0); d1.fill(0); d2.fill(0); rhs.fill(0)
    for (let i = 0; i < n; i++) {
      const wi = w[i] + 1e-6
      d0[i] = wi
      rhs[i] = w[i] * rawY[i] + 1e-6 * y[i]
    }
    // Second-difference curvature penalty, relaxed at surveyed intersection nodes where SF hills meet flat cross-streets.
    for (let k = 1; k < n - 1; k++) {
      const lam = breakMask && breakMask[k] ? curLam * 0.005 : curLam
      d0[k - 1] += lam; d0[k] += 4 * lam; d0[k + 1] += lam
      d1[k - 1] += -2 * lam; d1[k] += -2 * lam
      d2[k - 1] += lam
    }
    const eps1 = 0.05
    for (let k = 0; k < n - 1; k++) { d0[k] += eps1; d0[k + 1] += eps1; d1[k] -= eps1 }
    y = solvePentadiagonal(d0, d1, d2, rhs)
    for (let i = 0; i < n; i++) {
      if (!validMask[i]) { w[i] = 0; continue }
      const r = rawY[i] - y[i] // cells (10 cm)
      if (r > 2.0) w[i] = 0.04 / ((r / 2.0) ** 2)
      else if (r < -2.5) w[i] = 0.25 / (Math.abs(r) / 2.5)
      else w[i] = 1.0
    }
  }
  return y
}

function quantile(arr: number[], q: number) {
  if (!arr.length) return NaN
  const s = arr.slice().sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(s.length - 1, Math.floor((s.length - 1) * q)))
  return s[idx]
}

// ── Tile holder (3x3 neighbourhood kept loaded in core.wasm).
const held = new Map<string, LoadedTile>()
const hold = (key: string) => {
  if (!level0.tiles[key]) return
  const had = held.get(key)
  if (had) { held.delete(key); held.set(key, had); return }
  if (held.size >= 30) { const [oldest, o] = held.entries().next().value!; api.bay_drop(...o); held.delete(oldest) }
  const bytes = readFileSync(join(release, level0.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  held.set(key, [h[6], h[7], h[4]])
}

// Tile probe window: 15 m (30 samples) margin on all sides so road/kerb profiles extend cleanly across seams.
const MARGIN = 30
const T = size / S, W = T + 2 * MARGIN, N = W * W
const g = new Int16Array(N), raw = new Int16Array(N), sort = new Uint8Array(N), tagArr = new Uint8Array(N), stem = new Uint8Array(N), matArr = new Uint8Array(N)
// kind: 0 = non-street, 1 = surveyed carriageway, 2 = surveyed sidewalk strip (incl. leafy GRASS), 3 = off-corridor paved/bank
const kind = new Uint8Array(N)
const surf = new Float32Array(N) // fitted corridor surface height in cells (NaN where not fitted)
const ownerChain = new Int32Array(N)
const kerbWall = new Uint8Array(N) // 1 where a surveyed kerb polyline passes through this 50 cm pixel
const seen = new Uint8Array(N)
const NB = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function rasterKerbSeg(ax: number, az: number, bx: number, bz: number, x0: number, z0: number) {
  const fx0 = (ax - x0) / S, fz0 = (az - z0) / S, fx1 = (bx - x0) / S, fz1 = (bz - z0) / S
  const steps = Math.max(1, Math.ceil(Math.hypot(fx1 - fx0, fz1 - fz0) * 1.5))
  for (let i = 0; i <= steps; i++) {
    const a = Math.round(fx0 + (fx1 - fx0) * i / steps)
    const b = Math.round(fz0 + (fz1 - fz0) * i / steps)
    if (a >= 0 && a < W && b >= 0 && b < W) kerbWall[b * W + a] = 1
  }
}

/** O(dist/S) kerb-barrier test on the tile's rasterised kerb wall (excludes endpoints so kerb-side cells stay clean). */
function kerbWallCrosses(ax: number, az: number, bx: number, bz: number, x0: number, z0: number) {
  const fx0 = (ax - x0) / S, fz0 = (az - z0) / S, fx1 = (bx - x0) / S, fz1 = (bz - z0) / S
  const steps = Math.ceil(Math.hypot(fx1 - fx0, fz1 - fz0))
  if (steps < 2) return false
  for (let i = 1; i < steps; i++) {
    const a = Math.round(fx0 + (fx1 - fx0) * i / steps)
    const b = Math.round(fz0 + (fz1 - fz0) * i / steps)
    if (a >= 0 && a < W && b >= 0 && b < W && kerbWall[b * W + a]) return true
  }
  return false
}

// Sample polyline point + unit normal at arc-length s (cells)
function samplePoly(pts: readonly Point[], run: Float64Array, s: number): [x: number, z: number, nx: number, nz: number] {
  let lo = 0, hi = run.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (run[mid] <= s) lo = mid; else hi = mid - 1
  }
  const segLen = Math.max(1e-6, run[lo + 1] - run[lo])
  const f = Math.max(0, Math.min(1, (s - run[lo]) / segLen))
  const ax = pts[lo][0], az = pts[lo][1], bx = pts[lo + 1][0], bz = pts[lo + 1][1]
  const tx = (bx - ax) / segLen, tz = (bz - az) / segLen
  return [ax + (bx - ax) * f, az + (bz - az) * f, -tz, tx] // normal = left of tangent
}

const t0 = Date.now()
/** A lump or a hole, in metres: where it is highest or deepest, how far, how much ground it covers and how steep its side is. */
interface Defect { tile: string; at: Vec3; high: number; area: number; steep: number; on: string; tree: boolean; wide: boolean }
/** A rise that belongs to a hillside. Off the corridors nothing says how steep it is or what stands on it. */
type BankRise = Omit<Defect, 'steep' | 'tree' | 'wide'> & Partial<Defect> & { reason: string }
const mounds: Defect[] = [], banks: BankRise[] = [], kept: (Defect & { kept: string })[] = [], potholes: Defect[] = [], unsurveyedRoadTiles: string[] = []
let corridorM2 = 0, bankM2 = 0
const inSurveyedGraph = (wx: number, wz: number) => surveyedBoxes.some(([ax, az, bx, bz]) => wx >= ax && wx <= bx && wz >= az && wz <= bz)
const inCitySquares = (wx: number, wz: number) => citySquareBoxes.some(([ax, az, bx, bz]) => wx >= ax && wx <= bx && wz >= az && wz <= bz)

for (const key of keys) {
  const [ti, tj] = key.split('_').map(Number)
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) hold(`${ti + di}_${tj + dj}`)
  const [x0, z0] = [ti * size - MARGIN * S, tj * size - MARGIN * S]
  const [x1, z1] = [x0 + W * S, z0 + W * S]

  let hasDrawnRoad = false
  let hasUnsurveyedRoad = false
  let hasCityUnsurveyedRoad = false
  for (let b = 0; b < W; b++) for (let a = 0; a < W; a++) {
    const k = b * W + a
    const wx = x0 + a * S, wz = z0 + b * S
    const at = api.bay_street_probe(wx, wz)
    const p = new Int32Array(api.memory.buffer, at, 8)
    raw[k] = p[0]; sort[k] = p[1] & 7; g[k] = p[2]; tagArr[k] = p[3]; stem[k] = p[6]; matArr[k] = p[7] & 15
    if (a >= MARGIN && b >= MARGIN && a < MARGIN + T && b < MARGIN + T && raw[k] >= 0 && sort[k] === ROAD && !(raw[k] & BUILT)) {
      hasDrawnRoad = true
      if (!inSurveyedGraph(wx, wz)) {
        hasUnsurveyedRoad = true
        if (surveyedBoxes.length === 0 || inCitySquares(wx, wz)) {
          hasCityUnsurveyedRoad = true
        }
      }
    }
  }

  kind.fill(0)
  surf.fill(NaN)
  ownerChain.fill(-1)
  kerbWall.fill(0)

  const bx0 = Math.floor(x0 / R_BUCKET), bx1 = Math.floor(x1 / R_BUCKET)
  const bz0 = Math.floor(z0 / R_BUCKET), bz1 = Math.floor(z1 / R_BUCKET)
  const localKerbs = new Set<number>()
  for (let bz = bz0; bz <= bz1; bz++) for (let bx = bx0; bx <= bx1; bx++) {
    const arr = kerbs.buckets.get(bx * 100003 + bz)
    if (!arr) continue
    for (const seg of arr) {
      localKerbs.add(seg.pi)
      rasterKerbSeg(seg.ax, seg.az, seg.bx, seg.bz, x0, z0)
    }
  }
  // Flag tiles with drawn roads lacking manifest.graph coverage inside SF's 155 surveyed city squares
  // (or wherever kerbs.bin confirms city streets exist, or when manifest.graph is empty), ignoring outer-county earth.py tiles.
  if (hasDrawnRoad && hasUnsurveyedRoad && (hasCityUnsurveyedRoad || localKerbs.size > 0 || surveyedBoxes.length === 0)) {
    unsurveyedRoadTiles.push(key)
  }

  const gridG = (wx: number, wz: number) => {
    const a = Math.round((wx - x0) / S), b = Math.round((wz - z0) / S)
    if (a < 0 || b < 0 || a >= W || b >= W) return null
    const k = b * W + a
    if (raw[k] < 0 || tagArr[k] === 1 || tagArr[k] === 2 || (raw[k] & BUILT) || sort[k] === WATER || g[k] <= -20) return null
    if ((raw[k] & 7) === PAVEMENT && (raw[k] & STEPS)) return null
    return { k, g: g[k], sort: sort[k], raw: raw[k], mat: matArr[k], stem: stem[k] }
  }

  // ── 1. Gather road chains intersecting this tile window and fit 1D longitudinal + cross-slope profiles.
  const localChains = new Set<number>()
  for (let bz = bz0; bz <= bz1; bz++) for (let bx = bx0; bx <= bx1; bx++) {
    const arr = chainBuckets.get(rKey(bx, bz))
    if (!arr) continue
    for (const ci of arr) {
      const c = roadChains[ci]
      if (c.maxX + c.half + 20 < x0 || c.minX - c.half - 20 > x1 || c.maxZ + c.half + 20 < z0 || c.minZ - c.half - 20 > z1) continue
      localChains.add(ci)
    }
  }

  const chainBestDist = new Float32Array(N).fill(1e9)
  const STATION = 10 // 1.0 m longitudinal station spacing
  for (const ci of localChains) {
    const c = roadChains[ci]
    const nSt = Math.max(2, Math.ceil(c.total / STATION) + 1)
    let sStart = -1, sEnd = -1
    for (let si = 0; si < nSt; si++) {
      const s = Math.min(c.total, si * STATION)
      const [px, pz] = samplePoly(c.pts, c.run, s)
      if (px >= x0 && px <= x1 && pz >= z0 && pz <= z1) {
        if (sStart < 0) sStart = si
        sEnd = si
      }
    }
    if (sStart < 0) continue
    const m = sEnd - sStart + 1
    if (m < 2) continue
    const rawY = new Float64Array(m), valid = new Uint8Array(m), crossRaw = new Float64Array(m), crossValid = new Uint8Array(m)
    const breakMask = new Uint8Array(m)
    for (const jRun of c.junctions) {
      const ji = Math.round(jRun / STATION) - sStart
      for (let d = -2; d <= 2; d++) if (ji + d >= 0 && ji + d < m) breakMask[ji + d] = 1
    }
    const fitReach = c.half // sample profile strictly within drivable width (never off-road banks)
    const projReach = c.half + 15
    for (let j = 0; j < m; j++) {
      const s = Math.min(c.total, (sStart + j) * STATION)
      const [px, pz, nx, nz] = samplePoly(c.pts, c.run, s)
      const samples: number[][] = []
      const centerCell = gridG(px, pz)
      for (const dir of [-1, 1]) {
        let prevG = centerCell ? centerCell.g : null
        for (let u = dir === -1 ? 0 : S; u <= fitReach; u += S) {
          const su = dir * u
          const wx = px + nx * su, wz = pz + nz * su
          if (u > 0 && kerbWallCrosses(px, pz, wx, wz, x0, z0)) break
          const cell = gridG(wx, wz)
          if (!cell) continue
          if (cell.sort !== ROAD || !PAVED.has(cell.mat)) break
          // Stop walking laterally if terrain drops/climbs >40% per 0.5m into an un-kerbed hillside bank or pit.
          if (prevG !== null && u > 15 && Math.abs(cell.g - prevG) > 3) break
          prevG = cell.g
          samples.push([su, cell.g])
        }
      }
      if (samples.length < 2) continue
      const slopes: number[] = []
      for (let p = 0; p < samples.length; p++) {
        for (let q = p + 1; q < samples.length; q++) {
          const du = samples[q][0] - samples[p][0]
          if (Math.abs(du) >= 20) slopes.push((samples[q][1] - samples[p][1]) / du)
        }
      }
      let cs = 0
      if (slopes.length >= 2) {
        cs = Math.max(-MAX_CROSS_SLOPE, Math.min(MAX_CROSS_SLOPE, quantile(slopes, 0.5)))
        crossRaw[j] = cs; crossValid[j] = 1
      }
      const adjusted = samples.map(([u, yv]) => yv - cs * u)
      rawY[j] = quantile(adjusted, 0.50)
      valid[j] = 1
    }
    const validCount = valid.reduce((a, v) => a + v, 0)
    if (validCount < 2) continue
    const fitY = fitAsymmetricProfile(rawY, valid, 8.0, breakMask)
    const fitC = new Float64Array(m)
    for (let j = 0; j < m; j++) {
      const win: number[] = []
      for (let d = -12; d <= 12; d++) {
        const jj = j + d
        if (jj >= 0 && jj < m && crossValid[jj]) win.push(crossRaw[jj])
      }
      fitC[j] = win.length ? quantile(win, 0.5) : 0
    }
    for (let kSeg = 0; kSeg + 1 < c.pts.length; kSeg++) {
      const ax = c.pts[kSeg][0], az = c.pts[kSeg][1], bx = c.pts[kSeg + 1][0], bz = c.pts[kSeg + 1][1]
      if (Math.max(ax, bx) + projReach < x0 || Math.min(ax, bx) - projReach > x1 || Math.max(az, bz) + projReach < z0 || Math.min(az, bz) - projReach > z1) continue
      const dx = bx - ax, dz = bz - az, segLen = Math.hypot(dx, dz)
      if (segLen < 1e-4) continue
      const nx = -dz / segLen, nz = dx / segLen
      const aMin = Math.max(0, Math.floor((Math.min(ax, bx) - projReach - x0) / S))
      const aMax = Math.min(W - 1, Math.ceil((Math.max(ax, bx) + projReach - x0) / S))
      const bMin = Math.max(0, Math.floor((Math.min(az, bz) - projReach - z0) / S))
      const bMax = Math.min(W - 1, Math.ceil((Math.max(az, bz) + projReach - z0) / S))
      for (let b = bMin; b <= bMax; b++) {
        const wz = z0 + b * S
        for (let a = aMin; a <= aMax; a++) {
          const k = b * W + a
          if (raw[k] < 0 || tagArr[k] === 1 || tagArr[k] === 2 || (raw[k] & BUILT) || sort[k] !== ROAD || !PAVED.has(matArr[k])) continue
          const wx = x0 + a * S
          const f = Math.max(0, Math.min(1, ((wx - ax) * dx + (wz - az) * dz) / (segLen * segLen)))
          const cx = ax + dx * f, cz = az + dz * f
          const dist = Math.hypot(wx - cx, wz - cz)
          if (dist > projReach || dist >= chainBestDist[k]) continue
          if (dist > 5 && kerbWallCrosses(cx, cz, wx, wz, x0, z0)) continue
          const st = c.run[kSeg] + f * segLen
          const idxF = st / STATION - sStart
          if (idxF < -0.5 || idxF > m - 0.5) continue
          const i0 = Math.max(0, Math.min(m - 1, Math.floor(idxF)))
          const i1 = Math.min(m - 1, i0 + 1)
          const t = Math.max(0, Math.min(1, idxF - i0))
          const u = (wx - cx) * nx + (wz - cz) * nz
          const yHat = fitY[i0] * (1 - t) + fitY[i1] * t + (fitC[i0] * (1 - t) + fitC[i1] * t) * u
          chainBestDist[k] = dist
          kind[k] = 1
          surf[k] = yHat
          ownerChain[k] = ci
        }
      }
    }
  }

  // ── 2. Surveyed sidewalk strips along surveyed kerbs (closing the sidewalk-tree NAIP NIR GRASS blind spot).
  const swBestDist = new Float32Array(N).fill(1e9)
  for (const pi of localKerbs) {
    const poly = kerbs.polys[pi]
    const pts = poly.closed ? [...poly.pts, poly.pts[0]] : poly.pts
    if (pts.length < 2) continue
    const run = new Float64Array(pts.length)
    for (let i = 1; i < pts.length; i++) run[i] = run[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    const total = run[pts.length - 1]
    if (total < 15) continue
    const nSt = Math.max(2, Math.ceil(total / STATION) + 1)
    let sStart = -1, sEnd = -1
    for (let si = 0; si < nSt; si++) {
      const s = Math.min(total, si * STATION)
      const [px, pz] = samplePoly(pts, run, s)
      if (px >= x0 && px <= x1 && pz >= z0 && pz <= z1) {
        if (sStart < 0) sStart = si
        sEnd = si
      }
    }
    if (sStart < 0) continue
    const m = sEnd - sStart + 1
    if (m < 2) continue
    const rawY = new Float64Array(m), valid = new Uint8Array(m)
    for (let j = 0; j < m; j++) {
      const s = Math.min(total, (sStart + j) * STATION)
      const [px, pz, nx, nz] = samplePoly(pts, run, s)
      const swVals: number[] = []
      for (const d of [5, 10, 15, 20]) {
        const cell = gridG(px + nx * d, pz + nz * d)
        if (!cell) continue
        if (cell.sort === PAVEMENT || (cell.sort === GRASS && (cell.stem || (cell.raw & CANOPY)))) swVals.push(cell.g)
      }
      // Fallback to gutter + 1.5 cells (15 cm kerb height) if sidewalk strip is obscured by a mound at this station
      if (!swVals.length) {
        const gut = gridG(px - nx * 10, pz - nz * 10)
        if (gut && gut.sort === ROAD) swVals.push(gut.g + 1.5)
      }
      if (!swVals.length) continue
      rawY[j] = quantile(swVals, 0.30)
      valid[j] = 1
    }
    if (valid.reduce((a, v) => a + v, 0) < 2) continue
    const fitY = fitAsymmetricProfile(rawY, valid, 8.0)
    // Project onto sidewalk-strip samples (0..3.0 m on the pavement side of this kerb)
    for (let kSeg = 0; kSeg + 1 < pts.length; kSeg++) {
      const ax = pts[kSeg][0], az = pts[kSeg][1], bx = pts[kSeg + 1][0], bz = pts[kSeg + 1][1]
      if (Math.max(ax, bx) + KERB_SIDEWALK_MAX < x0 || Math.min(ax, bx) - KERB_SIDEWALK_MAX > x1 || Math.max(az, bz) + KERB_SIDEWALK_MAX < z0 || Math.min(az, bz) - KERB_SIDEWALK_MAX > z1) continue
      const dx = bx - ax, dz = bz - az, segLen = Math.hypot(dx, dz)
      if (segLen < 1e-4) continue
      const nx = -dz / segLen, nz = dx / segLen
      const aMin = Math.max(0, Math.floor((Math.min(ax, bx) - KERB_SIDEWALK_MAX - x0) / S))
      const aMax = Math.min(W - 1, Math.ceil((Math.max(ax, bx) + KERB_SIDEWALK_MAX - x0) / S))
      const bMin = Math.max(0, Math.floor((Math.min(az, bz) - KERB_SIDEWALK_MAX - z0) / S))
      const bMax = Math.min(W - 1, Math.ceil((Math.max(az, bz) + KERB_SIDEWALK_MAX - z0) / S))
      for (let b = bMin; b <= bMax; b++) {
        const wz = z0 + b * S
        for (let a = aMin; a <= aMax; a++) {
          const k = b * W + a
          if (kind[k] === 1) continue // already carriageway
          if (raw[k] < 0 || tagArr[k] === 1 || tagArr[k] === 2 || (raw[k] & BUILT) || sort[k] === WATER || g[k] <= -20) continue
          if ((raw[k] & 7) === PAVEMENT && (raw[k] & STEPS)) continue
          // Check PAVEMENT (concrete/asphalt), ROAD bleed behind kerb, OR leafy GRASS on the sidewalk strip!
          const isPave = (sort[k] === PAVEMENT || sort[k] === ROAD) && PAVED.has(matArr[k])
          const isLeafySw = sort[k] === GRASS && (stem[k] || (raw[k] & CANOPY))
          if (!isPave && !isLeafySw) continue
          const wx = x0 + a * S
          const rawF = ((wx - ax) * dx + (wz - az) * dz) / (segLen * segLen)
          if (rawF < -0.05 || rawF > 1.05) continue
          const f = Math.max(0, Math.min(1, rawF))
          const cx = ax + dx * f, cz = az + dz * f
          const rx = wx - cx, rz = wz - cz
          const signed = rx * nx + rz * nz
          if (signed < -1 || signed > KERB_SIDEWALK_MAX) continue
          const dist = Math.hypot(rx, rz)
          if (dist >= swBestDist[k]) continue
          const st = run[kSeg] + f * segLen
          const idxF = st / STATION - sStart
          if (idxF < -0.5 || idxF > m - 0.5) continue
          const i0 = Math.max(0, Math.min(m - 1, Math.floor(idxF)))
          const i1 = Math.min(m - 1, i0 + 1)
          const t = Math.max(0, Math.min(1, idxF - i0))
          swBestDist[k] = dist
          kind[k] = 2
          surf[k] = fitY[i0] * (1 - t) + fitY[i1] * t
          ownerChain[k] = -(pi + 1)
        }
      }
    }
  }

  // ── 2b. Unkerbed surveyed OSM sidewalks (where no kerb fit covered the sidewalk corridor).
  const localSw = new Set<number>()
  for (let bz = bz0; bz <= bz1; bz++) for (let bx = bx0; bx <= bx1; bx++) {
    const arr = swBuckets.get(rKey(bx, bz))
    if (arr) for (const si of arr) localSw.add(si)
  }
  const OSM_SW_HALF = 18 // 1.8 m half-width along surveyed OSM sidewalk centrelines
  const osmSwBestDist = new Float32Array(N).fill(1e9)
  for (const swi of localSw) {
    const pts = swItems[swi].pts
    if (pts.length < 2) continue
    const run = new Float64Array(pts.length)
    for (let i = 1; i < pts.length; i++) run[i] = run[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    const total = run[pts.length - 1]
    if (total < 15) continue
    const nSt = Math.max(2, Math.ceil(total / STATION) + 1)
    let sStart = -1, sEnd = -1
    for (let si = 0; si < nSt; si++) {
      const s = Math.min(total, si * STATION)
      const [px, pz] = samplePoly(pts, run, s)
      if (px >= x0 && px <= x1 && pz >= z0 && pz <= z1) {
        if (sStart < 0) sStart = si
        sEnd = si
      }
    }
    if (sStart < 0) continue
    const m = sEnd - sStart + 1
    if (m < 2) continue
    const rawY = new Float64Array(m), valid = new Uint8Array(m)
    for (let j = 0; j < m; j++) {
      const s = Math.min(total, (sStart + j) * STATION)
      const [px, pz, nx, nz] = samplePoly(pts, run, s)
      const swVals: number[] = []
      for (const d of [-10, -5, 0, 5, 10]) {
        const cell = gridG(px + nx * d, pz + nz * d)
        if (!cell) continue
        if (cell.sort === PAVEMENT || (cell.sort === GRASS && (cell.stem || (cell.raw & CANOPY)))) swVals.push(cell.g)
      }
      if (!swVals.length) continue
      rawY[j] = quantile(swVals, 0.30)
      valid[j] = 1
    }
    if (valid.reduce((a, v) => a + v, 0) < 2) continue
    const fitY = fitAsymmetricProfile(rawY, valid, 8.0)
    for (let kSeg = 0; kSeg + 1 < pts.length; kSeg++) {
      const ax = pts[kSeg][0], az = pts[kSeg][1], bx = pts[kSeg + 1][0], bz = pts[kSeg + 1][1]
      if (Math.max(ax, bx) + OSM_SW_HALF < x0 || Math.min(ax, bx) - OSM_SW_HALF > x1 || Math.max(az, bz) + OSM_SW_HALF < z0 || Math.min(az, bz) - OSM_SW_HALF > z1) continue
      const dx = bx - ax, dz = bz - az, segLen = Math.hypot(dx, dz)
      if (segLen < 1e-4) continue
      const aMin = Math.max(0, Math.floor((Math.min(ax, bx) - OSM_SW_HALF - x0) / S))
      const aMax = Math.min(W - 1, Math.ceil((Math.max(ax, bx) + OSM_SW_HALF - x0) / S))
      const bMin = Math.max(0, Math.floor((Math.min(az, bz) - OSM_SW_HALF - z0) / S))
      const bMax = Math.min(W - 1, Math.ceil((Math.max(az, bz) + OSM_SW_HALF - z0) / S))
      for (let b = bMin; b <= bMax; b++) {
        const wz = z0 + b * S
        for (let a = aMin; a <= aMax; a++) {
          const k = b * W + a
          // Keep carriageway (kind === 1) and kerb-fitted sidewalk (swBestDist < 1e8) intact.
          if (kind[k] === 1 || swBestDist[k] < 1e8) continue
          if (raw[k] < 0 || tagArr[k] === 1 || tagArr[k] === 2 || (raw[k] & BUILT) || sort[k] === WATER || g[k] <= -20) continue
          if ((raw[k] & 7) === PAVEMENT && (raw[k] & STEPS)) continue
          const isPave = (sort[k] === PAVEMENT || sort[k] === ROAD) && PAVED.has(matArr[k])
          const isLeafySw = sort[k] === GRASS && (stem[k] || (raw[k] & CANOPY))
          if (!isPave && !isLeafySw) continue
          const wx = x0 + a * S
          const rawF = ((wx - ax) * dx + (wz - az) * dz) / (segLen * segLen)
          if (rawF < -0.05 || rawF > 1.05) continue
          const f = Math.max(0, Math.min(1, rawF))
          const cx = ax + dx * f, cz = az + dz * f
          const dist = Math.hypot(wx - cx, wz - cz)
          if (dist > OSM_SW_HALF || dist >= osmSwBestDist[k]) continue
          const st = run[kSeg] + f * segLen
          const idxF = st / STATION - sStart
          if (idxF < -0.5 || idxF > m - 0.5) continue
          const i0 = Math.max(0, Math.min(m - 1, Math.floor(idxF)))
          const i1 = Math.min(m - 1, i0 + 1)
          const t = Math.max(0, Math.min(1, idxF - i0))
          osmSwBestDist[k] = dist
          kind[k] = 2
          surf[k] = fitY[i0] * (1 - t) + fitY[i1] * t
          ownerChain[k] = -(kerbs.polys.length + swi + 1)
        }
      }
    }
  }

  // ── 3. Classify off-corridor paved samples (lots == 0 banks / park paths / unmapped asphalt) separately.
  for (let b = 0; b < W; b++) for (let a = 0; a < W; a++) {
    const k = b * W + a
    const inside = a >= MARGIN && b >= MARGIN && a < MARGIN + T && b < MARGIN + T
    if (kind[k] === 1 || kind[k] === 2) {
      if (inside) corridorM2 += (S / 10) ** 2
      continue
    }
    if (raw[k] >= 0 && (sort[k] === ROAD || sort[k] === PAVEMENT) && !(raw[k] & BUILT) && tagArr[k] !== 1 && tagArr[k] !== 2 && PAVED.has(matArr[k]) && !((raw[k] & 7) === PAVEMENT && (raw[k] & STEPS))) {
      kind[k] = 3
      if (inside) bankM2 += (S / 10) ** 2
    }
  }

  // Helper: tile key of grid cell c
  const tileOf = (c: number) => `${ti + Math.floor(((c % W) - MARGIN) / T)}_${tj + Math.floor((Math.floor(c / W) - MARGIN) / T)}`
  const ownsComponent = (comp: number[], at: number) => {
    const peakTile = tileOf(at)
    if (sampled.has(peakTile)) return peakTile === key
    return [...new Set(comp.map(tileOf))].filter((t) => sampled.has(t)).sort()[0] === key
  }

  // ── 4. Extract street-corridor mounds (g[k] - surf[k] >= HIGH) and corridor potholes (surf[k] - g[k] >= POTHOLE_DEPTH).
  for (const mode of ['mound', 'pothole']) {
    const isHit = (k: number) => {
      if (kind[k] !== 1 && kind[k] !== 2) return false
      const sf = surf[k]
      if (!Number.isFinite(sf)) return false
      return mode === 'mound' ? (g[k] - sf >= HIGH) : (sf - g[k] >= POTHOLE_DEPTH)
    }
    seen.fill(0)
    for (let k0 = 0; k0 < N; k0++) {
      if (seen[k0] || !isHit(k0)) continue
      const comp: number[] = [], stack = [k0]
      seen[k0] = 1
      while (stack.length) {
        const c = stack.pop()!
        comp.push(c)
        const a = c % W, b = (c - a) / W
        for (const [da, db] of NB) {
          const aa = a + da, bb = b + db
          if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
          const nk = bb * W + aa
          if (!seen[nk] && isHit(nk)) { seen[nk] = 1; stack.push(nk) }
        }
      }
      const area = comp.length * (S / 10) ** 2
      if (area < AREA) continue
      const inComp = new Set(comp)
      let steep = 0, top = 0, at = k0, peakG = -32768, onSteps = false, tree = false, roads = 0, leafy = 0
      for (const c of comp) {
        if (g[c] > peakG) peakG = g[c]
      }
      let perimTotal = 0, perimBankHigh = 0, perimLowCorridor = 0
      for (const c of comp) {
        const a = c % W, b = (c - a) / W
        const h = mode === 'mound' ? (g[c] - surf[c]) : (surf[c] - g[c])
        if (h > top) { top = h; at = c }
        if (kind[c] === 1) roads++
        if (sort[c] === GRASS) leafy++
        if ((raw[c] & 7) === PAVEMENT && (raw[c] & STEPS)) onSteps = true
        if (stem[c]) tree = true
        for (const [da, db] of NB) {
          const aa = a + da, bb = b + db
          if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
          const nk = bb * W + aa
          if (inComp.has(nk)) continue
          perimTotal++
          const isBldg = tagArr[nk] === 1 || tagArr[nk] === 2 || (raw[nk] & BUILT) !== 0
          const sameCorridor = (kind[nk] === 1 || kind[nk] === 2) && ownerChain[nk] === ownerChain[c]
          if (kind[nk] === 1 || kind[nk] === 2) {
            const diff = mode === 'mound' ? (g[c] - g[nk]) : (g[nk] - g[c])
            if (sameCorridor || diff < 12) steep = Math.max(steep, diff / S)
            if (diff >= 1) perimLowCorridor++
            // If this boundary climbs >= 20 cm UP into a HIGHER different corridor (split-level retaining wall between
            // two streets), count it as climbing into a higher level — never triggered by a flush/lower adjacent sidewalk.
            if (mode === 'mound' && !sameCorridor && g[nk] >= g[c] + 2) perimBankHigh++
          } else if (mode === 'mound' && !isBldg && g[nk] >= g[c]) {
            // Component merges continuously into equal-or-higher open off-street hillside / yard bank.
            perimBankHigh++
          }
        }
      }
      if (steep < STEEP || perimLowCorridor < 2) continue
      if (!ownsComponent(comp, at)) continue
      const [x, z] = [x0 + (at % W) * S, z0 + Math.floor(at / W) * S]
      const onRoad = roads * 2 >= comp.length
      const underBridge = api.bay_bridge_y(x, z, 0) > g[at] || api.bay_bridge_y(x, z, 1) > g[at]
      const nearBridge = underBridge || nearPolyline(x, z, BRIDGE_ABUTMENT_REACH, bridgeItems, bridgeBuckets)
      const nearSteps = onSteps || nearPolyline(x, z, 20, stepItems, stepBuckets)
      // A rise whose back edge climbs continuously into higher open hillside or an upper split-level street (>30% of
      // perimeter) is a retaining edge / hillside bank overlap rather than a standalone lump sitting on the street.
      const isBankEdge = mode === 'mound' && perimTotal > 0 && (perimBankHigh / perimTotal) > 0.30
      const entry: Defect = {
        tile: key,
        at: [+(x / 10).toFixed(1), +(g[at] / 10).toFixed(1), +(z / 10).toFixed(1)],
        high: +(top / 10).toFixed(2),
        area: +area.toFixed(2),
        steep: +steep.toFixed(2),
        on: onRoad ? 'road' : (leafy * 2 >= comp.length ? 'sidewalk-grass' : 'pavement'),
        tree,
        wide: area > WIDE,
      }
      if (mode === 'pothole') {
        if (!nearSteps && !nearBridge) potholes.push(entry)
      } else if (nearSteps || nearBridge) {
        kept.push({ ...entry, kept: nearSteps ? 'steps' : 'bridge' })
      } else if (isBankEdge) {
        banks.push({ ...entry, reason: 'sidewalk-bank-edge' })
      } else {
        mounds.push(entry)
      }
    }
  }

  // ── 5. Track off-corridor `lots == 0` bank overlaps separately (lightweight 5 m local-min rise check on kind === 3).
  const BANK_R = 8 // 4 m half-window
  const bankHit = new Uint8Array(N)
  for (let b = MARGIN; b < MARGIN + T; b++) for (let a = MARGIN; a < MARGIN + T; a++) {
    const k = b * W + a
    if (kind[k] !== 3) continue
    let lo = 32767
    for (let d = -BANK_R; d <= BANK_R; d += 2) {
      const k1 = b * W + Math.max(0, Math.min(W - 1, a + d))
      const k2 = Math.max(0, Math.min(W - 1, b + d)) * W + a
      if (kind[k1] >= 1) lo = Math.min(lo, g[k1])
      if (kind[k2] >= 1) lo = Math.min(lo, g[k2])
    }
    if (lo < 32767 && g[k] - lo >= 6) bankHit[k] = 1
  }
  seen.fill(0)
  for (let k0 = 0; k0 < N; k0++) {
    if (seen[k0] || !bankHit[k0]) continue
    const comp: number[] = [], stack = [k0]
    seen[k0] = 1
    while (stack.length) {
      const c = stack.pop()!; comp.push(c)
      const a = c % W, b = (c - a) / W
      for (const [da, db] of NB) {
        const aa = a + da, bb = b + db
        if (aa < 0 || bb < 0 || aa >= W || bb >= W) continue
        const nk = bb * W + aa
        if (!seen[nk] && bankHit[nk]) { seen[nk] = 1; stack.push(nk) }
      }
    }
    const area = comp.length * (S / 10) ** 2
    if (area < 4) continue
    let at = comp[0], hi = -32768, lo = 32767
    for (const c of comp) { if (g[c] > hi) { hi = g[c]; at = c }; if (g[c] < lo) lo = g[c] }
    if (!ownsComponent(comp, at)) continue
    const [x, z] = [x0 + (at % W) * S, z0 + Math.floor(at / W) * S]
    banks.push({
      tile: key,
      at: [+(x / 10).toFixed(1), +(g[at] / 10).toFixed(1), +(z / 10).toFixed(1)],
      high: +((hi - lo) / 10).toFixed(2),
      area: +area.toFixed(2),
      on: 'off-corridor',
      reason: 'off-corridor-bank',
    })
  }
}

// ── Baseline regression comparison (--baseline <before.json>).
/** This run against an earlier one. */
interface Regression {
  baseline: string
  beforeMounds: number; afterMounds: number; removedMounds: number; freshMoundsCount: number
  beforePotholes: number; afterPotholes: number; freshPotholesCount: number
  freshMounds: Defect[]
  freshPotholes: Defect[]
}
let regression: Regression | null = null
if (baselinePath) {
  // What `--json` wrote in an earlier run. An old one may lack the list of tiles, and nothing else of it is checked.
  const base: { sampleTiles?: string[]; mounds?: Defect[]; potholes?: Defect[] } = JSON.parse(readFileSync(resolve(baselinePath), 'utf8'))
  if (!Array.isArray(base.sampleTiles)) {
    throw Error(`baseline ${baselinePath} has no sampleTiles list; regenerate it with the updated check-street-mounds.ts before running regression checks`)
  }
  const sameTiles = base.sampleTiles.length === keys.length && base.sampleTiles.every((t, i) => t === keys[i])
  if (!sameTiles) {
    throw Error(`baseline ${baselinePath} sampled ${base.sampleTiles.length} tile(s) which do not match this run's ${keys.length} tile(s)`)
  }
  // Maximum-cardinality one-to-one matching within REGRESS_MATCH_M (Kuhn augmenting paths with edges sorted by
  // ascending distance so maximum cardinality is guaranteed before preferring shorter distances, and no single
  // baseline defect can mask two nearby candidate defects).
  const diffOneToOne = (afterList: Defect[], beforeList: Defect[]) => {
    const adj = afterList.map((a) => {
      const edges: number[][] = []
      for (let bi = 0; bi < beforeList.length; bi++) {
        const b = beforeList[bi]
        const d = Math.hypot(a.at[0] - b.at[0], a.at[2] - b.at[2])
        if (d <= REGRESS_MATCH_M) edges.push([d, bi])
      }
      edges.sort((p, q) => p[0] - q[0])
      return edges.map((e) => e[1])
    })
    const matchBefore = new Int32Array(beforeList.length).fill(-1)
    const matchAfter = new Int32Array(afterList.length).fill(-1)
    const vis = new Uint8Array(beforeList.length)
    const augment = (ai: number): boolean => {
      for (const bi of adj[ai]) {
        if (vis[bi]) continue
        vis[bi] = 1
        if (matchBefore[bi] === -1 || augment(matchBefore[bi])) {
          matchBefore[bi] = ai
          matchAfter[ai] = bi
          return true
        }
      }
      return false
    }
    for (let ai = 0; ai < afterList.length; ai++) {
      if (!adj[ai].length) continue
      vis.fill(0)
      augment(ai)
    }
    const fresh = afterList.filter((_, i) => matchAfter[i] === -1)
    const removed = beforeList.filter((_, i) => matchBefore[i] === -1)
    return { fresh, removed }
  }
  const baseMounds = base.mounds || []
  const basePotholes = base.potholes || []
  const mDiff = diffOneToOne(mounds, baseMounds)
  const pDiff = diffOneToOne(potholes, basePotholes)
  regression = {
    baseline: baselinePath,
    beforeMounds: baseMounds.length,
    afterMounds: mounds.length,
    removedMounds: mDiff.removed.length,
    freshMoundsCount: mDiff.fresh.length,
    beforePotholes: basePotholes.length,
    afterPotholes: potholes.length,
    freshPotholesCount: pDiff.fresh.length,
    freshMounds: mDiff.fresh,
    freshPotholes: pDiff.fresh,
  }
}

const count = mounds.length
const km2 = corridorM2 / 1e6
const bankKm2 = bankM2 / 1e6
const failBound = count > BOUND.mounds
const failCoverage = unsurveyedRoadTiles.length > 0
const failRegress = regression != null && (regression.freshMoundsCount > BOUND.freshMounds || regression.freshPotholesCount > BOUND.freshPotholes)
const by = (f: (m: Defect) => boolean) => mounds.filter(f).length
console.log(`mounds: ${count} on ${km2.toFixed(2)} km² of street corridor in ${keys.length} tiles (${by((m) => m.on === 'road')} on roads, ${by((m) => m.on === 'pavement')} on pavements, ${by((m) => m.on === 'sidewalk-grass')} leafy on sidewalks; ${by((m) => m.high >= 1)} a metre or more high; ${by((m) => m.tree)} by a surveyed tree; ${by((m) => m.wide)} wider than ${WIDE} m²), bound ${BOUND.mounds} ${failBound ? (strict ? 'FAIL' : 'over (listed; --strict fails it)') : 'pass'}`)
console.log(`potholes: ${potholes.length} on street corridors; banks: ${banks.length} off-corridor/edge overlaps (${bankKm2.toFixed(2)} km²); kept: ${kept.length} over surveyed steps or bridge abutments`)
if (failCoverage) {
  console.log(`coverage: ${unsurveyedRoadTiles.length} tile(s) have drawn roads outside manifest.graph (${unsurveyedRoadTiles.slice(0, 10).join(', ')}) ${(strict || noRegressions) ? 'FAIL' : 'warn'}`)
}
if (regression) {
  console.log(`regression vs ${baselinePath}: mounds ${regression.beforeMounds} -> ${regression.afterMounds} (${regression.removedMounds} removed, ${regression.freshMoundsCount} fresh), potholes ${regression.beforePotholes} -> ${regression.afterPotholes} (${regression.freshPotholesCount} fresh) ${failRegress ? 'FAIL' : 'pass'}`)
  for (const m of regression.freshMounds.slice(0, 10))
    console.log(`    FRESH MOUND ${m.tile} at [${m.at.map((v) => v.toFixed(1))}] m: ${m.high.toFixed(1)} m over ${m.area.toFixed(1)} m², on ${m.on}`)
  for (const p of regression.freshPotholes.slice(0, 10))
    console.log(`    FRESH POTHOLE ${p.tile} at [${p.at.map((v) => v.toFixed(1))}] m: ${p.high.toFixed(1)} m deep over ${p.area.toFixed(1)} m², on ${p.on}`)
}
const worst = [...mounds].sort((p, q) => q.high * Math.min(q.area, WIDE) - p.high * Math.min(p.area, WIDE))
for (const m of worst.slice(0, listN))
  console.log(`    ${m.tile} at [${m.at.map((v) => v.toFixed(1))}] m: ${m.high.toFixed(1)} m high over ${m.area.toFixed(1)} m², side ${(m.steep * 100).toFixed(0)}%, on a ${m.on}${m.tree ? ', by a surveyed tree' : ''}${m.wide ? ', wide' : ''}`)
const shouldFail = (strict && (failBound || failRegress || failCoverage)) || (noRegressions && (failRegress || failCoverage))
console.log(`${shouldFail ? 'FAIL' : 'pass'}: release ${pointer.release.slice(0, 12)}, ${keys.length} tiles, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
const out = arg('json', null)
if (out) writeFileSync(out, JSON.stringify({ release: pointer.release, tiles: keys.length, sampleTiles: keys, unsurveyedRoadTiles, streetKm2: km2, bankKm2, bound: BOUND, count, mounds: worst, potholes, banks, kept, regression }, null, 2))
process.exit(shouldFail ? 1 : 0)

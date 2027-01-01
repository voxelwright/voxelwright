// Surveyed kerb polylines for San Francisco's streets, from the city run's street graphs (packs/graph/*.json):
// sf/build.ts writes them as `bay/kerbs.bin` beside the tiles, and serve.ts serves the same for its own.
// Every core loads them once (page/bay.ts -> bay.rs `kerbs`) so sidewalks follow straight surveyed block faces
// and smooth rounded corners at sub-cell precision instead of the bake's 50 cm binary raster.
//
//   node sf/kerbs.ts <graph dir> <out.bin>
//
// Binary format (little-endian):
//   Header (4 int32 words):
//     [0] magic   = 'KERB' (0x4252454b)
//     [1] version = 1
//     [2] nPolys  = number of polylines
//     [3] nVerts  = total vertices across all polylines
//   Then `nPolys` records, each:
//     uint32  flagsAndLen: bit 31 = closed loop (last vertex connects to first), bits 0..30 = vertex count m (>= 2)
//     int32   x0, z0: first vertex in quarter-cells (2.5 cm, x east, z south of frame origin)
//     (m - 1) × (int16 dx, int16 dz): delta from previous vertex in quarter-cells
//
// Optional 'CW01', counts of painted crossings and driveway mouths (uint32),
// then each crossing as four int32 cell coordinates, each mouth as four
// int32 quarter-cell coordinates. Rust settles both against the survey.
// Optional 'SG01' gutter runs (see core/src/bay/walk_seams.rs).
// Optional 'TP01' surveyed surface transit boarding islands (see core/src/bay/platforms.rs).
// Optional 'SW01' followed by nVerts bytes. Each is the width in 10 cm
// cells of the outgoing edge's sidewalk, zero when the match is unknown.
//
// Winding convention: every polyline is oriented so LEFT of (P_i -> P_{i+1}) in (x east, z south),
// i.e. cross(P_{i+1} - P_i, Q - P_i) > 0, is PAVEMENT, and RIGHT (< 0) is ROAD.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kerbLevels } from './kerb-levels.ts'
import { groundJoins } from './kerb-joins.ts'
import { paintedCrossings } from './road-surface.ts'
import { blockWidth, widthAt } from './sidewalk-widths.ts'
import type { CrossingColours, Ends, Line, PaintedCrossing, Point, StreetGraph } from './road-surface.ts'
import type { Bytes } from './shapes.ts'
import type { SidedRoad, WidthRecord } from './sidewalk-widths.ts'

/** A surveyed surface transit boarding island, in 10 cm world cells (`sf/street-tags.json`). */
export interface TransitPlatform {
  id?: number
  /** Vertical rise above street ground in 10 cm cells (2 = boarding island, 4 = ADA mini-high). */
  rise: number
  /** Closed polygon ring (without repeating the first point), oriented CCW in (x east, z south). */
  poly: Point[]
  /** Trackside boarding edges `[ax, az, bx, bz]` for the yellow safety tactile strip. */
  boards: Ends[]
  /** Traffic-side guardrail segments `[ax, az, bx, bz]` inset onto the platform slab. */
  guards: Ends[]
}

/** A kerb as the core takes it: quarter-cells (2.5 cm), the pavement to the left of the way it runs. */
export interface Kerb {
  /** Its last point joins its first, which is not repeated. */
  closed: boolean
  pts: Point[]
  /** For the edge that leaves each point, the sidewalk's width in cells, 0 where it is not known. */
  widths: Bytes
  /** The driveways and recesses whose mouths the kerb runs straight across. */
  mouths: Ends[]
}

export const MAGIC = 0x4252454b // 'KERB'
const VERSION = 1
const BUCKET = 200 // 20 m spatial bucket for road/pavement orientation queries
const MAX_DELTA = 30000 // fits comfortably in int16 (quarter-cells: 750 m)

/** Smooth 10 cm integer-quantized corner arcs without moving straight block-face endpoints. */
function smoothArcs(pts: readonly Point[], closed: boolean): Point[] {
  const n = pts.length
  if (n < 3) return pts.map((p) => [p[0], p[1]])
  let cur = pts.map((p): Point => [p[0], p[1]])
  const isArc = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? i - 1 : closed ? n - 2 : -1
    const next = i + 1 < n ? i + 1 : closed ? 1 : -1
    if (prev < 0 || next < 0) continue
    const d0 = Math.hypot(cur[i][0] - cur[prev][0], cur[i][1] - cur[prev][1])
    const d1 = Math.hypot(cur[next][0] - cur[i][0], cur[next][1] - cur[i][1])
    if (d0 <= 5 && d1 <= 5) isArc[i] = 1
  }
  for (let pass = 0; pass < 3; pass++) {
    const nxt = cur.map((p): Point => [p[0], p[1]])
    for (let i = 0; i < n; i++) {
      if (!isArc[i]) continue
      const prev = i > 0 ? i - 1 : n - 2
      const next = i + 1 < n ? i + 1 : 1
      nxt[i][0] = 0.25 * cur[prev][0] + 0.5 * cur[i][0] + 0.25 * cur[next][0]
      nxt[i][1] = 0.25 * cur[prev][1] + 0.5 * cur[i][1] + 0.25 * cur[next][1]
    }
    if (closed) nxt[n - 1] = [nxt[0][0], nxt[0][1]]
    cur = nxt
  }
  return cur
}

/** Iterative Ramer-Douglas-Peucker simplification in cell coordinates. */
function rdp(pts: Point[], eps: number): Point[] {
  if (pts.length <= 2) return pts
  const keep = new Uint8Array(pts.length)
  keep[0] = 1
  keep[pts.length - 1] = 1
  const stack = [[0, pts.length - 1]]
  while (stack.length) {
    const [s, e] = stack.pop()!
    const a = pts[s], b = pts[e]
    const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz
    let maxD = -1, idx = -1
    for (let i = s + 1; i < e; i++) {
      let d: number
      if (l2 === 0) d = Math.hypot(pts[i][0] - a[0], pts[i][1] - a[1])
      else {
        const t = Math.max(0, Math.min(1, ((pts[i][0] - a[0]) * dx + (pts[i][1] - a[1]) * dz) / l2))
        d = Math.hypot(pts[i][0] - (a[0] + t * dx), pts[i][1] - (a[1] + t * dz))
      }
      if (d > maxD) { maxD = d; idx = i }
    }
    if (maxD > eps && idx > s) {
      keep[idx] = 1
      stack.push([s, idx], [idx, e])
    }
  }
  const out: Point[] = []
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i])
  return out
}

/** Signed area (2x) in (x east, z south); positive means LEFT normal (-dz, dx) points INSIDE. */
function signedArea2(pts: readonly Point[]) {
  let a = 0
  for (let i = 0; i + 1 < pts.length; i++) a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
  return a
}

/** Point-in-polygon test (even-odd) for a closed polyline. */
function pointInPoly(px: number, pz: number, pts: readonly Point[]) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], zi = pts[i][1], xj = pts[j][0], zj = pts[j][1]
    if ((zi > pz) !== (zj > pz) && px < xi + ((pz - zi) * (xj - xi)) / (zj - zi)) inside = !inside
  }
  return inside
}

// A motorway cut may open a closed island or divide a long block. Orient the
// original survey first, then transfer only the graph's surviving runs onto
// the smoothed line. A cut boundary can fall in the middle of a straight edge.
function surveyedRuns(points: readonly Point[], parts: readonly Point[][]) {
  const ends = parts.flatMap((line) => [line[0], line.at(-1)!])
  const segments = parts.flatMap((line) => line.slice(1).map((b, i): Line => [line[i], b]))
  /** How far along a to b the point lies, 0 to 1, or null when it is not on the line. */
  function project(a: Point, b: Point, p: Point) {
    const dx = b[0] - a[0], dz = b[1] - a[1]
    const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz || 1)
    const u = Math.min(1, Math.max(0, t))
    // 15 cm allows for the survey's 10 cm grid and curved corner smoothing.
    return Math.hypot(a[0] + u * dx - p[0], a[1] + u * dz - p[1]) <= 1.5 ? u : null
  }
  const runs: Point[][] = []
  let run: Point[] | null | undefined
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    const at = (t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    // A null compares as 0, so the first test drops it.
    const cuts = ends.map((p) => project(a, b, p)).filter((t): t is number => t! > 0 && t! < 1).sort((x, y) => x - y)
    let start = 0
    for (const end of [...cuts, 1]) {
      if (end === start) continue
      const mid = at((start + end) / 2)
      if (segments.some(([p, q]) => project(p, q, mid) !== null)) {
        if (!run) runs.push(run = [at(start)])
        run.push(at(end))
      } else run = null
      start = end
    }
  }
  return runs
}

// A short blind U between two long collinear faces is a driveway
// threshold or a utility recess. Keep the pavement continuous across
// its mouth and record vehicle-width openings for the lowered apron.
// Never bridge a street centreline, a through alley, or an island end.
function thresholds(pts: Point[], crossesRoad: (a: Point, b: Point) => boolean) {
  const mouths: Ends[] = []
  const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1])
  for (let i = 1; i + 3 < pts.length; i++) {
    const last = pts[i - 1], a = pts[i], len = distance(last, a)
    if (len < 100) continue
    const u = (a[0] - last[0]) / len, v = (a[1] - last[1]) / len
    let depth = 0, furthest = 0
    for (let j = i + 1; j < Math.min(i + 22, pts.length - 1); j++) {
      const b = pts[j], next = pts[j + 1], dx = b[0] - a[0], dz = b[1] - a[1]
      const w = dx * u + dz * v, d = dz * u - dx * v
      if (w < -16 || w > 220 || d < -8 || d > 168) break
      if (Math.abs(d) <= 5 && depth >= 32 && w >= 24 && w + 16 >= furthest && distance(b, next) >= 100) {
        const dot = ((next[0] - b[0]) * u + (next[1] - b[1]) * v) / distance(b, next)
        if (dot > 0.997 && !crossesRoad(a.map((x) => x / 4) as Point, b.map((x) => x / 4) as Point)) {
          if (w >= 88) mouths.push([...a, ...b])
          pts.splice(i + 1, j - i - 1)
        }
        break
      }
      depth = Math.max(depth, d)
      furthest = Math.max(furthest, w)
    }
  }
  return mouths
}

/** Extract, smooth, simplify and consistently orient surveyed kerbs from street graph objects. */
export function kerbsOf(graphs: readonly StreetGraph[], { eps = 0.28 }: { eps?: number } = {}): Kerb[] {
  type Grid = Map<string, SidedRoad[]>
  const roadGrid: Grid = new Map(), paveGrid: Grid = new Map()
  const fileSeg = (grid: Grid, a: Point, b: Point, width?: WidthRecord) => {
    const x0 = Math.floor(Math.min(a[0], b[0]) / BUCKET), x1 = Math.floor(Math.max(a[0], b[0]) / BUCKET)
    const z0 = Math.floor(Math.min(a[1], b[1]) / BUCKET), z1 = Math.floor(Math.max(a[1], b[1]) / BUCKET)
    for (let gx = x0; gx <= x1; gx++) for (let gz = z0; gz <= z1; gz++) {
      const k = `${gx}_${gz}`
      let list = grid.get(k)
      if (!list) grid.set(k, (list = []))
      list.push([a[0], a[1], b[0], b[1], width])
    }
  }
  const seenRoad = new Set<string>(), seenPave = new Set<string>()
  for (const g of graphs) {
    for (const r of g.roads ?? []) {
      if (seenRoad.has(r.id)) continue
      seenRoad.add(r.id)
      const width = blockWidth(r)
      for (let i = 0; i + 1 < r.line.length; i++) fileSeg(roadGrid, r.line[i], r.line[i + 1], width)
    }
    for (const p of g.pavements ?? []) {
      if (seenPave.has(p.id)) continue
      seenPave.add(p.id)
      for (let i = 0; i + 1 < p.line.length; i++) fileSeg(paveGrid, p.line[i], p.line[i + 1])
    }
  }

  const distTo = (grid: Grid, px: number, pz: number) => {
    const gx = Math.floor(px / BUCKET), gz = Math.floor(pz / BUCKET)
    let best = 1e9
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const list = grid.get(`${gx + dx}_${gz + dz}`)
      if (!list) continue
      for (let i = 0; i < list.length; i++) {
        const s = list[i], vx = s[2] - s[0], vz = s[3] - s[1], l2 = vx * vx + vz * vz
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - s[0]) * vx + (pz - s[1]) * vz) / l2)) : 0
        const d = Math.hypot(px - (s[0] + vx * t), pz - (s[1] + vz * t))
        if (d < best) best = d
      }
    }
    return best
  }

  const hasRoadInside = (pts: readonly Point[]) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]
      if (p[1] < z0) z0 = p[1]; if (p[1] > z1) z1 = p[1]
    }
    for (let gx = Math.floor(x0 / BUCKET); gx <= Math.floor(x1 / BUCKET); gx++) {
      for (let gz = Math.floor(z0 / BUCKET); gz <= Math.floor(z1 / BUCKET); gz++) {
        const list = roadGrid.get(`${gx}_${gz}`)
        if (!list) continue
        for (const s of list) {
          const mx = (s[0] + s[2]) * 0.5, mz = (s[1] + s[3]) * 0.5
          if (mx >= x0 && mx <= x1 && mz >= z0 && mz <= z1 && pointInPoly(mx, mz, pts)) return true
        }
      }
    }
    return false
  }

  const sampleVote = (mx: number, mz: number, nx: number, nz: number) => {
    let v = 0
    for (const off of [12, 24, 36]) {
      const dRoadL = distTo(roadGrid, mx + nx * off, mz + nz * off)
      const dRoadR = distTo(roadGrid, mx - nx * off, mz - nz * off)
      // Positive vote means LEFT = PAVEMENT, RIGHT = ROAD.
      if (Math.min(dRoadL, dRoadR) < 120) {
        if (dRoadR < dRoadL - 2.5) v += 1
        else if (dRoadL < dRoadR - 2.5) v -= 1
      }
      const dPaveL = distTo(paveGrid, mx + nx * off, mz + nz * off)
      const dPaveR = distTo(paveGrid, mx - nx * off, mz - nz * off)
      if (Math.min(dPaveL, dPaveR) < 45) {
        if (dPaveL < dPaveR - 2.5) v += 0.5
        else if (dPaveR < dPaveL - 2.5) v -= 0.5
      }
    }
    return v
  }

  const segVote = (a: Point, b: Point) => {
    const [ax, az] = a, [bx, bz] = b
    const dx = bx - ax, dz = bz - az, l = Math.hypot(dx, dz)
    if (l < 1) return 0
    const nx = -dz / l, nz = dx / l
    const samples = Math.max(1, Math.min(8, Math.floor(l / 40)))
    const w = l / samples
    let sv = 0
    for (let s = 0; s < samples; s++) {
      const f = (s + 0.5) / samples
      sv += sampleVote(ax + dx * f, az + dz * f, nx, nz) * w
    }
    return sv
  }

  const crossesRoad = (a: Point, b: Point) => {
    const x0 = Math.floor(Math.min(a[0], b[0]) / BUCKET), x1 = Math.floor(Math.max(a[0], b[0]) / BUCKET)
    const z0 = Math.floor(Math.min(a[1], b[1]) / BUCKET), z1 = Math.floor(Math.max(a[1], b[1]) / BUCKET)
    const ccw = (p: Point, q: Point, r: Point) => (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0])
    for (let gx = x0; gx <= x1; gx++) for (let gz = z0; gz <= z1; gz++) {
      for (const s of roadGrid.get(`${gx}_${gz}`) ?? []) {
        const c: Point = [s[0], s[1]], d: Point = [s[2], s[3]]
        if (ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d)) return true
      }
    }
    return false
  }

  const seenPoly = new Set<string>()
  const polys: Kerb[] = []
  const pack = (runPts: Point[], runClosed: boolean) => {
    // Quantize to quarter-cells (2.5 cm) and subdivide any giant edge so deltas fit in int16.
    const q = runPts.map((p): Point => [Math.round(p[0] * 4), Math.round(p[1] * 4)])
    const pts = [q[0]]
    for (let i = 1; i < q.length; i++) {
      const prev = pts[pts.length - 1], cur = q[i]
      const dx = cur[0] - prev[0], dz = cur[1] - prev[1]
      if (dx === 0 && dz === 0) continue
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) / MAX_DELTA))
      for (let s = 1; s <= steps; s++) {
        pts.push([Math.round(prev[0] + (dx * s) / steps), Math.round(prev[1] + (dz * s) / steps)])
      }
    }
    // For a closed loop, omit the repeated final vertex (bit 31 marks closure back to pts[0]).
    if (runClosed && pts.length >= 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) {
      pts.pop()
    }
    if (pts.length < (runClosed ? 3 : 2)) return
    const mouths = thresholds(pts, crossesRoad)
    const widths = new Uint8Array(pts.length)
    for (let i = 0; i < pts.length - (runClosed ? 0 : 1); i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length]
      const gx = Math.floor((a[0] + b[0]) / (8 * BUCKET)), gz = Math.floor((a[1] + b[1]) / (8 * BUCKET))
      const nearby: SidedRoad[] = []
      for (let x = gx - 1; x <= gx + 1; x++) for (let z = gz - 1; z <= gz + 1; z++) {
        const roads = roadGrid.get(`${x}_${z}`)
        if (roads) nearby.push(...roads)
      }
      widths[i] = widthAt(a, b, nearby)
    }
    polys.push({ closed: runClosed, pts, widths, mouths })
  }

  const joins = groundJoins(graphs, pack)
  for (const g of graphs) {
    const kerbs = g.kerbs ?? []
    for (let i = 0; i < kerbs.length; i++) {
      const k = kerbs[i]
      const raw = k.survey ?? k.line
      if (k.survey && (!Number.isInteger(k.parts) || k.parts < 1 || i + k.parts > kerbs.length))
        throw Error('invalid surveyed kerb part count')
      const parts = k.survey ? kerbs.slice(i, i + k.parts).map((part) => part.line) : null
      if (parts) {
        for (let j = 1; j < k.parts!; j++) {
          if (kerbs[i + j].id !== k.id || kerbs[i + j].survey) throw Error('invalid surveyed kerb parts')
        }
        i += parts.length - 1
      }
      const emitRun = (points: Point[], closed: boolean) => {
        const emit = k.road === 'right' ? (p: Point[], loop: boolean) => joins.add(g, p, loop) : pack
        if (!parts) return emit(points, closed)
        for (const run of surveyedRuns(points, parts)) emit(run, false)
      }
      if (!raw || raw.length < 2) continue
      const first = raw[0], last = raw[raw.length - 1]
      const polyKey = `${k.id ?? ''}:${raw.length}:${first[0]},${first[1]}:${last[0]},${last[1]}`
      if (seenPoly.has(polyKey)) continue
      seenPoly.add(polyKey)

      const closed = raw.length >= 4 && first[0] === last[0] && first[1] === last[1]
      let ordered = raw
      // For closed loops, rotate the start vertex to the endpoint of the longest straight edge
      // so arc smoothing & RDP never split a rounded corner across index 0.
      if (closed) {
        let bestIdx = 0, bestLen = -1
        for (let i = 0; i + 1 < raw.length; i++) {
          const l = Math.hypot(raw[i + 1][0] - raw[i][0], raw[i + 1][1] - raw[i][1])
          if (l > bestLen) { bestLen = l; bestIdx = i }
        }
        if (bestIdx > 0) {
          const ring = raw.slice(0, -1)
          ordered = [...ring.slice(bestIdx), ...ring.slice(0, bestIdx), ring[bestIdx]]
        }
      }

      const sm = smoothArcs(ordered, closed)
      const simp = rdp(sm, eps)
      if (simp.length < 2) continue

      // Orient so LEFT of (a -> b) is PAVEMENT (+), RIGHT is ROAD (-).
      const area2 = closed ? signedArea2(simp) : 0
      if (k.road === 'right') {
        // Cut from the road's own shape (bay/ground_stage.py), so its side is known and never voted on.
        emitRun(simp, closed)
      } else if (closed && !hasRoadInside(simp)) {
        // Closed traffic/median/plaza island with no roads inside: interior is PAVEMENT -> want area2 > 0.
        if (area2 < 0) simp.reverse()
        emitRun(simp, true)
      } else if (closed) {
        // Closed kerb loop enclosing one or more roads (e.g. DataSF Ferry Plaza island 5698):
        // split at road crossings and orientation flips so every curb face keeps ROAD vs PAVEMENT consistent.
        const pieces: { p0: Point; p1: Point; cross: boolean; dir: number }[] = []
        for (let i = 0; i + 1 < simp.length; i++) {
          const a = simp[i], b = simp[i + 1], l = Math.hypot(b[0] - a[0], b[1] - a[1])
          const n = Math.max(1, Math.ceil(l / 100))
          for (let s = 0; s < n; s++) {
            const p0: Point = s === 0 ? a : [a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n]
            const p1: Point = s + 1 === n ? b : [a[0] + ((b[0] - a[0]) * (s + 1)) / n, a[1] + ((b[1] - a[1]) * (s + 1)) / n]
            const cross = crossesRoad(p0, p1)
            const v = cross ? 0 : segVote(p0, p1)
            pieces.push({ p0, p1, cross, dir: v > 0 ? 1 : v < 0 ? -1 : 0 })
          }
        }
        // Fill neutral (0) non-crossing corner pieces from neighboring decided pieces.
        for (let pass = 0; pass < 4; pass++) {
          for (let i = 0; i < pieces.length; i++) {
            if (pieces[i].cross || pieces[i].dir !== 0) continue
            const prev = pieces[(i - 1 + pieces.length) % pieces.length]
            const next = pieces[(i + 1) % pieces.length]
            if (!prev.cross && prev.dir !== 0) pieces[i].dir = prev.dir
            else if (!next.cross && next.dir !== 0) pieces[i].dir = next.dir
          }
        }
        const runs: { pts: Point[]; dir: number }[] = []
        let cur: Point[] | null = null, curDir = 0
        for (const pc of pieces) {
          if (pc.cross || pc.dir === 0) {
            if (cur) { runs.push({ pts: cur, dir: curDir }); cur = null; curDir = 0 }
            continue
          }
          if (!cur || pc.dir !== curDir) {
            if (cur) runs.push({ pts: cur, dir: curDir })
            cur = [pc.p0, pc.p1]
            curDir = pc.dir
          } else {
            cur.push(pc.p1)
          }
        }
        if (cur) runs.push({ pts: cur, dir: curDir })
        if (runs.length > 1 && !pieces[0].cross && !pieces[pieces.length - 1].cross && runs[0].dir === runs[runs.length - 1].dir) {
          const last = runs.pop()!
          runs[0].pts = [...last.pts, ...runs[0].pts.slice(1)]
        }
        for (const r of runs) {
          if (r.dir < 0) r.pts.reverse()
          emitRun(r.pts, false)
        }
      } else {
        let vote = 0
        for (let i = 0; i + 1 < simp.length; i++) vote += segVote(simp[i], simp[i + 1])
        if (vote < 0) simp.reverse()
        emitRun(simp, false)
      }
    }
  }
  joins.finish()
  return polys
}

/** The complete tagged release owns its kerb cuts. Historical releases and six-square
 * pilots still need the separate citywide cache for street marks and the landing.
 * `ground` marks kerbs cut with the ground in the tiles (bay/ground_stage.py). The cache's kerbs would not fit them. */
export function cityGraphs(releaseDir: string, fallback: string) {
  const dir = join(releaseDir, 'graph')
  if (!existsSync(dir)) return fallback
  // JSON.parse reads the bytes as text by itself, here and below.
  const { lidar }: { lidar: string[] } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)) as Buffer & string)
  const files = new Set(readdirSync(dir))
  const squares = lidar.filter((square) => files.has(square + '.json'))
  if (squares.length <= 6) return fallback
  const own = (g: StreetGraph) => g.transportVersion === 1 || g.ground === 1
  if (!squares.some((square) => own(JSON.parse(readFileSync(join(dir, square + '.json')) as Buffer & string)))) return fallback
  if (squares.length !== lidar.length) throw Error('incomplete city transport survey')
  return dir
}

/** Read every street graph in a folder and extract its surveyed kerbs. */
function readGraphs(dir: string) {
  const graphs: StreetGraph[] = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
  if (graphs.some(g => g.transportVersion === 1) && graphs.some(g => g.transportVersion !== 1))
    throw Error('mixed street graph versions, rebuild the complete transport survey')
  return graphs
}

export function kerbsIn(dir: string, opts?: { eps?: number }) {
  return kerbsOf(readGraphs(dir), opts)
}

function platformsFor(graphs: readonly StreetGraph[]): TransitPlatform[] {
  const tagsUrl = new URL('./street-tags.json', import.meta.url)
  if (!existsSync(tagsUrl)) return []
  const parsed = JSON.parse(readFileSync(tagsUrl, 'utf8')) as { platforms?: TransitPlatform[] }
  const all = parsed.platforms ?? []
  if (!all.length) return []
  const boxes: [number, number, number, number][] = []
  for (const g of graphs) {
    const sq = typeof (g as { square?: unknown }).square === 'string' ? (g as { square: string }).square : null
    if (!sq) continue
    const [e, n] = sq.split('_').map(Number)
    if (!Number.isFinite(e) || !Number.isFinite(n)) continue
    const x0 = Math.round((e * 1000 - 500000) * 10) - 50
    const z0 = Math.round((4250000 - (n + 1) * 1000) * 10) - 50
    boxes.push([x0, z0, x0 + 10100, z0 + 10100])
  }
  if (!boxes.length) return []
  return all.filter((p) =>
    p.poly.length >= 3 &&
    p.poly.some(([x, z]) => boxes.some(([x0, z0, x1, z1]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)),
  )
}

function encodePlatforms(platforms: readonly TransitPlatform[]): Buffer<ArrayBuffer> {
  if (!platforms.length) return Buffer.alloc(0)
  const valid = platforms.filter((p) =>
    p.poly.length >= 3 && p.poly.length <= 64 &&
    Number.isInteger(p.rise) && p.rise >= 1 && p.rise <= 12 &&
    p.boards.length <= 4 && p.guards.length <= 4,
  )
  if (!valid.length) return Buffer.alloc(0)
  let bytes = 8
  for (const p of valid) {
    bytes += 4 + p.poly.length * 8 + p.boards.length * 16 + p.guards.length * 16
  }
  const buf = Buffer.allocUnsafe(bytes)
  let off = buf.write('TP01', 0)
  off = buf.writeUInt32LE(valid.length, off)
  for (const p of valid) {
    buf[off++] = p.poly.length
    buf[off++] = p.rise
    buf[off++] = p.boards.length
    buf[off++] = p.guards.length
    for (const [x, z] of p.poly) {
      off = buf.writeInt32LE(Math.round(x), off)
      off = buf.writeInt32LE(Math.round(z), off)
    }
    for (const seg of p.boards) for (const c of seg) off = buf.writeInt32LE(Math.round(c), off)
    for (const seg of p.guards) for (const c of seg) off = buf.writeInt32LE(Math.round(c), off)
  }
  return buf
}

// Use the painter's merged, fitted mouths. Sector workers receive only
// MARK coverage, so the geometry cannot depend on the page's paint window.
export function kerbsBytesIn(dir: string, terrain?: { release: string }, platforms?: readonly TransitPlatform[]) {
  const graphs = readGraphs(dir)
  const colours: CrossingColours = JSON.parse(readFileSync(new URL('./crossing-colours.json', import.meta.url)) as Buffer & string) // crossing-colours.ts writes it
  return kerbsBytes(kerbsOf(graphs), paintedCrossings(graphs, colours), terrain, platforms ?? platformsFor(graphs))
}

/** Pack oriented kerb polylines into compact binary bytes for bay.rs `kerbs`. `terrain` is the release whose tiles give the gutters their heights. */
export function kerbsBytes(
  polys: readonly (Pick<Kerb, 'closed' | 'pts'> & Partial<Kerb>)[],
  crossings: readonly Pick<PaintedCrossing, 'a' | 'b'>[] = [],
  terrain?: { release: string },
  platforms: readonly TransitPlatform[] = [],
): Buffer<ArrayBuffer> {
  let nVerts = 0
  let totalBytes = 16
  for (const p of polys) {
    nVerts += p.pts.length
    totalBytes += 4 + 8 + (p.pts.length - 1) * 4
  }
  const widths = polys.some((p) => p.widths?.some(Boolean))
  const mouths = polys.flatMap((p) => p.mouths ?? [])
  const n = crossings.length + mouths.length
  const buf = Buffer.allocUnsafe(totalBytes + (n ? 12 + 16 * n : 0) + (widths ? 4 + nVerts : 0))
  buf.writeInt32LE(MAGIC, 0)
  buf.writeInt32LE(VERSION, 4)
  buf.writeInt32LE(polys.length, 8)
  buf.writeInt32LE(nVerts, 12)
  let off = 16
  for (const p of polys) {
    const m = p.pts.length
    buf.writeUInt32LE(((m & 0x7fffffff) | (p.closed ? 0x80000000 : 0)) >>> 0, off)
    off += 4
    buf.writeInt32LE(p.pts[0][0], off)
    buf.writeInt32LE(p.pts[0][1], off + 4)
    off += 8
    for (let i = 1; i < m; i++) {
      buf.writeInt16LE(p.pts[i][0] - p.pts[i - 1][0], off)
      buf.writeInt16LE(p.pts[i][1] - p.pts[i - 1][1], off + 2)
      off += 4
    }
  }
  if (n) {
    off += buf.write('CW01', off)
    off = buf.writeUInt32LE(crossings.length, off)
    off = buf.writeUInt32LE(mouths.length, off)
    for (const { a, b } of crossings) for (const x of [...a, ...b]) off = buf.writeInt32LE(Math.round(x), off)
    for (const mouth of mouths) for (const x of mouth) off = buf.writeInt32LE(x, off)
  }
  // With no kerbs it is false, whose length is undefined as well.
  const levels = (terrain && polys.length > 0 && kerbLevels(buf.subarray(0, off), terrain)) as Bytes | undefined
  const prefix = off
  const tp = encodePlatforms(platforms)
  if (widths) {
    off += buf.write('SW01', off)
    for (const p of polys) {
      const row = p.widths ?? new Uint8Array(p.pts.length)
      if (row.length !== p.pts.length) throw Error('Sidewalk widths do not match curb vertices')
      buf.set(row, off)
      off += row.length
    }
  }
  if (!levels?.length && !tp.length) return buf
  const parts: Uint8Array[] = [buf.subarray(0, prefix)]
  if (levels?.length) parts.push(levels)
  if (tp.length) parts.push(tp)
  if (widths) parts.push(buf.subarray(prefix, off))
  return Buffer.concat(parts)
}

/** Short human summary of a kerbs.bin buffer. */
export function said(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return `${dv.getInt32(8, true)} polylines, ${dv.getInt32(12, true)} vertices, ${bytes.length} bytes`
}

if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()) {
  const [dir, out] = process.argv.slice(2)
  const bytes = kerbsBytesIn(dir)
  writeFileSync(out, bytes)
  console.log(`  kerbs: ${said(bytes)}`)
}

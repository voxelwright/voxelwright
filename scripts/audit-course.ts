#!/usr/bin/env node
// Walks a race course and reports what is wrong along its corridor, so nobody chases it one screenshot at a time (#704).
//
//   node scripts/audit-course.ts <course id> [--no-images] [--out DIR] [--release DIR] [--dist DIR]
//   node scripts/audit-course.ts <course id> --reanalyse DIR     (image detectors over frames a run kept; no browser)
//
// Course ids are in engine/sf/races/sf-courses.json (bay-to-broadway, neon-alley-circuit, hillcrest-free-for-all).
//
// What it does, in order:
//   1. Routes the course gate to gate on the street graph with the junction router the rivals drive (`racer`), and
//      numbers stations in drive order: one every 50 m, every gate, each tunnel mouth (portal in and out) and every
//      pursuit breaker that stands within BREAKER_ON_COURSE_M of the route.
//   2. Geometric pass (no GPU, no browser): DEAD_END, DISCONNECTED, FLOATING_BUILDING, BREAKER_CLIP, KERB_SEAM, each a
//      pure function over plain data (exported, and planted-defect-tested by engine/test/audit-course.mjs).
//   3. Image pass (one headless Chrome session, through the voxelwright-game MCP server as sf/corridor-shots.ts drives
//      it): a full-size frame at each station at car height looking along the course, a numbered contact sheet, and
//      MARKINGS_MISSING / MARKINGS_LOW_CONTRAST / MARKINGS_UNREAD measured where the street graph says paint belongs
//      (sf/marks.ts `paintPlan`: a centre line on a two-way street, lane dashes on a one-way one), projected into the
//      frame. Every station is judged, flagged unread, or set aside with the reason no paint is expected there.
//      `--no-images` skips it.
//   4. Writes audit-<course>.json (stations, flags with type, station, x/z, measured value and threshold, a summary
//      line per type) and contact-sheet-<course>.png into --out (default .check/audit/<course>, untracked).
//
// It reports and never fixes. A detector that could not run says "skipped" and why: zero flags means it looked.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Breaker, GANTRY_CLEARANCE_M, KERB_GAP_M, STEP, type BreakerManifest, type BreakerPlacement, type Mount } from '../engine/page/racing/pursuit-breakers.ts'
import { ROAD_MAX_M, distanceToSegmentM, lapGates, parseCourses, type Course, type CoursesDoc, type Gate, type XZ } from '../engine/page/racing/courses.ts'
import { J_TUNNEL, JunctionRouter, readJunctionGraph, type JunctionGraph } from '../engine/page/junction-graph.ts'
import { COLOURS, blit, canvas, decodePng, encodePng, mcpClient, rect, shrink, text, textWidth, type CorridorView, type McpClient, type RgbPicture, type ToolAnswer } from '../engine/sf/corridor-shots.ts'
import { paintPlan, type RoadPaint, type StreetTags } from '../engine/sf/marks.ts'
import { kerbsOf } from '../engine/sf/kerbs.ts'
import type { GraphRoad, Point, StreetGraph } from '../engine/sf/road-surface.ts'
import type { ReleaseLevel, ReleaseManifest } from '../engine/sf/place-rules.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const AUDIT_SCHEMA = 'voxelwright.course-audit/1'

// ── Thresholds, each with where it comes from ──

/** Distance along the course between ordinary stations (m): the issue's. */
export const STATION_EVERY_M = 50
/** A road, building or kerb counts as "within the corridor" this far from the route (m): the issue's. */
export const CORRIDOR_M = 40
/** A breaker is "on the course" when it stands this close to the route (m). The widest road a breaker sits on is 40 m (validateBreakers), so half of that plus a margin. */
export const BREAKER_ON_COURSE_M = 25
/** FLOATING_BUILDING: a base this far (m) above the lowest ground under its footprint: the issue's 0.5 m. */
export const FLOAT_M = 0.5
/** DEAD_END: a road end with a building footprint this far (m) straight on from it is closed by it, not leading nowhere: a garage door or a back wall stands at the kerb, and a footprint is drawn up to about a metre off the mapped end. */
export const CLOSED_M = 3
/** A dead end whose line carried on this far (m) would leave the loaded squares ran off the data, not off the road. */
export const OFF_DATA_REACH_M = 30
/** FLOATING_BUILDING read from the cell world: how far (m) from the lowest ground point to look inside the footprint, and how much air (m) under a standing cell counts as a gap a driver could see: three cells. */
export const FLOAT_LOOK_M = 2
export const FLOAT_AIR_M = 0.3
/** BREAKER_CLIP: a box may sink this far (m) into a building footprint: one cell, the world's resolution (10 cm). */
export const CLIP_DEPTH_M = 0.1
/** BREAKER_CLIP clearance: from pursuit-breakers.ts, the least gap between a structure and the carriageway (m). */
export const CLEARANCE_M = KERB_GAP_M
/**
 * KERB_SEAM tolerance (m): what the kerb data itself does to a line. sf/kerbs.ts simplifies every polyline with
 * Ramer-Douglas-Peucker at eps 0.28 cells (2.8 cm, `kerbsOf`'s default) and quantises to quarter cells (2.5 cm, `Math.round(p * 4)`),
 * so two ends that were one line can sit 5.3 cm apart without a defect.
 */
export const KERB_TOL_M = 0.28 / 10 + 0.25 / 10
/** KERB_SEAM: two kerb ends this near each other are one kerb that did not join. Farther is a dropped kerb or a crossing, which the graph maps as its own object. */
export const KERB_SEAM_REACH_M = 1.0
/** Image detectors: where along a mark (m ahead of the camera) a sample is read, and how far a pixel may be from the road (px margin). */
export const MARK_AHEAD_M = [5, 40]
/** A sample of a mark counts as painted when a pixel across it is yellow, `min(R, G) - B` at least this (8-bit channels): asphalt is grey (about 0), the page's centre lines are saturated yellow (about 200 lit, 150 in shade). No repo source: set on the kept Course 1 frames with --reanalyse. */
export const MARK_CHROMA = 40
/** MARKINGS_MISSING below this share of painted samples. No repo source: set on the kept frames. */
export const MARK_COVERAGE_MIN = 0.5
/** MARKINGS_LOW_CONTRAST below this median luminance ratio of a mark over the asphalt beside it (relative luminance, flare 0.05). Set on the kept frames: sound centre lines here measure 1.9 to 3.0, hidden or faded ones 1.0 to 1.4. */
export const MARK_CONTRAST_MIN = 1.5
/** WCAG 2.1 success criterion 1.4.11 asks 3:1 of a graphic against its neighbour. Not the flag (this renderer's yellow on its light asphalt is about 2:1 where sound); the report says how many stations fall short of it. */
export const MARK_CONTRAST_WCAG = 3
/** The mark lines judged are those this near the route (m): its own carriageway's, not a cross street's. */
export const MARK_ROUTE_M = 10
/** Only marks that run along the view are judged: the cosine of the angle between a mark and the camera's heading at least this. A line across the view, or at a corner, is edge-on and a pixel thin. */
export const MARK_ALIGN = 0.7
/** The ground under a station is the tiles' bare earth, which can lie off the road's surface; the camera's height over the road is searched this far either way (m), and the best fit is the one judged. */
export const GROUND_SEARCH_M = 0.8
/** FRAME_BLACK: a frame with this share of pixels near black (every channel under BLACK_LEVEL) shows nothing to judge: the camera is inside something solid or the world is not drawn there. No repo source. */
export const BLACK_SHARE = 0.9
export const BLACK_LEVEL = 12
/** Fewest samples a station needs before its marks are judged; a station that should show paint and gives fewer is MARKINGS_UNREAD. */
export const MARK_MIN_SAMPLES = 12
/** A lane dash is painted 3 m in every 9 (page/marks.ts), so a third of its samples at most: MARKINGS_MISSING under this share. */
export const DASH_COVERAGE_MIN = 0.12
/** A sample of a dash counts as painted when its brightest pixel is grey-white (channel spread under this, 8-bit) and MARK_CONTRAST_MIN over the asphalt beside it. */
export const WHITE_SPREAD = 40
/** The road under a station's camera is the graph's nearest within this (m) that runs along the view (MARK_ALIGN). */
export const ROAD_UNDER_M = 4
/** Lanes are 3.3 m wide (sf/marks.ts LANE). */
const LANE_M = 3.3
/** The camera's height over the road (m): a car's eye. */
export const EYE_M = 1.3
/** CAMERA_BURIED: the engine's ground straight under the eye is less than this far below it (m): the eye is in or at the ground, whatever colour the frame came out (inside rock draws black or a flat brown). Half a car's eye; no repo source. */
export const BURIED_M = EYE_M / 2

export const DETECTORS = {
  DEAD_END: { threshold: `a road end with no onward road within ${CORRIDOR_M} m of the course`, unit: 'roads' },
  DISCONNECTED: { threshold: `a road piece within ${CORRIDOR_M} m of the course in another component than the course's`, unit: 'segments' },
  FLOATING_BUILDING: { threshold: `base more than ${FLOAT_M} m above the lowest ground under the footprint`, unit: 'm' },
  BREAKER_CLIP: { threshold: `box sinks more than ${CLIP_DEPTH_M} m into a footprint, or stands less than ${CLEARANCE_M} m off the carriageway`, unit: 'm' },
  KERB_SEAM: { threshold: `kerb ends within ${KERB_SEAM_REACH_M} m that miss each other by more than ${KERB_TOL_M.toFixed(3)} m`, unit: 'm' },
  MARKINGS_MISSING: { threshold: `fewer than ${MARK_COVERAGE_MIN * 100}% of the centre-line samples the street graph expects are yellow in the frame (chroma ${MARK_CHROMA}), or fewer than ${DASH_COVERAGE_MIN * 100}% of a one-way street's lane-dash samples are white`, unit: 'share' },
  FRAME_BLACK: { threshold: `at least ${BLACK_SHARE * 100}% of the frame's pixels under ${BLACK_LEVEL}/255 in every channel`, unit: 'share' },
  CAMERA_BURIED: { threshold: `the engine's ground straight under the eye less than ${BURIED_M} m below it`, unit: 'm' },
  MARKINGS_LOW_CONTRAST: { threshold: `median centre-line contrast over the asphalt below ${MARK_CONTRAST_MIN}:1`, unit: 'ratio' },
  MARKINGS_UNREAD: { threshold: `the street graph puts paint under the camera (a centre line or lane dashes) and the frame gives fewer than ${MARK_MIN_SAMPLES} samples of it, or no road of the graph is under the camera`, unit: 'samples' },
}

export type DetectorName = keyof typeof DETECTORS

/** A thing that a detector found wrong: where (world metres), how bad (`value`, in the detector's unit), and what it is. */
export interface Finding {
  type: DetectorName
  x: number
  z: number
  value: number
  detail: Record<string, unknown>
  /** Metres along the course, where the detector knows it. */
  s?: number
  /** The number of the nearest station and how far off it is, once the stations are made. */
  station?: number
  awayM?: number
}
/** What a detector did, with the counts of its own beside: `skipped` says why it did not run. */
export interface DetectorResult { ran: boolean; threshold: string; unit: string; examined?: number; skipped?: string; [count: string]: unknown }
export type DetectorResults = Partial<Record<DetectorName, DetectorResult>>

// ── Geometry ──

/** A closed outline and its holes, metres. */
type Rings = readonly (readonly XZ[])[]
/** A mark's line on the road, metres. */
export type MarkLine = readonly [from: XZ, to: XZ]
/** The ground's height (m) at world metres, or null where there is none to stand on. */
export type GroundAt = (x: number, z: number) => number | null

const dist = (a: XZ, b: XZ) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** A polyline in metres with distances along it. */
export class Poly {
  declare readonly pts: readonly XZ[]
  /** The distance along at each point. */
  declare readonly cum: number[]
  declare readonly length: number

  constructor(points: readonly XZ[]) {
    this.pts = points
    this.cum = [0]
    for (let i = 1; i < points.length; i++) this.cum.push(this.cum[i - 1] + dist(points[i - 1], points[i]))
    this.length = this.cum[this.cum.length - 1]
  }

  /** The point `s` metres along. */
  at(s: number): XZ {
    s = Math.max(0, Math.min(this.length, s))
    let i = 1
    while (i < this.cum.length - 1 && this.cum[i] < s) i++
    const a = this.pts[i - 1], b = this.pts[i], seg = this.cum[i] - this.cum[i - 1], f = seg > 0 ? (s - this.cum[i - 1]) / seg : 0
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]
  }

  /** The way the line runs at `s`, a unit vector (x, z), over `span` metres each side. */
  tangent(s: number, span = 8): XZ {
    const a = this.at(s - span), b = this.at(s + span), l = dist(a, b) || 1
    return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]
  }

  /** The nearest point at or after `from` metres along: { d: metres off the line, s: metres along }. */
  project(p: XZ, from = 0): { d: number; s: number } {
    let best = { d: Infinity, s: 0 }
    for (let i = 1; i < this.pts.length; i++) {
      if (this.cum[i] < from) continue
      const a = this.pts[i - 1], b = this.pts[i], dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz
      let u = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2 : 0
      u = Math.max(0, Math.min(1, u))
      let s = this.cum[i - 1] + u * Math.sqrt(l2)
      if (s < from) { s = from; u = Math.sqrt(l2) > 0 ? (from - this.cum[i - 1]) / Math.sqrt(l2) : 0 }
      const d = Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dz)
      if (d < best.d - 1e-9) best = { d, s }
    }
    return best
  }

  /** Distance from `p` to the line (whole line). */
  distanceTo(p: XZ): number { return this.project(p, 0).d }
}

/** Even-odd point in rings (all rings of a footprint, so a courtyard is a hole). */
export function inRings(rings: Rings, x: number, z: number): boolean {
  let inside = false
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], zi = ring[i][1], xj = ring[j][0], zj = ring[j][1]
      if ((zi > z) !== (zj > z) && x < xi + ((z - zi) * (xj - xi)) / (zj - zi)) inside = !inside
    }
  }
  return inside
}

/** How far a point is from the nearest edge of the rings. */
export function distToRings(rings: Rings, x: number, z: number): number {
  let best = Infinity
  for (const ring of rings) for (let i = 0; i < ring.length; i++) best = Math.min(best, distanceToSegmentM([x, z], ring[i], ring[(i + 1) % ring.length]))
  return best
}

const bbox = (pts: readonly XZ[]): [x0: number, z0: number, x1: number, z1: number] => {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
  for (const [x, z] of pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z) }
  return [x0, z0, x1, z1]
}

// ── Street graph (raw squares: topology and kerbs) ──

/** A square's file name from world metres: the graph squares are 1 km, named by their south-west corner in UTM km (racing-core's `covers`). */
export function squareName(x: number, z: number): string {
  const e = Math.floor((x + 500_000 - 700) / 1000) * 1000 + 700, n = Math.floor((4_250_000 - z - 500) / 1000) * 1000 + 500
  return `${(e / 1000).toFixed(1)}_${(n / 1000).toFixed(1)}`
}

/** The graph squares (names) a polyline's bounding box, grown by `marginM`, touches. */
export function squaresAround(poly: Pick<Poly, 'pts'>, marginM: number): string[] {
  const [x0, z0, x1, z1] = bbox(poly.pts), names = new Set<string>()
  for (let x = x0 - marginM; x <= x1 + marginM + 500; x += 500) for (let z = z0 - marginM; z <= z1 + marginM + 500; z += 500) names.add(squareName(Math.min(x, x1 + marginM), Math.min(z, z1 + marginM)))
  return [...names]
}

/** Loads graph squares by name from a folder; a missing one is listed, not thrown. */
export function loadSquares(dir: string, names: readonly string[]): { graphs: StreetGraph[]; missing: string[] } {
  const graphs: StreetGraph[] = [], missing: string[] = []
  for (const n of names) {
    const f = join(dir, `${n}.json`)
    if (existsSync(f)) graphs.push(JSON.parse(readFileSync(f, 'utf8')))
    else missing.push(n)
  }
  return { graphs, missing }
}

/** A drivable road between two nodes, its centre line in metres. */
export interface NetRoad { id: string; a: number; b: number; line: XZ[]; highway: string; name: string; tunnel: boolean; bridge: boolean; lanes: number }
export interface RoadNet { roads: readonly NetRoad[] }

/** The drivable roads of some graph squares as plain data: nodes, a centre line in metres, class, name, tunnel and bridge. */
export function netOf(graphs: readonly Pick<StreetGraph, 'roads'>[]): RoadNet {
  const roads: NetRoad[] = [], seen = new Set<string>()
  for (const g of graphs) for (const r of g.roads ?? []) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    roads.push({ id: r.id, a: r.nodes[0], b: r.nodes[1], line: r.line.map(([x, z]): XZ => [x / 10, z / 10]), highway: r.highway, name: r.name ?? '', tunnel: r.tunnel != null && r.tunnel !== 'no', bridge: r.bridge != null && r.bridge !== 'no', lanes: r.lanes })
  }
  return { roads }
}

// ── Detectors: geometric ──

/** What `detectDeadEnds` is told of the course and the city, each explained above it. */
export interface DeadEndOptions {
  nearM?: number
  covers?: (p: XZ) => boolean
  exempt?: ReadonlySet<number>
  tunnelAt?: ((s: number) => boolean) | null
  builtAt?: ((p: XZ) => boolean) | null
}

/**
 * DEAD_END: a drivable road end within `nearM` of the course with no onward road (one neighbour only, either way), that
 * is not exempt (a mapped cul-de-sac: `exempt`, a set of node ids; the street graph carries none, so it is empty unless a
 * caller knows better) and does not run off the loaded data (the line carried on `OFF_DATA_REACH_M` leaves `covers`).
 * Two more are set aside, each counted, when the caller can tell: an end on another level than the course where it
 * passes (`tunnelAt(s)`, the course's tunnel flag at distance s: a street over the Broadway Tunnel cannot be seen from the
 * bore), and an end a building closes (`builtAt([x, z])`: something stands within `CLOSED_M` straight on from it, as an
 * alley ends at a garage or a back wall; a road that runs out into open ground is still flagged).
 * Returns { flags, examined, exempted, offData, otherLevel, closed }: examined is the road ends within reach of the course.
 */
export function detectDeadEnds(net: RoadNet, course: Poly, { nearM = CORRIDOR_M, covers = () => true, exempt = new Set(), tunnelAt = null, builtAt = null }: DeadEndOptions = {}) {
  const neighbours = new Map<number, Set<number>>(), at = new Map<number, { p: XZ; q: XZ }[]>()
  const add = (n: number, m: number, p: XZ, q: XZ) => {
    if (!neighbours.has(n)) neighbours.set(n, new Set())
    neighbours.get(n)!.add(m)
    if (!at.has(n)) at.set(n, [])
    at.get(n)!.push({ p, q })
  }
  for (const r of net.roads) {
    if (r.a === r.b) continue
    add(r.a, r.b, r.line[0], r.line[1] ?? r.line[0])
    add(r.b, r.a, r.line[r.line.length - 1], r.line[r.line.length - 2] ?? r.line[r.line.length - 1])
  }
  const flags: Finding[] = []
  let examined = 0, exempted = 0, offData = 0, otherLevel = 0, closed = 0
  for (const [node, set] of neighbours) {
    const { p, q } = at.get(node)![0]
    const near = course.project(p)
    if (near.d > nearM) continue
    examined++
    if (set.size !== 1) continue
    if (exempt.has(node)) { exempted++; continue }
    const dx = p[0] - q[0], dz = p[1] - q[1], l = Math.hypot(dx, dz) || 1
    if (!covers([p[0] + (dx / l) * OFF_DATA_REACH_M, p[1] + (dz / l) * OFF_DATA_REACH_M])) { offData++; continue }
    const road = net.roads.find((r) => r.a === node || r.b === node)
    if (tunnelAt && tunnelAt(near.s) !== Boolean(road?.tunnel)) { otherLevel++; continue }
    if (builtAt) {
      let built = false
      for (let k = 0.5; k <= CLOSED_M && !built; k += 0.5) built = builtAt([p[0] + (dx / l) * k, p[1] + (dz / l) * k])
      if (built) { closed++; continue }
    }
    flags.push({ type: 'DEAD_END', x: p[0], z: p[1], s: near.s, value: near.d, detail: { node, road: road?.name || '(unnamed)', highway: road?.highway } })
  }
  return { flags, examined, exempted, offData, otherLevel, closed }
}

/** The ids of the nodes of the road under each gate, so that the course's road component is known by where the gates stand. */
export function courseNodes(net: RoadNet, gates: readonly { at: XZ; tunnel?: boolean; name?: string }[]): Set<number> {
  const nodes = new Set<number>()
  for (const g of gates) {
    let best: { d: number; r: NetRoad } | null = null
    for (const r of net.roads) {
      if (r.tunnel !== Boolean(g.tunnel)) continue
      if (g.name && r.name !== g.name) continue
      let d = Infinity
      for (let i = 0; i + 1 < r.line.length; i++) d = Math.min(d, distanceToSegmentM(g.at, r.line[i], r.line[i + 1]))
      if (d <= ROAD_MAX_M && (!best || d < best.d)) best = { d, r }
    }
    if (best) { nodes.add(best.r.a); nodes.add(best.r.b) }
  }
  return nodes
}

/**
 * DISCONNECTED: road pieces (undirected components of the drivable segments) within `nearM` of the course that are not
 * the course's own component (the components of `gateNodes`). One flag a piece, at the point of it nearest the course.
 * Also says when the gates themselves lie in more than one component. Undirected, so a one-way street is not a break.
 */
export function detectDisconnected(net: RoadNet, course: Poly, gateNodes: ReadonlySet<number>, { nearM = CORRIDOR_M } = {}) {
  const parent = new Map<number, number>() // every node asked for below is in it
  const find = (n: number) => { let r = n; while (parent.get(r) !== r) r = parent.get(r)!; while (parent.get(n) !== r) { const up = parent.get(n)!; parent.set(n, r); n = up } return r }
  for (const r of net.roads) for (const n of [r.a, r.b]) if (!parent.has(n)) parent.set(n, n)
  for (const r of net.roads) { const x = find(r.a), y = find(r.b); if (x !== y) parent.set(x, y) }
  const own = new Set([...gateNodes].filter((n) => parent.has(n)).map(find))
  const pieces = new Map<number, { segments: number; best: { d: number; p: XZ; s: number }; road: NetRoad }>()
  let examined = 0
  for (const r of net.roads) {
    let best = { d: Infinity, p: r.line[0], s: 0 }
    for (const p of r.line) { const j = course.project(p); if (j.d < best.d) best = { d: j.d, p, s: j.s } }
    if (best.d > nearM) continue
    examined++
    const root = find(r.a)
    if (own.has(root)) continue
    const piece = pieces.get(root) ?? { segments: 0, best, road: r }
    piece.segments++
    if (best.d < piece.best.d) { piece.best = best; piece.road = r }
    pieces.set(root, piece)
  }
  const flags = [...pieces.values()].map((p): Finding => ({ type: 'DISCONNECTED', x: p.best.p[0], z: p.best.p[1], s: p.best.s, value: p.best.d, detail: { segments: p.segments, road: p.road.name || '(unnamed)', highway: p.road.highway } }))
  return { flags, examined, gateComponents: own.size }
}

/** A building's footprint and the height of its base, metres. */
export interface Building { id: string; base: number; rings: Rings }

/**
 * FLOATING_BUILDING: buildings `{ id, base, rings }` (metres in x, z; `base` and `groundAt` in metres) near the course whose base is more than
 * FLOAT_M above the lowest ground sampled under the footprint (corners, edge middles, every 2 m inside). `groundAt(x, z)` may answer null (water: not sampled).
 * The core fills a building's columns from the ground under each one, using the base only to place its storeys, so a base
 * above the ground is a plinth, not a gap. Given `airUnder(x, z, lowM, topM)` (the metres of air between the ground and the
 * cells standing at `topM`, read from the cell world the page draws), a building is flagged only where a column inside its
 * footprint within FLOAT_LOOK_M of its lowest ground has at least FLOAT_AIR_M of air under it; the others are counted as
 * `filledToGround`.
 */
export function detectFloatingBuildings(buildings: readonly Building[], course: Poly, groundAt: GroundAt, { nearM = CORRIDOR_M, thresholdM = FLOAT_M, airUnder = null }: { airUnder?: ((x: number, z: number, lowM: number, topM: number) => number) | null; nearM?: number; thresholdM?: number } = {}) {
  const flags: Finding[] = [], gaps: number[] = []
  let examined = 0, sampledBuildings = 0, filledToGround = 0
  for (const b of buildings) {
    const verts = b.rings.flat()
    let near = Infinity, nearP = verts[0]
    for (const v of verts) { const d = course.distanceTo(v); if (d < near) { near = d; nearP = v } }
    if (near > nearM) continue
    examined++
    const samples: XZ[] = []
    for (const ring of b.rings) for (let i = 0; i < ring.length; i++) { const p = ring[i], q = ring[(i + 1) % ring.length]; samples.push(p, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]) }
    const [x0, z0, x1, z1] = bbox(verts)
    for (let z = z0 + 1; z < z1; z += 2) for (let x = x0 + 1; x < x1; x += 2) if (inRings(b.rings, x, z)) samples.push([x, z])
    let low = Infinity, lowAt: XZ | null = null
    for (const p of samples) { const g = groundAt(p[0], p[1]); if (g !== null && g < low) { low = g; lowAt = p } }
    if (lowAt === null) continue
    sampledBuildings++
    const gap = b.base - low
    gaps.push(gap)
    if (gap <= thresholdM) continue
    let air: number | null = null
    if (airUnder) {
      air = 0
      for (let dz = -FLOAT_LOOK_M; dz <= FLOAT_LOOK_M; dz += 0.2) for (let dx = -FLOAT_LOOK_M; dx <= FLOAT_LOOK_M; dx += 0.2) {
        const x = lowAt[0] + dx, z = lowAt[1] + dz
        if (inRings(b.rings, x, z)) air = Math.max(air, airUnder(x, z, low, b.base + 0.5))
      }
      if (air < FLOAT_AIR_M) { filledToGround++; continue }
    }
    flags.push({ type: 'FLOATING_BUILDING', x: lowAt[0], z: lowAt[1], s: course.project(nearP).s, value: gap, detail: { id: b.id, baseM: b.base, lowestGroundM: low, samples: samples.length, ...(air === null ? {} : { airUnderM: air }) } })
  }
  // The spread of base - lowest ground across every building looked at: a datum fault shows as a median off zero, not as flags.
  gaps.sort((p, q) => p - q)
  const at = (f: number) => (gaps.length ? Math.round(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * f))] * 100) / 100 : null)
  return { flags, examined, sampled: sampledBuildings, filledToGround, gapM: { p10: at(0.1), median: at(0.5), p90: at(0.9), p99: at(0.99) } }
}

/** Where a breaker stands, metres. `breakerGeometry` says what `solids` and `offRoad` hold. */
export interface BreakerGeometry extends Pick<BreakerPlacement, 'id' | 'kind' | 'at'> {
  mount: Mount
  origin: XZ
  bounds: XZ[]
  solids: XZ[][]
  offRoad: XZ[][]
  road: { at: XZ; right: XZ; along: XZ; lo: number; hi: number }
  gantryClearanceM: number | null
}

/**
 * Where a placement stands in the world as the page puts it (a `Breaker`'s own origin and axes), in metres: its bounds as a
 * rectangle, the rectangles that must stand clear of buildings (the bounds, or a gantry's legs: the span is over the road), the
 * ones that must stand off the carriageway, and the carriageway as a band across the road. Nothing here is a copy of the rules:
 * the box and the origin come from the blueprint and the Breaker.
 */
export function breakerGeometry(placement: BreakerPlacement): BreakerGeometry {
  const br = new Breaker(placement), bp = br.blueprint
  const origin: XZ = [br.ox / 10, br.oz / 10]
  const world = (lx: number, lz: number): XZ => [origin[0] + (lx * br.ax + lz * br.fx) / 10, origin[1] + (lx * br.az + lz * br.fz) / 10]
  const rect4 = (x0: number, z0: number, x1: number, z1: number) => [world(x0, z0), world(x1, z0), world(x1, z1), world(x0, z1)]
  const bounds = rect4(bp.min[0], bp.min[2], bp.max[0], bp.max[2])
  const og = bp.grid.origin
  const legs = bp.mount === 'over' ? bp.pillars.map((p) => rect4((p.box[0] - og[0]) * STEP, (p.box[2] - og[2]) * STEP, (p.box[3] - og[0]) * STEP, (p.box[5] - og[2]) * STEP)) : []
  const b = (placement.road.bearingDeg * Math.PI) / 180, right: XZ = [Math.cos(b), Math.sin(b)], along: XZ = [Math.sin(b), -Math.cos(b)]
  const half = placement.road.widthM / 2
  return {
    id: placement.id, kind: placement.kind, mount: bp.mount, at: placement.at, origin, bounds,
    solids: bp.mount === 'over' ? legs : [bounds],
    // Pieces that must stand clear of the carriageway: all of a roadside box, a gantry's legs; a barricade closes the way by design.
    offRoad: bp.mount === 'roadside' ? [bounds] : bp.mount === 'over' ? legs : [],
    // The carriageway: its across range from the road line through `at` (right of travel positive), and the unit vectors.
    road: { at: placement.at, right, along, lo: placement.road.centreM - half, hi: placement.road.centreM + half },
    gantryClearanceM: bp.mount === 'over' ? (bp.head.box[1] * STEP) / 10 : null,
  }
}

/** Metres a polygon stands off the carriageway band (negative: into it). */
export function clearanceOf(poly: readonly XZ[], road: Omit<BreakerGeometry['road'], 'along'>): number {
  let lo = Infinity, hi = -Infinity
  for (const p of poly) { const c = (p[0] - road.at[0]) * road.right[0] + (p[1] - road.at[1]) * road.right[1]; lo = Math.min(lo, c); hi = Math.max(hi, c) }
  return Math.max(road.lo - hi, lo - road.hi)
}

/**
 * BREAKER_CLIP for one breaker: how far its solid footprint sinks into a building (m, sampled every 0.25 m) and how far the
 * parts that must stand off the road do (m). `buildings`: `{ id, rings }` in metres.
 */
export function detectBreakerClip(geom: BreakerGeometry, buildings: readonly Pick<Building, 'id' | 'rings'>[], { depthM = CLIP_DEPTH_M, clearanceM = CLEARANCE_M } = {}) {
  const flags: Finding[] = []
  let worst: { depth: number; id: string | null; at: XZ | null } = { depth: 0, id: null, at: null }
  for (const poly of geom.solids) {
    const [x0, z0, x1, z1] = bbox(poly)
    for (const b of buildings) {
      const [bx0, bz0, bx1, bz1] = bbox(b.rings.flat())
      if (bx1 < x0 || bx0 > x1 || bz1 < z0 || bz0 > z1) continue
      for (let z = z0; z <= z1; z += 0.25) for (let x = x0; x <= x1; x += 0.25) {
        if (!inRings([poly], x, z) || !inRings(b.rings, x, z)) continue
        const depth = distToRings(b.rings, x, z)
        if (depth > worst.depth) worst = { depth, id: b.id, at: [x, z] }
      }
    }
  }
  if (worst.depth > depthM) flags.push({ type: 'BREAKER_CLIP', x: worst.at![0], z: worst.at![1], value: worst.depth, detail: { breaker: geom.id, kind: geom.kind, what: 'building', building: worst.id } })
  let tightest = Infinity, tightAt = geom.origin
  for (const poly of geom.offRoad) { const c = clearanceOf(poly, geom.road); if (c < tightest) { tightest = c; tightAt = poly[0] } }
  if (tightest < clearanceM) flags.push({ type: 'BREAKER_CLIP', x: tightAt[0], z: tightAt[1], value: tightest, detail: { breaker: geom.id, kind: geom.kind, what: 'carriageway', requiredM: clearanceM } })
  if (geom.gantryClearanceM !== null && geom.gantryClearanceM < GANTRY_CLEARANCE_M) flags.push({ type: 'BREAKER_CLIP', x: geom.origin[0], z: geom.origin[1], value: geom.gantryClearanceM, detail: { breaker: geom.id, kind: geom.kind, what: 'clear height', requiredM: GANTRY_CLEARANCE_M } })
  return { flags, worstDepthM: worst.depth, tightestM: Number.isFinite(tightest) ? tightest : null }
}

/** A kerb, metres. */
export interface KerbLine { closed: boolean; pts: readonly XZ[] }

/**
 * KERB_SEAM: kerb polylines (`{ pts: [[x, z] metres], closed }`) within `nearM` of the course whose open ends nearly meet
 * another kerb's end (within KERB_SEAM_REACH_M, the two running toward each other) and miss by more than KERB_TOL_M, as a
 * gap along the line or a step across it. Value is the larger of the two. Each pair once.
 */
export function detectKerbSeams(polys: readonly KerbLine[], course: Poly, { nearM = CORRIDOR_M, tolM = KERB_TOL_M, reachM = KERB_SEAM_REACH_M } = {}) {
  /** `t` is the way the kerb runs out of its end `p`. */
  const ends: { k: KerbLine; p: XZ; t: XZ }[] = []
  for (const k of polys) {
    if (k.closed || k.pts.length < 2) continue
    for (const first of [true, false]) {
      const p = first ? k.pts[0] : k.pts[k.pts.length - 1], q = first ? k.pts[1] : k.pts[k.pts.length - 2], l = dist(p, q) || 1
      if (course.distanceTo(p) > nearM) continue
      ends.push({ k, p, t: [(p[0] - q[0]) / l, (p[1] - q[1]) / l] })
    }
  }
  const flags: Finding[] = []
  for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
    const a = ends[i], b = ends[j]
    if (a.k === b.k || dist(a.p, b.p) > reachM) continue
    if (a.t[0] * b.t[0] + a.t[1] * b.t[1] > -0.7) continue // running toward each other, so one kerb broken, not two meeting at a corner
    const rx = b.p[0] - a.p[0], rz = b.p[1] - a.p[1]
    const gap = Math.abs(rx * a.t[0] + rz * a.t[1]), step = Math.abs(rx * a.t[1] - rz * a.t[0])
    const value = Math.max(gap, step)
    if (value > tolM) flags.push({ type: 'KERB_SEAM', x: (a.p[0] + b.p[0]) / 2, z: (a.p[1] + b.p[1]) / 2, s: course.project(a.p).s, value, detail: { gapM: gap, stepM: step } })
  }
  // Two kerbs drawn twice (overlapping squares) find the same seam twice: one flag a place.
  const kept: Finding[] = []
  for (const f of flags.sort((a, b) => b.value - a.value)) if (!kept.some((k) => Math.hypot(k.x - f.x, k.z - f.z) < 0.5)) kept.push(f)
  return { flags: kept, examined: ends.length }
}

// ── The release's tiles: ground and building footprints (.bay packs) ──

const BAY_MAGIC = 0x3159_4142
const BED = -30

/** What the audit reads of a .bay pack. The ground is in cells, `gw` by `gw`, a sample every `gstep` cells from (gx0, gz0). */
export interface BayPack { gstep: number; gw: number; gx0: number; gz0: number; ground: Int16Array; buildings: { base: number; rings: Point[][] }[] }

/** One .bay pack: its ground grid and its buildings (rings in cells), read as bay.rs `read` does for the parts the audit needs. */
export function readPack(buf: Buffer): BayPack {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const head = Array.from({ length: 16 }, (_, i) => dv.getInt32(i * 4, true))
  if (head[0] !== BAY_MAGIC) throw new Error('not a BAY1 pack')
  const gw = head[5], tw = head[8] > 0 ? head[9] : 0, nb = head[12], nv = head[13], nt = head[14]
  let at = 64
  const ground = new Int16Array(gw * gw)
  for (let i = 0; i < gw * gw; i++) ground[i] = dv.getInt16(at + i * 2, true)
  at += gw * gw * 2 + tw * tw * 2 + tw * tw * 2 // top, class, tint
  if (head[15] & 1) at += tw * tw * 2 // walls
  const rows: number[][] = []
  for (let i = 0; i < nb; i++) rows.push(Array.from({ length: 6 }, (_, k) => dv.getInt32(at + i * 24 + k * 4, true)))
  at += nb * 24
  const verts: number[][] = []
  for (let i = 0; i < nv; i++) verts.push([dv.getInt32(at + i * 12, true), dv.getInt32(at + i * 12 + 4, true), dv.getInt32(at + i * 12 + 8, true)])
  void nt
  const buildings = rows.map(([first, count, , , , base]) => {
    const rings: Point[][] = []
    let ring: Point[] = []
    for (const v of verts.slice(first, first + count)) { ring.push([v[0], v[1]]); if (v[2] & 4) { rings.push(ring); ring = [] } }
    if (ring.length) rings.push(ring)
    return { base, rings }
  })
  return { gstep: head[4], gw, gx0: head[6], gz0: head[7], ground, buildings }
}

const CORE = join(ROOT, 'engine/page/core.wasm')
/**
 * The cells of a release's own level-0 tiles, without the houses the page generates, through this checkout's core (no GPU),
 * or null when the core is not built. `airUnder(x, z, lowM, topM)`: where a cell stands at `topM` (metres), the metres of
 * air between `lowM` and it in that column; 0 where nothing stands there or the column is solid.
 */
export function cellWorld(releaseDir: string | null): { airUnder(x: number, z: number, lowM: number, topM: number): number } | null {
  if (!releaseDir || !existsSync(CORE)) return null
  const api = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(CORE)), {}).exports as unknown as import('../engine/page/core-abi.d.ts').CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
  const manifest: ReleaseManifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
  const level = manifest.levels.find((l) => l.level === 0)!, size = level.size, loaded = new Set<string>()
  // Not openCity (#3229): a staged release has no bay/ files, and what is judged is the tiles' own buildings, read where the course needs them.
  api.bay_begin()
  const load = (x: number, z: number) => {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const key = `${Math.floor(x / size) + dx}_${Math.floor(z / size) + dz}`
      if (loaded.has(key) || !level.tiles[key]) continue
      loaded.add(key)
      const bytes = readFileSync(join(releaseDir, level.tiles[key].path)), at = api.bay_room(bytes.length)
      new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
      if (api.bay_load() < 0) throw Error(`the core does not read tile ${key}`)
    }
  }
  return {
    airUnder(x: number, z: number, lowM: number, topM: number) {
      const xc = Math.round(x * 10), zc = Math.round(z * 10), top = Math.round(topM * 10)
      load(xc, zc)
      if (!api.world_kind(xc, top, zc)) return 0
      let air = 0
      for (let y = Math.round(lowM * 10) + 1; y < top; y++) if (!api.world_kind(xc, y, zc)) air++
      return air / 10
    },
  }
}

/** A release's level-0 tiles by place, read when asked and kept. */
export class TileStore {
  declare readonly dir: string
  declare readonly level: ReleaseLevel
  /** A tile's side, cells. */
  declare readonly size: number
  /** By `key`: null for a place with no tile. */
  declare readonly packs: Map<string, BayPack | null>

  constructor(releaseDir: string) {
    this.dir = releaseDir
    const manifest: ReleaseManifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
    this.level = manifest.levels.find((l) => l.level === 0)!
    this.size = this.level.size
    this.packs = new Map()
  }

  key(xCells: number, zCells: number): string { return `${Math.floor(xCells / this.size)}_${Math.floor(zCells / this.size)}` }

  pack(key: string): BayPack | null {
    if (!this.packs.has(key)) {
      const t = this.level.tiles[key]
      this.packs.set(key, t ? readPack(readFileSync(join(this.dir, t.path))) : null)
    }
    return this.packs.get(key)!
  }

  /** Ground (m over the datum) at world metres, as bay.rs `ground_height` interpolates it; null off the tiles or in water. */
  groundAt(x: number, z: number): number | null {
    const xc = x * 10, zc = z * 10, p = this.pack(this.key(xc, zc))
    if (!p) return null
    const fx = (xc - p.gx0) / p.gstep, fz = (zc - p.gz0) / p.gstep
    const i = Math.max(0, Math.min(p.gw - 2, Math.trunc(fx))), j = Math.max(0, Math.min(p.gw - 2, Math.trunc(fz)))
    const u = Math.max(0, Math.min(1, fx - i)), v = Math.max(0, Math.min(1, fz - j))
    const s = (a: number, b: number) => p.ground[b * p.gw + a]
    const [a, b, c, d] = [s(i, j), s(i + 1, j), s(i, j + 1), s(i + 1, j + 1)]
    if (Math.min(a, b, c, d) <= BED) return null
    return (a + (b - a) * u + (c + (d - c) * u - (a + (b - a) * u)) * v) / 10
  }

  /** Buildings (rings and base in metres) whose tiles the polyline's box, grown by marginM, touches; each once. */
  buildingsNear(poly: Pick<Poly, 'pts'>, marginM: number): { buildings: Building[]; tilesMissing: number } {
    const [x0, z0, x1, z1] = bbox(poly.pts), out: Building[] = [], seen = new Set<string>()
    const tile = this.size / 10
    for (let tx = Math.floor((x0 - marginM) / tile); tx <= Math.floor((x1 + marginM) / tile); tx++) for (let tz = Math.floor((z0 - marginM) / tile); tz <= Math.floor((z1 + marginM) / tile); tz++) {
      const p = this.pack(`${tx}_${tz}`)
      if (!p) continue
      for (const b of p.buildings) {
        const rings = b.rings.map((r) => r.map(([x, z]): XZ => [x / 10, z / 10]))
        const id = `${rings[0][0][0]}_${rings[0][0][1]}`
        if (seen.has(id)) continue
        seen.add(id)
        out.push({ id, base: b.base / 10, rings })
      }
    }
    return { buildings: out, tilesMissing: 0 }
  }
}

// ── The course: route and stations ──

/** An edge of the junction graph near a place: how far off (m) and the way it runs there (null only while none of it has been measured). */
export interface Candidate { e: number; d: number; along: XZ | null }

/** The edges of a junction graph within `slackM` of the nearest one to a place (m), nearest first, at most `most`; those running the way of `dir` (a unit vector) only, when given. */
export function snapCandidates(g: JunctionGraph, p: XZ, { tunnel = null, dir = null, radiusM = 40, slackM = 6, most = 6 }: { tunnel?: boolean | null; dir?: XZ | null; radiusM?: number; slackM?: number; most?: number } = {}): Candidate[] {
  const cands: Candidate[] = []
  let best = Infinity
  for (let e = 0; e < g.edgeCount; e++) {
    if (tunnel !== null && Boolean(g.edgeFlags[e] & J_TUNNEL) !== tunnel) continue
    let d = Infinity, along: XZ | null = null
    for (let k = g.pointStart[e]; k < g.pointStart[e + 1] - 1; k++) {
      const a: XZ = [g.pointX[k] / 10, g.pointZ[k] / 10], b: XZ = [g.pointX[k + 1] / 10, g.pointZ[k + 1] / 10], dd = distanceToSegmentM(p, a, b)
      if (dd < d) { d = dd; const l = dist(a, b) || 1; along = [(b[0] - a[0]) / l, (b[1] - a[1]) / l] }
    }
    if (d > radiusM) continue
    cands.push({ e, d, along })
    best = Math.min(best, d)
  }
  return cands.filter((c) => c.d <= best + slackM && (!dir || c.along![0] * dir[0] + c.along![1] * dir[1] > 0)).sort((a, b) => a.d - b.d).slice(0, most)
}

/** Metres of road the router drives from the end of edge `a` to the start of edge `b` (0 when they join), or Infinity when it finds none. */
function legLength(g: JunctionGraph, router: JunctionRouter, a: number, b: number, out: Int32Array): { n: number; metres: number } {
  if (a === b || g.edgeTo[a] === g.edgeFrom[b]) return { n: 0, metres: 0 }
  const n = router.route(g.edgeTo[a], g.edgeFrom[b], 'racer', out, a)
  if (n < 0) return { n, metres: Infinity }
  let metres = 0
  for (let i = 0; i < n; i++) metres += g.edgeLen[out[i]] / 10
  return { n, metres }
}

/** The start or a gate, with the edges it may stand on. The start has a heading and the others a gate. */
interface Waypoint { id: string; at: XZ; tunnel: boolean; radiusM: number; heading?: number; gate?: Gate; cands: Candidate[] }
/** Where the start or a gate stands along the route, and how far off it (m). */
export interface Stand { id: string; gate: Gate | null; s: number; offM: number }
/** A tunnel's mouth on the route. */
export interface Portal { s: number; at: XZ; kind: 'portal-in' | 'portal-out' }
/** A course driven over the junction graph, as `routeCourse` tells it. `edgeOf` and `flags` (in a tunnel) go with `pts`. */
export interface CourseRoute {
  poly: Poly
  pts: XZ[]
  edges: number[]
  edgeOf: number[]
  flags: boolean[]
  stands: Stand[]
  portals: Portal[]
  tunnelAt: (s: number) => boolean
  problems: string[]
}

/**
 * The course as a line: the start and each gate snapped to the junction graph (several edges are candidates a gate: both ways
 * of a two-way road, a tunnel's two bores, the pockets at a junction; the ones that make the shortest drive from start to
 * finish are taken), joined by the `racer` route the rivals drive. Returns the route's `edges`, a point list in metres with
 * each point's edge and tunnel flag, and where each gate stands along it (the closest approach after the one before).
 * Problems (a gate off the route, a gap) are listed, never thrown.
 */
export function routeCourse(course: Course, g: JunctionGraph, router: JunctionRouter): CourseRoute {
  const problems: string[] = []
  const waypoints = [
    { id: 'start', at: course.start.at, tunnel: course.start.road.tunnel, radiusM: ROAD_MAX_M, heading: (course.start.headingDeg * Math.PI) / 180 },
    ...lapGates(course).map((gate) => ({ id: gate.id, at: gate.at, tunnel: gate.road.tunnel, radiusM: gate.radiusM, gate })),
  ] as Waypoint[] // `cands` is filled in just below
  waypoints.forEach((w) => {
    w.cands = snapCandidates(g, w.at, { tunnel: w.tunnel, dir: w.heading !== undefined ? [Math.sin(w.heading), -Math.cos(w.heading)] : null })
    if (!w.cands.length) problems.push(`${w.id}: no ${w.tunnel ? 'tunnel ' : ''}road in the graph within 40 m of (${w.at.join(', ')})`)
  })
  const placed = waypoints.filter((w) => w.cands.length)
  const out = new Int32Array(4096)
  // The cheapest choice of one candidate a waypoint, by dynamic programming over the legs.
  let best: { cost: number; from: number; c: Candidate }[] = placed[0].cands.map((c) => ({ cost: 0, from: -1, c }))
  const table = [best]
  for (let i = 1; i < placed.length; i++) {
    const row = placed[i].cands.map((c) => {
      let pick = { cost: Infinity, from: -1, c }
      best.forEach((prev, k) => { const cost = prev.cost + legLength(g, router, prev.c.e, c.e, out).metres + c.d; if (cost < pick.cost) pick = { cost, from: k, c } })
      return pick
    })
    table.push(row)
    best = row
  }
  let k = best.reduce((m, r, i) => (r.cost < best[m].cost ? i : m), 0)
  const chosen: Candidate[] = []
  for (let i = placed.length - 1; i >= 0; i--) { chosen[i] = table[i][k].c; k = table[i][k].from }
  const edges: number[] = []
  let prev: Waypoint | null = null
  placed.forEach((w, i) => {
    const e = chosen[i].e
    if (prev === null) edges.push(e)
    else if (e !== edges[edges.length - 1]) {
      const last = edges[edges.length - 1], leg = legLength(g, router, last, e, out)
      if (leg.n < 0) problems.push(`${prev.id} to ${w.id}: the router finds no road (code ${leg.n}); drawn straight`)
      else for (let j = 0; j < leg.n; j++) edges.push(out[j])
      edges.push(e)
    }
    prev = w
  })
  const pts: XZ[] = [], flags: boolean[] = [], edgeOf: number[] = []
  for (const e of edges) {
    for (let j = g.pointStart[e]; j < g.pointStart[e + 1]; j++) {
      const p: XZ = [g.pointX[j] / 10, g.pointZ[j] / 10]
      if (pts.length && dist(pts[pts.length - 1], p) < 1e-6) continue
      pts.push(p); flags.push(Boolean(g.edgeFlags[e] & J_TUNNEL)); edgeOf.push(e)
    }
  }
  const poly = new Poly(pts)
  // Where each waypoint stands along the route: closest approach after the one before.
  let from = 0
  const stands = waypoints.map((w) => {
    const j = poly.project(w.at, from)
    from = j.s
    if (w.gate && j.d > w.radiusM) problems.push(`gate ${w.id} is ${j.d.toFixed(1)} m from the route (its radius is ${w.radiusM} m): the route does not pass through it`)
    return { id: w.id, gate: w.gate ?? null, s: j.s, offM: j.d }
  })
  // Tunnel mouths: where the route goes into and out of tunnel edges (the shared vertex before the flag changes).
  const portals: Portal[] = []
  for (let i = 1; i < pts.length; i++) if (flags[i] !== flags[i - 1]) portals.push({ s: poly.cum[i - 1], at: pts[i - 1], kind: flags[i] ? 'portal-in' : 'portal-out' })
  const tunnelAt = (s: number) => { let i = 1; while (i < poly.cum.length - 1 && poly.cum[i] < s) i++; return flags[i] ?? false }
  return { poly, pts, edges, edgeOf, flags, stands, portals, tunnelAt, problems }
}

/** Why a station is there: `ref` names the gate or the breaker. */
interface Stop { s: number; kind: 'start' | 'gate' | 'breaker' | 'tick' | Portal['kind']; ref: string | null; /** Of a breaker: how far off the route (m). */ offM?: number }
/** A place on the course that is looked at, from its number `n` (1 is the first). `s` is metres along the route and `dM` from the start gate. */
export interface Station extends Stop {
  n: number
  dM: number
  x: number
  z: number
  headingDeg: number
  tunnel: boolean
  /** What the image pass read of its frame, once it has. */
  image?: StationFrame
}
/** What `makeStations` needs of a route. */
export interface StationRoute extends Pick<CourseRoute, 'poly' | 'tunnelAt'> { stands: readonly Pick<Stand, 'id' | 's'>[]; portals: readonly Pick<Portal, 's' | 'kind'>[] }

/**
 * Stations in drive order, numbered from 1: every STATION_EVERY_M metres of the course, each gate, each tunnel mouth and each
 * breaker within BREAKER_ON_COURSE_M of the route. A 50 m tick within 10 m of another station is left out (that station
 * covers it). `s` is the route distance; `dM` the course distance from the start gate.
 */
export function makeStations({ poly, stands, portals, tunnelAt }: StationRoute, breakers: readonly Pick<BreakerPlacement, 'id' | 'at'>[] = [], { everyM = STATION_EVERY_M } = {}): Station[] {
  const s0 = stands[0].s, sEnd = stands[stands.length - 1].s
  const specials: Stop[] = []
  for (const st of stands.slice(1)) specials.push({ s: st.s, kind: 'gate', ref: st.id })
  specials.push({ s: s0, kind: 'start', ref: 'start' })
  for (const p of portals) if (p.s >= s0 && p.s <= sEnd) specials.push({ s: p.s, kind: p.kind, ref: p.kind })
  for (const b of breakers) { const j = poly.project(b.at); if (j.d <= BREAKER_ON_COURSE_M && j.s >= s0 && j.s <= sEnd) specials.push({ s: j.s, kind: 'breaker', ref: b.id, offM: j.d }) }
  const list = [...specials]
  for (let d = 0; s0 + d <= sEnd + 1e-6; d += everyM) if (!specials.some((sp) => Math.abs(sp.s - (s0 + d)) < 10)) list.push({ s: s0 + d, kind: 'tick', ref: null })
  // Subtracting makes 0 or 1 of a boolean, which the types do not allow for.
  list.sort((a, b) => a.s - b.s || ((a.kind === 'tick') as unknown as number) - ((b.kind === 'tick') as unknown as number))
  return list.map((st, i) => {
    const at = poly.at(st.s), t = poly.tangent(st.s)
    return { n: i + 1, dM: Math.round((st.s - s0) * 10) / 10, s: st.s, x: Math.round(at[0] * 10) / 10, z: Math.round(at[1] * 10) / 10, kind: st.kind, ref: st.ref, headingDeg: Math.round(((Math.atan2(t[0], -t[1]) * 180) / Math.PI) * 10) / 10, tunnel: tunnelAt(st.s), ...(st.offM !== undefined ? { offM: Math.round(st.offM * 10) / 10 } : {}) }
  })
}

/** The station a flag belongs to: the nearest in x, z. */
export function stationOf(stations: readonly Pick<Station, 'n' | 'x' | 'z'>[], x: number, z: number): { station: number; awayM: number } {
  let best = stations[0], bd = Infinity
  for (const s of stations) { const d = Math.hypot(s.x - x, s.z - z); if (d < bd) { bd = d; best = s } }
  return { station: best.n, awayM: Math.round(bd * 10) / 10 }
}

// ── Image detectors ──

type Vec3 = [x: number, y: number, z: number]
export type Camera = CorridorView['camera']

/** A camera as corridor-views has it: [x, y, z, yaw, pitch, fov] (yaw clockwise from north, pitch up, vertical fov, degrees). */
export function cameraBasis([, , , yaw, pitch]: Camera): { f: Vec3; r: Vec3; u: Vec3 } {
  const [sy, cy, sp, cp] = [Math.sin((yaw * Math.PI) / 180), Math.cos((yaw * Math.PI) / 180), Math.sin((pitch * Math.PI) / 180), Math.cos((pitch * Math.PI) / 180)]
  return { f: [cp * sy, sp, -cp * cy], r: [cy, 0, sy], u: [-sp * sy, cp, sp * cy] }
}

/** A world point [x, y, z] (metres) to pixels [px, py, depth] in a w x h frame, or null behind the camera. */
export function project(camera: Camera, w: number, h: number, p: Readonly<Vec3>): [px: number, py: number, depth: number] | null {
  const { f, r, u } = cameraBasis(camera), d = [p[0] - camera[0], p[1] - camera[1], p[2] - camera[2]]
  const zc = d[0] * f[0] + d[1] * f[1] + d[2] * f[2]
  if (zc <= 0.1) return null
  const fpx = h / 2 / Math.tan((camera[5] * Math.PI) / 360)
  return [w / 2 + (fpx * (d[0] * r[0] + d[1] * r[1] + d[2] * r[2])) / zc, h / 2 - (fpx * (d[0] * u[0] + d[1] * u[1] + d[2] * u[2])) / zc, zc]
}

/** The world point on the ground plane `y` under pixel (px, py), or null above the horizon. */
export function unproject(camera: Camera, w: number, h: number, px: number, py: number, y: number): Vec3 | null {
  const { f, r, u } = cameraBasis(camera), fpx = h / 2 / Math.tan((camera[5] * Math.PI) / 360)
  const dir = [0, 1, 2].map((i) => f[i] + ((px - w / 2) / fpx) * r[i] - ((py - h / 2) / fpx) * u[i])
  if (dir[1] >= -1e-6) return null
  const t = (y - camera[1]) / dir[1]
  return [camera[0] + dir[0] * t, y, camera[2] + dir[2] * t]
}

const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
const LIN = Float32Array.from({ length: 256 }, (_, i) => lin(i))
/** Relative luminance of pixel (x, y) in an RGB frame, 0..1. */
export const luminance = (img: RgbPicture, x: number, y: number) => { const o = (y * img.width + x) * 3; return 0.2126 * LIN[img.rgb[o]] + 0.7152 * LIN[img.rgb[o + 1]] + 0.0722 * LIN[img.rgb[o + 2]] }

type Paint = 'yellow' | 'white'
/** The paint read along some marks: the share of the samples that is painted, and the median contrast. Both are null with no sample. */
export type MarkSamples = { samples: 0; coverage: null; contrast: null } | { samples: number; coverage: number; contrast: number }
export type MarkReading = MarkSamples & { groundOffsetM: number }

/**
 * Lane marks in a frame, measured where the road geometry says they are. `marks` are solid mark lines [[x, z], [x, z]] in
 * metres; `ground` is the road's height (m) as a number, or a function (x, z) of the tiles' ground, so a hill's far samples are put at their own height. Each is walked every 0.5 m between MARK_AHEAD_M ahead of the camera. At each sample the pixels
 * across the line (+-0.5 m) are read: it is painted when one is yellow (MARK_CHROMA), and its contrast is the brightest of them
 * against the median of the pixels 0.7 to 1.1 m to either side. The tiles' ground can lie off the road surface, so the height is
 * searched over +-GROUND_SEARCH_M and the best fit (most painted samples) is the one judged; `groundOffsetM` says which.
 * Returns { samples, coverage (share painted), contrast (median ratio of the painted, else of all), groundOffsetM }.
 */
export function measureMarks(img: RgbPicture, camera: Camera, marks: readonly MarkLine[], ground: number | ((x: number, z: number) => number), paint: Paint = 'yellow'): MarkReading {
  const groundAt = typeof ground === 'function' ? ground : () => ground
  let best: MarkReading = { samples: 0, coverage: null, contrast: null, groundOffsetM: 0 }
  if (!marks.length) return best
  for (let k = 0; k <= 2 * GROUND_SEARCH_M * 10; k++) {
    const dy = (k % 2 ? 1 : -1) * Math.ceil(k / 2) / 10 // 0, -0.1, +0.1, -0.2 ...: the least shift first
    const m = measureAt(img, camera, marks, (x, z) => groundAt(x, z) + dy, paint)
    if (m.samples && (best.coverage === null || m.coverage! > best.coverage + 1e-9)) best = { ...m, groundOffsetM: Math.round(dy * 10) / 10 }
  }
  return best
}

function measureAt(img: RgbPicture, camera: Camera, marks: readonly MarkLine[], groundAt: (x: number, z: number) => number, paint: Paint): MarkSamples {
  const ratios: number[] = [], painted: number[] = []
  const { width: w, height: h } = img
  const px = (x: number, z: number) => { const p = project(camera, w, h, [x, groundAt(x, z), z]); return p && p[0] >= 1 && p[0] < w - 1 && p[1] >= 1 && p[1] < h - 1 ? p : null }
  const sy = Math.sin((camera[3] * Math.PI) / 180), cy = Math.cos((camera[3] * Math.PI) / 180)
  for (const [a, b] of marks) {
    const len = dist(a, b)
    if (len < 0.5) continue
    const t = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], n = [-t[1], t[0]]
    if (Math.abs(t[0] * sy - t[1] * cy) < MARK_ALIGN) continue
    for (let s = 0; s <= len; s += 0.5) {
      const x = a[0] + t[0] * s, z = a[1] + t[1] * s
      const ahead = (x - camera[0]) * sy - (z - camera[2]) * cy
      if (ahead < MARK_AHEAD_M[0] || ahead > MARK_AHEAD_M[1]) continue
      let on = 0, chroma = -255, spread = 255
      const beside: number[] = []
      let ok = true
      for (let o = -1.1; o <= 1.1001; o += 0.1) {
        const p = px(x + n[0] * o, z + n[1] * o)
        if (!p) { ok = false; break }
        const ix = Math.round(p[0]), iy = Math.round(p[1]), l = luminance(img, ix, iy)
        if (Math.abs(o) <= 0.5) {
          const q = (iy * w + ix) * 3
          if (l > on) { on = l; spread = Math.max(img.rgb[q], img.rgb[q + 1], img.rgb[q + 2]) - Math.min(img.rgb[q], img.rgb[q + 1], img.rgb[q + 2]) }
          chroma = Math.max(chroma, Math.min(img.rgb[q], img.rgb[q + 1]) - img.rgb[q + 2])
        } else if (Math.abs(o) >= 0.7) beside.push(l)
      }
      if (!ok) continue
      beside.sort((p, q) => p - q)
      const ratio = (on + 0.05) / (beside[beside.length >> 1] + 0.05)
      ratios.push(ratio)
      if (paint === 'yellow' ? chroma >= MARK_CHROMA : spread < WHITE_SPREAD && ratio >= MARK_CONTRAST_MIN) painted.push(ratio)
    }
  }
  if (!ratios.length) return { samples: 0, coverage: null, contrast: null }
  const median = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1]
  return { samples: ratios.length, coverage: painted.length / ratios.length, contrast: median(painted.length ? painted : ratios) }
}

/** The marks whose both ends are within `nearM` of the route: its own carriageway's, not a cross street's. */
export function marksNearRoute(marks: readonly MarkLine[], poly: Poly, nearM = MARK_ROUTE_M): MarkLine[] {
  return marks.filter(([a, b]) => poly.distanceTo(a) <= nearM && poly.distanceTo(b) <= nearM)
}

/** Share of a frame's pixels that are near black. */
export function blackShare(img: RgbPicture): number {
  let dark = 0
  for (let i = 0; i < img.rgb.length; i += 3) if (img.rgb[i] < BLACK_LEVEL && img.rgb[i + 1] < BLACK_LEVEL && img.rgb[i + 2] < BLACK_LEVEL) dark++
  return dark / (img.rgb.length / 3)
}

/** The flag a measurement earns (or null: judged fine, or too few samples to judge). */
export function judgeMarks(m: MarkSamples, paint: Paint = 'yellow'): Pick<Finding, 'type' | 'value'> | null {
  if (m.samples < MARK_MIN_SAMPLES) return null
  if (m.coverage! < (paint === 'yellow' ? MARK_COVERAGE_MIN : DASH_COVERAGE_MIN)) return { type: 'MARKINGS_MISSING', value: m.coverage! }
  if (m.contrast! < MARK_CONTRAST_MIN) return { type: 'MARKINGS_LOW_CONTRAST', value: m.contrast! }
  return null
}

/** The marks in front of a station's camera, to hand to `measureMarks`. */
export function marksAhead(marks: readonly MarkLine[], camera: Camera): MarkLine[] {
  return marks.filter(([a, b]) => distanceToSegmentM([camera[0], camera[2]], a, b) < MARK_AHEAD_M[1] + 20)
}

/** The paint a station should show and the lines it lies on. With no paint to expect, or no road to tell by ('unknown'), `why` says so. */
export type ExpectedPaint = { lines: readonly MarkLine[]; road: { id: string; name: string; highway: string } | null } & ({ paint: Paint; why: null } | { paint: 'unknown' | null; why: string })
export type PaintExpectation = (s: Pick<Station, 'x' | 'z' | 'headingDeg' | 'tunnel' | 'kind'>) => ExpectedPaint

/**
 * What paint each station should show, from the street graph and not from the marks the page was given: the road under
 * the camera (the nearest within ROAD_UNDER_M running along the view) and sf/marks.ts `paintPlan`'s rule for it. A
 * centre line is expected on a two-way street the rule paints, clear of rails, along the graph's own centre line of
 * every such street near the route; lane dashes on a one-way street whose lanes the graph knows. Anything else says why
 * no paint is expected ('bore', 'unmarked', 'divided', 'apart', 'one lane', 'rails'). The page drawing nothing where a
 * line belongs reads as MARKINGS_MISSING, not as "no marks" (before #704 the auditor measured only the lines the page
 * was given, so 49 of Course 1's 100 stations had no reading and the gaps in the centre line went unflagged).
 * Returns (station) => { paint: 'yellow' | 'white' | null, why, lines, road }.
 */
export function paintExpected(graphs: readonly Pick<StreetGraph, 'roads' | 'tracks'>[], tags: StreetTags, poly: Poly): PaintExpectation {
  const { roads, paint, trackNear } = paintPlan(graphs, { tags })
  const near = (a: XZ, b: XZ) => poly.distanceTo(a) <= MARK_ROUTE_M && poly.distanceTo(b) <= MARK_ROUTE_M
  const centre: MarkLine[] = [], dashes: MarkLine[] = [], list: { r: GraphRoad; a: XZ; b: XZ; l: number; plan: RoadPaint }[] = []
  for (const r of roads.values()) {
    const [a, b] = r.line.map(([x, z]): XZ => [x / 10, z / 10]), l = dist(a, b), plan = paint.get(r.id)! // the plan has every road
    if (l < 0.5 || poly.distanceTo([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]) > CORRIDOR_M) continue
    list.push({ r, a, b, l, plan })
    const t = [(b[0] - a[0]) / l, (b[1] - a[1]) / l], right = [-t[1], t[0]]
    if (plan.centre && r.nodes[0] < r.nodes[1]) {
      // In pieces of 5 m, those clear of rails (the page leaves a track's middle unpainted).
      const n = Math.max(1, Math.ceil(l / 5))
      for (let k = 0; k < n; k++) {
        const p: XZ = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n], q: XZ = [a[0] + ((b[0] - a[0]) * (k + 1)) / n, a[1] + ((b[1] - a[1]) * (k + 1)) / n]
        if (trackNear([(p[0] + q[0]) * 5, (p[1] + q[1]) * 5]) > 25 && near(p, q)) centre.push([p, q])
      }
    }
    if (plan.why === 'one-way' && plan.lanes > 1) for (let k = 1; k < plan.lanes; k++) {
      const off = (k - plan.lanes / 2) * LANE_M, p: XZ = [a[0] + right[0] * off, a[1] + right[1] * off], q: XZ = [b[0] + right[0] * off, b[1] + right[1] * off]
      if (near(p, q)) dashes.push([p, q])
    }
  }
  return (s) => {
    // A portal-in station stands at the mouth looking down the bore: what it sees is the bore's paint, not the street's.
    if (s.tunnel || s.kind === 'portal-in') return { paint: null, why: 'bore', lines: [], road: null }
    const h = (s.headingDeg * Math.PI) / 180, v = [Math.sin(h), -Math.cos(h)]
    let under: (typeof list)[number] | null = null, best = ROAD_UNDER_M
    for (const e of list) {
      if (e.plan.why === 'apart' && !s.tunnel) continue
      if (Math.abs(((e.b[0] - e.a[0]) * v[0] + (e.b[1] - e.a[1]) * v[1]) / e.l) < MARK_ALIGN) continue
      const d = distanceToSegmentM([s.x, s.z], e.a, e.b)
      if (d < best) { best = d; under = e }
    }
    if (!under) return { paint: 'unknown', why: 'no road of the graph under the camera', lines: [], road: null }
    const road = { id: under.r.id, name: under.r.name ?? '', highway: under.r.highway }
    const { plan } = under
    if (plan.centre) return trackNear([s.x * 10, s.z * 10]) > 25 ? { paint: 'yellow', why: null, lines: centre, road } : { paint: null, why: 'rails', lines: [], road }
    if (plan.why === 'one-way') return plan.lanes > 1 ? { paint: 'white', why: null, lines: dashes, road } : { paint: null, why: 'one lane', lines: [], road }
    return { paint: null, why: plan.why!, lines: [], road } // no centre line without a reason
  }
}

/** The expectation of the old form: every station shows the given centre lines (tests, and a caller with marks alone). */
export const expectLines = (marks: readonly MarkLine[]): PaintExpectation => (s) => (s.tunnel ? { paint: null, why: 'bore', lines: [], road: null } : { paint: 'yellow', why: null, lines: marks, road: null })

// ── The contact sheet ──

const THUMB = [400, 225], SHEET = { margin: 10, gap: 8, head: 34, title: 26, columns: 4 }
/** A station's tile on the sheet. `flags` are detectors' names. */
export interface StationTile { n: number; dM: number; kind: string; ref: string | null; image: RgbPicture | null; flags: readonly string[] }
/** A numbered contact sheet: one tile a station with its number, course distance and kind, and its flags; tiles with a geometric flag are outlined. */
export function renderStationSheet(entries: readonly StationTile[], heading: string): RgbPicture {
  const [tw, th] = THUMB, { margin, gap, head, title, columns } = SHEET
  const rows = Math.ceil(entries.length / columns), cell = tw + gap, cellH = head + th + gap
  const sheet = canvas(margin * 2 + columns * cell - gap, title + margin * 2 + rows * cellH, COLOURS.back)
  const clean = (s: string) => s.replace(/_/g, ' ').toUpperCase()
  text(sheet, margin, 8, clean(heading), COLOURS.text, 2)
  entries.forEach((e, i) => {
    const x = margin + (i % columns) * cell, y = title + margin + Math.floor(i / columns) * cellH
    const hot = e.flags.length > 0, colour = hot ? COLOURS.changed : COLOURS.dim
    text(sheet, x, y, `${e.n}  ${Math.round(e.dM)} M  ${clean(e.kind === 'tick' ? '' : `${e.kind} ${e.ref && e.ref !== e.kind ? e.ref : ''}`)}`.slice(0, 64), COLOURS.text, 1)
    const counts: Record<string, number> = {}
    for (const f of e.flags) counts[f] = (counts[f] ?? 0) + 1
    text(sheet, x, y + 12, clean(Object.entries(counts).map(([t, n]) => (n > 1 ? `${t} X${n}` : t)).join(' ')).slice(0, 64), colour, 1)
    const iy = y + head
    if (e.image) blit(sheet, shrink(e.image, tw, th), x, iy)
    else { rect(sheet, x, iy, tw, th, COLOURS.missing); text(sheet, x + 10, iy + th / 2 - 4, 'NO PICTURE', COLOURS.text, 1) }
    if (hot) for (const [bx, by, bw, bh] of [[x - 2, iy - 2, tw + 4, 3], [x - 2, iy + th - 1, tw + 4, 3], [x - 2, iy - 2, 3, th + 4], [x + tw - 1, iy - 2, 3, th + 4]]) rect(sheet, bx, by, bw, bh, COLOURS.changed)
    rect(sheet, x, iy, textWidth(String(e.n), 2) + 8, 20, COLOURS.plate)
    text(sheet, x + 4, iy + 3, String(e.n), COLOURS.text, 2)
  })
  return sheet
}

// ── The capture (through the voxelwright-game MCP server) ──

/** The game as the audit drives it: `mcpClient`, or a stand-in. */
export type GameClient = Pick<McpClient, 'init' | 'call' | 'close'>
/** What game_pick answers: the cell it met, if any. */
interface PickAnswer extends ToolAnswer { cell?: Vec3 }
/** A station's DIR/<n>.json: the camera it was taken with, and what was read back. `failed` says why it has no frame. */
export interface StationMeta {
  n: number
  camera: Camera
  floorFrom?: string
  pose?: ToolAnswer['pose']
  settled?: boolean
  pickErrM?: number | null
  eyeClearM?: number | null
  failed?: string
  notes: string[]
}
export interface StationCapture {
  stations: readonly Station[]
  /** By the station's number. */
  cameras: ReadonlyMap<number, Camera>
  size: readonly [width: number, height: number]
  /** The folder to write. */
  out: string
  /** A built city, or the one the server has. */
  dist?: string
  client?: GameClient
  settleMs?: number
  hour?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The camera for a station: car height over the road, looking along the course, a little down. A bore's floor comes from the engine at capture (`boreFloorM`). */
export function stationCamera(station: Pick<Station, 'x' | 'z' | 'headingDeg'>, groundY: number, { eyeM = EYE_M, fov = 70, pitch = -3 } = {}): Camera {
  return [station.x, groundY + eyeM, station.z, station.headingDeg, pitch, fov]
}

/**
 * The Broadway Tunnel's driving surface under (x, z) in metres, read from the running engine (`engine.tunnelY`, the core's
 * `bay_tunnel_y`: the bore's floor in 10 cm cells, i32::MIN outside a bore), or null. The bore climbs 15 m from the east
 * portal to the west, so no single height (a gate's `floorM` holds only at that gate) can stand for it: from a fixed
 * 47.5 m eye the first Course 1 run put stations 36 and 37 in the bore's ceiling and 42 to 47 under its floor (#704).
 */
export async function boreFloorM(client: GameClient, sessionId: string, x: number, z: number): Promise<number | null> {
  const r = await client.call('game_eval', { sessionId, expression: `engine.tunnelY?.(${Math.round(x * 10)}, ${Math.round(z * 10)}) ?? null` })
  const cells = r?.value as number // held to be one on the next line
  return Number.isFinite(cells) && cells > -1_000_000_000 ? cells / 10 : null
}

/**
 * One frame a station through a game client (`mcpClient()` or a stand-in with `init`, `call`, `close`). A station that
 * does not settle, or whose frame is the wrong size, is noted and kept, never fatal. Keeps DIR/<n>.png (full size) and
 * DIR/<n>.json (the camera and what was read back). `game_pick` at the road 15 m ahead records how far the engine's
 * ground is from where the projection puts it, so the marks' pixels can be trusted (or not).
 */
export async function captureStations({ stations, cameras, size, out, dist: distDir, client = mcpClient(), settleMs = 1500, hour = 12 }: StationCapture): Promise<Map<number, StationMeta>> {
  mkdirSync(out, { recursive: true })
  await client.init()
  let sessionId: string | undefined
  const frames = new Map<number, StationMeta>()
  try {
    const first = cameras.get(stations[0].n)!
    const spawned = await client.call('game_session_spawn', { realm: 'sf', viewport: size, at: first.slice(0, 3), look: first.slice(3, 5), hour, ...(distDir ? { distDir: resolve(distDir) } : {}) }, 660_000)
    sessionId = spawned.sessionId ?? spawned.id
    if (!sessionId) throw new Error(`game_session_spawn gave no session: ${JSON.stringify(spawned).slice(0, 300)}`)
    await client.call('game_act', { sessionId, action: 'explore' }, 180_000)
    for (const s of stations) {
      let cam = cameras.get(s.n)!, floorFrom: string | null = null
      const notes: string[] = []
      try {
        if (s.tunnel) {
          const floor = await boreFloorM(client, sessionId, s.x, s.z)
          if (floor === null) notes.push('a tunnel station outside the bore (engine.tunnelY): the camera is on the tiles\' ground')
          else { cam = [cam[0], floor + EYE_M, ...cam.slice(2)] as Camera; floorFrom = 'engine.tunnelY' }
        }
        await client.call('game_camera', { sessionId, at: cam.slice(0, 3), look: cam.slice(3, 5), fov: cam[5], mode: 'flying' })
        await client.call('game_world', { sessionId, hour, weather: 'clear', fog: 0, rain: 0, scale: 1 })
        let settled = true
        try { await client.call('game_wait_for', { sessionId, settled: true, timeoutMs: 60_000 }, 90_000) } catch { settled = false }
        if (!settled) notes.push('the world had not settled after 60 s')
        await sleep(settleMs)
        const snap = await client.call('game_snapshot', { sessionId, save: true, canvasOnly: true }, 120_000)
        if (!snap.screenshotPath) throw new Error('game_snapshot saved no picture')
        const bytes = readFileSync(snap.screenshotPath)
        const img = decodePng(bytes)
        if (img.width !== size[0] || img.height !== size[1]) notes.push(`picture is ${img.width} x ${img.height}, not ${size[0]} x ${size[1]}`)
        writeFileSync(join(out, `${s.n}.png`), bytes)
        const status = await client.call('game_status', { sessionId })
        const pose = status.pose ?? status.camera?.pose ?? null
        if (pose && [pose.x, pose.y, pose.z].every(Number.isFinite)) { const drift = Math.hypot(pose.x - cam[0], pose.y - cam[1], pose.z - cam[2]); if (drift > 2) notes.push(`the camera is ${drift.toFixed(1)} m from where it was sent (inside something solid?)`) }
        // Where the engine's ground is 15 m ahead, against where the projection says it is.
        let pickErrM: number | null = null
        const ahead = [cam[0] + Math.sin((cam[3] * Math.PI) / 180) * 15, cam[2] - Math.cos((cam[3] * Math.PI) / 180) * 15]
        const px = project(cam, img.width, img.height, [ahead[0], cam[1] - EYE_M, ahead[1]])
        if (px && px[1] > 0 && px[1] < img.height) {
          try {
            const pick = await client.call('game_pick', { sessionId, u: px[0] / img.width, v: px[1] / img.height }) as PickAnswer
            if (pick?.cell) pickErrM = Math.round(Math.hypot(pick.cell[0] / 10 - ahead[0], pick.cell[2] / 10 - ahead[1]) * 10) / 10
          } catch (err) { notes.push(`game_pick failed: ${err instanceof Error ? err.message : String(err)}`) }
        }
        // The ground straight under the eye, as the engine has it: how far the eye stands above it (0 or less: inside it).
        let eyeClearM: number | null = null
        try {
          await client.call('game_camera', { sessionId, at: cam.slice(0, 3), look: [cam[3], -89.9], fov: cam[5], mode: 'flying' })
          const down = await client.call('game_pick', { sessionId, u: 0.5, v: 0.5 }) as PickAnswer
          if (down?.cell) eyeClearM = Math.round((cam[1] - (down.cell[1] + 1) / 10) * 100) / 100
        } catch (err) { notes.push(`the pick under the eye failed: ${err instanceof Error ? err.message : String(err)}`) }
        const meta = { n: s.n, camera: cam, ...(floorFrom ? { floorFrom } : {}), pose, settled, pickErrM, eyeClearM, notes }
        writeFileSync(join(out, `${s.n}.json`), JSON.stringify(meta, null, 2) + '\n')
        frames.set(s.n, meta)
        console.log(`station ${s.n} (${Math.round(s.dM)} m): ${s.n}.png${notes.length ? `  (${notes.join('; ')})` : ''}`)
      } catch (err) {
        const note = err instanceof Error ? err.message : String(err)
        frames.set(s.n, { n: s.n, camera: cam, failed: note, notes: [...notes, note] })
        console.log(`station ${s.n}: no frame (${note})`)
      }
    }
  } finally {
    if (sessionId) await client.call('game_session_close', { sessionId }).catch(() => {})
    await client.close()
  }
  return frames
}

export interface FakeClientOptions {
  marks?: readonly MarkLine[]
  groundY?: number | null
  paint?: boolean
  size?: readonly [width: number, height: number]
  /** The folder its frames are written to. */
  dir: string
  boreFloor?: GroundAt | null
  tunnelY?: boolean
}
/** The arguments of the tools that the stand-in answers. Each call has its own tool's only. */
type FakeCall = { at: Vec3; look: [yaw: number, pitch: number]; fov: number; expression?: string; u: number; v: number }

/**
 * A client that draws no world: it answers the game's calls and writes a synthetic frame (asphalt grey, the given marks
 * painted yellow where the camera projects them, or none with `paint: false`). For the dry run and the test: the whole image pass
 * runs without Chrome or a GPU.
 */
export function fakeClient({ marks = [], groundY = null, paint = true, size = [640, 360], dir, boreFloor = null, tunnelY = true }: FakeClientOptions): GameClient {
  let cam: Camera = [0, 1.3, 0, 0, 0, 70], shots = 0
  return {
    async init() {},
    async close() {},
    async call(name: string, args: FakeCall = {} as FakeCall): Promise<ToolAnswer> {
      if (name === 'game_session_spawn') return { sessionId: 'fake' }
      if (name === 'game_camera') { cam = [...args.at, ...args.look, args.fov]; return {} }
      if (name === 'game_snapshot') {
        const [w, h] = size, img = { width: w, height: h, rgb: Buffer.alloc(w * h * 3, 70) }, gy = groundY ?? cam[1] - EYE_M
        if (paint) {
          for (const [a, b] of marks) for (let s = 0; s <= dist(a, b); s += 0.05) {
            const t = s / dist(a, b), p = project(cam, w, h, [a[0] + (b[0] - a[0]) * t, gy, a[1] + (b[1] - a[1]) * t])
            if (p) for (let dx = -1; dx <= 1; dx++) { const x = Math.round(p[0]) + dx, y = Math.round(p[1]); if (x >= 0 && x < w && y >= 0 && y < h) { const o = (y * w + x) * 3; img.rgb[o] = 235; img.rgb[o + 1] = 225; img.rgb[o + 2] = 40 } }
          }
        }
        const file = join(dir, `fake-${shots++}.png`)
        writeFileSync(file, encodePng(img))
        return { screenshotPath: file }
      }
      if (name === 'game_status') return { pose: { x: cam[0], y: cam[1], z: cam[2] } }
      // `boreFloor(x, z)` (metres, or null outside it) stands for the core's bore; `tunnelY: false` is an engine that cannot say where it is.
      if (name === 'game_eval') {
        const m = /engine\.tunnelY\?\.\((-?\d+), (-?\d+)\)/.exec(args.expression ?? '')
        const f = m && tunnelY && boreFloor ? boreFloor(Number(m[1]) / 10, Number(m[2]) / 10) : null
        return { value: f === null ? null : Math.round(f * 10) }
      }
      if (name === 'game_pick') {
        const bore = boreFloor ? boreFloor(cam[0], cam[2]) : null
        // Straight down: the top cell of the ground under the eye, the bore's floor where there is one (above the eye when the eye is in it).
        if (cam[4] < -80) { const gy = bore ?? groundY ?? cam[1] - EYE_M; return { cell: [Math.round(cam[0] * 10), Math.round(gy * 10) - 1, Math.round(cam[2] * 10)], distanceM: Math.max(0, cam[1] - gy) } }
        const [w, h] = size, g = unproject(cam, w, h, args.u * w, args.v * h, bore ?? groundY ?? cam[1] - EYE_M)
        return g ? { cell: [g[0] * 10, g[1] * 10, g[2] * 10], distanceM: 0 } : {}
      }
      return {}
    },
  }
}

// ── The audit ──

const DEFAULT_RELEASE_ROOT = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases')

/** The junction graph of a folder of street graphs, exported with the repo's own exporter and cached as the engine's checks do. */
export function junctionGraphOf(graphDir: string): JunctionGraph {
  const exporter = join(ROOT, 'engine/bay/junction_graph.py')
  const tag = createHash('sha256').update(graphDir).update(readFileSync(exporter)).digest('hex').slice(0, 16)
  const cacheDir = join(tmpdir(), 'voxelwright-junctions')
  mkdirSync(cacheDir, { recursive: true })
  const vjg = join(cacheDir, `${tag}.vjg`)
  if (!existsSync(vjg)) execFileSync('python3', [exporter, graphDir, vjg], { encoding: 'utf8' })
  return readJunctionGraph(new Uint8Array(readFileSync(vjg)))
}

/** The release the courses were laid on (`pin`), and where the data that the audit reads is. `whole` is whether that release is here. */
export interface AuditData { pin: string; releaseDir: string | null; graphDir: string; whole: boolean }

/** Where the data is: the staged release of the courses' pin, else the pilot squares in the repository (no tiles). */
export function findData({ release, graphs }: { release?: string; graphs?: string } = {}): AuditData {
  const courses: Pick<CoursesDoc, 'release'> = JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/sf-courses.json'), 'utf8'))
  const pin = courses.release
  const releaseDir = release ? resolve(release) : process.env.VW_SF_RELEASE ? resolve(process.env.VW_SF_RELEASE) : join(DEFAULT_RELEASE_ROOT, pin)
  const hasRelease = existsSync(join(releaseDir, 'manifest.json')) && existsSync(join(releaseDir, 'graph'))
  const graphDir = graphs ? resolve(graphs) : process.env.VW_SF_GRAPHS ? resolve(process.env.VW_SF_GRAPHS) : hasRelease ? join(releaseDir, 'graph') : join(ROOT, 'engine/sf/pilot-graph')
  return { pin, releaseDir: hasRelease ? releaseDir : null, graphDir, whole: hasRelease }
}

export interface GeometricPass {
  course: Course
  route: CourseRoute
  stations: readonly Station[]
  data: AuditData
  tiles: TileStore | null
  breakers: readonly BreakerPlacement[]
}

/** The geometric pass over a routed course. Each detector reports what it examined; one that could not run says why. */
export function geometricPass({ course, route, stations, data, tiles, breakers }: GeometricPass): { flags: Finding[]; results: DetectorResults; graphs: StreetGraph[] } {
  const poly = route.poly
  const results: DetectorResults = {}
  const flags: Finding[] = []
  const run = (type: DetectorName, fn: () => { flags: Finding[]; examined: number; extra?: Record<string, unknown> }) => {
    try { const r = fn(); results[type] = { ran: true, ...DETECTORS[type], examined: r.examined, ...(r.extra ?? {}) }; flags.push(...r.flags) } catch (err) { results[type] = { ran: false, ...DETECTORS[type], skipped: `failed: ${err instanceof Error ? err.message : String(err)}` } }
  }
  const skip = (type: DetectorName, why: string) => { results[type] = { ran: false, ...DETECTORS[type], skipped: why } }
  const names = squaresAround(poly, CORRIDOR_M + 150)
  const { graphs, missing } = loadSquares(data.graphDir, names)
  const available = new Set(readdirSync(data.graphDir).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)))
  const covers = ([x, z]: XZ) => available.has(squareName(x, z))
  if (!graphs.length) {
    for (const t of ['DEAD_END', 'DISCONNECTED', 'KERB_SEAM'] as const) skip(t, `no street-graph squares for the corridor in ${data.graphDir}`)
  } else {
    const net = netOf(graphs)
    const notes = missing.length ? { notLoaded: missing } : {}
    run('DEAD_END', () => {
      // A building closing an end is read from the tiles' footprints; without tiles none is set aside for it.
      const near = tiles ? tiles.buildingsNear(poly, CORRIDOR_M + 20).buildings : null
      const builtAt = near ? ([x, z]: XZ) => near.some((b) => inRings(b.rings, x, z)) : null
      const r = detectDeadEnds(net, poly, { covers, tunnelAt: route.tunnelAt, builtAt })
      return { flags: r.flags, examined: r.examined, extra: { exempted: r.exempted, runOffData: r.offData, otherLevel: r.otherLevel, closedByBuilding: near ? r.closed : 'not read: no tiles', culDeSacs: 'the street graph carries no cul-de-sac or turning-circle mapping, so none is exempt', ...notes } }
    })
    run('DISCONNECTED', () => {
      const gates = [{ at: course.start.at, tunnel: course.start.road.tunnel, name: course.start.road.name }, ...lapGates(course).map((g) => ({ at: g.at, tunnel: g.road.tunnel, name: g.road.name }))]
      const nodes = courseNodes(net, gates)
      const r = detectDisconnected(net, poly, nodes)
      return { flags: r.flags, examined: r.examined, extra: { courseComponents: r.gateComponents, ...notes } }
    })
    run('KERB_SEAM', () => {
      const kerbs = kerbsOf(graphs).map((k) => ({ closed: k.closed, pts: k.pts.map(([x, z]): XZ => [x / 40, z / 40]) }))
      const r = detectKerbSeams(kerbs, poly)
      return { flags: r.flags, examined: r.examined, extra: { asphaltEdge: 'not read: the tiles\' asphalt edge needs the core (page/core.wasm); the kerb polylines the page draws kerbs from are', ...notes } }
    })
  }
  if (!tiles) {
    skip('FLOATING_BUILDING', `no tiles: ${data.releaseDir ?? 'no staged release'} (the pilot squares hold street graphs only)`)
  } else {
    run('FLOATING_BUILDING', () => {
      const { buildings } = tiles.buildingsNear(poly, CORRIDOR_M + 20)
      const world = cellWorld(data.releaseDir)
      const r = detectFloatingBuildings(buildings, poly, (x, z) => tiles.groundAt(x, z), { airUnder: world?.airUnder ?? null })
      return { flags: r.flags, examined: r.examined, extra: { sampled: r.sampled, buildingsRead: buildings.length, filledToGround: world ? r.filledToGround : `not read: ${CORE} is not built (npm --prefix engine run core)`, gapM: r.gapM, note: 'a median near 0 with p10 and p90 about +-0.6 m is the city\'s lowest-ground figure and the 1 m ground model disagreeing, not a datum shift' } }
    })
  }
  const onCourse = breakers.filter((b) => poly.distanceTo(b.at) <= BREAKER_ON_COURSE_M)
  if (!onCourse.length) skip('BREAKER_CLIP', 'no breaker stands within 25 m of the route')
  else if (!tiles) {
    run('BREAKER_CLIP', () => { const fl: Finding[] = []; for (const b of onCourse) fl.push(...detectBreakerClip(breakerGeometry(b), []).flags); return { flags: fl, examined: onCourse.length, extra: { buildings: 'not checked: no tiles, so only the carriageway clearance and clear height ran' } } })
  } else {
    run('BREAKER_CLIP', () => {
      const fl: Finding[] = []
      for (const b of onCourse) {
        const g = breakerGeometry(b), { buildings } = tiles.buildingsNear(new Poly(g.bounds), 10)
        fl.push(...detectBreakerClip(g, buildings).flags)
      }
      return { flags: fl, examined: onCourse.length, extra: { breakers: onCourse.map((b) => b.id) } }
    })
  }
  for (const f of flags) Object.assign(f, stationOf(stations, f.x, f.z))
  return { flags, results, graphs }
}

/** One line a flag type for the console and the report (the worst three stations first). */
export function summariseFlags(flags: readonly Finding[], results: DetectorResults, types = Object.keys(DETECTORS) as DetectorName[]): string[] {
  const lines: string[] = []
  for (const t of types) {
    const r = results[t]
    // Worst first: the lowest share or ratio for marks, the nearest to the course for roads (a dead end in view matters before one 40 m off), the largest for the rest.
    const lowFirst = t === 'FRAME_BLACK' ? false : t === 'CAMERA_BURIED' || t === 'MARKINGS_MISSING' || t === 'MARKINGS_LOW_CONTRAST' || t === 'MARKINGS_UNREAD' || t === 'DEAD_END' || t === 'DISCONNECTED'
    const mine = flags.filter((f) => f.type === t).sort((a, b) => (lowFirst ? a.value - b.value : b.value - a.value))
    if (!r) { lines.push(`${t}: not run`); continue }
    if (r.skipped) { lines.push(`${t}: skipped (${r.skipped})`); continue }
    const top = mine.slice(0, 3).map((f) => `#${f.station} (${f.value.toFixed(f.value < 10 ? 2 : 0)})`).join(', ')
    lines.push(`${t}: ${mine.length} flag${mine.length === 1 ? '' : 's'} of ${r.examined} examined${top ? `; worst at ${top}` : ''}`)
  }
  return lines
}

/** What the image pass read at a station. `file` is null where there is no frame. */
export interface StationFrame {
  file: string | null
  notes: string[]
  camera?: Camera
  floorFrom?: string
  eyeClearM?: number | null
  markings?: MarkReading & { expected: ExpectedPaint['paint']; why: string | null; road: ExpectedPaint['road'] }
  pickErrM?: number | null
}
export interface ImagePass {
  stations: readonly Station[]
  frameDir: string
  marks?: readonly MarkLine[] | null
  expect?: PaintExpectation | null
  /** The height (m) of the road under a station, for where `groundAt` has none. */
  groundOf: (s: Station) => number
  groundAt?: GroundAt | null
}

/**
 * The image pass over kept or fresh frames: reads DIR/<n>.png for each station, measures the paint the street graph
 * expects there (`expect`, from `paintExpected`; or `marks`, centre lines every station should show) and judges it.
 * Every station with a frame is judged, flagged MARKINGS_UNREAD, or set aside with why no paint is expected; the three
 * counts are in the report. Returns { flags, frames, results }.
 */
export function imagePass({ stations, frameDir, marks = null, expect = null, groundOf, groundAt = null }: ImagePass): { flags: Finding[]; frames: Record<number, StationFrame>; results: DetectorResults } {
  const want = expect ?? expectLines(marks ?? [])
  const belowWcag: number[] = [], blackFrames: number[] = [], buried: number[] = [], unread: number[] = [], notExpected: Record<string, number[]> = {}
  const flags: Finding[] = [], frames: Record<number, StationFrame> = {}
  let judged = 0, missing = 0, buriedExamined = 0
  const pickErr: number[] = []
  for (const s of stations) {
    const png = join(frameDir, `${s.n}.png`), meta: StationMeta | null = existsSync(join(frameDir, `${s.n}.json`)) ? JSON.parse(readFileSync(join(frameDir, `${s.n}.json`), 'utf8')) : null
    if (!existsSync(png) || !meta?.camera) { missing++; frames[s.n] = { file: null, notes: meta?.notes ?? ['no frame'] }; continue }
    const img = decodePng(readFileSync(png)), cam = meta.camera
    const black = blackShare(img)
    if (black >= BLACK_SHARE) { blackFrames.push(s.n); flags.push({ type: 'FRAME_BLACK', x: s.x, z: s.z, station: s.n, awayM: 0, value: black, detail: { camera: cam, tunnel: s.tunnel, kept: `${s.n}.png` } }) }
    const clear = meta.eyeClearM ?? null
    if (clear !== null) { buriedExamined++; if (clear < BURIED_M) { buried.push(s.n); flags.push({ type: 'CAMERA_BURIED', x: s.x, z: s.z, station: s.n, awayM: 0, value: clear, detail: { camera: cam, tunnel: s.tunnel, floorFrom: meta.floorFrom ?? null, kept: `${s.n}.png` } }) } }
    // In a bore the surface street over it is not what the car drives on: no marks are expected there.
    const e = want(s), paint = e.paint === 'white' ? 'white' : 'yellow'
    const m: MarkReading = e.paint === 'yellow' || e.paint === 'white' ? measureMarks(img, cam, marksAhead(e.lines, cam), groundAt ? (x, z) => groundAt(x, z) ?? groundOf(s) : groundOf(s), paint) : { samples: 0, coverage: null, contrast: null, groundOffsetM: 0 }
    if (meta.pickErrM !== null && meta.pickErrM !== undefined) pickErr.push(meta.pickErrM)
    frames[s.n] = { file: `${s.n}.png`, camera: cam, ...(meta.floorFrom ? { floorFrom: meta.floorFrom } : {}), eyeClearM: meta.eyeClearM ?? null, markings: { ...m, expected: e.paint, why: e.why, road: e.road }, pickErrM: meta.pickErrM ?? null, notes: meta.notes ?? [] }
    const detail = { expected: e.paint, road: e.road, samples: m.samples, coverage: m.coverage, contrast: m.contrast, pickErrM: meta.pickErrM ?? null }
    if (e.paint === null) { (notExpected[e.why] ??= []).push(s.n); continue }
    if (e.paint === 'unknown' || m.samples < MARK_MIN_SAMPLES) {
      unread.push(s.n)
      flags.push({ type: 'MARKINGS_UNREAD', x: s.x, z: s.z, station: s.n, awayM: 0, value: m.samples, detail: { ...detail, why: e.why ?? 'the expected paint is out of the frame or too short to read' } })
      continue
    }
    judged++
    if (paint === 'yellow' && m.contrast! < MARK_CONTRAST_WCAG) belowWcag.push(s.n)
    const flag = judgeMarks(m, paint)
    if (flag) flags.push({ ...flag, x: s.x, z: s.z, station: s.n, awayM: 0, detail })
  }
  const setAside = Object.values(notExpected).reduce((n, v) => n + v.length, 0)
  pickErr.sort((a, b) => a - b)
  const groundPick = pickErr.length ? { picks: pickErr.length, medianM: pickErr[pickErr.length >> 1], worstM: pickErr[pickErr.length - 1], note: 'how far the engine\'s ground under the pixel 15 m ahead is from where flat ground at the tiles\' height puts it: at a 5 degree look-down 0.5 m of road height reads as 5 m here, so this is the tiles\' road height, not the lens. The marks are registered by searching the height (groundOffsetM)' } : null
  const coverage = { judged, unread: unread.length, noPaintExpected: setAside, framesMissing: missing, stations: stations.length, why: Object.fromEntries(Object.entries(notExpected).map(([k, v]) => [k, v])), note: `${judged} judged + ${unread.length} unread + ${setAside} with no paint expected + ${missing} without a frame = ${judged + unread.length + setAside + missing} of ${stations.length}` }
  const base = { ran: true, examined: judged, extra: { coverage, framesMissing: missing, belowWcag3Stations: belowWcag.length, wcag: `${belowWcag.length} of ${judged} judged stations measure under ${MARK_CONTRAST_WCAG}:1 (WCAG 2.1 1.4.11), sound ones included`, groundPick } }
  return { flags, frames, results: { FRAME_BLACK: { ...DETECTORS.FRAME_BLACK, ran: true, examined: stations.length - missing, extra: { stations: blackFrames } }, CAMERA_BURIED: { ...DETECTORS.CAMERA_BURIED, ran: true, examined: buriedExamined, extra: { stations: buried, unpicked: stations.length - missing - buriedExamined } }, MARKINGS_MISSING: { ...DETECTORS.MARKINGS_MISSING, ...base }, MARKINGS_LOW_CONTRAST: { ...DETECTORS.MARKINGS_LOW_CONTRAST, ...base }, MARKINGS_UNREAD: { ...DETECTORS.MARKINGS_UNREAD, ran: true, examined: judged + unread.length, extra: { coverage } } } }
}

/** The command line's options. `reanalyse` is a folder of kept frames, and `limit` how many stations to photograph. */
export interface AuditOptions {
  courseId: string
  images?: boolean
  out?: string
  release?: string
  graphs?: string
  dist?: string
  reanalyse?: string | null
  settleMs?: number
  limit?: number | null
  client?: GameClient | null
}
/** A finding as the report has it: rounded, with its threshold and its unit. */
export interface ReportedFlag extends Pick<Finding, 'type' | 'station' | 'x' | 'z' | 'value' | 'detail'> { threshold?: string; unit: string; stationAwayM?: number }
/** audit-<course>.json. */
export interface AuditReport {
  schema: string
  createdAt: string
  course: Pick<Course, 'id' | 'name' | 'rev' | 'mode'>
  release: { courses: string; data: string | null; graph: string; whole: boolean; match: string }
  lengthM: number
  gates: { id: string; dM: number; offRouteM: number }[]
  stations: Station[]
  detectors: DetectorResults
  /** Reported flags once the audit has ended. */
  flags: readonly (Finding | ReportedFlag)[]
  summary: string[]
  notes: string[]
  /** Paths of the contact sheet and of the report itself. */
  sheet?: string
  file?: string
}

/** Runs the whole audit; returns the report (and writes it, with the sheet, when `out` is given). */
export async function audit({ courseId, images = true, out, release, graphs, dist: distDir, reanalyse = null, settleMs = 1500, limit = null, client = null }: AuditOptions): Promise<AuditReport> {
  const doc = parseCourses(JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/sf-courses.json'), 'utf8')))
  const course = doc.courses.find((c) => c.id === courseId)
  if (!course) throw new Error(`No course "${courseId}"; the courses are ${doc.courses.map((c) => c.id).join(', ')}`)
  const data = findData({ release, graphs })
  const notes: string[] = []
  if (!data.whole) notes.push(`no staged release at ${join(DEFAULT_RELEASE_ROOT, data.pin)}: the street graph is the pilot squares and there are no tiles (not a whole-corridor audit)`)
  const g = junctionGraphOf(data.graphDir)
  const router = new JunctionRouter(g)
  const route = routeCourse(course, g, router)
  if (route.poly.length < 10) throw new Error(`The course could not be routed (${route.problems.join('; ') || 'no road found'})`)
  notes.push(...route.problems)
  const breakers: BreakerManifest['placements'] = JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/breakers.json'), 'utf8')).placements
  const stations = makeStations(route, breakers)
  const tiles = data.releaseDir ? new TileStore(data.releaseDir) : null
  const geo = geometricPass({ course, route, stations, data, tiles, breakers })
  const flags = [...geo.flags]
  const results = { ...geo.results }
  const report: AuditReport = {
    schema: AUDIT_SCHEMA, createdAt: new Date().toISOString(),
    course: { id: course.id, name: course.name, rev: course.rev, mode: course.mode },
    release: { courses: doc.release, data: data.releaseDir ? doc.release : null, graph: data.graphDir, whole: data.whole, match: data.whole ? 'the courses were read from this release' : 'no staged release' },
    lengthM: Math.round(route.stands[route.stands.length - 1].s - route.stands[0].s),
    gates: route.stands.map((s) => ({ id: s.id, dM: Math.round((s.s - route.stands[0].s) * 10) / 10, offRouteM: Math.round(s.offM * 10) / 10 })),
    stations, detectors: results, flags, summary: [], notes,
  }
  const outDir = resolve(out ?? join(ROOT, '.check/audit', course.id))
  mkdirSync(outDir, { recursive: true })
  const frameDir = reanalyse ? resolve(reanalyse) : join(outDir, 'frames')
  let frames: Record<number, StationFrame> | null = null
  if (images || reanalyse) {
    if (!tiles) {
      for (const t of ['FRAME_BLACK', 'CAMERA_BURIED', 'MARKINGS_MISSING', 'MARKINGS_LOW_CONTRAST', 'MARKINGS_UNREAD'] as const) results[t] = { ran: false, ...DETECTORS[t], skipped: 'no tiles, so no ground height to put the camera at' }
      notes.push('image pass skipped: it needs a staged release for the ground height')
    } else {
      const todo = limit ? stations.slice(0, limit) : stations
      // A bore station's camera is put on the bore's floor at capture (boreFloorM); the tiles' ground stands only where there is no bore.
      const groundOf = (s: Station) => tiles.groundAt(s.x, s.z) ?? 0
      if (!reanalyse) {
        const cameras = new Map(todo.map((s) => [s.n, stationCamera(s, groundOf(s))]))
        await captureStations({ stations: todo, cameras, size: [1280, 720], out: frameDir, dist: distDir, settleMs, ...(client ? { client } : {}) })
      }
      const expect = paintExpected(geo.graphs, JSON.parse(readFileSync(join(ROOT, 'engine/sf/street-tags.json'), 'utf8')), route.poly)
      const pass = imagePass({ stations: todo, frameDir, expect, groundOf, groundAt: (x, z) => tiles.groundAt(x, z) })
      flags.push(...pass.flags)
      Object.assign(results, pass.results)
      frames = pass.frames
      for (const s of stations) if (frames[s.n]) s.image = frames[s.n]
      const kept = decodeKept(todo, frameDir)
      const entries = stations.map((s) => ({ ...s, image: kept.get(s.n) ?? null, flags: flags.filter((f) => f.station === s.n).map((f) => f.type) }))
      writeFileSync(join(outDir, `contact-sheet-${course.id}.png`), encodePng(renderStationSheet(entries, `${course.name} ${report.lengthM} M ${stations.length} STATIONS`)))
      report.sheet = join(outDir, `contact-sheet-${course.id}.png`)
    }
  }
  report.summary = summariseFlags(flags, results)
  report.flags = flags.map(({ s, ...f }) => ({ type: f.type, station: f.station, x: round(f.x), z: round(f.z), value: round(f.value, 3), threshold: results[f.type]?.threshold, unit: DETECTORS[f.type].unit, stationAwayM: f.awayM, detail: f.detail }))
  report.file = join(outDir, `audit-${course.id}.json`)
  writeFileSync(report.file, JSON.stringify(report, null, 2) + '\n')
  return report
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d

function decodeKept(stations: readonly Station[], dir: string) {
  const m = new Map<number, RgbPicture>()
  for (const s of stations) { const f = join(dir, `${s.n}.png`); if (existsSync(f)) m.set(s.n, decodePng(readFileSync(f))) }
  return m
}

// ── Command line ──

async function main() {
  const { values, positionals } = parseArgs({
    options: { 'no-images': { type: 'boolean' }, out: { type: 'string' }, release: { type: 'string' }, graphs: { type: 'string' }, dist: { type: 'string' }, reanalyse: { type: 'string' }, 'settle-ms': { type: 'string' }, limit: { type: 'string' } },
    allowPositionals: true, strict: true,
  })
  if (positionals.length !== 1) throw new Error('Say which course: node scripts/audit-course.ts <course id> [--no-images] (ids are in engine/sf/races/sf-courses.json)')
  const report = await audit({ courseId: positionals[0], images: !values['no-images'], out: values.out, release: values.release, graphs: values.graphs, dist: values.dist, reanalyse: values.reanalyse ?? null, settleMs: Number(values['settle-ms'] ?? 1500), limit: values.limit ? Number(values.limit) : null })
  console.log(`${report.course.name} (${report.course.id} rev ${report.course.rev}): ${report.lengthM} m, ${report.stations.length} stations`)
  for (const n of report.notes) console.log(`note: ${n}`)
  for (const l of report.summary) console.log(l)
  console.log(`report: ${report.file}${report.sheet ? `\nsheet: ${report.sheet}` : ''}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1 })
}

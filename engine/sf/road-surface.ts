// San Francisco road surface markings (#1418, #1420): red transit-only lanes, Class II/IV
// green bike lanes and dashed bike crossings, white stop bars, pavement stencils (BUS / TAXI / ONLY / bicycle / arrows),
// PCI-driven asphalt lane wear, condition-directed utility repair patches, and iron covers (manholes and kerb drains).
//
// Reads compact offline derived city data (sf/road-surface-data.json, built from DataSF u453-mbgq, DataSF 78va-8dhi,
// and SFMTA MTA.bikewaynetwork via sf/road-surface-fetch.ts) together with street graphs and surveyed kerbs.
//
// Strict MARK style contract shared with renderer (page/marks.ts) & tyres (units 10 cm cells, x east, z south):
//   - Five int32 words per segment: [x0, z0, x1, z1, style], directed from A=(x0,z0) to B=(x1,z1) in travel direction.
//   - Bits  0..3 : kind (STYLE, 1..15)
//   - Bits  4..5 : colour (0 white, 1 yellow, 2 rainbow; used by kinds 1..7)
//   - Bits  8..23: reserved deck ceiling (CEILING_SHIFT = 8; preserved by underDecks)
//   - Bits 24..31: payload (PAYLOAD_SHIFT = 24; read via style >>> 24)
//     * kind  8 (transitRed)  : red transit strip, width 32 cells (emitted ONLY when red && active; skipped on non-red)
//     * kind  9 (bikeGreen)   : green bike lane, width 17 cells
//     * kind 10 (bikeCrossing): dashed green bike crossing, width 17, period 30 on 15 cells
//     * kind 11 (stopBar)     : white stop bar across approaching lanes, width 5 cells
//     * kind 12 (stencil)     : white pavement stencil, A at near edge -> B at far edge directed with driver,
//                               width 23 cells (bike icon width 11); payload:
//                               1=BUS, 2=TAXI, 3=ONLY, 4=bicycle, 5=straight arrow, 6=left arrow, 7=right arrow
//     * kind 13 (laneWear) : asphalt lane center, width 33 cells, payload PCI 0..100 (high=good) for wear & wheel paths
//     * kind 14 (repair) : utility repair rectangle, payload HALF-width in cells (1..20)
//     * kind 15 (iron)   : iron cover centred at segment midpoint, payload 0=round manhole (diam 7 cells) or
//                               1=kerbside drain (5 cells wide x segment length)
import { readFileSync } from 'node:fs'
import { CEILING_SHIFT, STYLES } from '../page/marks.ts'
import { ROAD_WIDTHS, ROAD_STENCILS, ROAD_PAYLOAD_SHIFT, ROAD_IRON } from '../page/road-markings.ts'
import type { PaintPlan, RoadPaint } from './marks.ts'
import type { BikeRecord, CityRoadData, TransitRoute } from './road-surface-fetch.ts'

// ── What the city run's street graph holds. Python writes it (bay/street_graph.py, bay/ground_stage.py), one JSON file
// for each square, and nothing here checks it again. Only the fields that the paint and the kerbs read are named. ──

/** x east and z south of the frame's origin, in 10 cm cells. */
export type Point = [x: number, z: number]
/** From the first point to the second. */
export type Line = [from: Point, to: Point]
/** A segment's two ends, or a square's two corners. */
export type Ends = [x0: number, z0: number, x1: number, z1: number]
export type Heading = 'N' | 'E' | 'S' | 'W'
export type Axis = 'NS' | 'EW'

/** One direction of a street between two neighbouring OSM nodes. A two-way street has a second road with the nodes swapped. */
export interface GraphRoad {
  /** `<OSM way>/<from node>/<to node>` */
  id: string
  nodes: [from: number, to: number]
  line: Line
  highway: string
  /** OSM's words: 'no', 'yes', 'movable', 'building_passage'. */
  tunnel?: string | null
  bridge?: string | null
  /** Lanes in this direction. */
  lanes: number
  /** Whether the graph guessed them because OSM counts none. */
  lanesInferred?: boolean
  /** The city's number for the street segment, null where none matched. */
  cnn?: string | null
  name: string
  /** OSM's `layer`: '0' on the ground. The oldest graphs leave it out. */
  layer?: string
}

/** A footway beside a road, or a way over one. `kind` is OSM's word for it: 'sidewalk', 'steps', 'pedestrian' and others. */
export interface GraphWalk { id: string; line: Point[]; kind: string; bridge?: string | null; tunnel?: string | null; layer?: string }

/** One piece of a mapped crossing between two OSM nodes. */
export interface GraphCrossing {
  /** `<OSM way>/<from node>/<to node>` */
  id: string
  nodes: [from: number, to: number]
  line: Line
  /** OSM's `crossing:markings`, null where nobody mapped it. */
  markings: string | null
}

/** A surveyed kerb. Where a motorway cut one survey line in pieces, the first piece holds the whole line and their count. */
export type GraphKerb = {
  id?: string
  line: Point[]
  /** Which side of the line the road is on, where the kerb was cut from the road's own shape. */
  road?: 'right'
} & ({ survey: Point[]; parts: number } | { survey?: undefined; parts?: undefined })

/** A piece of cable car track. */
export interface GraphTrack { id: string; line: Point[] }

/** One square's streets. */
export interface StreetGraph {
  version?: number
  /** Its south-west corner in UTM 10N kilometres, as in '550.7_4179.5'. */
  square: string
  roads: GraphRoad[]
  crossings?: GraphCrossing[]
  kerbs?: GraphKerb[]
  pavements?: GraphWalk[]
  /** The roads that are closed to cars, which the oldest graphs do not list. */
  closed?: GraphRoad[]
  tracks?: GraphTrack[]
  /** 1 where the kerbs were cut with the ground in the tiles (bay/ground_stage.py). */
  ground?: number
  transportVersion?: number
}

// ── What is made of it ──

/** One mark on the road: a segment in cells, in the direction of travel, and its style word (`packStyle`). */
export type Mark = [x0: number, z0: number, x1: number, z1: number, style: number]

export type CrossingColour = 'yellow' | 'rainbow'
/** Crossings that OSM gives a colour, by the id of their way or of a node they end at (crossing-colours.json). */
export interface CrossingColours { ways: Record<string, CrossingColour>; nodes: Record<string, CrossingColour> }

/** A whole crossing as it is painted, its touching pieces made one. */
export interface PaintedCrossing { a: Point; b: Point; style: number; nodes: number[] }

/** Every kerb segment, and which of them reach into each 20 m square ('gx_gz'). */
export interface KerbIndex { buckets: Map<string, number[]>; segs: Ends[] }
/** Cells to the nearest kerb on each side, null where none is in reach. */
export interface KerbDistances { right: number | null; left: number | null }
export interface KerbSpan extends KerbDistances { width: number | null; samples: number }

/** The painted crossings, filed so that a strip is tested only against those near it. */
interface CrossingIndex {
  add(a: Point, b: Point): void
  overlaps(a: Point, b: Point, halfW: number, buffer: number): boolean
}

/** A place on a line, the unit direction there (u) and the driver's right (r). */
interface Sample { x: number; z: number; ux: number; uz: number; rx: number; rz: number }

export interface TransitLane { active: boolean; dirs: Heading[]; red?: boolean; taxi?: boolean }
export interface BikeLane { dirs: Heading[]; green?: boolean; facility?: string }
/** What a carriageway's lanes are for. Lanes left out are one. */
export interface LaneBlock {
  lanes?: Partial<Record<Heading, number>>
  transit?: TransitLane | null
  bike?: BikeLane | null
}
/** A city block with what is painted on it. */
export interface PaintedBlock extends LaneBlock {
  cnn: string
  streetName: string
  axis: Axis
  /** Pavement condition, 0 to 100. */
  pci: number | null
  /** Its name as `normalizeStreetName` has it, on a block that came from the city's records. */
  name?: string
  /** The cross streets it runs between, on a block described by hand. */
  from?: string
  to?: string
}
/** A block described by hand, lanes and all. */
export interface HandBlock extends PaintedBlock { name?: undefined; routes?: undefined }
/** A block put together from the city's records. Which lanes a road of it has is settled road by road (`treatments`). */
interface CityBlock {
  cnn: string
  streetName: string
  name: string
  axis: Axis
  length: number
  ux: number
  uz: number
  pci: number | null
  bikes: BikeRecord[]
  routes: TransitRoute[]
  lanes?: undefined
}

/** road-surface-data.json, or blocks described by hand in its place. */
export type RoadSurfaceData =
  | (CityRoadData & { blocks?: undefined; verifiedCorridor?: undefined })
  | { blocks: Record<string, HandBlock>; verifiedCorridor?: string }

/** Where one direction's lanes lie: cells to the right of the mapped line. */
export interface LaneLayout {
  lanes: number
  transit: TransitLane | null
  hasRedTransit: boolean
  bike: BikeLane | null
  /** The middles of the lanes for all traffic, from the left. */
  laneCenters: number[]
  dividers: number[]
  lane0Center: number | null
  dashOff: number | null
  transitCenter: number | null
  bikeLineOff: number | null
  bikeCenter: number | null
  start: number
  /** The gap between traffic and the bicycle lane. */
  buffer: number
  outerTravelEdge: number
  rightKerb: number | null
  fitsKerb: boolean
}

/** Roads end to end, all one way, with no crossing or junction between them. `pts` has one point more than `edges`. */
interface Chain { edges: GraphRoad[]; pts: Point[]; startNode: number; endNode: number; length: number }

/** The street between two neighbouring nodes, seen from `u`, with its roads in both directions. */
interface Step { u: number; v: number; from: Point; to: Point; roads: GraphRoad[] }
/** A way out of a junction, up to the next crossing, junction or fork. `mouth`: it ends at a crossing. */
interface Arm { steps: Step[]; length: number; end: number; mouth: boolean }

/** What was fitted to one direction of a block, whole cells. */
export interface BlockDirReport {
  chainLengthCells: number
  endpoints: Line
  kerbRight: number | null
  kerbLeft: number | null
  kerbWidth: number | null
  lanes: number
  hasRedTransit: boolean
  hasBike: boolean
  fitsKerb: boolean
}
export interface BlockReport extends Pick<PaintedBlock, 'cnn' | 'streetName' | 'from' | 'to' | 'pci'> {
  dirs: Partial<Record<Heading, BlockDirReport>>
  worn?: boolean
}
export interface BikeCrossingReport { dir: Heading; offsetCells: number; outOffsetCells: number; a: Point; b: Point; lengthCells: number }
export interface IntersectionReport { name: string; node: number; center: Point; bikeCrossings: BikeCrossingReport[] }

export interface CorridorOptions {
  surfaceData?: RoadSurfaceData | null
  paintPlanResult?: PaintPlan | null
  kerbIndex?: KerbIndex
  crossings?: PaintedCrossing[]
}
/** `trimmed` and `clip` are missing when there was no road surface data to work from. */
export interface CorridorMarks {
  segs: Mark[]
  handledRoadIds: Set<string>
  /** Roads cut back from a junction, by id. */
  trimmed?: Map<string, Line>
  /** The part of a strip that is clear of the crossings, or null. */
  clip?: (a: Point, b: Point, halfWidth: number) => Line | null
  report: {
    verifiedCorridor?: string | null
    blocks: Record<string, BlockReport>
    intersections: IntersectionReport[]
    warnings: string[]
  }
}

// One MARK contract, from the page's drawing module through the city writer.
export const ROAD_STYLE = STYLES
export const STENCIL = ROAD_STENCILS
export const COVER = ROAD_IRON
export const PAYLOAD_SHIFT = ROAD_PAYLOAD_SHIFT
export const LANE_WIDTH = ROAD_WIDTHS.laneWear
export const RED_TRANSIT_WIDTH = ROAD_WIDTHS.transitRed
export const BIKE_LANE_WIDTH = ROAD_WIDTHS.bikeGreen
export const STOP_BAR_WIDTH = ROAD_WIDTHS.stopBar
export const STENCIL_WIDTH = ROAD_WIDTHS.stencil
export const BIKE_STENCIL_WIDTH = ROAD_WIDTHS.bicycle
export const REPAIR_MAX_HALF_WIDTH = 20
export const MANHOLE_DIAMETER = ROAD_WIDTHS.manhole
export const DRAIN_WIDTH = ROAD_WIDTHS.drain
export const DRAIN_LENGTH = 10

/** Kinds that represent atomic glyphs, covers, bars, patches or crossings and must NEVER be split by underDecks. */
export const NON_SPLIT_KINDS = new Set<number>([
  ROAD_STYLE.crossBars,
  ROAD_STYLE.crossLines,
  ROAD_STYLE.bikeCrossing,
  ROAD_STYLE.stopBar,
  ROAD_STYLE.stencil,
  ROAD_STYLE.repair,
  ROAD_STYLE.iron,
])

/** Default compact derived dataset shipped beside this module (tracked automatically by scripts/packages.mjs). */
export const DEFAULT_ROAD_SURFACE_URL = new URL('./road-surface-data.json', import.meta.url)

/** Extract the unsigned 8-bit payload from a MARK style word. */
export const payloadOf = (style: number) => (style >>> PAYLOAD_SHIFT) & 0xff

/** Pack a MARK style word into a signed 32-bit int without losing high-byte payload or ceiling bits. */
export function packStyle(kind: number, { colour = 0, ceiling = 0, payload = 0 }: { ceiling?: number; payload?: number; colour?: number } = {}) {
  return ((kind & 15) | ((colour & 3) << 4) | ((ceiling & 0xffff) << CEILING_SHIFT) | ((payload & 0xff) << PAYLOAD_SHIFT)) | 0
}

/** Load and parse a derived road-surface JSON file (accepts URL, path string, or already-parsed object). road-surface-fetch.ts writes it. */
export function loadRoadSurfaceData(source: URL | string | RoadSurfaceData | null = DEFAULT_ROAD_SURFACE_URL): RoadSurfaceData | null {
  if (source === null) return null
  if (typeof source === 'object' && !(source instanceof URL)) return source
  return JSON.parse(readFileSync(source, 'utf8'))
}

// Geometric clearance constants (10 cm cells)
const CROSSWALK_HALF = 15 // page/marks.ts crossBars/crossLines reach 15 cells either side of crossing line
const CROSSWALK_GAP = 3 // clean asphalt buffer between crosswalk edge and longitudinal marks
const CROSSWALK_CLEAR = CROSSWALK_HALF + CROSSWALK_GAP // 18 cells from crossing centreline
const STOP_BAR_SETBACK = 30 // 3.0 m back from crossing centreline (1.25 m clear of crosswalk edge)
const KERB_GUTTER = 2 // 20 cm minimum clearance from surveyed kerb face
const MIN_STREET_ALIGNMENT = 0.65 // cosine between a road and its continuation or block axis
const MAX_APPROACH = 250 // longest path inside a junction between crosswalk and centre
const KERB_BUCKET = 200 // 20 m spatial bucket for kerb ray queries
const KERB_MAX_REACH = 160 // 16 m max ray reach from centreline to kerb

const STENCIL_WORD_LEN = 24 // CA MUTCD 8 ft elongated legend length along travel
const STENCIL_WORD_GAP = 16 // longitudinal gap between stacked legend words
const STENCIL_ARROW_LEN = 28 // CA MUTCD directional arrow length along travel
const STENCIL_BIKE_LEN = 18 // CA MUTCD bicycle symbol length along travel

const MARKED_CROSSINGS = new Set<string | null>([
  'zebra', 'ladder', 'marked', 'yes', 'zebra:bicolour', 'ladder:skewed', 'ladder:paired', 'zebra:paired', 'lines',
])

export const COLOUR = { white: 0, yellow: 1, rainbow: 2 }

// Snap the displacement outward as a unit. Rounding both endpoints
// independently can clip the final bar. The extra length is at most
// sqrt(2) cells, inside the gap after the final bar or dash.
function snapPattern(a: Point, b: Point, target: number, half: number, crossings: CrossingIndex, buffer: number): Line {
  const start = a.map(Math.round) as Point, end = b.map(Math.round) as Point
  const clear = (p: Point, q: Point) => isClearOfCrosswalks(p, q, half, crossings, buffer)
  if (Math.hypot(end[0] - start[0], end[1] - start[1]) >= target && clear(start, end)) return [start, end]
  const delta = b.map((v, i) => Math.sign(v - a[i]) * Math.ceil(Math.abs(v - a[i])))
  const [x, z] = a.map((v, i) => Math.round((v + b[i] - delta[i]) / 2))
  // A corner can constrain either end. Try a one-cell adjustment
  // around the centred pattern if it touches another crossing.
  for (const p of [[x, z], start, end.map((v, i) => v - delta[i]), [x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]] as Point[]) {
    const q: Point = [p[0] + delta[0], p[1] + delta[1]]
    if (clear(p, q)) return [p, q]
  }
  return [[x, z], [x + delta[0], z + delta[1]]]
}

// Use exactly the same crossing rectangles for the painter and its clearance tests.
export function paintedCrossings(graphs: readonly Pick<StreetGraph, 'crossings' | 'kerbs'>[], colours: CrossingColours = { ways: {}, nodes: {} }, kerbIndex = buildKerbIndex(graphs)) {
  const seen = new Set<string>(), crossings: [a: Point, b: Point, style: number, nodes: number[]][] = [], result: PaintedCrossing[] = []
  for (const g of graphs) for (const c of g.crossings ?? []) {
    if (seen.has(c.id) || !MARKED_CROSSINGS.has(c.markings)) continue
    seen.add(c.id)
    const colour = colours.ways[c.id.split('/')[0]] ?? colours.nodes[c.nodes[0]] ?? colours.nodes[c.nodes[1]]
    const kind = c.markings === 'lines' && colour !== 'rainbow' ? ROAD_STYLE.crossLines : ROAD_STYLE.crossBars
    crossings.push([c.line[0].map(Math.round) as Point, c.line.at(-1)!.map(Math.round) as Point, kind | ((COLOUR[colour] ?? 0) << 4), [...c.nodes]])
  }
  // Merge collinear touching crossing halves (OSM splits crosswalks at street centrelines, which broke rainbow bar
  // order and left mid-street gaps across regular crossings).
  const ptKey = (p: Point, style: number) => `${style}:${p[0]},${p[1]}`
  const byEnd = new Map<string, number[]>()
  const dir = (a: Point, b: Point): Point => { const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1; return [dx / l, dz / l] }
  for (let i = 0; i < crossings.length; i++) {
    const [a, b, st] = crossings[i]
    for (const p of [a, b]) { const k = ptKey(p, st); let list = byEnd.get(k); if (!list) byEnd.set(k, (list = [])); list.push(i) }
  }
  const usedCross = new Uint8Array(crossings.length)
  for (let i = 0; i < crossings.length; i++) {
    if (usedCross[i]) continue
    usedCross[i] = 1
    let [a, b, st, nodes] = crossings[i]
    for (const end of [1, 0]) {
      for (;;) {
        const cur = end ? b : a, [ux, uz] = end ? dir(a, b) : dir(b, a)
        const next = (byEnd.get(ptKey(cur, st)) ?? []).find((j) => {
          if (usedCross[j]) return false
          const [c, d] = crossings[j], other = c[0] === cur[0] && c[1] === cur[1] ? d : c
          const [vx, vz] = dir(cur, other)
          return ux * vx + uz * vz > 0.96
        })
        if (next === undefined) break
        usedCross[next] = 1
        nodes.push(...crossings[next][3])
        const [c, d] = crossings[next], other = c[0] === cur[0] && c[1] === cur[1] ? d : c
        if (end) b = other; else a = other
      }
    }
    // Apply the minimum to the complete crossing. Rail and median
    // nodes can split the middle of a long zebra into sub-2 m pieces.
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 20) result.push({ a, b, style: st, nodes })
  }
  // At a shared graph node two 3 m crossings can weave through each
  // other. Spread their mouths either side of the angle bisector, then
  // cast back from the street to the curb. Both must fit or neither moves.
  const mouths = new Map<string, Line[]>()
  for (const { a, b } of result) for (const [p, q] of [[a, b], [b, a]]) {
    const key = p.join(',')
    if (!mouths.has(key)) mouths.set(key, [])
    mouths.get(key)!.push([p, q])
  }
  for (const pair of mouths.values()) {
    if (pair.length !== 2 || !kerbIndex.segs.length) continue
    const [[a, b], [c, d]] = pair
    const [x, z] = dir(a, b), [u, v] = dir(c, d)
    if (Math.abs(x * u + z * v) > 0.85 || Math.min(Math.hypot(a[0] - b[0], a[1] - b[1]), Math.hypot(c[0] - d[0], c[1] - d[1])) < 80) continue
    const [dx, dz] = dir([u, v], [x, z])
    const fit = (end: Point, shift: number): Point | null => {
      const p: Point = [a[0] + dx * shift, a[1] + dz * shift]
      const [ix, iz] = dir(p, end)
      const { left } = kerbDistancesAt(kerbIndex, p[0] + 40 * ix, p[1] + 40 * iz, ix, iz, 66)
      if (left === null) return null
      const tx = Math.round(p[0] + (40 - left) * ix), tz = Math.round(p[1] + (40 - left) * iz)
      return Math.hypot(tx - a[0], tz - a[1]) <= 28 ? [tx, tz] : null
    }
    // The shared node can be a junction of footpaths well inside a
    // broad corner or island. Both outgoing arms must encounter a curb
    // before their midpoints. Do not project back over a nearer street.
    const bank = (end: Point, ix: number, iz: number): Point | null => {
      const reach = Math.min(90, 0.48 * Math.hypot(end[0] - a[0], end[1] - a[1]))
      const { right, left } = kerbDistancesAt(kerbIndex, ...a, ix, iz, reach)
      if (right === null || right < 34 || (left !== null && left < 26)) return null
      return [Math.round(a[0] + ix * right), Math.round(a[1] + iz * right)]
    }
    const first = bank(b, x, z), second = bank(d, u, v)
    if (first && second && !obbIntersects(...first, ...b, 15.5, ...second, ...d, 15.5)) {
      a.splice(0, 2, ...first)
      c.splice(0, 2, ...second)
      continue
    }
    for (const shift of [16, 19, 22, 25, 28]) {
      const p = fit(b, shift), q = fit(d, -shift)
      if (!p || !q || obbIntersects(...p, ...b, 15.5, ...q, ...d, 15.5)) continue
      a.splice(0, 2, ...p)
      c.splice(0, 2, ...q)
      break
    }
  }
  // At a shared corner let the shorter zebra reach the kerb and
  // trim the longer one to meet it. Use the actual rectangles even
  // when the two survey endpoints are a metre apart.
  const corners = crossingIndex()
  const lengthOf = (c: PaintedCrossing) => Math.hypot(c.b[0] - c.a[0], c.b[1] - c.a[1])
  const zebras = result.filter(c => (c.style & 15) === ROAD_STYLE.crossBars)
  // Rainbow bands occupy their entire footprint regardless of length.
  const rainbow = (c: PaintedCrossing) => (c.style >> 4) === COLOUR.rainbow
  for (const c of zebras) if (rainbow(c)) corners.add(c.a, c.b)
  for (const crossing of zebras.sort((a, b) => lengthOf(a) - lengthOf(b))) {
    if (rainbow(crossing)) continue
    const { a, b } = crossing
    const span = clearStrip(a, b, CROSSWALK_HALF, corners)
    const original = lengthOf(crossing)
    // Never drop a crossing or erase a short median refuge to resolve
    // a conflict. Limit each cut to the width of the meeting zebra.
    const inset = (p: Point, q: Point) => Math.min(CROSSWALK_HALF * 2, Math.max(0, (original - 22) / 2),
      Math.hypot(q[0] - p[0], q[1] - p[1]))
    const left = span ? inset(a, span[0]) : 0, right = span ? inset(b, span[1]) : 0
    // The shader leaves 20 cm at either end and paints 60 cm of
    // every 1.2 m. Keep two whole bars even on a 2 m refuge.
    const available = original - left - right
    const target = Math.max(22, 10 + 12 * Math.floor((available - 10) / 12))
    const pad = (available - target) / 2
    const [ux, uz] = dir(a, b)
    const from: Point = [a[0] + ux * (left + pad), a[1] + uz * (left + pad)]
    const to: Point = [b[0] - ux * (right + pad), b[1] - uz * (right + pad)]
    const [start, end] = snapPattern(from, to, target, CROSSWALK_HALF, corners, 0)
    crossing.a = start
    crossing.b = end
    corners.add(crossing.a, crossing.b)
  }
  return result
}

/** Deterministic 32-bit hash (FNV-1a mix) returning a float in [0, 1). No Math.random(). */
function hash01(str: string) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d) >>> 0
  h ^= h >>> 13
  return (h >>> 0) / 4294967296
}

/** Build a 20 m spatial bucket index over all surveyed kerbs across the supplied street graphs. */
export function buildKerbIndex(graphs: readonly Pick<StreetGraph, 'kerbs'>[]): KerbIndex {
  const buckets = new Map<string, number[]>()
  const segs: Ends[] = []
  for (const g of graphs) {
    for (const k of g.kerbs ?? []) {
      const pts = k.line ?? []
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i], b = pts[i + 1]
        if (a[0] === b[0] && a[1] === b[1]) continue
        const idx = segs.length
        segs.push([a[0], a[1], b[0], b[1]])
        const gx0 = Math.floor(Math.min(a[0], b[0]) / KERB_BUCKET)
        const gx1 = Math.floor(Math.max(a[0], b[0]) / KERB_BUCKET)
        const gz0 = Math.floor(Math.min(a[1], b[1]) / KERB_BUCKET)
        const gz1 = Math.floor(Math.max(a[1], b[1]) / KERB_BUCKET)
        for (let gx = gx0; gx <= gx1; gx++) {
          for (let gz = gz0; gz <= gz1; gz++) {
            const key = `${gx}_${gz}`
            let list = buckets.get(key)
            if (!list) buckets.set(key, (list = []))
            list.push(idx)
          }
        }
      }
    }
  }
  return { buckets, segs }
}

/** Cast perpendicular rays along +right and -right from (px, pz) to find nearest surveyed kerb distances (cells). */
export function kerbDistancesAt(kerbIndex: KerbIndex, px: number, pz: number, rx: number, rz: number, maxReach = KERB_MAX_REACH): KerbDistances {
  if (!kerbIndex || !kerbIndex.segs.length) return { right: null, left: null }
  const gx0 = Math.floor((px - maxReach) / KERB_BUCKET), gx1 = Math.floor((px + maxReach) / KERB_BUCKET)
  const gz0 = Math.floor((pz - maxReach) / KERB_BUCKET), gz1 = Math.floor((pz + maxReach) / KERB_BUCKET)
  let bestRight = Infinity, bestLeft = Infinity
  const visited = new Set<number>()
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const list = kerbIndex.buckets.get(`${gx}_${gz}`)
      if (!list) continue
      for (const idx of list) {
        if (visited.has(idx)) continue
        visited.add(idx)
        const [x1, z1, x2, z2] = kerbIndex.segs[idx]
        const sx = x2 - x1, sz = z2 - z1
        const det = rx * sz - rz * sx
        if (Math.abs(det) < 1e-6) continue
        const dx = x1 - px, dz = z1 - pz
        const t = (dx * sz - dz * sx) / det
        const u = (dx * rz - dz * rx) / det
        if (u >= 0 && u <= 1) {
          if (t > 8 && t <= maxReach && t < bestRight) bestRight = t
          else if (t < -8 && -t <= maxReach && -t < bestLeft) bestLeft = -t
        }
      }
    }
  }
  return {
    right: Number.isFinite(bestRight) ? bestRight : null,
    left: Number.isFinite(bestLeft) ? bestLeft : null,
  }
}

/** Measure conservative (20th-percentile) kerb distances along a polyline chain (skipping rounded corner zones). */
export function measureChainKerbs(kerbIndex: KerbIndex, chainPts: readonly Point[]): KerbSpan {
  if (!kerbIndex || !kerbIndex.segs.length) return { right: null, left: null, width: null, samples: 0 }
  const rightHits: number[] = [], leftHits: number[] = []
  const totalLen = polylineLength(chainPts)
  const margin = Math.min(45, totalLen * 0.2)
  const n = Math.max(3, Math.min(15, Math.floor(totalLen / 80)))
  for (let i = 0; i < n; i++) {
    const s = n === 1 ? totalLen * 0.5 : margin + ((totalLen - 2 * margin) * i) / (n - 1)
    const sample = samplePolyline(chainPts, s)
    if (!sample) continue
    const { x, z, rx, rz } = sample
    const hits = kerbDistancesAt(kerbIndex, x, z, rx, rz)
    if (hits.right !== null) rightHits.push(hits.right)
    if (hits.left !== null) leftHits.push(hits.left)
  }
  const pickConservative = (arr: number[]) => {
    if (!arr.length) return null
    arr.sort((a, b) => a - b)
    return arr[Math.floor((arr.length - 1) * 0.2)]
  }
  const right = pickConservative(rightHits)
  const left = pickConservative(leftHits)
  return {
    right,
    left,
    width: right !== null && left !== null ? right + left : null,
    samples: Math.max(rightHits.length, leftHits.length),
  }
}

/** Polyline helpers (all in 10 cm cell coordinates). */
function polylineLength(pts: readonly Point[]) {
  let len = 0
  for (let i = 0; i + 1 < pts.length; i++) len += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
  return len
}

/** Sample point, unit tangent (ux, uz), and right normal (rx, rz) at arc-length s along pts. */
function samplePolyline(pts: readonly Point[], s: number): Sample | null {
  let acc = 0
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1]
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz)
    if (l < 1e-6) continue
    if (s <= acc + l || i + 2 === pts.length) {
      const f = Math.max(0, Math.min(1, (s - acc) / l))
      const ux = dx / l, uz = dz / l
      return { x: a[0] + dx * f, z: a[1] + dz * f, ux, uz, rx: -uz, rz: ux }
    }
    acc += l
  }
  return null
}

/** Extract sub-polyline along arc-length [s0, s1] shifted laterally by `offset` cells along the right normal. */
function slicePolyline(pts: readonly Point[], s0: number, s1: number, offset = 0): [from: Point, to: Point, edge: number][] {
  if (s1 <= s0 + 0.5) return []
  const out: [from: Point, to: Point, edge: number][] = []
  let acc = 0
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1]
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz)
    if (l < 1e-6) continue
    const e0 = acc, e1 = acc + l
    acc = e1
    if (e1 <= s0 || e0 >= s1) continue
    const f0 = Math.max(0, (s0 - e0) / l), f1 = Math.min(1, (s1 - e0) / l)
    if (f1 <= f0 + 1e-6) continue
    const rx = -dz / l, rz = dx / l
    const p0: Point = [a[0] + dx * f0 + rx * offset, a[1] + dz * f0 + rz * offset]
    const p1: Point = [a[0] + dx * f1 + rx * offset, a[1] + dz * f1 + rz * offset]
    out.push([p0, p1, i])
  }
  return out
}

/** Minimum 2D distance between two line segments [ax, az, bx, bz] and [cx, cz, dx, dz]. */
export function segSegDist(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number) {
  const cross = (ux: number, uz: number, vx: number, vz: number) => ux * vz - uz * vx
  const abx = bx - ax, abz = bz - az, cdx = dx - cx, cdz = dz - cz
  const denom = cross(abx, abz, cdx, cdz)
  if (Math.abs(denom) > 1e-9) {
    const acx = cx - ax, acz = cz - az
    const t = cross(acx, acz, cdx, cdz) / denom
    const u = cross(acx, acz, abx, abz) / denom
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0
  }
  const ptSeg = (px: number, pz: number, x0: number, z0: number, x1: number, z1: number) => {
    const sx = x1 - x0, sz = z1 - z0, l2 = sx * sx + sz * sz
    const t = l2 > 1e-9 ? Math.max(0, Math.min(1, ((px - x0) * sx + (pz - z0) * sz) / l2)) : 0
    return Math.hypot(px - (x0 + sx * t), pz - (z0 + sz * t))
  }
  return Math.min(
    ptSeg(ax, az, cx, cz, dx, dz),
    ptSeg(bx, bz, cx, cz, dx, dz),
    ptSeg(cx, cz, ax, az, bx, bz),
    ptSeg(dx, dz, ax, az, bx, bz),
  )
}

/** Normalize a street name so case/abbreviation aliases ("17TH ST" vs "17th Street") are treated as one street. */
export function normalizeStreetName(name: string | null | undefined) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    // The CNN identifies the carriageway. The graph omits DataSF's
    // east and west side qualifiers and varies punctuation.
    .replace(/\s+[nsew]\/s$/, '')
    .replace(/['’.]/g, '')
    .replace(/^(o|mc)\s+(?=[a-z])/, '$1')
    .replace(/^bay shore\b/, 'bayshore')
    .replace(/\bcir\b/g, 'circle')
    .replace(/\bxing\b/g, 'crossing')
    .replace(/\bjr\b/g, 'junior')
    .replace(/\b0(?=\d(st|nd|rd|th)\b)/g, '')
    .replace(/\bhwy\b/g, 'highway')
    .replace(/\bhighway highway$/, 'highway')
    .replace(/\brd\b/g, 'road')
    .replace(/\bwy\b/g, 'way')
    .replace(/\bst\b/g, 'street')
    .replace(/\bave?\b/g, 'avenue')
    .replace(/\baly\b\.?/g, 'alley')
    .replace(/\bblvd\b\.?/g, 'boulevard')
    .replace(/\bdr\b\.?/g, 'drive')
    .replace(/\s+/g, ' ')
}

/**
 * Exact 2D Separating Axis Theorem (SAT) test between two oriented rectangles:
 *   Rect 1: centerline segment [a, b] with lateral half-width `halfW1`
 *   Rect 2: centerline segment [c, d] with lateral half-width `halfW2`
 * Returns true iff the two oriented rectangles overlap (zero false positives for perpendicular end-to-end segments).
 */
export function obbIntersects(ax: number, az: number, bx: number, bz: number, halfW1: number, cx: number, cz: number, dx: number, dz: number, halfW2: number) {
  const mkBox = (x0: number, z0: number, x1: number, z1: number, hw: number) => {
    const vx = x1 - x0, vz = z1 - z0, l = Math.hypot(vx, vz)
    const ux = l > 1e-9 ? vx / l : 1, uz = l > 1e-9 ? vz / l : 0
    const rx = -uz, rz = ux
    return { mx: (x0 + x1) * 0.5, mz: (z0 + z1) * 0.5, ux, uz, rx, rz, hl: l * 0.5, hw }
  }
  const b1 = mkBox(ax, az, bx, bz, halfW1)
  const b2 = mkBox(cx, cz, dx, dz, halfW2)
  const tx = b2.mx - b1.mx, tz = b2.mz - b1.mz
  const axes = [[b1.ux, b1.uz], [b1.rx, b1.rz], [b2.ux, b2.uz], [b2.rx, b2.rz]]
  for (const [px, pz] of axes) {
    const dist = Math.abs(tx * px + tz * pz)
    const r1 = b1.hl * Math.abs(b1.ux * px + b1.uz * pz) + b1.hw * Math.abs(b1.rx * px + b1.rz * pz)
    const r2 = b2.hl * Math.abs(b2.ux * px + b2.uz * pz) + b2.hw * Math.abs(b2.rx * px + b2.rz * pz)
    if (dist >= r1 + r2) return false
  }
  return true
}

// Index crossing centre lines once. Testing every city crossing for every
// stripe would take billions of rectangle tests. Expand by both widths.
function crossingIndex(): CrossingIndex {
  const bins = new Map<number, Ends[]>(), size = 256
  /** Whether `f` says yes of any bin that the line, made wider by `pad`, reaches into. */
  function visit(a: Point, b: Point, pad: number, f: (bin: number) => boolean | void) {
    const x1 = Math.floor((Math.max(a[0], b[0]) + pad) / size)
    const z1 = Math.floor((Math.max(a[1], b[1]) + pad) / size)
    for (let z = Math.floor((Math.min(a[1], b[1]) - pad) / size); z <= z1; z++) {
      for (let x = Math.floor((Math.min(a[0], b[0]) - pad) / size); x <= x1; x++) {
        if (f(x + z * 65536)) return true
      }
    }
    return false
  }
  return {
    add(a, b) {
      const line: Ends = [a[0], a[1], b[0], b[1]]
      visit(a, b, 0, (key) => {
        if (!bins.has(key)) bins.set(key, [])
        bins.get(key)!.push(line)
      })
    },
    overlaps(a, b, halfW, buffer) {
      const cw = CROSSWALK_HALF + buffer
      return visit(a, b, cw + halfW, (key) => bins.get(key)?.some(([x, z, ex, ez]) =>
        obbIntersects(a[0], a[1], b[0], b[1], halfW, x, z, ex, ez, cw)))
    },
  }
}

function isClearOfCrosswalks(a: Point, b: Point, halfW: number, index: CrossingIndex, buffer = 1) {
  return !index.overlaps(a.map(Math.round) as Point, b.map(Math.round) as Point, halfW, buffer)
}

// On an oblique approach, setting the street axis back 1.8 m still
// leaves the outside lane inside the crossing. Trim the affected end
// against the actual painted rectangle instead of losing the whole block.
// Atomic marks (words, covers, bars) always use the all-or-nothing test.
function clearStrip(a: Point, b: Point, halfW: number, index: CrossingIndex): Line | null {
  if (isClearOfCrosswalks(a, b, halfW, index, 0)) return [a, b]
  const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz)
  if (length < 10) return null
  const at = (t: number): Point => [a[0] + t * dx, a[1] + t * dz]
  const mid = at(0.5)
  if (!isClearOfCrosswalks(at(0.45), at(0.55), halfW, index, 1)) return null
  const end = (t: number) => {
    if (isClearOfCrosswalks(mid, at(t), halfW, index, 0)) return at(t)
    let good = 0.5, bad = t
    while (Math.abs(bad - good) * length > 1) {
      const candidate = (good + bad) * 0.5
      if (isClearOfCrosswalks(mid, at(candidate), halfW, index, 2)) good = candidate
      else bad = candidate
    }
    return at(good)
  }
  const start = end(0), stop = end(1)
  return isClearOfCrosswalks(start, stop, halfW, index, 0) ? [start, stop] : null
}

/** Cardinal travel direction of a road edge aligned to `axis` ('NS' or 'EW'), or null if misaligned. */
function edgeDirection(a: Point, b: Point, axis: Axis): Heading | null {
  const dx = b[0] - a[0], dz = b[1] - a[1]
  const adx = Math.abs(dx), adz = Math.abs(dz)
  if (Math.hypot(dx, dz) < 1) return null
  if (axis === 'NS') return adz >= adx * 1.4 ? (dz > 0 ? 'S' : 'N') : null
  if (axis === 'EW') return adx >= adz * 1.4 ? (dx > 0 ? 'E' : 'W') : null
  return null
}

/** Chain directed edges belonging to one (CNN, dir) into maximal contiguous midblock polylines. */
function chainMidblockEdges(edges: readonly GraphRoad[], stopNodes: ReadonlySet<number>) {
  const byStart = new Map<number, GraphRoad[]>(), inDeg = new Map<number, number>()
  for (const e of edges) {
    const u = e.nodes[0], v = e.nodes[1]
    if (!byStart.has(u)) byStart.set(u, [])
    byStart.get(u)!.push(e)
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1)
  }
  const used = new Set<string>()
  const chains: Chain[] = []
  const startCandidates = [
    ...edges.filter((e) => (inDeg.get(e.nodes[0]) ?? 0) === 0 || stopNodes.has(e.nodes[0])),
    ...edges,
  ]
  for (const first of startCandidates) {
    if (used.has(first.id)) continue
    used.add(first.id)
    const seq = [first]
    let cur = first
    while (!stopNodes.has(cur.nodes[1])) {
      const next = (byStart.get(cur.nodes[1]) ?? []).find((e) => !used.has(e.id))
      if (!next) break
      used.add(next.id)
      seq.push(next)
      cur = next
    }
    const pts = [seq[0].line[0], ...seq.map((e) => e.line[1])]
    chains.push({
      edges: seq,
      pts,
      startNode: seq[0].nodes[0],
      endNode: seq[seq.length - 1].nodes[1],
      length: polylineLength(pts),
    })
  }
  return chains
}

// Both the ordinary painter and fitted lanes must pick the same owner
// when only one direction fits between the kerbs.
export const ownsCentre = (road: Pick<GraphRoad, 'nodes'>) => road.nodes[0] < road.nodes[1]

// Sample the whole centre line so a bend or partial parallel track
// gets the same clearance on every street.
export function centreLine(a: Point, b: Point, trackNear: (p: Point) => number, add: (a: Point, b: Point, style: number) => void) {
  const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz)
  const n = Math.max(1, Math.ceil(l / 50)), at = (k: number): Point => [a[0] + (dx * k) / n, a[1] + (dz * k) / n]
  let from: number | null = null
  for (let k = 0; k <= n; k++) {
    const clear = trackNear(at(k)) > 25 && (k === n || trackNear(at(k + 0.5)) > 25)
    if (clear && from === null) from = k
    if ((!clear || k === n) && from !== null) { const to = clear ? k : k - 1; if (to > from) add(at(from), at(to), ROAD_STYLE.yellowDouble); from = null }
  }
}

// A CNN can also be attached to a perpendicular driveway or to the
// cross street through a junction. Use the longest matching edge for
// the block's axis, then reject transverse edges. Keep diagonal streets.
function cityBlocks(roads: ReadonlyMap<string, GraphRoad>, data: CityRoadData, paint: ReadonlyMap<string, RoadPaint> | undefined) {
  const blocks = new Map<string, CityBlock>()
  // The transit inventory sometimes calls a street an avenue. This only
  // selects candidates. The route geometry and direction still have to fit.
  const routeKey = (name: string) => name.replace(/ (street|avenue)$/, '')
  const routes = new Map<string, TransitRoute[]>()
  for (const route of data.transit) {
    const key = routeKey(route.name)
    if (!routes.has(key)) routes.set(key, [])
    routes.get(key)!.push(route)
  }
  for (const r of roads.values()) {
    if (!r.cnn || !r.name || paint?.get(r.id)?.why === 'apart') continue
    const cnn = String(r.cnn)
    const [a, b] = r.line
    const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz)
    if (length < 1 || length <= (blocks.get(cnn)?.length ?? 0)) continue
    const name = normalizeStreetName(r.name)
    const record = data.pavement[cnn]
    const pci = record?.[0] === name ? record[1] : null
    const bikes = data.bikes[cnn]?.filter((row) => row[0] === name) ?? []
    const transit = routes.get(routeKey(name)) ?? []
    if (pci === null && !bikes.length && !transit.length) continue
    const axis = Math.abs(dx) >= Math.abs(dz) ? 'EW' : 'NS'
    blocks.set(cnn, { cnn, streetName: r.name, name, axis, length, ux: dx / length, uz: dz / length, pci, bikes, routes: transit })
  }
  return blocks
}

// SF's numbered avenues and downtown grid are oblique. Route directions
// are signed along the named compass axis, even on a diagonal.
function follows(dir: Heading | '*', x: number, z: number) {
  return dir === '*' || ({ N: -z, E: x, S: z, W: -x })[dir] >= 0.45
}

function treatments(block: HandBlock | CityBlock, r: GraphRoad, dir: Heading): PaintedBlock {
  if (!block.routes) return block
  const mid = samplePolyline(r.line, polylineLength(r.line) / 2)! // no road here is shorter than a cell
  const bikeRows = block.bikes.filter((row) => follows(row[1], mid.ux, mid.uz))
  const bike = bikeRows.length ? { dirs: [dir], green: bikeRows.some((row) => row[2]) } : null
  let transit: TransitLane | null = null
  // Project the edge midpoint onto a parallel section of a named route.
  // Reject the nearest point if it lies beyond a route end.
  let best = 100 // 10 m allows separate carriageways
  for (const route of block.routes) {
    if (!follows(route.dir, mid.ux, mid.uz)) continue
    for (let i = 1; i < route.line.length; i++) {
      const [x, z] = route.line[i - 1], dx = route.line[i][0] - x, dz = route.line[i][1] - z
      const len = Math.hypot(dx, dz)
      if (!len || Math.abs(dx * mid.ux + dz * mid.uz) < 0.85 * len) continue
      const along = ((mid.x - x) * dx + (mid.z - z) * dz) / len
      const across = Math.abs((mid.x - x) * dz - (mid.z - z) * dx) / len
      if (along < 0 || along > len || across >= best) continue
      best = across
      transit = { active: true, dirs: [dir], red: route.red, taxi: route.taxi }
    }
  }
  return { ...block, bike, transit }
}

/** Fit all surveyed travel lanes. A one-way centreline runs down the
 * middle of the carriageway, a two-way one between the two directions. */
export function computeLaneLayout(block: LaneBlock, dir: Heading, rightKerb: number | null, leftKerb: number | null = null, both = true): LaneLayout {
  const lanes = block.lanes?.[dir] ?? 1
  const transit = block.transit?.active && block.transit.dirs.includes(dir) ? block.transit : null
  const bike = !transit && block.bike?.dirs.includes(dir) && (!block.bike.facility || ['CLASS II', 'CLASS IV'].includes(block.bike.facility)) ? block.bike : null
  const general = lanes - Number(Boolean(transit))
  const reserved = transit ? RED_TRANSIT_WIDTH : bike ? BIKE_LANE_WIDTH : 0
  const nominal = general * LANE_WIDTH + reserved
  const left = both ? 0 : leftKerb === null ? -nominal / 2 : KERB_GUTTER - leftKerb
  const right = rightKerb === null ? (both ? nominal : nominal / 2) : rightKerb - KERB_GUTTER
  const width = general ? Math.min(LANE_WIDTH, (right - left - reserved) / general) : 0
  const span = width * general + reserved
  // On one-way roads the mapped axis often sits to the side of the
  // carriageway. Share leftover width between the two parking edges.
  // Through an open median the far kerb can be on the opposite
  // carriageway. Keep the middle lane over the mapped axis unless
  // the near kerb itself forces the lanes farther over.
  const middle = (left + right) / 2
  // A separately mapped transit lane already has its own axis. Moving
  // it half a lane into the median shortens the stop across its tracks.
  const limit = transit && !general ? 0 : LANE_WIDTH / 2
  const shift = right - left - span <= 2 * 26 ? middle : Math.max(-limit, Math.min(limit, middle))
  const start = both ? 0 : Math.max(left, Math.min(right - span, shift - span / 2))
  const edge = start + general * width
  // Street life places parked cars 1.1 m inside the kerb (sf/life.py).
  // Leave that 2.2 m strip plus door clearance. Use extra space to
  // separate bicycles from traffic instead of leaving a second grey lane.
  const spare = rightKerb === null ? 0 : rightKerb - edge - reserved
  const buffer = bike && spare >= 35 ? Math.min(36, spare - 26) : 0
  const laneCenters = Array.from({ length: general }, (_, i) => start + (i + 0.5) * width)
  const dividers = Array.from({ length: lanes - 1 }, (_, i) => start + (i + 1) * width)
  return {
    lanes, transit, hasRedTransit: Boolean(transit?.red), bike, laneCenters, dividers,
    lane0Center: laneCenters[0] ?? null, dashOff: dividers[0] ?? null,
    transitCenter: transit ? edge + RED_TRANSIT_WIDTH / 2 : null,
    bikeLineOff: bike ? edge + buffer : null, bikeCenter: bike ? edge + buffer + BIKE_LANE_WIDTH / 2 : null,
    start, buffer, outerTravelEdge: start + span + buffer, rightKerb,
    fitsKerb: (!general || width >= 24) && start >= left - 0.5 && start + span + buffer <= right + 0.5,
  }
}

// Clip both ends at skew zebras. Where a parallel zebra clips the
// outside edge, allow up to a quarter lane of lateral adjustment so
// at least three quarters still line up with both bicycle approaches.
function fitBikeCrossing(a: Sample, b: Sample, inOff: number, outOff: number, crossings: CrossingIndex) {
  const half = BIKE_LANE_WIDTH / 2
  for (let shift = 0; shift <= BIKE_LANE_WIDTH / 4; shift++) {
    const p: Point = [a.x + a.rx * (inOff - shift), a.z + a.rz * (inOff - shift)]
    const q: Point = [b.x + b.rx * (outOff - shift), b.z + b.rz * (outOff - shift)]
    const span = clearStrip(p, q, half + 1, crossings)?.map(point => point.map(Math.round)) as Line | undefined
    if (!span) continue
    // At least two 1.5 m green dashes on a 3 m pitch. Leave one cell
    // at each end for the final rounding and centre the whole pattern.
    const length = polylineLength(span)
    if (length < 47) continue
    const target = 15 + 30 * Math.floor((length - 17) / 30)
    const inset = (length - target) / 2
    const [from, to] = slicePolyline(span, inset, length - inset)[0]
    const [start, end] = snapPattern(from, to, target, half, crossings, 1)
    if (isClearOfCrosswalks(start, end, half, crossings, 1)) return { start, end, shift }
  }
  return null
}

// A separately mapped streetcar lane can share a stop line with the
// adjacent traffic lane. Join only parallel, same-facing bars at the
// same crossing, within one lane and with no kerb in between.
function joinStopBars([a, b]: Line, [c, d]: Line, kerbs: KerbIndex, crossings: CrossingIndex): Line | null {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1])
  const ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length
  const along = (p: Point) => (p[0] - a[0]) * ux + (p[1] - a[1]) * uz
  const across = (p: Point) => Math.abs((p[0] - a[0]) * uz - (p[1] - a[1]) * ux)
  if (along(d) <= along(c) || Math.max(across(c), across(d)) > STOP_BAR_WIDTH) return null
  if (along(c) > length + LANE_WIDTH || along(d) < -LANE_WIDTH) return null
  const start = along(c) < 0 ? c : a, end = along(d) > length ? d : b
  const dx = end[0] - start[0], dz = end[1] - start[1], span = Math.hypot(dx, dz)
  if (kerbDistancesAt(kerbs, start[0], start[1], dx / span, dz / span, span).right !== null) return null
  if (!isClearOfCrosswalks(start, end, STOP_BAR_WIDTH / 2, crossings, 1)) return null
  return [start, end]
}

// A middle lane can bridge two previously separate bars. Recheck the
// extended span against the rest of this crossing before emitting it.
function addStopBar(bars: Line[], bar: Line, kerbs: KerbIndex, crossings: CrossingIndex) {
  for (let i = 0; i < bars.length;) {
    const joined = joinStopBars(bar, bars[i], kerbs, crossings)
    if (!joined) { i++; continue }
    bar = joined
    bars.splice(i, 1)
    i = 0
  }
  bars.push(bar)
}

// Follow the physical street, independent of direction, compass quadrant,
// lane count and survey block. A single intersection can contain several
// forks and several named junctions (turn pockets, medians, streetcars).
function junctionLimits(
  roads: ReadonlyMap<string, GraphRoad>,
  paint: ReadonlyMap<string, RoadPaint> | undefined,
  crossings: ReadonlySet<number>,
  junctions: ReadonlyMap<number, ReadonlySet<string>>,
  handled: Set<string>,
  transverseLayout: (last: Step, outgoing: boolean) => LaneLayout | null,
) {
  const graph = new Map<number, Map<number, Step>>()
  for (const r of roads.values()) {
    if (paint?.get(r.id)?.why === 'apart' || r.bridge === 'yes' || r.tunnel === 'yes') continue
    for (const i of [0, 1]) {
      const u = r.nodes[i], v = r.nodes[1 - i]
      if (!graph.has(u)) graph.set(u, new Map())
      const neighbours = graph.get(u)!
      if (!neighbours.has(v)) neighbours.set(v, { u, v, from: r.line[i], to: r.line[1 - i], roads: [] })
      neighbours.get(v)!.roads.push(r)
    }
  }
  // Walk past survey points but stop at every fork. The opposite side of
  // a crosswalk is always a new block, even if it is only a few metres long.
  const arms = new Map<number, Arm[]>(), marked = new Map<number, number>()
  for (const [node, neighbours] of graph) {
    if (crossings.has(node) || (!junctions.has(node) && neighbours.size < 3)) continue
    const paths: Arm[] = []
    for (const first of neighbours.values()) {
      let step: Step | undefined = first, length = 0
      const steps: Step[] = []
      while (step) {
        const { u, v, from, to }: Step = step
        steps.push(step)
        length += Math.hypot(to[0] - from[0], to[1] - from[1])
        const next: Map<number, Step> = graph.get(v)! // a road is filed under both of its nodes
        if (length >= MAX_APPROACH || crossings.has(v) || junctions.has(v) || next.size !== 2 || v === node) break
        step = [...next.values()].find(s => s.v !== u)
      }
      const end = steps.at(-1)!.v
      const mouth = length < MAX_APPROACH && crossings.has(end)
      if (mouth) marked.set(node, (marked.get(node) ?? 0) + 1)
      paths.push({ steps, length, end, mouth })
    }
    arms.set(node, paths)
  }

  // Accumulate both ends before cutting. A short block may have two
  // different setbacks. Keep the original nodes for graph ownership.
  const cuts = new Map<string, [start: number, end: number]>()
  const linked = (node: number, { length, end }: Arm) => {
    if (length >= MAX_APPROACH) return false
    const here = junctions.get(node), there = junctions.get(end)
    // A short fork can be a turn pocket. Between named junctions,
    // look for the same pair of streets or crossings on multiple arms.
    // Two side streets alone do not make the through block a median.
    if (here && there && [...here].filter(n => there.has(n)).length >= 2) return true
    // A junction without a crossing has no count, and undefined >= 2 is false.
    return length <= 150 && (!here || !there || (marked.get(node) as number) >= 2 || (marked.get(end) as number) >= 2)
  }
  // A second interior junction can separate a turn lane from its zebra.
  // Count independent ways out, never flood through a chain of blocks.
  const bounded = new Set<number>()
  for (const [node, paths] of arms) {
    if (paths.filter((p) => p.mouth || (linked(node, p) && marked.has(p.end))).length >= 2) bounded.add(node)
  }
  for (const [node, paths] of arms) {
    // An unnamed driveway or one-street split outside the zebra is
    // not a junction. Only include forks connected to a real junction.
    if (!junctions.has(node) && !paths.some((p) => p.length < MAX_APPROACH && junctions.has(p.end))) continue
    if (!marked.has(node) && !bounded.has(node)) continue
    for (const path of paths) {
      const { steps, end, mouth } = path
      const internal = linked(node, path) && (marked.has(end) || bounded.has(end))
      if (mouth || internal) {
        for (const step of steps) for (const r of step.roads) handled.add(r.id)
        continue
      }
      // Missing crossing on one arm. Project the transverse travel lanes
      // onto this arm, accounting for skew. Don't clear a through road at
      // a T solely because the side street has a painted crossing.
      if (!bounded.has(node) && !paths.some((p) => p.mouth && p.length <= CROSSWALK_HALF)) continue
      const { from, to } = steps[0]
      const dx = to[0] - from[0], dz = to[1] - from[1]
      let remaining = 0
      for (const other of paths) {
        const { to: q, roads: traffic } = other.steps[0]
        const x = q[0] - from[0], z = q[1] - from[1]
        const sine = (x * dz - z * dx) / (Math.hypot(x, z) * Math.hypot(dx, dz))
        if (!(Math.abs(sine) > 0.5)) continue
        for (const r of traffic) {
          const lanes = r.lanesInferred ? 1 : r.lanes
          const outgoing = r.nodes[0] === node, right = outgoing === (sine > 0)
          const layout = traffic.length === 1 && other.mouth && transverseLayout(other.steps.at(-1)!, outgoing)
          const width = lanes * LANE_WIDTH
          // Keep a lane clear around the mapped path as well. At a
          // divided road the fit can shift an entire lane off its axis.
          const near = layout ? Math.max(LANE_WIDTH / 2, right ? layout.outerTravelEdge : -layout.start)
            : traffic.length === 1 ? width / 2 : right ? width : 0
          remaining = Math.max(remaining, near / Math.abs(sine) + CROSSWALK_GAP)
        }
      }
      for (const { u, from: a, to: b, roads: pair } of steps) {
        if (remaining <= 0) break
        for (const r of pair) {
          if (!cuts.has(r.id)) cuts.set(r.id, [0, 0])
          const cut = cuts.get(r.id)!, i = r.nodes[0] === u ? 0 : 1
          cut[i] = Math.max(cut[i], remaining)
        }
        remaining -= Math.hypot(b[0] - a[0], b[1] - a[1])
      }
    }
  }
  const trimmed = new Map<string, Line>()
  for (const [id, [start, end]] of cuts) {
    const r = roads.get(id)!, length = polylineLength(r.line)
    if (length - start - end < 10) handled.add(id)
    else trimmed.set(id, slicePolyline(r.line, start, length - end)[0].slice(0, 2) as Line)
  }
  return trimmed
}

/**
 * Generate verified corridor markings (kinds 1..3 + 8..15) for all blocks defined in `surfaceData` that appear in `graphs`.
 * Returns:
 *   - `segs`: array of [x0, z0, x1, z1, style]
 *   - `handledRoadIds`: Set of graph road IDs whose double-yellow & lane dashes are emitted here (clipped at crosswalks)
 *   - `report`: structured verification telemetry (blocks, intersections, kerb spans, endpoints, counts, warnings)
 */
export function corridorMarksOf(graphs: readonly Pick<StreetGraph, 'roads' | 'crossings' | 'kerbs'>[], { surfaceData = null, paintPlanResult = null, kerbIndex = buildKerbIndex(graphs), crossings = paintedCrossings(graphs, undefined, kerbIndex) }: CorridorOptions = {}): CorridorMarks {
  const data = loadRoadSurfaceData(surfaceData)
  if (!data) {
    return { segs: [], handledRoadIds: new Set(), report: { blocks: {}, intersections: [], warnings: [] } }
  }

  // 1. Collect unique roads, crosswalks, crossing nodes, and multi-street junction nodes.
  const roads = paintPlanResult?.roads ?? (() => {
    const m = new Map<string, GraphRoad>()
    for (const g of graphs) for (const r of g.roads ?? []) if (!m.has(r.id)) m.set(r.id, r)
    return m
  })()
  const trackNear = paintPlanResult?.trackNear ?? (() => 40)

  const stopGroups = new Map<number, Line[]>()
  const crosswalkSegs = crossingIndex()
  for (const { a, b, nodes } of crossings) {
    const bars: Line[] = []
    for (const n of nodes) stopGroups.set(n, bars)
    crosswalkSegs.add(a, b)
  }

  const crossingNodes = new Set(stopGroups.keys())
  const nodeStreets = new Map<number, Set<string>>(), nodeCoords = new Map<number, Point>(), streetNames = new Map<string, string>()
  for (const r of roads.values()) {
    for (let i = 0; i < 2; i++) {
      const n = r.nodes[i]
      if (r.name) {
        let s = nodeStreets.get(n)
        if (!s) nodeStreets.set(n, (s = new Set()))
        const name = normalizeStreetName(r.name)
        s.add(name)
        if (!streetNames.has(name)) streetNames.set(name, r.name)
      }
      if (!nodeCoords.has(n)) nodeCoords.set(n, r.line[i])
    }
  }
  const junctionNodes = new Map<number, Set<string>>()
  for (const [n, names] of nodeStreets) if (names.size >= 2) junctionNodes.set(n, names)

  // 2. Match road edges strictly to verified CNN blocks (CNN + streetName + axis alignment).
  const paint = paintPlanResult?.paint
  const blocks: ReadonlyMap<string, HandBlock | CityBlock> = data.blocks ? new Map(Object.entries(data.blocks)) : cityBlocks(roads, data, paint)
  /** Roads that get the same paint in the same direction of one block. */
  const matchedByBlockDir = new Map<string, { block: PaintedBlock; dir: Heading; both: boolean; centre: boolean; edges: GraphRoad[] }>(), transitBlocks = new Set<string>()
  const handledRoadIds = new Set<string>()
  const boxes = new Map<string, { node: number; street: string; edges: (Pick<Chain, 'startNode' | 'endNode' | 'pts'> & { dir: Heading })[] }>(), shortRuns = new Map<string, { street: string; dir: Heading; edges: GraphRoad[] }>()

  for (const r of roads.values()) {
    const cnn = String(r.cnn), block = blocks.get(cnn), plan = paint?.get(r.id)
    if (!r.name || plan?.why === 'apart') continue
    const [a, b] = r.line
    const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz)
    if (len < 1) continue
    let dir: Heading | null | undefined
    const name = normalizeStreetName(r.name)
    if (block?.name === name) {
      const along = dx * block.ux + dz * block.uz
      if (Math.abs(along) >= MIN_STREET_ALIGNMENT * len)
        dir = block.axis === 'NS' ? (along * block.uz > 0 ? 'S' : 'N') : (along * block.ux > 0 ? 'E' : 'W')
    } else if (block && !block.name && r.name === block.streetName) {
      dir = edgeDirection(a, b, block.axis)
    }
    // A bicycle route through the junction can include short edges
    // carrying the cross street’s block number.
    if (len < MAX_APPROACH) {
      const heading = dir ?? (Math.abs(dx) >= Math.abs(dz) ? (dx > 0 ? 'E' : 'W') : (dz > 0 ? 'S' : 'N'))
      const key = name + ':' + heading
      if (!shortRuns.has(key)) shortRuns.set(key, { street: r.name, dir: heading, edges: [] })
      shortRuns.get(key)!.edges.push(r)
    }
    if (!dir) continue
    const spec = treatments(block!, r, dir) // only a road that matched its block has a direction
    if (spec.pci === null && !spec.bike && !spec.transit) continue
    if (spec.transit?.active) transitBlocks.add(cnn)
    const both = plan?.both ?? true
    const lanes = block!.lanes?.[dir] ?? plan?.lanes ?? (r.lanesInferred ? 1 : r.lanes)
    const key = [cnn, dir, both, lanes, plan?.centre, spec.transit?.red, spec.transit?.taxi, !!spec.bike, spec.bike?.green].join(':')
    if (!matchedByBlockDir.has(key)) matchedByBlockDir.set(key, {
      block: { ...spec, lanes: { [dir]: lanes } }, dir, both, centre: plan?.centre ?? both, edges: [],
    })
    matchedByBlockDir.get(key)!.edges.push(r)
  }

  const segs: Mark[] = []
  const warnings: string[] = []
  const blockReports: Record<string, BlockReport> = {}
  const intersectionReports: IntersectionReport[] = []
  const addSeg = (a: Point, b: Point, style: number) => {
    const x0 = Math.round(a[0]), z0 = Math.round(a[1]), x1 = Math.round(b[0]), z1 = Math.round(b[1])
    if (x0 === x1 && z0 === z1) return false
    segs.push([x0, z0, x1, z1, style | 0])
    return true
  }

  // A crossing node can be shared with another route through the junction.
  const endKey = (street: string, node: number, dir: Heading, side: 'in' | 'out') => [normalizeStreetName(street), node, dir, side].join(':')
  const bikeEnds = new Map<string, number>(), coveredJunctions = new Set<number>()
  const stopNodes = new Set([...crossingNodes, ...junctionNodes.keys()])
  function fitChain(chain: Chain, block: PaintedBlock, dir: Heading, both: boolean) {
    const kerbs = measureChainKerbs(kerbIndex, chain.pts)
    let layout = computeLaneLayout(block, dir, kerbs.right, kerbs.left, both)
    // Reject a squeezed-in facility without erasing the base travel lanes.
    if (!layout.fitsKerb && block.name && (layout.transit || layout.bike))
      layout = computeLaneLayout({ ...block, bike: null, transit: null }, dir, kerbs.right, kerbs.left, both)
    return { kerbs, layout }
  }
  // Kerbs usually stop at the zebra. Measure the same one-way approach
  // as the painter, beyond the crossing and in the direction of travel.
  const oneWayEnds = new Map<number, { chain: Chain; block: PaintedBlock; dir: Heading; outgoing: boolean }[]>()
  for (const { block, dir, both, edges } of matchedByBlockDir.values()) {
    if (both) continue
    for (const chain of chainMidblockEdges(edges, stopNodes)) {
      if (chain.length < 35) continue
      for (const [node, outgoing] of [[chain.startNode, true], [chain.endNode, false]] as const) {
        if (!crossingNodes.has(node)) continue
        if (!oneWayEnds.has(node)) oneWayEnds.set(node, [])
        oneWayEnds.get(node)!.push({ chain, block, dir, outgoing })
      }
    }
  }
  const transverseLayout = ({ v, roads }: Step, outgoing: boolean) => {
    // Match the tangent immediately inside the crossing, even when
    // survey points split the approach. A same-name turn can share
    // the crossing and direction flag with the continuing carriageway.
    const inside = roads.filter((r) => (r.nodes[1] === v) === outgoing)
    if (inside.length !== 1) return null
    const [road] = inside
    const name = normalizeStreetName(road.name), way = road.id.split('/')[0]
    const heading = samplePolyline(road.line, 0)
    if (!heading) return null
    let best = 0, bounds: LaneLayout | null = null
    for (const { chain, block, dir, outgoing: leaves } of oneWayEnds.get(v) ?? []) {
      if (leaves !== outgoing || normalizeStreetName(block.streetName) !== name) continue
      const edge = outgoing ? chain.edges[0] : chain.edges.at(-1)!
      const tangent = samplePolyline(edge.line, 0)! // no road of a run is shorter than a cell
      const alignment = heading.ux * tangent.ux + heading.uz * tangent.uz
      if (alignment < MIN_STREET_ALIGNMENT) continue
      // Prefer the same mapped way, then the straightest continuation.
      // Equally aligned branches must both fit inside the setback.
      const score = Number(edge.id.split('/')[0] === way) + alignment
      if (score < best) continue
      const layout = fitChain(chain, block, dir, false).layout
      if (!layout.fitsKerb) continue
      if (score > best) bounds = layout
      else { // the same score as the best, which set the bounds
        bounds!.start = Math.min(bounds!.start, layout.start)
        bounds!.outerTravelEdge = Math.max(bounds!.outerTravelEdge, layout.outerTravelEdge)
      }
      best = score
    }
    return bounds
  }
  const trimmed = junctionLimits(roads, paint, crossingNodes, junctionNodes, handledRoadIds, transverseLayout)
  // Keep directed runs for pairing fitted bicycle lanes.
  for (const { street, dir, edges } of shortRuns.values()) {
    for (const chain of chainMidblockEdges(edges, stopNodes)) {
      if (chain.length >= MAX_APPROACH) continue
      const { startNode: a, endNode: b } = chain
      const node = junctionNodes.has(a) && crossingNodes.has(b) ? a
        : junctionNodes.has(b) && crossingNodes.has(a) ? b : null
      if (node === null) continue
      const key = node + '/' + normalizeStreetName(street)
      if (!boxes.has(key)) boxes.set(key, { node, street, edges: [] })
      boxes.get(key)!.edges.push({ startNode: a, endNode: b, pts: chain.pts, dir })
    }
  }
  // A setback ending halfway along a fork must not be stitched
  // back to an adjacent lane by the midblock polyline builder.
  for (const [id, line] of trimmed) {
    const r = roads.get(id)!
    for (const i of [0, 1]) {
      if (line[i][0] !== r.line[i][0] || line[i][1] !== r.line[i][1]) stopNodes.add(r.nodes[i])
    }
  }
  for (const key of [...matchedByBlockDir.keys()].sort()) {
    const { block, dir, both, centre, edges } = matchedByBlockDir.get(key)!
    const { cnn } = block
    const available = edges.filter((r) => !handledRoadIds.has(r.id))
      .map((r) => trimmed.has(r.id) ? { ...r, line: trimmed.get(r.id)! } : r)
    const chains = chainMidblockEdges(available, stopNodes)
    const canonical = !both || dir === (block.axis === 'NS' ? 'S' : 'E')

    for (let ci = 0; ci < chains.length; ci++) {
      const chain = chains[ci]
      // Skip terminal junction stubs shorter than 3.5 m.
      if (chain.length < 35) continue

      const startsAtCross = crossingNodes.has(chain.startNode)
      const endsAtCross = crossingNodes.has(chain.endNode)
      const startsAtJunc = junctionNodes.has(chain.startNode)
      const endsAtJunc = junctionNodes.has(chain.endNode)

      const { kerbs, layout } = fitChain(chain, block, dir, both)
      if (!layout.fitsKerb) {
        warnings.push(`CNN ${cnn} dir ${dir}: lanes do not fit kerb distance ${kerbs.right?.toFixed(1)}`)
      }

      // Record telemetry for this block/direction.
      const br = (blockReports[cnn] ??= {
        cnn,
        streetName: block.streetName,
        from: block.from,
        to: block.to,
        pci: block.pci,
        dirs: {},
      })
      br.dirs[dir] = {
        chainLengthCells: Math.round(chain.length),
        endpoints: [chain.pts[0].map(Math.round), chain.pts[chain.pts.length - 1].map(Math.round)] as Line,
        kerbRight: kerbs.right !== null ? Math.round(kerbs.right) : null,
        kerbLeft: kerbs.left !== null ? Math.round(kerbs.left) : null,
        kerbWidth: kerbs.width !== null ? Math.round(kerbs.width) : null,
        lanes: layout.lanes,
        hasRedTransit: layout.hasRedTransit,
        hasBike: Boolean(layout.bike),
        fitsKerb: layout.fitsKerb,
      }

      // Clip longitudinal start/end clear of crosswalks and cross-street junctions.
      const startClip = startsAtCross ? CROSSWALK_CLEAR : startsAtJunc ? 4 : 0
      const endClip = endsAtCross ? CROSSWALK_CLEAR : endsAtJunc ? 4 : 0
      const sStart = startClip
      const sEndLong = chain.length - endClip
      if (sEndLong <= sStart + 10) continue

      // (a) Double yellow centreline (once per two-way edge, clear of crosswalks and rails).
      if (!layout.fitsKerb && paint) continue // retain the ordinary graph markings
      for (const r of chain.edges) handledRoadIds.add(r.id)
      if (centre) {
        for (const [p0, p1, i] of slicePolyline(chain.pts, sStart, sEndLong, 0)) {
          if (!ownsCentre(chain.edges[i])) continue
          const span = clearStrip(p0, p1, 1.5, crosswalkSegs)
          if (span) centreLine(span[0], span[1], trackNear, addSeg)
        }
      }

      if (!layout.fitsKerb) continue

      // Approaching painted lanes (red transit, green bike, lane dash/stripe) stop cleanly at the stop bar when present.
      const hasStopBar = endsAtCross && chain.length > STOP_BAR_SETBACK + startClip + 20
      const laneEndClip = hasStopBar ? STOP_BAR_SETBACK + Math.ceil(STOP_BAR_WIDTH / 2) : endClip
      const sEndLane = chain.length - laneEndClip

      // Helper to emit a longitudinal strip along [s0, s1] at lateral offset `off`.
      const emitStrip = (s0: number, s1: number, off: number, style: number, halfW = 1) => {
        for (const [p0, p1] of slicePolyline(chain.pts, s0, s1, off)) {
          const span = clearStrip(p0, p1, halfW, crosswalkSegs)
          if (span) addSeg(span[0], span[1], style)
        }
      }

      // (b) PCI-driven asphalt lane center wear (kind 13, width 33, payload PCI 0..100).
      if (Number.isFinite(block.pci)) {
        const asphaltStyle = packStyle(ROAD_STYLE.laneWear, { payload: block.pci! })
        const before = segs.length
        for (const off of layout.laneCenters) emitStrip(sStart, sEndLong, off, asphaltStyle, LANE_WIDTH / 2)
        if (layout.transitCenter !== null) emitStrip(sStart, sEndLong, layout.transitCenter, asphaltStyle, LANE_WIDTH / 2)
        if (segs.length > before) br.worn = true
      }

      // (c) Lane dividers & red transit / green bike longitudinal strips.
      if (sEndLane > sStart + 10) {
        for (const off of layout.dividers) emitStrip(sStart, sEndLane, off, packStyle(ROAD_STYLE.whiteDash), 0.5)
      }
      if (layout.hasRedTransit && layout.transitCenter !== null && sEndLane > sStart + 10) {
        if (kerbs.right !== null && kerbs.right - layout.outerTravelEdge >= 22)
          emitStrip(sStart, sEndLane, layout.outerTravelEdge, packStyle(ROAD_STYLE.whiteLine), 0.5)
        emitStrip(sStart, sEndLane, layout.transitCenter, packStyle(ROAD_STYLE.transitRed), RED_TRANSIT_WIDTH / 2)
      }
      if (layout.bike && layout.bikeLineOff !== null && layout.bikeCenter !== null && sEndLane > sStart + 10) {
        const edge = layout.bikeLineOff
        const white = packStyle(ROAD_STYLE.whiteLine)
        emitStrip(sStart, sEndLane, edge, white, 0.5)
        if (kerbs.right !== null && kerbs.right - layout.outerTravelEdge >= 22)
          emitStrip(sStart, sEndLane, layout.outerTravelEdge, white, 0.5)
        if (layout.buffer) {
          emitStrip(sStart, sEndLane, edge - layout.buffer, white, 0.5)
          for (let s = sStart + 20; s < sEndLane - layout.buffer - 4; s += 40) {
            const a = samplePolyline(chain.pts, s)! // the run is 3.5 m or longer
            const b = samplePolyline(chain.pts, s + layout.buffer)!
            const pa: Point = [a.x + a.rx * (edge - layout.buffer), a.z + a.rz * (edge - layout.buffer)]
            const pb: Point = [b.x + b.rx * edge, b.z + b.rz * edge]
            if (isClearOfCrosswalks(pa, pb, 0.5, crosswalkSegs)) addSeg(pa, pb, white)
          }
        }
        // Keep green at conflict zones. Full runs follow recorded green paint.
        const strips = layout.bike.green === false && sEndLane - sStart > 300
          ? [[sStart, sStart + 120], [sEndLane - 120, sEndLane]] : [[sStart, sEndLane]]
        for (const [from, to] of strips) {
          const count = segs.length
          emitStrip(from, to, layout.bikeCenter, packStyle(ROAD_STYLE.bikeGreen), BIKE_LANE_WIDTH / 2)
          if (segs.length === count) continue
          // Require the strip to reach this crossing. A distant surviving
          // fragment on a bend cannot authorize a dashed crossing.
          const near = (x: number, z: number, point: Point, setback: number) =>
            Math.hypot(x - point[0], z - point[1]) <= Math.hypot(layout.bikeCenter!, setback + 25)
          const first = segs[count], last = segs.at(-1)!
          if (from === sStart && startsAtCross && near(first[0], first[1], chain.pts[0], sStart))
            bikeEnds.set(endKey(block.streetName, chain.startNode, dir, 'out'), layout.bikeCenter)
          if (to === sEndLane && endsAtCross && near(last[2], last[3], chain.pts.at(-1)!, laneEndClip))
            bikeEnds.set(endKey(block.streetName, chain.endNode, dir, 'in'), layout.bikeCenter)
        }
      }

      // (d) White stop bar (kind 11, width 5) 30 cells before every approaching crosswalk.
      const occupied: { s0: number; s1: number; offMin: number; offMax: number }[] = [] // [{ s0, s1, offMin, offMax }]
      if (hasStopBar) {
        const sbS = chain.length - STOP_BAR_SETBACK
        const sample = samplePolyline(chain.pts, sbS)
        if (sample) {
          const leftOff = layout.start + 2
          const maxOuter = kerbs.right !== null ? kerbs.right - KERB_GUTTER : layout.outerTravelEdge
          const rightOff = Math.min(layout.outerTravelEdge, maxOuter)
          if (rightOff > leftOff + 10) {
            const p0: Point = [sample.x + sample.rx * leftOff, sample.z + sample.rz * leftOff]
            const p1: Point = [sample.x + sample.rx * rightOff, sample.z + sample.rz * rightOff]
            if (isClearOfCrosswalks(p0, p1, STOP_BAR_WIDTH / 2, crosswalkSegs, 1)) {
              addStopBar(stopGroups.get(chain.endNode)!, [p0, p1], kerbIndex, crosswalkSegs)
              occupied.push({ s0: sbS - 12, s1: sbS + 12, offMin: leftOff - 4, offMax: rightOff + 4 })
            }
          }
        }
      }

      // Helper to check overlap with already-placed stencils/stop bars/covers.
      const overlapsOccupied = (s0: number, s1: number, offMin: number, offMax: number) =>
        occupied.some((o) => s0 < o.s1 && s1 > o.s0 && offMin < o.offMax && offMax > o.offMin)

      const placeStencil = (sNear: number, len: number, off: number, halfW: number, payload: number) => {
        const sFar = sNear + len
        if (sNear < sStart + 12 || sFar > sEndLane - 12) return false
        if (overlapsOccupied(sNear - 6, sFar + 6, off - halfW - 2, off + halfW + 2)) return false
        const a = samplePolyline(chain.pts, sNear), b = samplePolyline(chain.pts, sFar)
        if (!a || !b) return false
        const pa: Point = [a.x + a.rx * off, a.z + a.rz * off]
        const pb: Point = [b.x + b.rx * off, b.z + b.rz * off]
        if (!isClearOfCrosswalks(pa, pb, halfW, crosswalkSegs, 2)) return false
        if (addSeg(pa, pb, packStyle(ROAD_STYLE.stencil, { payload }))) {
          occupied.push({ s0: sNear - 6, s1: sFar + 6, offMin: off - halfW - 2, offMax: off + halfW + 2 })
          return true
        }
        return false
      }

      // (e) White pavement stencils (kind 12, directed A=near -> B=far with driver).
      // Transit lane legends: BUS -> [TAXI] -> ONLY (CA MUTCD bottom-to-top reading order: nearest word first).
      if (layout.transit && layout.transitCenter !== null) {
        const words = layout.transit.taxi ? [STENCIL.bus, STENCIL.taxi, STENCIL.only] : [STENCIL.bus, STENCIL.only]
        const stackLen = words.length * STENCIL_WORD_LEN + (words.length - 1) * STENCIL_WORD_GAP
        const halfW = STENCIL_WIDTH / 2

        // Right-turn arrow near approaching crosswalk in multi-lane transit lane (right turns allowed from Mission transit lane).
        if (hasStopBar && layout.lanes >= 2 && sEndLane - sStart > stackLen + STENCIL_ARROW_LEN + 110) {
          placeStencil(sEndLane - 45 - STENCIL_ARROW_LEN, STENCIL_ARROW_LEN, layout.transitCenter, halfW, STENCIL.right)
        }

        // Place 1 or 2 BUS [TAXI] ONLY stacks cleanly along the clear midblock run.
        const stackStarts: number[] = []
        const span = sEndLane - sStart
        if (span >= stackLen + 70) {
          if (span >= 800) {
            stackStarts.push(sStart + 90)
            stackStarts.push(sEndLane - (hasStopBar ? 120 : 50) - stackLen)
          } else {
            stackStarts.push(sStart + Math.max(30, (span - stackLen) * 0.5))
          }
        }
        for (const base of stackStarts) {
          // Verify whole stack fits before placing individual words so we never emit a partial stack.
          if (base < sStart + 12 || base + stackLen > sEndLane - 12) continue
          if (overlapsOccupied(base - 6, base + stackLen + 6, layout.transitCenter - halfW - 2, layout.transitCenter + halfW + 2)) continue
          let allClear = true
          for (let w = 0; w < words.length; w++) {
            const ws0 = base + w * (STENCIL_WORD_LEN + STENCIL_WORD_GAP)
            const a = samplePolyline(chain.pts, ws0), b = samplePolyline(chain.pts, ws0 + STENCIL_WORD_LEN)
            if (!a || !b || !isClearOfCrosswalks([a.x + a.rx * layout.transitCenter, a.z + a.rz * layout.transitCenter], [b.x + b.rx * layout.transitCenter, b.z + b.rz * layout.transitCenter], halfW, crosswalkSegs, 2)) {
              allClear = false
              break
            }
          }
          if (!allClear) continue
          for (let w = 0; w < words.length; w++) {
            const ws0 = base + w * (STENCIL_WORD_LEN + STENCIL_WORD_GAP)
            placeStencil(ws0, STENCIL_WORD_LEN, layout.transitCenter, halfW, words[w])
          }
        }
      }

      // Motor vehicle lane straight arrows (payload 5) before approaching crosswalks.
      if (layout.lane0Center !== null && hasStopBar && (layout.lanes > 1 || layout.bike || transitBlocks.has(cnn))) {
        placeStencil(sEndLane - 45 - STENCIL_ARROW_LEN, STENCIL_ARROW_LEN, layout.lane0Center, STENCIL_WIDTH / 2, STENCIL.straight)
      }

      // Class II/IV bike lane bicycle symbols (payload 4, width 11 cells).
      if (layout.bike && layout.bikeCenter !== null) {
        const halfW = BIKE_STENCIL_WIDTH / 2
        const span = sEndLane - sStart
        if (hasStopBar && span >= STENCIL_BIKE_LEN + 80) {
          placeStencil(sEndLane - 50 - STENCIL_BIKE_LEN, STENCIL_BIKE_LEN, layout.bikeCenter, halfW, STENCIL.bicycle)
        }
        if (span >= 420) {
          placeStencil(sStart + 90, STENCIL_BIKE_LEN, layout.bikeCenter, halfW, STENCIL.bicycle)
        } else if (!hasStopBar && span >= STENCIL_BIKE_LEN + 60) {
          placeStencil(sStart + (span - STENCIL_BIKE_LEN) * 0.5, STENCIL_BIKE_LEN, layout.bikeCenter, halfW, STENCIL.bicycle)
        }
      }

      // (f) Condition-directed utility repair rectangles (kind 14, payload HALF-width <= 20 cells).
      // Only emit once per block (from canonical direction) so patches distribute cleanly across the full carriageway.
      if (canonical && Number.isFinite(block.pci)) {
        const pci = block.pci!
        const spacing = pci < 35 ? 190 : pci < 50 ? 310 : pci < 70 ? 460 : pci < 80 ? 720 : Infinity
        const span = sEndLong - sStart
        if (Number.isFinite(spacing) && span >= 160) {
          const count = Math.max(1, Math.floor(span / spacing))
          for (let p = 0; p < count; p++) {
            const h1 = hash01(`${cnn}:patch:${ci}:${p}:s`)
            const h2 = hash01(`${cnn}:patch:${ci}:${p}:w`)
            const h3 = hash01(`${cnn}:patch:${ci}:${p}:off`)
            const patchLen = Math.round(24 + h1 * (pci < 45 ? 42 : 28))
            const halfW = Math.min(REPAIR_MAX_HALF_WIDTH, Math.max(6, Math.round(6 + h2 * (pci < 45 ? 9 : 6))))
            const slotStart = sStart + 50 + ((span - 100) * (p + 0.25 + 0.5 * h1)) / count
            const s0 = slotStart - patchLen / 2, s1 = slotStart + patchLen / 2
            if (s0 < sStart + 25 || s1 > sEndLong - 45) continue

            // Keep strictly inside measured kerbs on both sides (or conservative ±40 if unkerbed).
            const maxR = (kerbs.right !== null ? kerbs.right : 50) - halfW - 5
            const maxL = (kerbs.left !== null ? kerbs.left : 50) - halfW - 5
            if (maxR < 5 || maxL < 5) continue
            const off = -maxL + h3 * (maxL + maxR)
            if (overlapsOccupied(s0 - 6, s1 + 6, off - halfW - 2, off + halfW + 2)) continue

            const a = samplePolyline(chain.pts, s0), b = samplePolyline(chain.pts, s1)
            if (!a || !b) continue
            const pa: Point = [a.x + a.rx * off, a.z + a.rz * off]
            const pb: Point = [b.x + b.rx * off, b.z + b.rz * off]
            if (!isClearOfCrosswalks(pa, pb, halfW, crosswalkSegs, 6)) continue
            if (addSeg(pa, pb, packStyle(ROAD_STYLE.repair, { payload: halfW }))) {
              occupied.push({ s0: s0 - 6, s1: s1 + 6, offMin: off - halfW - 2, offMax: off + halfW + 2 })
            }
          }
        }
      }

      // (g) Iron covers (kind 15): midblock round manholes (payload 0, diam 7) & kerbside storm drains (payload 1, 5 x 10).
      if (canonical && sEndLong - sStart >= 240) {
        const span = sEndLong - sStart
        const nManholes = Math.max(1, Math.floor(span / 520))
        for (let m = 0; m < nManholes; m++) {
          const hm = hash01(`${cnn}:manhole:${ci}:${m}`)
          const sMid = sStart + ((span) * (m + 0.45 + 0.15 * hm)) / nManholes
          const s0 = sMid - MANHOLE_DIAMETER / 2, s1 = sMid + MANHOLE_DIAMETER / 2
          const off = (hm < 0.5 ? 1 : -1) * 14 // realistic utility main offset in inner lane
          const maxSide = off > 0 ? (kerbs.right ?? 50) : (kerbs.left ?? 50)
          if (Math.abs(off) + MANHOLE_DIAMETER / 2 + 6 > maxSide) continue
          if (overlapsOccupied(s0 - 6, s1 + 6, off - 6, off + 6)) continue
          const a = samplePolyline(chain.pts, s0), b = samplePolyline(chain.pts, s1)
          if (!a || !b) continue
          const pa: Point = [a.x + a.rx * off, a.z + a.rz * off]
          const pb: Point = [b.x + b.rx * off, b.z + b.rz * off]
          if (!isClearOfCrosswalks(pa, pb, MANHOLE_DIAMETER / 2, crosswalkSegs, 6)) continue
          if (addSeg(pa, pb, packStyle(ROAD_STYLE.iron, { payload: COVER.manhole }))) {
            occupied.push({ s0: s0 - 6, s1: s1 + 6, offMin: off - 6, offMax: off + 6 })
          }
        }
      }

      // Kerbside storm drains (payload 1, 5 cells wide x 10 cells long) in gutter upstream of approaching crosswalks.
      if (kerbs.right !== null && kerbs.right < 120 && hasStopBar && chain.length > 120) {
        const drainS = chain.length - STOP_BAR_SETBACK - 20 // just upstream of stop bar near corner catch basin
        const s0 = drainS - DRAIN_LENGTH / 2, s1 = drainS + DRAIN_LENGTH / 2
        const drainOff = kerbs.right - 4 // spans [rightKerb - 6.5, rightKerb - 1.5], flush in gutter
        if (s0 > sStart + 10 && drainOff > 20 && !overlapsOccupied(s0, s1, drainOff - DRAIN_WIDTH / 2, drainOff + DRAIN_WIDTH / 2)) {
          const a = samplePolyline(chain.pts, s0), b = samplePolyline(chain.pts, s1)
          if (a && b) {
            const pa: Point = [a.x + a.rx * drainOff, a.z + a.rz * drainOff]
            const pb: Point = [b.x + b.rx * drainOff, b.z + b.rz * drainOff]
            if (isClearOfCrosswalks(pa, pb, DRAIN_WIDTH / 2, crosswalkSegs, 4)) {
              addSeg(pa, pb, packStyle(ROAD_STYLE.iron, { payload: COVER.drain }))
            }
          }
        }
      }
    }
  }

  for (const bars of new Set(stopGroups.values())) {
    for (const [a, b] of bars) addSeg(a, b, packStyle(ROAD_STYLE.stopBar))
  }

  // Connect only fitted, matching lanes on either side of this junction.
  for (const { node, street, edges } of boxes.values()) {
    const center = nodeCoords.get(node)!
    const cross = [...nodeStreets.get(node)!].find(n => n !== normalizeStreetName(street))! // a junction has two names or more
    const name = streetNames.get(cross) + ' & ' + street
    const crossingOutputs: BikeCrossingReport[] = []
    for (const incoming of edges) {
      if (incoming.endNode !== node) continue
      const dir = incoming.dir
      const outgoing = edges.find((e) => e.dir === dir && e.startNode === node)
      if (!outgoing) continue
      const inOff = bikeEnds.get(endKey(street, incoming.startNode, dir, 'in'))
      const outOff = bikeEnds.get(endKey(street, outgoing.endNode, dir, 'out'))
      if (inOff == null || outOff == null) continue

      // Follow both approaches to find the offset and tangent at each end.
      const pts = [...incoming.pts, ...outgoing.pts.slice(1)]
      const total = polylineLength(pts)
      const s0 = CROSSWALK_CLEAR, s1 = total - CROSSWALK_CLEAR
      if (s1 <= s0 + 15) continue

      const a = samplePolyline(pts, s0), b = samplePolyline(pts, s1)
      if (!a || !b) continue
      const fitted = fitBikeCrossing(a, b, inOff, outOff, crosswalkSegs)
      if (fitted) {
        const { start, end, shift } = fitted
        addSeg(start, end, packStyle(ROAD_STYLE.bikeCrossing))
        crossingOutputs.push({
          dir, offsetCells: inOff - shift, outOffsetCells: outOff - shift,
          a: start, b: end, lengthCells: Math.round(polylineLength([start, end])),
        })
      } else {
        warnings.push(`intersection ${name} dir ${dir}: no room for a clear bike crossing`)
      }
    }

    if (!crossingOutputs.length) continue
    // At most one cover at a junction, even when two bikeways cross.
    const mhCenter = [center[0] + 6, center[1] - 4]
    const mhA: Point = [mhCenter[0], mhCenter[1] - MANHOLE_DIAMETER / 2]
    const mhB: Point = [mhCenter[0], mhCenter[1] + MANHOLE_DIAMETER / 2]
    if (!coveredJunctions.has(node) && isClearOfCrosswalks(mhA, mhB, MANHOLE_DIAMETER / 2, crosswalkSegs, 4)) {
      coveredJunctions.add(node)
      addSeg(mhA, mhB, packStyle(ROAD_STYLE.iron, { payload: COVER.manhole }))
    }

    intersectionReports.push({
      name, node,
      center: center.map(Math.round) as Point,
      bikeCrossings: crossingOutputs,
    })
  }

  return {
    segs,
    handledRoadIds,
    trimmed,
    clip: (a, b, halfWidth) => clearStrip(a, b, halfWidth, crosswalkSegs),
    report: {
      verifiedCorridor: data.verifiedCorridor ?? null,
      blocks: blockReports,
      intersections: intersectionReports,
      warnings,
    },
  }
}

/**
 * Programmatic validator for corridor MARK segments: checks style contract bounds, crosswalk clearance, and
 * non-red route enforcement. Returns an array of error strings (empty when all checks pass).
 */
export function validateCorridorMarks(segs: readonly Mark[], graphs: readonly Pick<StreetGraph, 'crossings' | 'kerbs'>[] = [], crossings = paintedCrossings(graphs)) {
  const errors: string[] = []
  const crosswalkSegs = crossingIndex()
  for (const { a, b } of crossings) crosswalkSegs.add(a, b)
  for (let i = 0; i < segs.length; i++) {
    const [x0, z0, x1, z1, style] = segs[i]
    const kind = style & 15
    const payload = payloadOf(style)
    const len = Math.hypot(x1 - x0, z1 - z0)
    if (!Number.isFinite(len) || len < 0.5) errors.push(`seg[${i}] kind=${kind} has degenerate length ${len}`)
    if (kind === ROAD_STYLE.stencil && (payload < 1 || payload > 7)) {
      errors.push(`seg[${i}] stencil has invalid payload ${payload} (expected 1..7)`)
    }
    if (kind === ROAD_STYLE.laneWear && payload > 100) {
      errors.push(`seg[${i}] laneWear has invalid PCI payload ${payload} (expected 0..100)`)
    }
    if (kind === ROAD_STYLE.repair && (payload < 1 || payload > REPAIR_MAX_HALF_WIDTH)) {
      errors.push(`seg[${i}] repair has invalid half-width payload ${payload} (expected 1..${REPAIR_MAX_HALF_WIDTH})`)
    }
    if (kind === ROAD_STYLE.iron && payload !== COVER.manhole && payload !== COVER.drain) {
      errors.push(`seg[${i}] iron has invalid payload ${payload} (expected 0 or 1)`)
    }
    if (kind !== ROAD_STYLE.crossBars && kind !== ROAD_STYLE.crossLines) {
      const halfW = kind === ROAD_STYLE.transitRed ? RED_TRANSIT_WIDTH / 2
        : kind === ROAD_STYLE.bikeGreen || kind === ROAD_STYLE.bikeCrossing ? BIKE_LANE_WIDTH / 2
        : kind === ROAD_STYLE.stopBar ? STOP_BAR_WIDTH / 2
        : kind === ROAD_STYLE.stencil ? (payload === STENCIL.bicycle ? BIKE_STENCIL_WIDTH / 2 : STENCIL_WIDTH / 2)
        : kind === ROAD_STYLE.laneWear ? LANE_WIDTH / 2
        : kind === ROAD_STYLE.repair ? payload
        : kind === ROAD_STYLE.iron ? (payload === COVER.drain ? DRAIN_WIDTH / 2 : MANHOLE_DIAMETER / 2)
        : kind === ROAD_STYLE.yellowDouble ? 1.5
        : 0.5
      if (crosswalkSegs.overlaps([x0, z0], [x1, z1], halfW, 0)) errors.push(`seg[${i}] kind=${kind} (halfW=${halfW}) overlaps crosswalk`)
    }
  }
  return errors
}

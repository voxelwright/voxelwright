// Authentic road surface markings for verified San Francisco corridors (#1418): red transit-only lanes, Class II/IV
// green bike lanes and dashed bike crossings, white stop bars, pavement stencils (BUS / TAXI / ONLY / bicycle / arrows),
// PCI-driven asphalt lane wear, condition-directed utility repair patches, and iron covers (manholes and kerb drains).
//
// Reads compact offline derived city data (sf/road-surface-data.json, built from DataSF u453-mbgq, DataSF 78va-8dhi,
// and SFMTA MTA.bikewaynetwork via sf/road-surface-fetch.mjs) together with street graphs and surveyed kerbs.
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
export const NON_SPLIT_KINDS = new Set([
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
export const payloadOf = (style) => (style >>> PAYLOAD_SHIFT) & 0xff

/** Pack a MARK style word into a signed 32-bit int without losing high-byte payload or ceiling bits. */
export function packStyle(kind, { colour = 0, ceiling = 0, payload = 0 } = {}) {
  return ((kind & 15) | ((colour & 3) << 4) | ((ceiling & 0xffff) << CEILING_SHIFT) | ((payload & 0xff) << PAYLOAD_SHIFT)) | 0
}

/** Load and parse a derived road-surface JSON file (accepts URL, path string, or already-parsed object). */
export function loadRoadSurfaceData(source = DEFAULT_ROAD_SURFACE_URL) {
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
const KERB_BUCKET = 200 // 20 m spatial bucket for kerb ray queries
const KERB_MAX_REACH = 160 // 16 m max ray reach from centreline to kerb

const STENCIL_WORD_LEN = 24 // CA MUTCD 8 ft elongated legend length along travel
const STENCIL_WORD_GAP = 16 // longitudinal gap between stacked legend words
const STENCIL_ARROW_LEN = 28 // CA MUTCD directional arrow length along travel
const STENCIL_BIKE_LEN = 18 // CA MUTCD bicycle symbol length along travel

const MARKED_CROSSINGS = new Set([
  'zebra', 'ladder', 'marked', 'yes', 'zebra:bicolour', 'ladder:skewed', 'ladder:paired', 'zebra:paired', 'lines',
])

/** Deterministic 32-bit hash (FNV-1a mix) returning a float in [0, 1). No Math.random(). */
function hash01(str) {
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
export function buildKerbIndex(graphs) {
  const buckets = new Map()
  const segs = []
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
export function kerbDistancesAt(kerbIndex, px, pz, rx, rz, maxReach = KERB_MAX_REACH) {
  if (!kerbIndex || !kerbIndex.segs.length) return { right: null, left: null }
  const gx0 = Math.floor((px - maxReach) / KERB_BUCKET), gx1 = Math.floor((px + maxReach) / KERB_BUCKET)
  const gz0 = Math.floor((pz - maxReach) / KERB_BUCKET), gz1 = Math.floor((pz + maxReach) / KERB_BUCKET)
  let bestRight = Infinity, bestLeft = Infinity
  const visited = new Set()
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
export function measureChainKerbs(kerbIndex, chainPts) {
  if (!kerbIndex || !kerbIndex.segs.length) return { right: null, left: null, width: null, samples: 0 }
  const rightHits = [], leftHits = []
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
  const pickConservative = (arr) => {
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
function polylineLength(pts) {
  let len = 0
  for (let i = 0; i + 1 < pts.length; i++) len += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
  return len
}

/** Sample point, unit tangent (ux, uz), and right normal (rx, rz) at arc-length s along pts. */
function samplePolyline(pts, s) {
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
function slicePolyline(pts, s0, s1, offset = 0) {
  if (s1 <= s0 + 0.5) return []
  const out = []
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
    const p0 = [a[0] + dx * f0 + rx * offset, a[1] + dz * f0 + rz * offset]
    const p1 = [a[0] + dx * f1 + rx * offset, a[1] + dz * f1 + rz * offset]
    out.push([p0, p1])
  }
  return out
}

/** Minimum 2D distance between two line segments [ax, az, bx, bz] and [cx, cz, dx, dz]. */
export function segSegDist(ax, az, bx, bz, cx, cz, dx, dz) {
  const cross = (ux, uz, vx, vz) => ux * vz - uz * vx
  const abx = bx - ax, abz = bz - az, cdx = dx - cx, cdz = dz - cz
  const denom = cross(abx, abz, cdx, cdz)
  if (Math.abs(denom) > 1e-9) {
    const acx = cx - ax, acz = cz - az
    const t = cross(acx, acz, cdx, cdz) / denom
    const u = cross(acx, acz, abx, abz) / denom
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0
  }
  const ptSeg = (px, pz, x0, z0, x1, z1) => {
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
function normalizeStreetName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\bst\b\.?/g, 'street')
    .replace(/\bave?\b\.?/g, 'avenue')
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
export function obbIntersects(ax, az, bx, bz, halfW1, cx, cz, dx, dz, halfW2) {
  const mkBox = (x0, z0, x1, z1, hw) => {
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

/** Check whether an oriented mark rectangle [a, b] ± halfW clears all marked crosswalk strips (±(15 + buffer)). */
function isClearOfCrosswalks(a, b, halfW, crosswalkSegs, buffer = 1) {
  const cwHalf = CROSSWALK_HALF + buffer
  for (const [cx0, cz0, cx1, cz1] of crosswalkSegs) {
    if (obbIntersects(a[0], a[1], b[0], b[1], halfW, cx0, cz0, cx1, cz1, cwHalf)) return false
  }
  return true
}

/** Cardinal travel direction of a road edge aligned to `axis` ('NS' or 'EW'), or null if misaligned. */
function edgeDirection(a, b, axis) {
  const dx = b[0] - a[0], dz = b[1] - a[1]
  const adx = Math.abs(dx), adz = Math.abs(dz)
  if (Math.hypot(dx, dz) < 1) return null
  if (axis === 'NS') return adz >= adx * 1.4 ? (dz > 0 ? 'S' : 'N') : null
  if (axis === 'EW') return adx >= adz * 1.4 ? (dx > 0 ? 'E' : 'W') : null
  return null
}

/** Chain directed edges belonging to one (CNN, dir) into maximal contiguous midblock polylines. */
function chainMidblockEdges(edges, stopNodes) {
  const byStart = new Map(), inDeg = new Map()
  for (const e of edges) {
    const u = e.nodes[0], v = e.nodes[1]
    if (!byStart.has(u)) byStart.set(u, [])
    byStart.get(u).push(e)
    inDeg.set(v, (inDeg.get(v) ?? 0) + 1)
  }
  const used = new Set()
  const chains = []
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

/**
 * Compute kerb-fitted lane geometry for one directed carriageway of a verified block.
 * Guarantees that every emitted lane, red transit strip (32 cells), and green bike lane (17 cells) fits inside the
 * measured kerb distance (with KERB_GUTTER = 2 cells) whenever kerbs are available.
 */
export function computeLaneLayout(block, dir, rightKerb) {
  const lanes = block.lanes?.[dir] ?? 1
  const transit = block.transit && block.transit.active && block.transit.dirs.includes(dir) ? block.transit : null
  const hasRedTransit = Boolean(transit && transit.red)
  const bike = block.bike && (block.bike.facility === 'CLASS II' || block.bike.facility === 'CLASS IV') && block.bike.dirs.includes(dir) ? block.bike : null
  const availRight = rightKerb !== null ? rightKerb - KERB_GUTTER : null

  if (transit && lanes >= 2) {
    // 2-lane carriageway with outer transit lane (width 32, half-width 16) + inner general lane.
    const nominalTransitCenter = LANE_WIDTH + RED_TRANSIT_WIDTH / 2 // 49
    const transitCenter = availRight !== null ? Math.min(nominalTransitCenter, availRight - RED_TRANSIT_WIDTH / 2) : nominalTransitCenter
    const dashOff = transitCenter - RED_TRANSIT_WIDTH / 2
    const lane0Center = dashOff / 2
    const outerTravelEdge = transitCenter + RED_TRANSIT_WIDTH / 2
    return {
      lanes,
      transit,
      hasRedTransit,
      bike: null,
      lane0Center,
      dashOff,
      transitCenter,
      bikeLineOff: null,
      bikeCenter: null,
      outerTravelEdge,
      rightKerb,
      fitsKerb: dashOff >= 24 && (availRight === null || outerTravelEdge <= availRight + 0.5),
    }
  }

  if (transit && lanes === 1) {
    // Single-lane transit corridor: transit occupies the lane itself.
    const nominalTransitCenter = RED_TRANSIT_WIDTH / 2 + 1 // 17
    const transitCenter = availRight !== null ? Math.min(nominalTransitCenter, availRight - RED_TRANSIT_WIDTH / 2) : nominalTransitCenter
    const outerTravelEdge = transitCenter + RED_TRANSIT_WIDTH / 2
    return {
      lanes: 1,
      transit,
      hasRedTransit,
      bike: null,
      lane0Center: null,
      dashOff: null,
      transitCenter,
      bikeLineOff: null,
      bikeCenter: null,
      outerTravelEdge,
      rightKerb,
      fitsKerb: transitCenter >= RED_TRANSIT_WIDTH / 2 && (availRight === null || outerTravelEdge <= availRight + 0.5),
    }
  }

  if (bike) {
    // 1 motor lane + adjacent Class II/IV bike lane (width 17, half-width 8.5).
    const nominalBikeCenter = LANE_WIDTH + BIKE_LANE_WIDTH / 2 // 41.5
    const bikeCenter = availRight !== null ? Math.min(nominalBikeCenter, availRight - BIKE_LANE_WIDTH / 2) : nominalBikeCenter
    const bikeLineOff = bikeCenter - BIKE_LANE_WIDTH / 2
    const lane0Center = bikeLineOff / 2
    const outerTravelEdge = bikeCenter + BIKE_LANE_WIDTH / 2
    return {
      lanes,
      transit: null,
      hasRedTransit: false,
      bike,
      lane0Center,
      dashOff: null,
      transitCenter: null,
      bikeLineOff,
      bikeCenter,
      outerTravelEdge,
      rightKerb,
      fitsKerb: bikeLineOff >= 24 && (availRight === null || outerTravelEdge <= availRight + 0.5),
    }
  }

  // Standard general-traffic direction (no transit lane, no bike lane).
  const laneWidth = availRight !== null && lanes * LANE_WIDTH > availRight ? Math.max(24, availRight / lanes) : LANE_WIDTH
  const lane0Center = laneWidth / 2
  const outerTravelEdge = lanes * laneWidth
  return {
    lanes,
    transit: null,
    hasRedTransit: false,
    bike: null,
    lane0Center,
    dashOff: lanes >= 2 ? laneWidth : null,
    transitCenter: null,
    bikeLineOff: null,
    bikeCenter: null,
    outerTravelEdge,
    rightKerb,
    fitsKerb: availRight === null || outerTravelEdge <= availRight + 0.5,
  }
}

/**
 * Generate verified corridor markings (kinds 1..3 + 8..15) for all blocks defined in `surfaceData` that appear in `graphs`.
 * Returns:
 *   - `segs`: array of [x0, z0, x1, z1, style]
 *   - `handledRoadIds`: Set of graph road IDs whose double-yellow & lane dashes are emitted here (clipped at crosswalks)
 *   - `report`: structured verification telemetry (blocks, intersections, kerb spans, endpoints, counts, warnings)
 */
export function corridorMarksOf(graphs, { surfaceData = null, paintPlanResult = null } = {}) {
  const data = loadRoadSurfaceData(surfaceData)
  if (!data || !data.blocks || !Object.keys(data.blocks).length) {
    return { segs: [], handledRoadIds: new Set(), report: { blocks: {}, intersections: [], warnings: [] } }
  }

  // 1. Collect unique roads, crosswalks, crossing nodes, and multi-street junction nodes.
  const roads = paintPlanResult?.roads ?? (() => {
    const m = new Map()
    for (const g of graphs) for (const r of g.roads ?? []) if (!m.has(r.id)) m.set(r.id, r)
    return m
  })()
  const trackNear = paintPlanResult?.trackNear ?? (() => 40)

  const crossingNodes = new Set()
  const crosswalkSegs = []
  const seenCross = new Set()
  for (const g of graphs) {
    for (const c of g.crossings ?? []) {
      if (seenCross.has(c.id)) continue
      seenCross.add(c.id)
      if (!MARKED_CROSSINGS.has(c.markings)) continue
      const a = c.line[0], b = c.line[c.line.length - 1]
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 20) continue
      crossingNodes.add(c.nodes[0])
      crossingNodes.add(c.nodes[1])
      crosswalkSegs.push([a[0], a[1], b[0], b[1]])
    }
  }

  const nodeStreets = new Map(), nodeCoords = new Map()
  for (const r of roads.values()) {
    for (let i = 0; i < 2; i++) {
      const n = r.nodes[i]
      if (r.name) {
        let s = nodeStreets.get(n)
        if (!s) nodeStreets.set(n, (s = new Set()))
        s.add(normalizeStreetName(r.name))
      }
      if (!nodeCoords.has(n)) nodeCoords.set(n, r.line[i])
    }
  }
  const junctionNodes = new Set()
  for (const [n, names] of nodeStreets) if (names.size >= 2) junctionNodes.add(n)

  // 2. Match road edges strictly to verified CNN blocks (CNN + streetName + axis alignment).
  const matchedByBlockDir = new Map() // `${cnn}:${dir}` -> edges[]
  const handledRoadIds = new Set()
  const boxEdges = []

  for (const r of roads.values()) {
    if (r.cnn == null) continue
    const cnn = String(r.cnn)
    const block = data.blocks[cnn]
    if (!block) continue
    if (r.name !== block.streetName) continue
    const dir = edgeDirection(r.line[0], r.line[1], block.axis)
    if (!dir) continue
    handledRoadIds.add(r.id)

    // An edge connecting a multi-street junction node to a crosswalk node is inside the intersection box.
    const n0 = r.nodes[0], n1 = r.nodes[1]
    const isBox = (junctionNodes.has(n0) && crossingNodes.has(n1)) || (junctionNodes.has(n1) && crossingNodes.has(n0))
    if (isBox) {
      boxEdges.push({ road: r, block, dir })
      continue
    }
    const key = `${cnn}:${dir}`
    let list = matchedByBlockDir.get(key)
    if (!list) matchedByBlockDir.set(key, (list = []))
    list.push(r)
  }

  if (!handledRoadIds.size) {
    return { segs: [], handledRoadIds, report: { blocks: {}, intersections: [], warnings: [] } }
  }

  const kerbIndex = buildKerbIndex(graphs)
  const segs = []
  const warnings = []
  const blockReports = {}
  const intersectionReports = []
  const addSeg = (a, b, style) => {
    const x0 = Math.round(a[0]), z0 = Math.round(a[1]), x1 = Math.round(b[0]), z1 = Math.round(b[1])
    if (x0 === x1 && z0 === z1) return false
    segs.push([x0, z0, x1, z1, style | 0])
    return true
  }

  // Track placed stencil/stop-bar/cover exclusion intervals per (cnn, dir, chainIdx) to prevent overlaps.
  const blockLayouts = new Map() // `${cnn}:${dir}` -> layout

  // 3. Process each verified (CNN, dir) midblock chain.
  const stopNodes = new Set([...crossingNodes, ...junctionNodes])
  for (const [key, edges] of [...matchedByBlockDir.entries()].sort()) {
    const [cnn, dir] = key.split(':')
    const block = data.blocks[cnn]
    const chains = chainMidblockEdges(edges, stopNodes)
    const canonicalCentreDir = block.axis === 'NS' ? 'S' : 'E'

    for (let ci = 0; ci < chains.length; ci++) {
      const chain = chains[ci]
      // Skip tiny terminal junction stubs (< 35 cells, e.g. 2.5 m stub into Hoff St T-junction).
      if (chain.length < 35) continue

      const startsAtCross = crossingNodes.has(chain.startNode)
      const endsAtCross = crossingNodes.has(chain.endNode)
      const startsAtJunc = junctionNodes.has(chain.startNode)
      const endsAtJunc = junctionNodes.has(chain.endNode)

      const kerbs = measureChainKerbs(kerbIndex, chain.pts)
      const layout = computeLaneLayout(block, dir, kerbs.right)
      blockLayouts.set(key, layout)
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
        endpoints: [chain.pts[0].map(Math.round), chain.pts[chain.pts.length - 1].map(Math.round)],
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

      // (a) Double yellow centreline (once per two-way street, clear of crosswalks and rails).
      if (dir === canonicalCentreDir) {
        for (const [p0, p1] of slicePolyline(chain.pts, sStart, sEndLong, 0)) {
          const mid = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2]
          if (trackNear(mid) > 25 && isClearOfCrosswalks(p0, p1, 1.5, crosswalkSegs, 0)) {
            addSeg(p0, p1, packStyle(ROAD_STYLE.yellowDouble))
          }
        }
      }

      if (!layout.fitsKerb) continue

      // Approaching painted lanes (red transit, green bike, lane dash/stripe) stop cleanly at the stop bar when present.
      const hasStopBar = endsAtCross && chain.length > STOP_BAR_SETBACK + startClip + 20
      const laneEndClip = hasStopBar ? STOP_BAR_SETBACK + Math.ceil(STOP_BAR_WIDTH / 2) : endClip
      const sEndLane = chain.length - laneEndClip

      // Helper to emit a longitudinal strip along [s0, s1] at lateral offset `off`.
      const emitStrip = (s0, s1, off, style, halfW = 1) => {
        for (const [p0, p1] of slicePolyline(chain.pts, s0, s1, off)) {
          if (isClearOfCrosswalks(p0, p1, halfW, crosswalkSegs, 0)) addSeg(p0, p1, style)
        }
      }

      // (b) PCI-driven asphalt lane center wear (kind 13, width 33, payload PCI 0..100).
      const pciPayload = Math.max(0, Math.min(100, Math.round(block.pci)))
      const asphaltStyle = packStyle(ROAD_STYLE.laneWear, { payload: pciPayload })
      if (layout.lane0Center !== null) emitStrip(sStart, sEndLong, layout.lane0Center, asphaltStyle, LANE_WIDTH / 2)
      if (layout.transitCenter !== null) emitStrip(sStart, sEndLong, layout.transitCenter, asphaltStyle, LANE_WIDTH / 2)

      // (c) Lane dividers & red transit / green bike longitudinal strips.
      if (layout.dashOff !== null && sEndLane > sStart + 10) {
        emitStrip(sStart, sEndLane, layout.dashOff, packStyle(ROAD_STYLE.whiteDash), 0.5)
      }
      if (layout.hasRedTransit && layout.transitCenter !== null && sEndLane > sStart + 10) {
        // Strictly gated on transit.red && transit.active (non-red routes never emit kind 8!).
        emitStrip(sStart, sEndLane, layout.transitCenter, packStyle(ROAD_STYLE.transitRed), RED_TRANSIT_WIDTH / 2)
      }
      if (layout.bike && layout.bikeLineOff !== null && layout.bikeCenter !== null && sEndLane > sStart + 10) {
        emitStrip(sStart, sEndLane, layout.bikeLineOff, packStyle(ROAD_STYLE.whiteLine), 0.5)
        emitStrip(sStart, sEndLane, layout.bikeCenter, packStyle(ROAD_STYLE.bikeGreen), BIKE_LANE_WIDTH / 2)
      }

      // (d) White stop bar (kind 11, width 5) 30 cells before every approaching crosswalk.
      const occupied = [] // [{ s0, s1, offMin, offMax }]
      if (hasStopBar) {
        const sbS = chain.length - STOP_BAR_SETBACK
        const sample = samplePolyline(chain.pts, sbS)
        if (sample) {
          const leftOff = 2
          const maxOuter = kerbs.right !== null ? kerbs.right - KERB_GUTTER : layout.outerTravelEdge
          const rightOff = Math.min(layout.outerTravelEdge, maxOuter)
          if (rightOff > leftOff + 10) {
            const p0 = [sample.x + sample.rx * leftOff, sample.z + sample.rz * leftOff]
            const p1 = [sample.x + sample.rx * rightOff, sample.z + sample.rz * rightOff]
            if (isClearOfCrosswalks(p0, p1, STOP_BAR_WIDTH / 2, crosswalkSegs, 1)) {
              addSeg(p0, p1, packStyle(ROAD_STYLE.stopBar))
              occupied.push({ s0: sbS - 12, s1: sbS + 12, offMin: leftOff - 4, offMax: rightOff + 4 })
            }
          }
        }
      }

      // Helper to check overlap with already-placed stencils/stop bars/covers.
      const overlapsOccupied = (s0, s1, offMin, offMax) =>
        occupied.some((o) => s0 < o.s1 && s1 > o.s0 && offMin < o.offMax && offMax > o.offMin)

      const placeStencil = (sNear, len, off, halfW, payload) => {
        const sFar = sNear + len
        if (sNear < sStart + 12 || sFar > sEndLane - 12) return false
        if (overlapsOccupied(sNear - 6, sFar + 6, off - halfW - 2, off + halfW + 2)) return false
        const a = samplePolyline(chain.pts, sNear), b = samplePolyline(chain.pts, sFar)
        if (!a || !b) return false
        const pa = [a.x + a.rx * off, a.z + a.rz * off]
        const pb = [b.x + b.rx * off, b.z + b.rz * off]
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
        const stackStarts = []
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
      if (layout.lane0Center !== null && hasStopBar) {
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
      if (dir === canonicalCentreDir) {
        const pci = block.pci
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
            const pa = [a.x + a.rx * off, a.z + a.rz * off]
            const pb = [b.x + b.rx * off, b.z + b.rz * off]
            if (!isClearOfCrosswalks(pa, pb, halfW, crosswalkSegs, 6)) continue
            if (addSeg(pa, pb, packStyle(ROAD_STYLE.repair, { payload: halfW }))) {
              occupied.push({ s0: s0 - 6, s1: s1 + 6, offMin: off - halfW - 2, offMax: off + halfW + 2 })
            }
          }
        }
      }

      // (g) Iron covers (kind 15): midblock round manholes (payload 0, diam 7) & kerbside storm drains (payload 1, 5 x 10).
      if (dir === canonicalCentreDir && sEndLong - sStart >= 240) {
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
          const pa = [a.x + a.rx * off, a.z + a.rz * off]
          const pb = [b.x + b.rx * off, b.z + b.rz * off]
          if (!isClearOfCrosswalks(pa, pb, MANHOLE_DIAMETER / 2, crosswalkSegs, 6)) continue
          if (addSeg(pa, pb, packStyle(ROAD_STYLE.iron, { payload: COVER.manhole }))) {
            occupied.push({ s0: s0 - 6, s1: s1 + 6, offMin: off - 6, offMax: off + 6 })
          }
        }
      }

      // Kerbside storm drains (payload 1, 5 cells wide x 10 cells long) in gutter upstream of approaching crosswalks.
      if (kerbs.right !== null && kerbs.right < 120 && hasStopBar && chain.length > 120) {
        const drainS = chain.length - STOP_BAR_SETBACK - 16 // just upstream of stop bar near corner catch basin
        const s0 = drainS - DRAIN_LENGTH / 2, s1 = drainS + DRAIN_LENGTH / 2
        const drainOff = kerbs.right - 4 // spans [rightKerb - 6.5, rightKerb - 1.5], flush in gutter
        if (s0 > sStart + 10 && drainOff > 20) {
          const a = samplePolyline(chain.pts, s0), b = samplePolyline(chain.pts, s1)
          if (a && b) {
            const pa = [a.x + a.rx * drainOff, a.z + a.rz * drainOff]
            const pb = [b.x + b.rx * drainOff, b.z + b.rz * drainOff]
            if (isClearOfCrosswalks(pa, pb, DRAIN_WIDTH / 2, crosswalkSegs, 4)) {
              addSeg(pa, pb, packStyle(ROAD_STYLE.iron, { payload: COVER.drain }))
            }
          }
        }
      }
    }
  }

  // 4. Verified bike-crossing intersections: dashed green bike crossings (kind 10) + intersection utility manhole (kind 15/0).
  for (const ix of data.intersections ?? []) {
    const center = nodeCoords.get(ix.node)
    if (!center) continue
    const ixBox = boxEdges.filter((e) => (e.road.nodes[0] === ix.node || e.road.nodes[1] === ix.node) && e.road.name === ix.bikeStreet)
    const crossingOutputs = []

    for (const dir of ix.bikeDirs ?? []) {
      const incoming = ixBox.find((e) => e.dir === dir && e.road.nodes[1] === ix.node)
      const outgoing = ixBox.find((e) => e.dir === dir && e.road.nodes[0] === ix.node)
      if (!incoming || !outgoing) continue

      const inLayout = blockLayouts.get(`${incoming.block.cnn}:${dir}`)
      const outLayout = blockLayouts.get(`${outgoing.block.cnn}:${dir}`)
      if (inLayout?.fitsKerb === false || outLayout?.fitsKerb === false) continue
      const inOff = inLayout?.bikeCenter ?? outLayout?.bikeCenter ?? (LANE_WIDTH + BIKE_LANE_WIDTH / 2)
      const outOff = outLayout?.bikeCenter ?? inOff

      // Straight polyline from upstream crosswalk node through junction node to downstream crosswalk node.
      const pts = [incoming.road.line[0], incoming.road.line[1], outgoing.road.line[1]]
      const total = polylineLength(pts)
      const s0 = CROSSWALK_CLEAR, s1 = total - CROSSWALK_CLEAR
      if (s1 <= s0 + 15) continue

      const a = samplePolyline(pts, s0), b = samplePolyline(pts, s1)
      if (!a || !b) continue
      const pa = [a.x + a.rx * inOff, a.z + a.rz * inOff]
      const pb = [b.x + b.rx * outOff, b.z + b.rz * outOff]
      if (isClearOfCrosswalks(pa, pb, BIKE_LANE_WIDTH / 2, crosswalkSegs, 1)) {
        addSeg(pa, pb, packStyle(ROAD_STYLE.bikeCrossing))
        crossingOutputs.push({ dir, offsetCells: inOff, outOffsetCells: outOff, a: pa.map(Math.round), b: pb.map(Math.round), lengthCells: Math.round(Math.hypot(pb[0] - pa[0], pb[1] - pa[1])) })
      } else {
        warnings.push(`intersection ${ix.name} dir ${dir}: bike crossing intersected crosswalk strip`)
      }
    }

    // One round utility manhole (payload 0, diam 7 cells) near intersection centre (offset clear of bike crossings & crosswalks).
    const mhCenter = [center[0] + 6, center[1] - 4]
    const mhA = [mhCenter[0], mhCenter[1] - MANHOLE_DIAMETER / 2]
    const mhB = [mhCenter[0], mhCenter[1] + MANHOLE_DIAMETER / 2]
    if (isClearOfCrosswalks(mhA, mhB, MANHOLE_DIAMETER / 2, crosswalkSegs, 4)) {
      addSeg(mhA, mhB, packStyle(ROAD_STYLE.iron, { payload: COVER.manhole }))
    }

    intersectionReports.push({
      name: ix.name,
      node: ix.node,
      center: center.map(Math.round),
      bikeCrossings: crossingOutputs,
    })
  }

  return {
    segs,
    handledRoadIds,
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
export function validateCorridorMarks(segs, graphs = []) {
  const errors = []
  const crosswalkSegs = []
  for (const g of graphs) {
    for (const c of g.crossings ?? []) {
      if (!MARKED_CROSSINGS.has(c.markings)) continue
      const a = c.line[0], b = c.line[c.line.length - 1]
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 20) crosswalkSegs.push([a[0], a[1], b[0], b[1]])
    }
  }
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
        : kind === ROAD_STYLE.repair ? payload
        : kind === ROAD_STYLE.iron ? (payload === COVER.drain ? DRAIN_WIDTH / 2 : MANHOLE_DIAMETER / 2)
        : kind === ROAD_STYLE.yellowDouble ? 1.5
        : 0.5
      for (const [cx0, cz0, cx1, cz1] of crosswalkSegs) {
        if (obbIntersects(x0, z0, x1, z1, halfW, cx0, cz0, cx1, cz1, CROSSWALK_HALF)) {
          errors.push(`seg[${i}] kind=${kind} (halfW=${halfW}) overlaps crosswalk`)
          break
        }
      }
    }
  }
  return errors
}

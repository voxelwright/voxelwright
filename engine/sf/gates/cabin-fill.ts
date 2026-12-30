// m11 the cabin behind the glass (#1214): what a person on the pavement sees through a hero's windows. Since #1188 a
// mesh car drew no voxel cabin, so every hero without a cockpit sub-mesh drove an empty shell with its driver
// floating in it, plain through the see-through glass in daylight and at night.
//
// The gate reads the baked exterior and its `cockpit` sub-meshes, lays them in a grid of fine cells (2.5 cm) as skin,
// glass and cockpit, and looks from twelve points round the car, 7 m out and 1.6 m up (a person on the pavement),
// through every pane it sees: past the pane, the first thing a sight line meets is the cabin (filled), the skin below
// the side glass's foot (hollow: the inside of a door, the floor pan), or, not counted, anything above that foot, more
// glass (through) or the shell's own dark cabin trim round the panes (layer 5: socket returns, pillar seals, baffles;
// sf/hero-cabin.mjs), which stands where the frame does. It fails when under `FILL_FLOOR` of the counted glass area shows the cabin, or under `FILL_WORST` in
// any one view showing `MIN_AREA` of glass, or when under `SEAT_FLOOR` of the sight lines aimed at any one seated person (the
// record's seats and eye) meet a seat there: a cabin of door cards, floor and dash but no seats passes the rest. A car with no cockpit sub-mesh reads the shell alone, so an empty cabin fails.
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { decodeHms, readBake } from './hms-read.ts'
import type { BakedCarRecord, Bytes, Floats, HmsMesh, Vec3 } from '../shapes.ts'
import type { Gate } from './run.ts'

export const FILL_FLOOR = 0.8
export const FILL_WORST = 0.6
/** The least glass a view must show past the panes (m², counted lines' area) for its share to be judged. */
export const MIN_AREA = 0.1
/** Metres between sight lines on a pane: each glass triangle is cut into pieces about this size, one line each,
 * weighted by its piece's area, so how finely the glass is triangulated does not change the measure. */
export const SAMPLE = 0.1
/**
 * Of the sight lines through the glass aimed behind each seated person's shoulders and head (from the record's seat
 * to its eye, the top fifth, 18 cm behind that line), the share that meet the cabin from `SEAT_BEFORE` before that
 * point to `SEAT_PAST` past it: a seat back and headrest stand there, the part of a seat a passer-by sees. A
 * cabin of door cards, floor and dash with no seats meets none of them, and passes every other row.
 */
export const SEAT_FLOOR = 0.5
const SEAT_BEFORE = 0.35, SEAT_PAST = 0.1, MIN_SEAT_LINES = 20
const SKIN = 1, GLASS_CELL = 2, COCKPIT = 3, TRIM = 4
const GLASS_LAYER = 1, CABIN_LAYER = 5

/** Fine cells a sample apart on a triangle: under half a cell, so a surface marks every cell it crosses. */
const STEP = 0.4

/** A box of fine cells, a label each: along x first, then across, then up. `lo` is its lowest corner. */
export interface CellGrid { W: number; H: number; D: number; lo: number[]; cells: Bytes }
/** The triangles of a mesh, in fine cells. */
export type Triangles = Pick<HmsMesh, 'positions' | 'indices' | 'triangles'>

/**
 * Mark every cell of `grid` ({ W, H, D, lo, cells }) the triangles of `mesh` ({ positions, indices, triangles }, in
 * fine cells) cross with `labelOf(t)` (over whatever was there; 0 skips the triangle).
 */
export function rasterize(grid: CellGrid, mesh: Triangles, labelOf: (t: number) => number): void {
  const { W, H, D, lo } = grid, P = mesh.positions
  const hi = [lo[0] + W, lo[1] + H, lo[2] + D]
  for (let t = 0; t < mesh.triangles; t++) {
    const label = labelOf(t)
    if (!label) continue
    const i = mesh.indices[t * 3] * 3, j = mesh.indices[t * 3 + 1] * 3, k = mesh.indices[t * 3 + 2] * 3
    let poly: Vec3[] = [[P[i], P[i + 1], P[i + 2]], [P[j], P[j + 1], P[j + 2]], [P[k], P[k + 1], P[k + 2]]]
    // Only the part inside the grid is sampled: a triangle wholly outside costs nothing, and one reaching far past the
    // grid (a cockpit a transform scaled or moved) is clipped to it first, so its samples are bounded by the grid.
    // Null: wholly outside.
    let inside: boolean | null = true
    for (let c = 0; c < 3; c++) {
      const a = Math.min(poly[0][c], poly[1][c], poly[2][c]), b = Math.max(poly[0][c], poly[1][c], poly[2][c])
      if (b < lo[c] || a >= hi[c]) { inside = null; break }
      if (a < lo[c] || b > hi[c]) inside = false
    }
    if (inside === null) continue
    if (!inside) for (let c = 0; c < 3 && poly.length >= 3; c++) poly = clipSlab(clipSlab(poly, c, lo[c], 1), c, hi[c], -1)
    for (let f = 1; f + 1 < poly.length; f++) sampleTriangle(grid, poly[0], poly[f], poly[f + 1], label)
  }
}

/** The part of polygon `poly` on the side of the plane `x[c] = at` that `sign` points to (Sutherland–Hodgman). */
function clipSlab(poly: Vec3[], c: number, at: number, sign: number) {
  const out: Vec3[] = []
  for (let n = 0; n < poly.length; n++) {
    const a = poly[n], b = poly[(n + 1) % poly.length]
    const da = (a[c] - at) * sign, db = (b[c] - at) * sign
    if (da >= 0) out.push(a)
    if ((da >= 0) !== (db >= 0)) { const u = da / (da - db); out.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]) }
  }
  return out
}

/** Mark every cell triangle `a b c` (fine cells) crosses, sampled every `STEP` of a cell along its longest edge. */
function sampleTriangle(grid: CellGrid, a: Vec3, b: Vec3, c: Vec3, label: number) {
  const { W, H, D, lo } = grid
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
  const m = Math.max(1, Math.ceil(Math.max(Math.hypot(...e1), Math.hypot(...e2), Math.hypot(e1[0] - e2[0], e1[1] - e2[1], e1[2] - e2[2])) / STEP))
  for (let p = 0; p <= m; p++) for (let q = 0; p + q <= m; q++) {
    const u = p / m, v = q / m
    const x = Math.floor(a[0] + e1[0] * u + e2[0] * v - lo[0]), y = Math.floor(a[1] + e1[1] * u + e2[1] * v - lo[1]), z = Math.floor(a[2] + e1[2] * u + e2[2] * v - lo[2])
    if (x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= D) continue
    grid.cells[x + W * (z + D * y)] = label
  }
}

/** Area-weighted percentile `q` (0..1) of values, of which there is at least one. */
function percentile(values: number[], weights: number[], q: number) {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b])
  const total = weights.reduce((s, w) => s + w, 0)
  let run = 0
  for (const i of order) { run += weights[i]; if (run >= q * total) return values[i] }
  return values[order.at(-1)!]
}

/** What a sight line meets past the glass. */
export type SightResult = 'filled' | 'trim' | 'hollow' | 'through'
/** Where a hollow sight line ended: the view's angle, and the place in fine cells. */
export interface HollowEnd { view: number; at: number[] }
export interface CabinFillOptions {
  /** The driver's eye and where each person sits: the record's, in cells of 10 cm. Without them no seat is judged. */
  eye?: number[] | null
  seats?: number[][] | null
  /** Fine cells a metre. */
  perMetre?: number
  /** Takes where each hollow sight line ended. */
  hollowAt?: HollowEnd[] | null
}
/** One of the twelve views: how many sight lines met each thing, and the glass they stand for in m². `share` is null where none counts. */
export interface FillView extends Record<SightResult, number> { /** Degrees. */ angle: number; area: number; filledArea: number; share: number | null }
/** Of the sight lines aimed at a seat, how many met it. `share` is null with too few to judge. */
export interface SeatFill { seat: number[]; seen: number; missing: number; share: number | null }
export interface CabinFill {
  /** Shares are 0 to 1. `seats` is the worst seat's and `worst` the worst view's, null when none could be judged. */
  share: number
  seats: number | null
  worst: number | null
  seatLines: number
  seatsEach: SeatFill[]
  /** The side glass's foot, in fine cells. */
  belt: number
  lines: number
  /** m² of glass. */
  area: number
  views: FillView[]
}
/** A view or a seat that has a share. */
type Judged<T extends { share: number | null }> = T & { share: number }

/**
 * How full the cabin reads through the glass: `exterior` a decoded HMS1 exterior, `cockpits` decoded cockpit
 * sub-meshes in the same fine cells, `eye` and `seats` the record's (body cells, 10 cm), `perMetre` fine cells a
 * metre. Returns `{ share, worst, seats, seatLines, views, belt, lines }`: the share of counted sight lines that meet
 * the cabin overall and in the worst view, the share of those aimed at the seated that meet a seat (null with too
 * few of them, or no seats given), and each view's counts.
 * Null without side glass. `hollowAt`, an array, collects where each hollow sight line ended ({ view, at }), to see what shows.
 */
export function cabinFill(exterior: Triangles & Pick<HmsMesh, 'triLayer'>, cockpits: readonly Triangles[], { eye: eyeAt = null, seats = null, perMetre = 40, hollowAt = null }: CabinFillOptions = {}): CabinFill | null {
  const P = exterior.positions
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let v = 0; v < P.length / 3; v++) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], P[v * 3 + a]); max[a] = Math.max(max[a], P[v * 3 + a]) }
  const lo = min.map((x) => Math.floor(x) - 2)
  const [W, H, D] = max.map((x, a) => Math.ceil(x) + 3 - lo[a])
  const grid = { W, H, D, lo, cells: new Uint8Array(W * H * D) }
  // Glass, then the cockpit, then the skin over both: a sight line that clips a pane's frame is not counted, and
  // a cockpit pressed into the skin reads as the skin.
  rasterize(grid, exterior, (t) => (exterior.triLayer[t] === GLASS_LAYER ? GLASS_CELL : 0))
  for (const mesh of cockpits) rasterize(grid, mesh, () => COCKPIT)
  rasterize(grid, exterior, (t) => (exterior.triLayer[t] === GLASS_LAYER ? 0 : exterior.triLayer[t] === CABIN_LAYER ? TRIM : SKIN))

  // The panes: each glass triangle's middle, area and outward normal; the belt is the side glass's foot.
  const panes: { p: number[]; n: number[]; w: number }[] = [], sideY: number[] = [], sideA: number[] = []
  for (let t = 0; t < exterior.triangles; t++) {
    if (exterior.triLayer[t] !== GLASS_LAYER) continue
    const i = exterior.indices[t * 3], j = exterior.indices[t * 3 + 1], k = exterior.indices[t * 3 + 2]
    const p = [0, 1, 2].map((a) => (P[i * 3 + a] + P[j * 3 + a] + P[k * 3 + a]) / 3)
    const e1 = [0, 1, 2].map((a) => P[j * 3 + a] - P[i * 3 + a]), e2 = [0, 1, 2].map((a) => P[k * 3 + a] - P[i * 3 + a])
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
    const area = Math.hypot(...n) / 2
    if (!(area > 1e-6)) continue
    const nn = n.map((x) => x / (2 * area))
    // Cut into k x k pieces about `SAMPLE` across, a sight line at each piece's middle carrying its area.
    const cuts = Math.max(1, Math.ceil(Math.max(Math.hypot(...e1), Math.hypot(...e2), Math.hypot(e1[0] - e2[0], e1[1] - e2[1], e1[2] - e2[2])) / (SAMPLE * perMetre)))
    const w = area / (cuts * cuts)
    for (let a = 0; a < cuts; a++) for (let b = 0; a + b < cuts; b++) {
      for (const [u, v] of a + b < cuts - 1 ? [[a + 1 / 3, b + 1 / 3], [a + 2 / 3, b + 2 / 3]] : [[a + 1 / 3, b + 1 / 3]]) {
        panes.push({ p: [0, 1, 2].map((c) => P[i * 3 + c] + (e1[c] * u + e2[c] * v) / cuts), n: nn, w })
      }
    }
    if (Math.abs(nn[2]) > 0.6) { sideY.push(p[1]); sideA.push(area) }
  }
  if (!panes.length || sideY.length < 4) return null
  const belt = percentile(sideY, sideA, 0.05)

  const centre = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2]
  const at = (x: number, y: number, z: number) => {
    const cx = Math.floor(x - lo[0]), cy = Math.floor(y - lo[1]), cz = Math.floor(z - lo[2])
    return cx < 0 || cy < 0 || cz < 0 || cx >= W || cy >= H || cz >= D ? -1 : grid.cells[cx + W * (cz + D * cy)]
  }
  /**
   * March from `from` to `to` and on 4 m past: null when something other than glass stands before the first pane,
   * else what is met past the glass ('filled', 'trim', 'hollow' or 'through'), where, and how far along.
   */
  const look = (from: number[], to: number[]): { result: SightResult; at: number[]; s: number; len: number } | null => {
    const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]], len = Math.hypot(...d), dir = d.map((x) => x / len)
    let stage = 0, last: number[] | null = null
    // From the camera, so all of the car before the pane can stand in the way (a long bonnet runs over 3 m).
    for (let s = 0; s < len + 4 * perMetre; s += 0.35) {
      const x = from[0] + dir[0] * s, y = from[1] + dir[1] * s, z = from[2] + dir[2] * s
      const c = at(x, y, z)
      last = [x, y, z]
      if (c < 0) { if (stage) break; continue }
      if (stage === 0) {
        if (c === 0) continue
        if (c !== GLASS_CELL) return null // something stands before the pane: not a sight line through it
        stage = 1
      } else if (stage === 1) {
        if (c === GLASS_CELL) continue
        if (c === 0) { stage = 2; continue }
        return { result: c === COCKPIT ? 'filled' : c === TRIM ? 'trim' : y < belt ? 'hollow' : 'through', at: last, s, len }
      } else if (c) {
        return { result: c === COCKPIT ? 'filled' : c === TRIM ? 'trim' : c === GLASS_CELL ? 'through' : y < belt ? 'hollow' : 'through', at: last, s, len }
      }
    }
    // It is past the first stage, so it has taken a step.
    return stage ? { result: 'through', at: last!, s: Infinity, len } : null
  }
  const cameras = Array.from({ length: 12 }, (_, v) => {
    const a = (2 * Math.PI * v) / 12
    return [centre[0] + Math.cos(a) * 7 * perMetre, centre[1] + 1.6 * perMetre, centre[2] + Math.sin(a) * 7 * perMetre]
  })
  const views: FillView[] = []
  for (let v = 0; v < 12; v++) {
    const eye = cameras[v]
    let filled = 0, hollow = 0, through = 0, trim = 0, filledArea = 0, hollowArea = 0
    for (const { p, n, w } of panes) {
      const d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]], len = Math.hypot(...d)
      // A pane seen from this side: its face toward the eye (both faces count for a double-sided pane).
      if (Math.abs((d[0] * n[0] + d[1] * n[1] + d[2] * n[2]) / len) < 0.15) continue
      const hit = look(eye, p)
      if (!hit) continue
      if (hit.result === 'filled') { filled++; filledArea += w }
      else if (hit.result === 'hollow') { hollow++; hollowArea += w; hollowAt?.push({ view: v * 30, at: hit.at }) }
      else if (hit.result === 'through') through++
      else trim++
    }
    const counted = filledArea + hollowArea, m2 = perMetre * perMetre
    views.push({ angle: v * 30, filled, hollow, through, trim, area: +(counted / m2).toFixed(3), filledArea: filledArea / m2, share: counted ? +(filledArea / counted).toFixed(3) : null })
  }

  // The seats: behind each person in the record, the top fifth of the way from the hip up to the eye, 18 cm behind
  // that line and 8 cm to either side, looked at from every camera through the glass.
  const seatsEach: SeatFill[] = []
  const cell = perMetre / 10
  const driver = eyeAt && seats?.length ? driverOf(seats, eyeAt) : null
  // A driver was found, so there are seats and an eye.
  for (const seat of driver ? seats! : []) {
    // Each seated person's eye stands where the driver's does from the driver's seat.
    const hip = seat.map((x) => x * cell)
    const head = [seat[0] + eyeAt![0] - driver![0], seat[1] + eyeAt![1] - driver![1], seat[2]].map((x) => x * cell)
    let seen = 0, missing = 0
    for (const f of [0.8, 0.9, 1]) for (const side of [-1, 0, 1]) {
      const target = [hip[0] + (head[0] - hip[0]) * f - 0.18 * perMetre, hip[1] + (head[1] - hip[1]) * f, hip[2] + side * 0.08 * perMetre]
      for (const eye of cameras) {
        const hit = look(eye, target)
        if (!hit) continue
        if (hit.result === 'filled' && hit.s < hit.len - SEAT_BEFORE * perMetre) continue // something of the cabin stands before it
        if (hit.result === 'filled' && hit.s <= hit.len + SEAT_PAST * perMetre) seen++
        else if (hit.result !== 'trim') missing++
      }
    }
    seatsEach.push({ seat, seen, missing, share: seen + missing >= MIN_SEAT_LINES ? +(seen / (seen + missing)).toFixed(3) : null })
  }
  // Overall and worst view by glass area; the seats by the worst seat with lines enough to judge (a seat no line
  // reaches is not judged, but one at least must be).
  const filledArea = views.reduce((s, v) => s + v.filledArea, 0), countedArea = views.reduce((s, v) => s + v.area, 0)
  // A view with that much glass has a share.
  const judged = views.filter((v): v is Judged<FillView> => v.area >= MIN_AREA)
  const judgedSeats = seatsEach.filter((s): s is Judged<SeatFill> => s.share !== null)
  const seatLines = seatsEach.reduce((n, s) => n + s.seen + s.missing, 0)
  return {
    share: countedArea ? +(filledArea / countedArea).toFixed(3) : 0,
    seats: judgedSeats.length ? Math.min(...judgedSeats.map((s) => s.share)) : null, seatLines, seatsEach,
    worst: judged.length ? Math.min(...judged.map((v) => v.share)) : null,
    belt: +belt.toFixed(2), lines: views.reduce((n, v) => n + v.filled + v.hollow, 0), area: +countedArea.toFixed(3), views,
  }
}

/** The seat nearest the eye along and across the car: the driver's (a rear seat can sit nearer it across). */
const driverOf = (seats: number[][], eye: number[]) => seats.reduce((a, b) => (Math.hypot(b[0] - eye[0], b[2] - eye[2]) < Math.hypot(a[0] - eye[0], a[2] - eye[2]) ? b : a))

/** Whether a `cabinFill` result passes, and a sentence on why not. */
export function cabinFillHolds(fill: CabinFill | null): { ok: boolean; note: string } {
  if (!fill) return { ok: false, note: 'no side glass to look through' }
  if (fill.share < FILL_FLOOR) return { ok: false, note: `${Math.round(fill.share * 100)}% of sight lines through the glass meet the cabin (at least ${FILL_FLOOR * 100}%)` }
  if (fill.seats === null) return { ok: false, note: `too few sight lines reach any seat through the glass to judge it (${fill.seatLines} in all, at least ${MIN_SEAT_LINES} a seat; does the record have seats and an eye?)` }
  if (fill.seats < SEAT_FLOOR) {
    const s = fill.seatsEach.filter((e): e is Judged<SeatFill> => e.share !== null).reduce((a, b) => (b.share < a.share ? b : a))
    return { ok: false, note: `${Math.round(fill.seats * 100)}% of sight lines aimed at the seat at ${JSON.stringify(s.seat)} meet it (at least ${SEAT_FLOOR * 100}% at every seat)` }
  }
  if (fill.worst === null) return { ok: false, note: `no view shows ${MIN_AREA} m² of glass with the cabin or the shell past it, to judge` }
  if (fill.worst < FILL_WORST) return { ok: false, note: `the worst view meets the cabin on ${Math.round(fill.worst * 100)}% of its sight lines (at least ${FILL_WORST * 100}%)` }
  return { ok: true, note: '' }
}

/**
 * Where the worst view's hollow sight lines end, as a sentence: the view, its counts and the three busiest 20 cm
 * spots in metres (x forward, y up, z across), from the `hollowAt` that `cabinFill` filled.
 */
export function hollowWhere(fill: Pick<CabinFill, 'views'> | null, hollowAt: readonly HollowEnd[], perMetre = 40): string {
  if (!fill?.views?.length) return 'no views'
  // The worst of the views the gate judges (`MIN_AREA` of glass or more), as `cabinFill` takes `worst`.
  const counted = fill.views.filter((v): v is Judged<FillView> => v.share !== null && v.area >= MIN_AREA)
  if (!counted.length) return 'no view has enough sight lines to judge'
  const worst = counted.reduce((a, b) => (b.share < a.share ? b : a))
  const spots = new Map<string, number>()
  for (const h of hollowAt) {
    if (h.view !== worst.angle) continue
    const key = h.at.map((c) => (Math.round(c / perMetre * 5) / 5).toFixed(1)).join(', ')
    spots.set(key, (spots.get(key) ?? 0) + 1)
  }
  const busiest = [...spots].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([at, n]) => `${n} at (${at})`).join('; ')
  return `view ${worst.angle}: ${Math.round(worst.share * 100)}% of ${worst.area} m², ${worst.filled} lines filled, ${worst.hollow} hollow, ${worst.trim} on trim; hollow ends ${busiest || 'nowhere'}`
}

/**
 * `mesh` where the page draws it: a sub-mesh's `transform` (column-major 4x4 in the parent's fine cells, as
 * `hero-vehicle.ts` multiplies it onto the parent) applied to its positions. No transform returns `mesh` itself; a
 * transform that sends any vertex to w <= 0 throws.
 */
export function placed<M extends { positions: Floats }>(mesh: M, transform: ArrayLike<number> | null | undefined): M {
  if (!transform) return mesh
  const m = transform, P = mesh.positions, out = new Float32Array(P.length)
  for (let i = 0; i < P.length; i += 3) {
    const x = P[i], y = P[i + 1], z = P[i + 2]
    const w = m[3] * x + m[7] * y + m[11] * z + m[15]
    // A vertex at or behind w = 0 has no place in the car (the page's clipper drops it): not measurable.
    if (!(w > 0)) throw new Error(`sub-mesh transform puts a vertex at w = ${w}, not in front of w = 0`)
    out[i] = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w
    out[i + 1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w
    out[i + 2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w
  }
  return { ...mesh, positions: out }
}

/**
 * The decoded cockpit sub-meshes a baked record names (`heroSubMeshes`, slot `cockpit`), and the ids of any it names
 * whose file is not there or whose transform places no vertex in front of w = 0 (`missing`): measuring without one would judge a cabin the bake did not ship.
 */
export function readCockpits(bakeDir: string, record: Pick<BakedCarRecord, 'heroSubMeshes'>): { meshes: HmsMesh[]; missing: string[] } {
  const named = (record.heroSubMeshes ?? []).filter((s) => s.slot === 'cockpit')
  const missing = named.filter((s) => !s.descriptor?.url || !existsSync(join(bakeDir, s.descriptor.url))).map((s) => s.id)
  const meshes: HmsMesh[] = [], unplaced: string[] = []
  for (const s of named) {
    if (missing.includes(s.id)) continue
    // Those without a file are among the missing.
    try { meshes.push(placed(decodeHms(new Uint8Array(readFileSync(join(bakeDir, s.descriptor!.url)))), s.transform)) } catch { unplaced.push(s.id) }
  }
  return { meshes, missing: [...missing, ...unplaced] }
}

export const gate: Gate<'bake', Pick<CabinFill, 'share' | 'worst' | 'seats' | 'lines'>> = {
  id: 'cabin-fill',
  defects: ['m11'],
  reads: 'bake',
  // Blocking: it fails every hero baked before #1214 but the Richter K3, whose cockpit pack was there.
  blocking: true,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: null, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const limit = { share: FILL_FLOOR, worst: FILL_WORST, seats: SEAT_FLOOR }
    const cockpits = readCockpits(bakeDir, bake.record)
    if (cockpits.missing.length) return { status: 'unmeasured', measure: null, limit, where: null, note: `${id} names cockpit sub-meshes with no file or no place: ${cockpits.missing.join(', ')}` }
    const fill = cabinFill(bake.mesh, cockpits.meshes, { eye: bake.record.eye, seats: bake.record.seats })
    if (!fill) return { status: 'unmeasured', measure: null, limit, where: null, note: `${id} has no side glass to look through` }
    const { ok, note } = cabinFillHolds(fill)
    return { status: ok ? 'pass' : 'fail', measure: { share: fill.share, worst: fill.worst, seats: fill.seats, lines: fill.lines }, limit, where: null, note }
  },
}

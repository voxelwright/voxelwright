// The intro's chase (#712), as plain numbers: where things are on the route, how the police pack keeps pace behind the
// K3, when the police have lost it, and the roadblock's cells. features/intro.ts runs it in the page; test/intro-chase.mjs
// holds each rule without a GPU.
//
// The story (the owner's): you are bringing the black Richter K3 to someone in San Francisco and the police want the
// car. Westbound over the Bay Bridge and onto US-101 South, chased; 101 South ends at a roadblock before the county
// line that you cannot pass without wrecking, so you leave by an exit into the city. Losing the police there hands
// over to the delivery to the garage (features/garages.ts `deliver`).
import { CHASE_ROUTE } from './chase-route.ts'

/** Cells in a metre. */
export const M = 10

// ── Where things happen, metres driven along the route ──

/** Where the K3 starts (metres along the route): on the bridge's west span, the pack behind it. */
export const START_M = 300
/** Where the player takes the wheel: on 101 South, 150 m after it joins. PR 3's opening may move it. */
export const HANDOVER_M = CHASE_ROUTE.marks.lick + 150
/**
 * The roadblock: 335 m past the last exit into the city (Bayshore Boulevard, 11,415 m), which is in sight from it, and
 * well before the exit at 12,648 m, which leaves the street graph.
 */
export const ROADBLOCK_M = 11_750
/** Where a car wrecked at the roadblock is put back: before the Bayshore Boulevard exit, after the one at 11,029 m. */
export const RETRY_M = 11_100
/** Within this of the roadblock a wreck is the roadblock's (metres), and the pack's cars at the block are put there from this far before it. */
export const BLOCK_NEAR_M = 400, BLOCK_STAGE_M = 1600

// ── Speeds and the pack ──

/** What the K3 holds while it is driven for the player (cells a second): 140 km/h, under its top of 151. */
export const PURSUIT_SPEED = 389
/** The pack: each car's gap behind the K3 (metres along the route) and its lane from the K3's (lanes, + right). */
export const PACK: readonly { gap: number; lane: number }[] = [
  { gap: 24, lane: -1 },
  { gap: 30, lane: 1 },
  { gap: 44, lane: 0 },
  { gap: 58, lane: -1 },
]
/**
 * The most a pack car goes (cells a second, 200 km/h; the Interceptor's top is 216): the core's pilot holds each one at
 * its gap behind the K3 (core bodies/pilot.rs `Follow`), the K3's speed plus a pull of up to 25 m/s, never over this.
 */
export const PACK_TOP = 555
/** The paint every police car wears: the Interceptor's Bay Highway Patrol livery, with its light bar and strobes. */
export const POLICE_LIVERY = 'patrol'
/** A pack car that has the K3 in sight when it leaves the route (within this, metres) follows it into the city. */
export const FOLLOW_M = 90
/** What a police car follows at in the city (m/s, 108 km/h): the K3 can get away from it. */
export const CITY_COP_MS = 30

/**
 * The police have lost the K3 (the escape) when every police car has been more than `LOST_M` from it, or gone from
 * the street, for `LOST_S` seconds of the world's time.
 */
export const LOST_M = 250, LOST_S = 5

/** A lane's width, cells (street.ts `LANE_CELLS`: the pack's lanes and the K3's are the street's). */
export const LANE = 33

// ── The route as cells ──

export interface Spot { x: number; z: number; dx: number; dz: number; lanes: number; layer: number; i: number }

export class Route {
  readonly x: Float64Array
  readonly z: Float64Array
  /** Cells driven at each point. */
  readonly at: Float64Array
  readonly spans: { from: number; lanes: number; layer: number }[]
  /** x, z pairs in cells, for the pilot and a racer's line. */
  readonly line: Float32Array
  constructor(route: { points: readonly number[]; spans: readonly number[] } = CHASE_ROUTE) {
    const n = route.points.length / 2
    this.x = new Float64Array(n); this.z = new Float64Array(n); this.at = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      this.x[i] = route.points[2 * i]; this.z[i] = route.points[2 * i + 1]
      if (i) this.at[i] = this.at[i - 1] + Math.hypot(this.x[i] - this.x[i - 1], this.z[i] - this.z[i - 1])
    }
    this.spans = []
    for (let i = 0; i < route.spans.length; i += 3) this.spans.push({ from: this.at[route.spans[i]], lanes: route.spans[i + 1], layer: route.spans[i + 2] })
    this.line = Float32Array.from(route.points)
  }
  /** Cells along the whole route. */
  get length(): number { return this.at[this.at.length - 1] }
  /** Where `s` cells along is: the point, the unit way, its lanes and layer. */
  spot(s: number, near = 1): Spot {
    const n = this.x.length
    let i = Math.max(1, Math.min(n - 1, near))
    while (i < n - 1 && this.at[i] < s) i++
    while (i > 1 && this.at[i - 1] > s) i--
    const seg = this.at[i] - this.at[i - 1] || 1, f = Math.max(0, Math.min(1, (s - this.at[i - 1]) / seg))
    let span = this.spans[0]
    for (const sp of this.spans) if (sp.from <= s + 1e-6) span = sp
    return { x: this.x[i - 1] + (this.x[i] - this.x[i - 1]) * f, z: this.z[i - 1] + (this.z[i] - this.z[i - 1]) * f, dx: (this.x[i] - this.x[i - 1]) / seg, dz: (this.z[i] - this.z[i - 1]) / seg, lanes: span.lanes, layer: span.layer, i }
  }
  /** A place on the route near segment `near`: cells along, cells right of the line, how far off it, and the segment. */
  project(x: number, z: number, near: number, out: { s: number; right: number; d: number; i: number }): void {
    const n = this.x.length
    let best = Infinity
    for (let i = Math.max(1, near - 4); i <= Math.min(n - 1, near + 12); i++) {
      const ax = this.x[i - 1], az = this.z[i - 1], seg = this.at[i] - this.at[i - 1] || 1
      const dx = (this.x[i] - ax) / seg, dz = (this.z[i] - az) / seg, t = Math.max(0, Math.min(seg, (x - ax) * dx + (z - az) * dz))
      const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz)
      if (d < best) { best = d; out.s = this.at[i - 1] + t; out.right = (x - px) * -dz + (z - pz) * dx; out.d = d; out.i = i }
    }
  }
  /** The route from `from` to `to` cells along it, a point every 20 m with the street-graph layer there (street.ts `holdLine`). */
  stretch(from: number, to: number): { line: Float32Array; layers: Int32Array } {
    const a = Math.max(0, from), b = Math.min(this.length, to), n = Math.max(2, Math.ceil((b - a) / 200) + 1)
    const line = new Float32Array(2 * n), layers = new Int32Array(n)
    let near = 1
    for (let k = 0; k < n; k++) {
      const p = this.spot(a + ((b - a) * k) / (n - 1), near)
      near = p.i; line[2 * k] = p.x; line[2 * k + 1] = p.z; layers[k] = p.layer
    }
    return { line, layers }
  }
  /** The segment nearest a place, searching the whole route (a first fix). */
  nearest(x: number, z: number): number {
    let best = Infinity, at = 1
    for (let i = 1; i < this.x.length; i++) { const d = Math.hypot(this.x[i] - x, this.z[i] - z); if (d < best) { best = d; at = i } }
    return at
  }
}

/** Cells right of the line a lane's middle runs, `lanes` lanes straddling it (street.ts `laneOffset` for a one-way road). */
export const laneOffset = (lane: number, lanes: number) => (lane - (lanes - 1) / 2) * LANE
/** The lane the K3 holds where a road has `lanes`: the middle one, or the left of the two middle ones. */
export const k3Lane = (lanes: number) => Math.floor((lanes - 1) / 2)
/** A pack car's lane: the K3's moved by `by`, kept on the road. */
export const packLane = (lanes: number, by: number) => Math.max(0, Math.min(lanes - 1, k3Lane(lanes) + by))

/** What a police car following the K3 in the city is told (cells a second): up to CITY_COP_MS, slower as it closes. */
export function cityPace(k3Speed: number, metresAway: number): number {
  return Math.max(0, Math.min(CITY_COP_MS * M, k3Speed + (metresAway - 25) * 0.3 * M))
}

/**
 * The escape rule as a clock: `nearest` is the nearest police car's distance from the K3 (metres; Infinity with none
 * on the street), `dt` the world's seconds. Returns the seconds the police have been out of range so far.
 */
export function lostFor(was: number, nearest: number, dt: number): number {
  return nearest > LOST_M ? was + dt : 0
}

/**
 * The roadblock's barriers, as boxes of cells (edits.ts tag 5: x0, x1, y0, y1, z0, z1, kind): two rows of concrete
 * blocks 1.1 m tall and 0.8 m thick square across the road at `s`, 3 m apart, each row a red and white top band,
 * from `left` to `right` cells off the line (+ right). `top(x, z)` is the road's top under a column (cells; the first
 * empty cell over it). Runs of columns of the same top become one box.
 */
export function roadblockBoxes(route: Route, s: number, left: number, right: number, top: (x: number, z: number) => number): Int32Array {
  const out: number[] = []
  const CONCRETE = 7, PLASTER = 9
  const kind = (material: number, colour: number) => material | (colour << 8)
  const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))
  const red = 16 + 0 * 10 + 4
  for (const back of [0, 30]) {
    const p = route.spot(s + back), rx = -p.dz, rz = p.dx
    const seen = new Set<number>()
    // Every column the row's footprint (0.8 m along the road) covers, a tenth of a cell at a time across.
    for (let a = left; a <= right; a += 0.5) for (let t = 0; t < 8; t += 0.5) {
      const x = Math.round(p.x + rx * a + p.dx * t), z = Math.round(p.z + rz * a + p.dz * t), key = x * 1_000_003 + z
      if (seen.has(key)) continue
      seen.add(key)
      const y = top(x, z)
      if (!(y > -1_000_000)) continue
      const band = Math.floor((a - left) / 20) % 2 ? kind(PLASTER, red) : kind(PLASTER, grey(1))
      out.push(x, x + 1, y, y + 9, z, z + 1, kind(CONCRETE, grey(3)), x, x + 1, y + 9, y + 11, z, z + 1, band)
    }
  }
  return Int32Array.from(out)
}

/** The box (x0, y0, z0, x1, y1, z1) the roadblock's boxes fill. */
export function boxesBox(b: Int32Array): [number, number, number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
  for (let i = 0; i < b.length; i += 7) {
    x0 = Math.min(x0, b[i]); x1 = Math.max(x1, b[i + 1]); y0 = Math.min(y0, b[i + 2]); y1 = Math.max(y1, b[i + 3]); z0 = Math.min(z0, b[i + 4]); z1 = Math.max(z1, b[i + 5])
  }
  return [x0, y0, z0, x1, y1, z1]
}

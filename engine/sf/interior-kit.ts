// Shared by the factory GLB stage and hero bake. Metres, +x forward, +z passenger side.
// The adapters measure the shell and clip to it. All furniture, trim and attachment decisions live here.

/** A name of `leather`: what a part is made of. */
type Slot = keyof typeof leather
/** One solid of the cabin. Points in metres, triangles by three of them. */
export interface CabinPart {
  P: number[][]
  T: number[][]
  slot: Slot
  /** How far inside the shell the clamp leaves it. */
  clear: number
  /** The side of the door it opens with: -1 left, 1 right. */
  door?: number
  /** The steering hub alone: where each point is on the badge's picture, null off its face. */
  badgeUV?: (number[] | null)[]
}
interface BoxOptions { tilt?: number; steps?: number | number[]; top?: ((x: number) => number) | null; clear?: number }
/** `lean` and `taper` go with the height; `axis` is the one the sections follow; `grid` splits the end caps. */
interface LoftOptions { axis?: number; lean?: number; taper?: number; bevel?: boolean; grid?: boolean }

/** The top and front end of the side window, and how far it leans in. */
interface SideWindow { top: number; front: number; inset: number }
type SeatKind = 'plain' | 'bucket' | 'captain'
type RearKind = 'shelf' | 'bay' | 'bulkhead'
type CabinKind = 'sedan' | 'hatch' | 'coupe' | 'suv' | 'supercar'
/** Points on the car's own skin, `[i][j]` as `headliner` says. */
type SkinGrid = number[][][]

/** What an adapter measured of a shell, in metres: x forward, y up, z to the passenger's side. Heights are y. */
export interface CabinSpec {
  /** Left out: the cabin that fits any car. */
  kind?: CabinKind
  /** The driver's. */
  eye: number[]
  /** The cushion's height. */
  sy: number
  /** How far the eye is from the front seats' place, along x. */
  before: number
  /** Places of the seats; `rears` is empty in a two-seater. */
  fronts: number[][]
  rears: number[][]
  floorY: number
  /** The foot of the side glass. */
  belt: number
  /** The z of the car's middle, and how far its left and right walls stand from it. */
  middle: number
  sides: number[]
  /** The x of the cabin's back. */
  xBack: number
  /** The windscreen's foot, x and y. */
  foot: number[]
  /** The face of the dashboard (x) and its top (y). */
  xf: number
  top0: number
  window?: SideWindow
  /** The front door's shut lines (x) and its foot (y). */
  opening?: { rear: number; front: number; bottom: number }
  /** Only the floor, the walls and the doors: no dashboard, front seats or wheel. */
  liner?: boolean
  /** The foot of the back glass. */
  shelf?: number
  roof?: SkinGrid | null
  pillars?: SkinGrid[]
  /** The x where a rear door's window ends. Not there without a rear door, and then no comparison with it holds. */
  second?: number
  /** The foot of a door that reaches under the floor: its height, and its rear and front end (x). */
  doorFoot?: number[]
  /** The first of `doorFoot`. Not there without it, and then no comparison with it holds. */
  sill?: number
}

export const leather = {
  seat: [107, 99, 91], bolster: [73, 68, 65], base: [39, 40, 43], dash: [57, 59, 64],
  dashTop: [38, 40, 45], lower: [46, 47, 52], card: [51, 52, 58], cap: [34, 36, 41],
  floor: [28, 30, 35], rim: [31, 32, 35], hub: [52, 53, 58], metal: [116, 120, 126],
  recess: [16, 18, 23], display: [35, 83, 97], insert: [81, 77, 74], weave: [128, 94, 80],
} satisfies Record<string, [number, number, number]>
const DOOR_DEPTH = 0.178 // how far a front door's trim reaches in from the wall with its pull and armrest
const rakeOf = (window?: SideWindow | null) => Math.min(0.06, (window?.inset ?? 0) * 0.25)
const doorDepth = (window?: SideWindow) => DOOR_DEPTH + rakeOf(window)
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
/**
 * A box (centre, size, metres) turned about z by `tilt` radians (positive leans its top back, toward -x), its faces
 * split `steps` ([along x, y, z], or one count for all three) so the clamp can bend it to the skin; `top(x)` lifts its
 * top face to a height by x; `clear` how far inside the shell the clamp leaves it.
 */
function box(c: number[], s: number[], slot: Slot, { tilt = 0, steps = 3, top = null, clear = 0.035 }: BoxOptions = {}): CabinPart {
  const n = Array.isArray(steps) ? steps : [steps, steps, steps]
  const V: number[][] = [], T: number[][] = []
  for (let ax = 0; ax < 3; ax++) for (const sgn of [-1, 1]) {
    const [a, b] = [0, 1, 2].filter((i) => i !== ax), base = V.length
    for (let i = 0; i <= n[a]; i++) for (let j = 0; j <= n[b]; j++) { const p = [0, 0, 0]; p[ax] = 0.5 * sgn; p[a] = i / n[a] - 0.5; p[b] = j / n[b] - 0.5; V.push(p) }
    for (let i = 0; i < n[a]; i++) for (let j = 0; j < n[b]; j++) {
      const q = base + i * (n[b] + 1) + j, r = q + n[b] + 1
      // Outward winding: (a, b) is right-handed for ax 0 and 2 (y,z / x,y), left-handed for ax 1 (x,z).
      const flip = (sgn > 0) !== (ax === 1)
      T.push(...(flip ? [[q, r, q + 1], [q + 1, r, r + 1]] : [[q, q + 1, r], [q + 1, r + 1, r]]))
    }
  }
  const ct = Math.cos(tilt), st = Math.sin(tilt)
  const P = V.map(([x, y, z]) => {
    const lx = x * s[0], ly = y * s[1], lz = z * s[2]
    let px = c[0] + lx * ct - ly * st, py = c[1] + lx * st + ly * ct
    // With `top`, the box runs from its foot up to the line: every row keeps its share of the height (snapping only
    // the upper rows flattens their strips into zero-area triangles), and a line under the foot leaves it 5 mm tall.
    if (top) { const foot = c[1] - s[1] / 2; py = foot + (y + 0.5) * Math.max(0.005, top(px) - foot) }
    return [px, py, c[2] + lz]
  })
  return { P, T, slot, clear }
}

// Loft chamfered sections along an axis. Duplicate the end loops for crisp caps.
function loft(c: number[], size: number[], slot: Slot, radius: number, { axis = 1, lean = 0, taper = 0, bevel = true, grid = false }: LoftOptions = {}): CabinPart {
  const a = (axis + 1) % 3, b = (axis + 2) % 3
  const r = Math.min(radius, size[a] * 0.42, size[b] * 0.42)
  const lip = Math.min(r * 0.55, size[axis] * 0.28)
  const P: number[][] = [], T: number[][] = []
  const h = size[axis] / 2
  function section(t: number, inset: number) {
    const x = size[a] / 2 - inset, y = size[b] / 2 - inset, d = r - inset
    for (const [u, v] of [[x-d,y],[-x+d,y],[-x,y-d],[-x,-y+d],[-x+d,-y],[x-d,-y],[x,-y+d],[x,y-d]]) {
      const p = [0, 0, 0]
      p[axis] = t; p[a] = u; p[b] = v
      p[0] -= lean * p[1]
      p[2] *= 1 - taper * (0.5 + p[1] / size[1])
      P.push(p.map((n, i) => c[i] + n))
    }
  }
  section(-h, bevel ? lip : 0)
  if (bevel) { section(-h + lip, 0); section(h - lip, 0) }
  section(h, bevel ? lip : 0)
  const last = P.length - 8
  for (let i = 0; i < last; i++) {
    const j = i % 8 === 7 ? i - 7 : i + 1
    T.push([i, j, i + 8], [j, j + 8, i + 8])
  }
  const cap = P.length
  P.push(...P.slice(0, 8), ...P.slice(last))
  if (grid) {
    // 2x2 interior grid on each cap so clamp_inside can bend a full-height door backing to
    // a tapered shoulder without tilting a single flat cap through the upholstery insert.
    for (const [base, rev] of [[cap, true], [cap + 8, false]] satisfies [number, boolean][]) {
      const m = (i: number, j: number) => [0, 1, 2].map((k) => (P[base + i][k] + P[base + j][k]) / 2)
      const c0 = m(0, 7), c1 = m(1, 2), c2 = m(3, 4), c3 = m(5, 6)
      const ctr = [0, 1, 2].map((k) => (c0[k] + c1[k] + c2[k] + c3[k]) / 4)
      const q = P.length
      for (const pt of [c0, c1, c2, c3]) P.push([0, 1, 2].map((k) => (pt[k] + ctr[k]) / 2))
      const [a, b, c_, d] = [q, q + 1, q + 2, q + 3]
      const tris = [
        [7, 0, a], [1, 2, b], [3, 4, c_], [5, 6, d],
        [0, 1, b], [0, b, a], [2, 3, c_], [2, c_, b],
        [4, 5, d], [4, d, c_], [6, 7, a], [6, a, d],
        [a, b, c_], [a, c_, d],
      ]
      for (const [u, v, w] of tris) {
        const uu = u < 8 ? base + u : u, vv = v < 8 ? base + v : v, ww = w < 8 ? base + w : w
        T.push(rev ? [uu, ww, vv] : [uu, vv, ww])
      }
    }
  } else {
    for (let i = 1; i < 7; i++) T.push([cap, cap+i+1, cap+i], [cap+8, cap+i+8, cap+i+9])
  }
  return { P, T, slot, clear: 0.025 }
}

function steering(parts: CabinPart[], x: number, y: number, z: number, face: number, radius: number) {
  const P: number[][] = [], T: number[][] = [], tilt = 0.39
  const ct = Math.cos(tilt), st = Math.sin(tilt)
  for (let i = 0; i < 28; i++) for (let j = 0; j < 8; j++) {
    const a = i * Math.PI / 14, b = j * Math.PI / 4
    const dx = 0.018 * Math.sin(b), r = radius + 0.018 * Math.cos(b), dy = r * Math.cos(a)
    P.push([x + dx * ct + dy * st, y - dx * st + dy * ct, z + r * Math.sin(a)])
    const p = i * 8 + j, q = i * 8 + (j + 1) % 8, u = (p + 8) % 224, v = (q + 8) % 224
    T.push([p, u, q], [q, u, v])
  }
  parts.push({ P, T, slot: 'rim', clear: 0.025 })
  const len = face - x + 0.07
  parts.push(box([x + len / 2, y - len * 0.2, z], [len * 1.1, 0.078, 0.078], 'cap', { tilt: -tilt, steps: 1 }))
  for (const s of [-1, 1]) {
    parts.push(loft([x, y, z + s * radius * 0.62], [0.033, 0.045, radius * 0.82], 'hub', 0.012, { axis: 2, bevel: false }))
    parts.push(box([x - 0.017, y - 0.01, z + s * radius * 0.62], [0.006, 0.009, radius * 0.58], 'metal', { steps: 1 }))
  }
  parts.push(box([x - radius * 0.22, y - radius * 0.55, z], [0.024, radius, 0.042], 'metal', { tilt: -tilt, steps: 1 }))
  // The first duplicated cap faces the driver. Project in the tilted face's plane
  // with +z to the driver's right. A plain hub needs no separate cover or decal.
  const hub = loft([x, y, z], [0.076, 0.115, 0.152], 'hub', 0.034, { axis: 0, lean: -0.4 })
  hub.badgeUV = hub.P.map(([, py, pz], i) => i >= hub.P.length - 16 && i < hub.P.length - 8
    ? [0.5 + (pz - z) / 0.132, 0.5 - (py - y) * Math.hypot(1, 0.4) / 0.132] : null)
  parts.push(hub)
}

/**
 * What each measured kind of car (assemble/archetype.py, #1849) gets. A spec with no `kind` keeps the cabin that fits
 * any car. `seat`: the front seats' backs; `tunnel`: how high the centre console stands; `rear`: what is behind the
 * last seats (a shelf at the foot of the back glass, a load bay, or a bulkhead against the engine).
 */
export const CABINS: Record<CabinKind, { seat: SeatKind; tunnel: number; rear: RearKind }> = {
  sedan: { seat: 'plain', tunnel: 0, rear: 'shelf' },
  hatch: { seat: 'plain', tunnel: 0, rear: 'shelf' },
  coupe: { seat: 'bucket', tunnel: 0.03, rear: 'shelf' },
  suv: { seat: 'captain', tunnel: 0.05, rear: 'bay' },
  supercar: { seat: 'bucket', tunnel: 0.07, rear: 'bulkhead' },
}

function chair(parts: CabinPart[], x: number, y: number, z: number, w: number, height: number, floor: number, kind: SeatKind = 'plain', inboard = 0) {
  const lean = 0.22, h = height - 0.17
  const back = (dy: number) => x - 0.245 + lean * (height - dy)
  const pad = (c: number[], size: number[], slot: Slot, r: number, opts?: LoftOptions) => parts.push(loft(c, size, slot, r, opts))
  // Recessed riser between two runners, with the adjustment lever below the outer bolster.
  const foot = Math.max(0.05, y - floor - 0.09)
  pad([x + 0.068, floor + foot / 2, z], [0.355, foot, w * 0.64], 'recess', 0.035)
  const hardware = (c: number[], size: number[], slot: Slot) => parts.push(box(c, size, slot, { steps: 1 }))
  for (const side of [-1, 1]) {
    const rail = z + side * w * 0.335
    hardware([x + 0.08, floor + 0.018, rail], [0.48, 0.04, 0.046], 'hub')
    hardware([x + 0.08, floor + foot / 2, rail], [0.36, foot, 0.045], 'base')
    hardware([x + 0.082, y - 0.092, z + side * w * 0.485], [0.17, 0.033, 0.035], 'hub')
    hardware([x + 0.115, y - 0.088, z + side * w * 0.514], [0.093, 0.019, 0.012], 'metal')
  }
  hardware([x + 0.54, floor + 0.004, z], [0.472, 0.014, w * 0.92], 'base')
  pad([x + 0.10, y - 0.052, z], [0.505, 0.135, w], 'base', 0.062)
  pad([x + 0.11, y + 0.012, z], [0.46, 0.065, w * 0.67], 'seat', 0.032)
  if (kind === 'bucket') {
    // One shell from hip to crown: deep wings at the thigh and the ribs, shoulders that narrow into a fixed head
    // restraint, and the two harness slots under it.
    const shell = { lean, taper: 0.2 }
    pad([back(h / 2) - 0.012, y + h / 2, z], [0.12, h + 0.045, w], 'bolster', 0.05, shell)
    pad([back(h * 0.47) + 0.052, y + h * 0.47, z], [0.056, h * 0.9, w * 0.56], 'seat', 0.027, shell)
    pad([back(h + 0.118), y + h + 0.118, z], [0.105, 0.235, w * 0.62], 'bolster', 0.046, { lean, taper: 0.3 })
    pad([back(h + 0.125) + 0.052, y + h + 0.125, z], [0.034, 0.135, w * 0.4], 'insert', 0.016, { lean, taper: 0.2 })
    for (const s of [-1, 1]) {
      pad([x + 0.09, y + 0.034, z + s * w * 0.41], [0.475, 0.172, w * 0.2], 'bolster', 0.055, { axis: 2, taper: 0.2 })
      pad([back(h * 0.42) + 0.07, y + h * 0.42, z + s * w * 0.39], [0.25, h * 0.78, w * 0.2], 'bolster', 0.058, { ...shell, axis: 2 })
      parts.push(box([back(h - 0.012) + 0.058, y + h - 0.012, z + s * w * 0.13], [0.014, 0.034, w * 0.15], 'recess', { steps: 1, tilt: 0.216 }))
    }
    return
  }
  if (kind === 'captain') {
    // An upright chair with a broad flat back and a folding armrest on the console side.
    parts.push(loft([x + 0.03, y + 0.235, z + inboard * w * 0.56], [0.34, 0.062, 0.062], 'bolster', 0.026, { axis: 0 }))
    parts.push(box([back(0.235) + 0.02, y + 0.225, z + inboard * w * 0.52], [0.06, 0.055, 0.05], 'hub', { steps: 1 }))
  }
  const spine = { lean, taper: 0.13 }
  pad([back(h / 2), y + h / 2, z], [0.135, h + 0.045, w], 'bolster', 0.052, spine)
  // Continue the upholstery right up to the posts. The two inset shoulder
  // bands angle out towards the bolsters, leaving the centre in body trim.
  pad([back(h / 2) + 0.06, y + h / 2, z], [0.06, h, w * 0.68], 'seat', 0.027, spine)
  for (const s of [-1, 1]) {
    const high = h * .84
    const band = box([back(high) + .09, y + high, z + s * w * .158], [.009, .085, w * .255], 'weave', { steps: 1 })
    for (const p of band.P) {
      p[1] += .45 * (s * (p[2] - z) - w * .158)
      p[0] -= lean * (p[1] - y - high)
    }
    parts.push(band)
    pad([x + 0.097, y + 0.021, z + s * w * 0.398], [0.461, 0.135, w * 0.22], 'bolster', 0.055, { axis: 2, taper: 0.23 })
    pad([back(h * 0.48) + 0.049, y + h * 0.48, z + s * w * 0.378], [0.194, h * 0.91, w * 0.24], 'bolster', 0.055, { ...spine, axis: 2 })
    parts.push(box([back(h) - 0.014, y + h + 0.046, z + s * 0.065], [0.016, 0.10, 0.016], 'metal', { steps: 1, tilt: 0.216 }))
  }
  pad([back(h + 0.142), y + h + 0.142, z], [0.134, 0.162, w * 0.55], 'seat', 0.048, { lean, taper: 0.08 })
}

// Card coordinates run from latch to hinge and from sill to window. The pull, armrest,
// release and lower pocket all belong to the moving panel, including their brightwork.
function door(parts: CabinPart[], side: number, rear: number, front: number, bottom: number, belt: number, wall: number, window: SideWindow | null | undefined, fixed = false, foot: number[] | null = null) {
  const length = front - rear, height = belt - bottom
  const card = (u: number, v: number, depth: number, w: number, h: number, thick: number, slot: Slot, tilt = 0, bevel = false) => {
    const c = [rear + length * u, bottom + v * height, wall - side * depth * 0.68]
    const size = [length * w, height * h, thick * 0.68]
    // The backing is a single closed panel. Continue its lower corners to
    // the photographed shut line, tapering clear of the fixed sill.
    const lower = foot && slot === 'card'
    if (lower) {
      size[1] = belt - foot[0] - 0.012
      c[1] = belt - size[1] / 2
    }
    const p = loft(c, size, slot, Math.min(0.037, height * h / 3), { axis: 2, bevel, grid: slot === 'card' })
    if (tilt) for (const q of p.P) q[0] += (q[1] - c[1]) * tilt
    // Follow the inward rake of the glass at the belt. Otherwise the shell
    // clamp can push the top of the backing through the insert and latch.
    const rake = rakeOf(window)
    for (const q of p.P) {
      if (slot === 'card' && (q[2] - wall) * side > -0.03) q[2] += side * 0.035
      else q[2] -= side * rake * Math.max(0, q[1] - bottom) / height
      if (lower && q[1] < bottom + 0.06) {
        const t = clamp((bottom + 0.06 - q[1]) / (bottom + 0.048 - foot[0]), 0, 1)
        const u = (q[0] - rear) / length
        q[0] += t * ((1 - u) * (Math.max(rear, foot[1] + .012) - rear) + u * (Math.min(front, foot[2] - .015) - front))
        q[2] += t * (wall - side * .039 - q[2]) * .42
      }
    }
    if (!fixed) p.door = side
    parts.push(p)
  }
  // A rubber channel follows the side window rake. Its foot overlaps the cap, and
  // all rails travel with the door. Leave the body pillars and roof in place.
  if (window && window.top > belt + 0.12) {
    const top = window.top - 0.018
    const knee = clamp(window.front, rear + 0.38 * length, front - 0.045)
    const path = [[rear + 0.022, belt - 0.02], [rear + 0.043, top - 0.035],
      [rear + 0.078, top], [knee - 0.043, top], [knee, top - 0.015], [front - 0.027, belt - 0.02]]
    for (let i = 1; i < path.length; i++) {
      const [x, y] = path[i - 1], [a, b] = path[i]
      const p = box([(a + x) / 2, (b + y) / 2, wall], [Math.hypot(a - x, b - y) + 0.016, 0.034, 0.039],
        'cap', { tilt: Math.atan2(b - y, a - x), steps: [1, 1, 1] })
      for (const q of p.P) q[2] -= side * (0.024 + window.inset * (q[1] - belt) / (top - belt))
      p.door = side
      parts.push(p)
    }
  }
  card(0.5, 0.5, 0.042, 1, 1, 0.111, 'card', 0, true)
  card(0.5, 0.935, 0.074, 0.994, 0.14, 0.092, 'cap', 0, true)
  card(0.5, 0.68, 0.104, 0.89, 0.36, 0.024, 'insert', 0.16)
  card(0.5, 0.86, 0.119, 0.87, 0.016, 0.009, 'hub')
  card(0.72, 0.748, 0.12, 0.18, 0.123, 0.017, 'recess', -0.35)
  card(0.727, 0.75, 0.133, 0.116, 0.035, 0.014, 'metal')
  card(0.413, 0.45, 0.121, 0.67, 0.114, 0.105, 'cap', 0, true)
  // A rear door does not open, and all anyone sees of it is through its window.
  if (fixed) return
  card(0.631, 0.59, 0.143, 0.059, 0.302, 0.058, 'cap', 0.62, true)
  card(0.631, 0.59, 0.173, 0.024, 0.287, 0.009, 'insert', 0.62)
  card(0.41, 0.217, 0.103, 0.61, 0.204, 0.021, 'recess', -0.4)
  card(0.41, 0.156, 0.124, 0.63, 0.119, 0.058, 'lower', -0.4, true)
  card(0.848, 0.26, 0.106, 0.177, 0.287, 0.021, 'cap', -0.13)
}

function instruments(parts: CabinPart[], { xf, top0, middle, floorY, half, eye, sy, window }: CabinSpec & { half: number }, tunnel = 0) {
  const [ex, ey, ez] = eye
  const block = (c: number[], size: number[], slot: Slot) => parts.push(box(c, size, slot, { steps: 1 }))
  const panel = (x: number, y: number, z: number, w: number, h: number, d: number, slot: Slot) => parts.push(loft([x, y, z], [d, h, w], slot, 0.022, { axis: 0, bevel: false }))
  const consoleW = Math.min(0.215, Math.abs(ez - middle) * 0.64)
  const end = ex - 0.245, level = sy + 0.087 + tunnel
  parts.push(loft([(xf + end) / 2, (floorY + level) / 2, middle], [xf - end + 0.07, level - floorY, consoleW], 'lower', 0.035))
  parts.push(loft([ex - 0.047, level + 0.045, middle], [0.37, 0.117, consoleW + 0.007], 'insert', 0.035))
  const shift = ex + 0.42 * (xf - ex)
  block([shift, level + 0.002, middle], [0.151, 0.012, consoleW * 0.77], 'metal')
  block([shift, level + 0.009, middle], [0.132, 0.01, consoleW * 0.67], 'recess')
  parts.push(loft([shift, level + 0.059, middle], [0.033, 0.109, 0.033], 'metal', 0.012, { lean: 0.2, bevel: false }))
  parts.push(loft([shift - 0.014, level + 0.124, middle], [0.074, 0.075, 0.065], 'hub', 0.028))
  // Continuous fascia, hooded binnacle, inlaid display and slatted vents.
  block([xf - 0.006, top0 - 0.118, middle], [0.022, 0.025, Math.min(1.78 * half, 2 * (half - doorDepth(window)) - 0.02)], 'metal')
  const stack = Math.max(0.23, top0 - level + 0.02)
  panel(xf - 0.034, top0 - stack / 2, middle, 0.287, stack, 0.096, 'cap')
  panel(xf - 0.087, top0 - 0.119, middle, 0.227, 0.119, 0.018, 'recess')
  panel(xf - 0.098, top0 - 0.119, middle, 0.187, 0.091, 0.007, 'display')
  block([xf - 0.103, top0 - 0.144, middle], [0.004, 0.006, 0.144], 'metal')
  for (const s of [-1, 1]) {
    for (const dz of [0.064, Math.min(half * 0.76, half - doorDepth(window) - 0.068)]) {
      const z = middle + s * dz, x = xf - (dz < 0.1 ? 0.086 : 0.016)
      panel(x, top0 - 0.041, z, 0.111, 0.062, 0.021, 'metal')
      panel(x - 0.008, top0 - 0.041, z, 0.101, 0.054, 0.015, 'recess')
      for (const dy of [-0.013, 0, 0.013]) block([x - 0.018, top0 - 0.041 + dy, z], [0.007, 0.005, 0.095], 'dash')
    }
    panel(xf - 0.089, top0 - 0.208, middle + s * 0.076, 0.041, 0.041, 0.025, 'metal')
  }
  panel(xf - 0.038, top0 - 0.019, ez, 0.349, 0.128, 0.127, 'dashTop')
  panel(xf - 0.106, top0 - 0.026, ez, 0.304, 0.094, 0.017, 'recess')
  for (const s of [-1, 1]) panel(xf - 0.116, top0 - 0.026, ez + s * 0.073, 0.071, 0.069, 0.008, 'display')
  const wheelX = xf - 0.219, wheelY = Math.max(sy + 0.245, Math.min(ey - 0.272, top0 - 0.025))
  steering(parts, wheelX, wheelY, ez, xf, clamp((half - Math.abs(ez - middle)) * 0.46, 0.133, 0.172))
  return [wheelX, wheelY, ez]
}

/**
 * The fixed frame an open door shows (#1849): the sill with its seal and tread, the post the latch meets with its
 * striker, the post the hinges hang on with both hinges and the check strap, and the seal that runs up the pillar.
 * Dark trim and steel only. Cabin parts keep their own colour when the player repaints the car, so a jamb in the
 * factory paint would be wrong on every repainted one.
 */
function doorway(parts: CabinPart[], side: number, rear: number, hinge: number, bottom: number, belt: number, wall: number, window: SideWindow | undefined, seal: number) {
  const jamb = belt - bottom
  const bar = (c: number[], size: number[], slot: Slot, steps: number | number[] = 1) => parts.push({ ...box(c, size, slot, { steps }), clear: 0.008 })
  // The latch post stands clear of the trim's inner corner, which swings back by about a centimetre as it leaves.
  parts.push(loft([rear - 0.066, bottom + jamb / 2, wall - side * 0.01], [0.096, jamb, 0.17], 'dash', 0.024))
  bar([rear - 0.0165, bottom + jamb / 2, wall - side * 0.034], [0.009, jamb * 0.96, 0.02], 'recess')
  bar([rear - 0.0145, bottom + jamb * 0.56, wall - side * 0.004], [0.014, 0.07, 0.034], 'metal')
  bar([rear - 0.006, bottom + jamb * 0.56, wall + side * 0.002], [0.008, 0.03, 0.009], 'metal')
  // The hinge post, its two hinges and the strap that stops the door.
  parts.push(loft([hinge + 0.062, bottom + jamb / 2, wall - side * 0.02], [0.094, jamb, 0.19], 'dash', 0.024))
  bar([hinge + 0.0125, bottom + jamb / 2, wall - side * 0.045], [0.009, jamb * 0.96, 0.02], 'recess')
  for (const v of [0.2, 0.74]) {
    bar([hinge + 0.01, bottom + jamb * v, wall - side * 0.012], [0.016, 0.075, 0.046], 'hub')
    bar([hinge + 0.004, bottom + jamb * v, wall + side * 0.006], [0.02, 0.092, 0.018], 'metal')
  }
  bar([hinge + 0.004, bottom + jamb * 0.47, wall - side * 0.036], [0.022, 0.026, 0.013], 'metal')
  // Sill: a step, the seal along its outer edge and the tread plate.
  const mid = (rear + hinge) / 2, span = hinge - rear
  bar([mid, bottom + 0.004, wall - side * seal], [span * 0.985, 0.012, 0.016], 'recess', [4, 1, 1])
  if (!window || window.top < belt + 0.12) return
  // The seal and trim up the latch pillar, leaning in with the glass.
  const p = box([rear - 0.052, (belt + window.top) / 2, wall], [0.075, window.top - belt, 0.05], 'cap', { steps: [1, 4, 1] })
  for (const q of p.P) q[2] -= side * (0.034 + window.inset * (q[1] - belt) / (window.top - belt))
  parts.push(p)
}

/**
 * Everything behind the front seats for a measured car (#1849), from the floor to the foot of the back glass. Returns
 * the x its furniture starts at.
 */
function behind(parts: CabinPart[], spec: CabinSpec, style: RearKind, half: number, latch: number, across: number) {
  const { eye: [ex, ey], sy, rears, fronts, floorY, belt, middle, xBack, sides } = spec
  const shelf = Math.max(belt - 0.1, Math.min(belt + 0.03, (spec.shelf ?? belt) - 0.035))
  let width = 2 * half + 0.24
  const pad = (c: number[], size: number[], slot: Slot, r: number, opts?: LoftOptions) => parts.push(loft(c, size, slot, r, opts))
  if (style === 'bulkhead') {
    // The engine is behind the seats: a padded wall up to the rear window, its shoulder shelf, and the slot's frame.
    const x = Math.max(xBack + 0.05, ex - 0.46), tall = belt - 0.02 - floorY
    // In small faces: the clamp drops a face that crosses the shell, and the wall has to survive a wheel arch.
    parts.push(box([x, floorY + tall / 2, middle], [0.07, tall, width], 'card', { tilt: 0.12, steps: [1, 5, 8] }))
    for (const s of [-1, 1]) pad([x + 0.043, floorY + tall * 0.6, middle + s * half * 0.48], [0.025, tall * 0.5, half * 0.8], 'insert', 0.03, { lean: 0.12 })
    if (x - 0.06 > xBack) parts.push(box([(x + xBack) / 2 - 0.04, belt - 0.05, middle], [x - xBack + 0.06, 0.04, width], 'dashTop', { steps: [3, 1, 6] }))
    return x
  }
  let deck = ex - 0.30
  if (rears.length) {
    const rx = Math.max(...rears.map((s) => s[0])), y = rears[0][1], z = Math.abs(rears[0][2] - middle)
    const h = Math.min(ey - sy - 0.13, belt + 0.16 - y), wide = Math.min(half - 0.06, z + 0.27)
    const spine = { lean: 0.24, taper: 0.06 }
    const lean = (dy: number) => rx - 0.135 - 0.24 * dy
    pad([rx + 0.07, (floorY + y - 0.08) / 2, middle], [0.41, Math.max(0.04, y - 0.08 - floorY), 2 * wide], 'base', 0.03)
    for (const s of [-1, 1]) {
      const c = middle + s * (wide + 0.1) / 2, w = wide - 0.1
      pad([rx + 0.09, y - 0.035, c], [0.49, 0.15, w], 'bolster', 0.055)
      pad([rx + 0.1, y + 0.026, c], [0.42, 0.05, w * 0.66], 'seat', 0.024)
      pad([lean(h / 2), y + h / 2, c], [0.14, h, w], 'bolster', 0.052, spine)
      pad([lean(h / 2) + 0.058, y + h / 2, c], [0.05, h * 0.9, w * 0.66], 'seat', 0.024, spine)
      pad([lean(h + 0.07), y + h + 0.07, middle + s * z], [0.105, 0.135, 0.25], 'bolster', 0.04, { lean: 0.2 })
    }
    pad([rx + 0.085, y - 0.02, middle], [0.47, 0.14, 0.21], 'bolster', 0.04)
    pad([lean(h / 2) + 0.016, y + h / 2, middle], [0.14, h * 0.97, 0.21], 'insert', 0.04, spine)
    deck = lean(h * 0.6) - 0.06
  }
  if (deck <= xBack + 0.05) return deck
  const run = deck - xBack + 0.12, at = (deck + xBack) / 2 - 0.04
  // A latch behind this box's front needs its corner.
  if (at + run / 2 > latch) width = Math.min(width, across)
  if (style === 'bay') {
    // A load bay: a raised floor between lined wheel boxes, the seats' hard backs and a sill, with the cover drawn in.
    const level = floorY + Math.min(0.24, (belt - floorY) * 0.36)
    parts.push(box([at, level - 0.03, middle], [run, 0.06, width], 'floor', { steps: [3, 1, 5] }))
    parts.push(box([deck - 0.01, (level + shelf) / 2, middle], [0.05, shelf - level, 2 * half - 0.04], 'card', { tilt: 0.2, steps: [1, 3, 5] }))
    for (const s of [-1, 1]) pad([at, (level + belt) / 2 - 0.1, middle + s * (half - 0.05)], [run, belt - level - 0.2, 0.22], 'lower', 0.06)
    pad([deck - 0.12, shelf - 0.02, middle], [0.085, 0.07, 2 * half - 0.16], 'cap', 0.026, { axis: 2 })
    pad([xBack + 0.06, (level + shelf) / 2 - 0.05, middle], [0.1, shelf - level - 0.06, 2 * half - 0.1], 'card', 0.035)
  } else {
    // The shelf under the back glass, with the speaker grilles at its corners. The space below it is the boot's.
    parts.push(box([at, (floorY + shelf) / 2, middle], [run, shelf - floorY, width], 'card', { steps: [4, 3, 6] }))
    if (run > 0.3) for (const s of [-1, 1]) pad([at + 0.03, shelf + 0.004, middle + s * half * 0.62], [Math.min(0.2, run * 0.5), 0.012, half * 0.36], 'recess', 0.05)
  }
  return deck
}

/**
 * The lining under the roof, on points measured off the car's own skin (`grid[i][j]` `[x, y, z]` in metres, i forward,
 * j to the right). Its edges turn down to the top of the side glass, so an open door or a high camera does not show the
 * shell's painted inside. The windscreen pillars are lined the same way, i up and j round the car.
 */
function headliner(parts: CabinPart[], grid: SkinGrid) {
  const P = grid.flat().map((p) => [...p]), T: number[][] = [], n = grid[0].length
  for (let i = 1; i < grid.length; i++) for (let j = 1; j < n; j++) {
    const a = (i - 1) * n + j - 1, b = a + 1, c = a + n, d = c + 1
    T.push([a, c, b], [b, c, d])
  }
  parts.push({ P, T, slot: 'metal', clear: 0.025 })
}

export function furnish(spec: CabinSpec) {
  const { eye: [ex, ey], sy, before, fronts, rears, floorY, belt, middle, sides, xBack, foot,
    xf, top0, liner = false, opening } = spec
  const cabin: (typeof CABINS)[CabinKind] | undefined = CABINS[spec.kind!] // none for a car without a kind
  const half = Math.max(...sides), width = 2 * half + 0.24, front = foot[0] + 0.14
  const parts: CabinPart[] = []
  const across = 2 * (half - doorDepth(spec.window))
  const rear = opening?.rear ?? Math.max(xBack, ex - (rears.length ? 0.346 : 0.426))
  const dashTop = (x: number) => x > foot[0] + 0.02 ? foot[1] + 0.12
    : top0 + (foot[1] - 0.01 - top0) * clamp((x - xf) / Math.max(0.05, foot[0] - xf), 0, 1)
  const length = Math.max(0.3, front - xf)
  // The dashboard ends where the shut door's trim begins. Full width, its ends stand in the door's way: the trim
  // passes through them as it opens (interiorgate.py `swing`).
  parts.push(box([(xBack + front) / 2, floorY - 0.034, middle], [front - xBack + 0.2, 0.068, spec.sill ? 2 * half - 0.156 : width], 'floor', { steps: [8, 1, 4] }))
  parts.push(box([xf + length / 2, top0 - 0.017, middle], [length + 0.01, 0.034, across], 'dashTop', { steps: [4, 1, 7], top: (x: number) => dashTop(x) + 0.006, clear: 0.006 }))
  let wheel: number[] | null = null
  if (!liner) {
    const toe = floorY + Math.min(0.22, (top0 - floorY) * 0.34)
    parts.push(box([xf + length / 2, (top0 + toe) / 2, middle], [length, top0 - toe, across], 'dash', { steps: [4, 3, 7], top: dashTop, clear: 0.012 }))
    parts.push(box([front - 0.15, toe, middle], [0.34, (toe - floorY) * 2.2, across], 'lower', { steps: [2, 2, 6] }))
    for (const [x, y, z] of fronts) {
      const offset = Math.abs(z - middle)
      const w = Math.min(0.53, offset * 1.44, 2 * (sides[Number(z > middle)] - offset - 0.18))
      chair(parts, x - before, y, z, Math.max(0.24, w), Math.max(0.4, ey - sy), floorY, cabin?.seat, Math.sign(middle - z))
    }
    wheel = instruments(parts, { ...spec, half }, cabin?.tunnel)
  }

  let deck = ex - 0.30
  if (cabin) deck = behind(parts, spec, cabin.rear, half, rear, across)
  else if (rears.length) {
    const rx = Math.max(...rears.map((s) => s[0])) - before, y = rears[0][1]
    const h = Math.min(ey - sy - 0.13, belt + 0.23 - y)
    parts.push(box([rx + 0.085, y - 0.03, middle], [0.45, 0.145, 2 * half], 'seat', { steps: [3, 2, 6] }))
    parts.push(box([rx + 0.07, (floorY + y - 0.08) / 2, middle], [0.41, Math.max(0.04, y - 0.08 - floorY), width], 'base', { steps: [2, 2, 5] }))
    parts.push(box([rx - 0.17, y + h / 2, middle], [0.145, h, 2 * half], 'seat', { tilt: 0.23, steps: [2, 3, 7] }))
    const rests = rears.map((s) => s[2])
    if (rests.length === 1) rests.push(...fronts.map((s) => s[2]))
    for (const z of rests.filter((z, i) => rests.findIndex((o) => Math.abs(o - z) < 0.2) === i)) {
      parts.push(loft([rx - 0.17 - h * 0.115, y + h + 0.065, z], [0.125, 0.16, 0.253], 'bolster', 0.045, { lean: 0.18 }))
    }
    deck = rx - 0.22
  }
  if (!cabin && deck > xBack) parts.push(box([(deck + xBack) / 2 - 0.05, (floorY + belt - 0.03) / 2, middle],
    // A two-seater's latch can be behind this box's front, and the door needs that corner.
    [deck - xBack + 0.16, belt - 0.03 - floorY, deck + 0.03 > rear ? Math.min(width, across) : width], 'card', { steps: [4, 3, 6] }))

  if (cabin && spec.roof) headliner(parts, spec.roof)
  if (cabin) for (const pillar of spec.pillars ?? []) headliner(parts, pillar)

  const hinge = opening?.front ?? Math.min(front, ex + 0.75)
  const bottom = opening?.bottom ?? floorY + 0.073
  for (const side of [-1, 1]) {
    const wall = middle + side * sides[Number(side > 0)]
    for (const [a, b] of [[xBack - 0.06, rear], [hinge, front + 0.1]]) {
      if (b <= a) continue
      parts.push(box([(a + b) / 2, (belt + floorY) / 2, wall + side * 0.025], [b - a, belt - floorY, 0.21], 'card', { steps: [4, 2, 1] }))
    }
    // With a measured foot the door's lining reaches down outside the sill, so the sill stands 8 cm in.
    const [inset, deep] = spec.sill! < bottom ? [0.146, 0.1] : [0.036, 0.18]
    parts.push(box([(rear + hinge) / 2, (floorY + bottom) / 2, wall - side * inset],
      [hinge - rear, bottom - floorY, deep], 'cap', { steps: [4, 1, 2] }))
    parts.push(box([(rear + hinge) / 2, bottom, wall - side * 0.082], [(hinge - rear) * 0.67, 0.006, 0.033], 'hub', { steps: 1 }))
    if (spec.sill! < bottom) {
      const mid = (rear + hinge) / 2
      // It stops where the sill's box starts: the clamp brings both to the same distance from the skin.
      const face = Math.min(floorY, bottom) - spec.sill! + 0.015
      if (face > 0.02) parts.push(box([mid, spec.sill! - 0.015 + face / 2, wall - side * 0.085], [hinge - rear + 0.1, face, 0.014], 'cap', { steps: [4, 1, 1] }))
    }
    if (cabin) doorway(parts, side, rear, hinge, bottom, belt, wall, spec.window, spec.sill! < bottom ? 0.1 : 0.01)
    else {
      const jamb = belt - bottom
      parts.push(loft([rear - 0.026, bottom + jamb / 2, wall], [0.076, jamb, 0.146], 'cap', 0.028))
    }
    // The second door of a four-door car, from the latch pillar back to its own window's end.
    const second = rear - 0.135
    if (cabin && rears.length && spec.second! < second - 0.4) door(parts, side, spec.second!, second, bottom, belt, wall - side * 0.05, null, true)
    // The card clears the sill by 14 mm unless it extends down outside it.
    door(parts, side, rear, hinge - 0.012, bottom + 0.014, belt, wall, spec.window, false, spec.doorFoot)
  }
  return { parts, wheel, layout: rears.length ? 'bench' : 'two-seat', entry: { rear, front: hinge, bottom, belt, halfWidth: half } }
}

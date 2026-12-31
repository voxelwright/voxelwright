// Architectural fittings (#2647). Wall-local cells from the middle of the top
// fixing line: x along, y up, z out. Divide the wire's quarter-cell sizes by 4.
// Scale rigid templates by record size, normals by the inverse transpose.
export type FittingLod = 0 | 1
export type AwningForm = 0 | 1 | 2
export type FireEscapeForm = 0 | 1
export type RailingForm = 0 | 1 | 2
export const TRIANGLE_CAPS = {
  Awning: [208, 120], Fascia: [24, 16], Blade: [56, 40],
  FireEscape: [512, 132], Railing: [112, 44], Bracket: [64, 28],
} as const

/** Unindexed triangles: position.xyz, ambient visibility, normal.xyz,
 * Fitting.kinds slot, atlas-local uv (top left origin, -1 off the print).
 * On a sign the board uses slot 0 and its atlas ink uses slot 1. */
export const VERTEX_WORDS = 10
export type FittingMesh = Float32Array<ArrayBuffer>
type V3 = [number, number, number]
type Slot = 0 | 1 | 2
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (v: V3, k: number): V3 => [v[0] * k, v[1] * k, v[2] * k]
const unit = (v: V3) => scale(v, 1 / Math.hypot(...v))
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const up: V3 = [0, 1, 0]

class Build {
  private words: FittingMesh
  private used = 0
  private simpleBars: boolean

  constructor(cap: number, simpleBars = false) {
    this.words = new Float32Array(cap * 3 * VERTEX_WORDS)
    this.simpleBars = simpleBars
  }

  face(a: V3, b: V3, c: V3, slot: Slot, uv?: number[][]): void {
    const n = unit(cross(sub(b, a), sub(c, a)))
    for (const [i, p] of [a, b, c].entries()) {
      // Darken undersides and the crease where the fitting meets masonry.
      const ao = 0.68 + 0.2 * n[1] + 0.1 * Math.min(1, p[2] / 2)
      this.words.set([...p, ao, ...n, slot, uv?.[i][0] ?? -1, uv?.[i][1] ?? -1], this.used)
      this.used += VERTEX_WORDS
    }
  }

  quad(a: V3, b: V3, c: V3, d: V3, slot: Slot, print = false): void {
    this.face(a, b, c, slot, print ? [[0, 1], [1, 1], [1, 0]] : undefined)
    this.face(a, c, d, slot, print ? [[0, 1], [1, 0], [0, 0]] : undefined)
  }

  // Join two rings ordered counterclockwise looking back along the bar.
  sides(a: V3[], b: V3[]): void {
    for (let i = 0; i < a.length; i++) {
      const j = (i + 1) % a.length
      this.quad(a[i], a[j], b[j], b[i], 2)
    }
  }

  bar(from: V3, to: V3, width: number, thickness = width): void {
    const axis = unit(sub(to, from))
    const right = unit(cross(Math.abs(axis[1]) > 0.9 ? [0, 0, 1] : up, axis))
    const x = scale(right, width / 2), y = scale(cross(axis, right), thickness / 2)
    // Triangular section at distance. Keep the full width of the upper face.
    const section = (p: V3) => this.simpleBars ? [sub(p, y), add(add(p, y), x), sub(add(p, y), x)] : ring(p, x, y)
    const a = section(from), b = section(to)
    this.sides(a, b)
    for (let i = 2; i < a.length; i++) {
      this.face(a[0], a[i], a[i - 1], 2)
      this.face(b[0], b[i - 1], b[i], 2)
    }
  }

  done(): FittingMesh { return this.words.slice(0, this.used) }
}

function ring(p: V3, x: V3, y: V3): V3[] {
  const low = sub(p, y), high = add(p, y)
  return [sub(low, x), add(low, x), add(high, x), sub(high, x)]
}

/** Nine-slice canvas. The two bindings and the bands at the wall and
 * nose keep their size. Five middle bays share the stretch. At every size
 * the soffit spans y = 1-drop .. 2-drop, inset one cell on sides and front.
 * The lowest roof is 2.2 cells above the hem datum, the lining only 0.75.
 * The wall closes the rear at z=0. */
export function awningMesh(form: AwningForm, lod: FittingLod, width: number, drop: number, out: number): FittingMesh {
  if (!(width >= 6 && drop >= 3 && out >= 4 && [width, drop, out].every(Number.isFinite))) {
    throw new RangeError('Awning needs at least 6 × 3 × 4 cells')
  }
  const b = new Build(TRIANGLE_CAPS.Awning[lod])
  const half = width / 2, steps = lod === 0 ? 2 : 1
  const span = width - 0.6 // a 3 cm binding at either end
  const hem = (x: number, t: number): V3 => [x, 0.62 * (1 - 4 * t * (1 - t)) - drop, out]
  function section(x: number, t: number) {
    // Raised seams on the ribbed form. A shallow belly between seams on plain cloth.
    const sag = (form === 2 ? 0.45 : 0.08) * 4 * t * (1 - t)
    const fall = drop - 2.65 + sag
    const roof: V3[] = [[x, 0, 0], [x, -0.14 * fall - 0.04, 0.6],
      [x, -0.86 * fall - 0.04, out - 0.6], [x, -fall, out]]
    const lining: V3 = [x, 0.75 - drop, out - 0.18], back: V3 = [x, lining[1], 0]
    return { roof, bottom: hem(x, t), lining, back }
  }
  type Section = ReturnType<typeof section>
  function stitch(l: Section, r: Section, slot: Slot, mid?: V3) {
    for (let k = 0; k < 3; k++) b.quad(l.roof[k], l.roof[k + 1], r.roof[k + 1], r.roof[k], slot)
    // An extra vertex on both faces of the turned-under hem gives four
    // segments per scallop up close without subdividing the entire slope.
    if (mid) {
      b.face(l.roof[3], l.bottom, mid, slot)
      b.face(l.bottom, l.lining, mid, slot)
    }
    b.quad(l.roof[3], mid ?? l.bottom, r.bottom, r.roof[3], slot)
    b.quad(mid ?? l.bottom, l.lining, r.lining, r.bottom, slot)
    b.quad(l.lining, l.back, r.back, r.lining, 0)
    b.quad(l.back, l.roof[0], r.roof[0], r.back, 0)
  }
  stitch(section(-half, 0), section(-span / 2, 0), 0)
  for (let bay = 0; bay < 5; bay++) {
    const slot = form === 1 && bay % 2 ? 1 : 0
    const at = (t: number) => ((bay + t) / 5 - 0.5) * span
    for (let j = 0; j < steps; j++) {
      const left = j / steps, right = (j + 1) / steps, mid = (left + right) / 2
      stitch(section(at(left), left), section(at(right), right), slot, hem(at(mid), mid))
    }
  }
  stitch(section(span / 2, 0), section(half, 0), 0)
  for (const x of [-half, half]) {
    const { roof, bottom, lining, back } = section(x, 0)
    const rim = [back, ...roof, bottom]
    if (x < 0) rim.reverse()
    for (let i = 1; i < rim.length; i++) b.face(lining, rim[i - 1], rim[i], 0)
  }
  return b.done()
}

/** Nominal width, height, projection in cells. Blade width is its thickness. */
export const NOMINAL = {
  Fascia: [36, 7, 1.5], Blade: [1.6, 11, 9], FireEscape: [30, 32, 11],
  Railing: [10, 10, 0.6], Bracket: [1, 6, 8],
} as const

/** Raised enamel faces with a bevelled iron surround. Each face takes a
 * complete atlas patch, including the reverse of a projecting blade. */
export function signMesh(sort: 'Fascia' | 'Blade', lod: FittingLod): FittingMesh {
  const b = new Build(TRIANGLE_CAPS[sort][lod]), blade = sort === 'Blade'
  const [width, high, out] = NOMINAL[sort]
  const centre: V3 = [0, -high / 2, blade ? (out + 2) / 2 : out / 2]
  const normal: V3 = blade ? [1, 0, 0] : [0, 0, 1], right = cross(up, normal)
  const half = (blade ? out - 2 : width) / 2, depth = (blade ? width : out) / 2
  const face = (z: number, inset = 0) => ring(add(centre, scale(normal, z)), scale(right, half - inset), scale(up, high / 2 - inset))
  const bevel = lod === 0 ? 0.14 : 0
  const back = face(blade ? bevel - depth : -depth), front = face(depth - bevel)
  b.sides(back, front)
  for (const side of [-1, 1]) {
    const print = blade || side > 0
    const orient = (r: V3[]) => side > 0 ? r : [r[1], r[0], r[3], r[2]]
    const rim = orient(side > 0 ? front : back)
    const panel = print && bevel ? orient(face(side * depth, 0.32)) : rim
    if (panel !== rim) b.sides(rim, panel)
    b.quad(panel[0], panel[1], panel[2], panel[3], 0, print)
  }
  if (blade) for (const y of [-1.6, -high + 1.6]) b.bar([0, y, 0], [0, y, 2.1], 0.46)
  return b.done()
}

/** Top rail at the fixing line. `form === 0` connects to a lower landing with two stringers joined
 * cleanly to the left end deck beam; `form === 1` is a lowest balcony-only module with continuous
 * grating and zero downward stair. Support brackets stay compact in the spandrel directly below deck. */
export function fireEscapeMesh(lod: FittingLod, form: FireEscapeForm = 0): FittingMesh {
  const b = new Build(TRIANGLE_CAPS.FireEscape[lod], lod === 1)
  const [width, rise, out] = NOMINAL.FireEscape
  const end = width / 2 - 0.4, front = out - 0.4, deck = -10, rail = -0.3
  for (const z of [0.4, front]) b.bar([-width / 2, deck, z], [width / 2, deck, z], 0.8, 1)
  b.bar([-width / 2, rail, front], [width / 2, rail, front], 0.6)
  for (const x of [-end, end]) {
    b.bar([x, deck, 0], [x, deck, front], 0.7, 0.86)
    // Compact corbel bracket seated in the spandrel directly below the balcony deck (<= 0.35 m drop even on tall storeys).
    b.bar([x, deck - 2.0, 0], [x, deck - 0.1, Math.min(front - 1, 4.8)], 0.44)
    b.bar([x, deck, front], [x, rail, front], 0.5)
    b.bar([x, rail, 0], [x, rail, front], 0.48)
  }
  const hasStair = form === 0
  if (hasStair) {
    // Top stringer ends seat directly inside the left end deck beam (`x = -end`, `y = deck`) with zero gap.
    for (const z of [3, 9]) b.bar([-end, deck, z], [11, deck - rise, z], 0.5, 0.8)
  }
  if (lod === 0) {
    if (hasStair) {
      for (let i = 1; i < 10; i++) {
        const x = -end + (11 + end) * i / 10, y = deck - rise * i / 10
        b.bar([x, y, 3], [x, y, 9], 1.6, 0.32)
      }
      for (let x = -5; x <= 13; x += 2) b.bar([x, deck, 0.4], [x, deck, front], 1.3, 0.5)
      b.bar([-end, deck, 2], [-5, deck, 2], 1.2, 0.44)
    } else {
      for (let i = 0; i <= 10; i++) {
        const x = -13 + 2.6 * i
        b.bar([x, deck, 0.4], [x, deck, front], 1.5, 0.5)
      }
    }
    for (let i = 1; i < 8; i++) {
      const x = end * (i / 4 - 1)
      b.bar([x, deck, front], [x, rail, front], 0.26)
    }
    for (const x of [-end, end]) b.bar([x, deck, 5], [x, rail, 5], 0.28)
  } else {
    for (const z of [2, 5.5, 9]) b.bar([!hasStair || z === 2 ? -end : -6, deck, z], [end, deck, z], 2.4, 0.5)
  }
  return b.done()
}

/** A metre of ironwork. The post belongs to the left end of each repeat.
 * Straight pickets, diamond centre, or crossed braces. */
export function railingMesh(form: RailingForm, lod: FittingLod): FittingMesh {
  const b = new Build(TRIANGLE_CAPS.Railing[lod], lod === 1)
  const [width, height, depth] = NOMINAL.Railing
  const x = width / 2, z = depth / 2, top = -0.3, low = 1 - height
  b.bar([-x, top, z], [x, top, z], 0.6, 0.6)
  b.bar([-x, low, z], [x, low, z], 0.4)
  b.bar([-x + 0.25, -height, z], [-x + 0.25, top, z], 0.5)
  const picket = (at: number) => b.bar([at, low, z], [at, top, z], 0.23)
  if (form === 2) {
    b.bar([-x + 0.25, low, z], [x - 0.12, top, z], 0.27)
    b.bar([-x + 0.25, top, z], [x - 0.12, low, z], 0.25)
    if (lod === 0) for (const at of [-3, 3]) picket(at)
  } else if (lod === 1) {
    for (const at of [-1.5, 2]) picket(at)
  } else if (form === 1) {
    for (const at of [-2.5, 2.5]) {
      picket(at)
      for (const y of [top, low]) b.bar([at, (top + low) / 2, z], [0, y, z], 0.24)
    }
  } else {
    for (let i = 1; i < 7; i++) picket(-x + 0.25 + width * i / 7)
  }
  return b.done()
}

/** Corbel with a wall plate, a seat and a curved knee. */
export function bracketMesh(lod: FittingLod): FittingMesh {
  const b = new Build(TRIANGLE_CAPS.Bracket[lod], lod === 1)
  const [width, height, out] = NOMINAL.Bracket
  b.bar([0, -height, 0.3], [0, 0, 0.3], width, 0.6)
  b.bar([0, -0.32, 0], [0, -0.32, out], 0.9, 0.56)
  const knee: V3[] = [[0, -5.5, 0.35], [0, -0.35, 7.5]]
  if (lod === 0) knee.splice(1, 0, [0, -2.9, 1.9], [0, -1.25, 4.25])
  for (let i = 1; i < knee.length; i++) b.bar(knee[i - 1], knee[i], 0.52)
  return b.done()
}

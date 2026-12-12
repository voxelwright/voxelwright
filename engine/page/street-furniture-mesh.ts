// The true shapes of San Francisco's street lamps, stop signs and poles (#1450), made from their measures: no files.
//
// Cells are 10 cm. A thing's own frame stands on the pavement at y 0, with x the way it points: where a lamp's arm
// reaches, where a sign's face looks, along a pole's crossarm. The measures are the city's: a street light's pole is
// round, tapered and galvanised, 28.5 ft (87 cells), on a square plate with four anchor bolts, its LED head on an arm
// of 6 ft at most (SFPUC streetlight requirements, 2023); a stop sign is 30 in across with a 3/4 in white border, its
// foot of plate over 7 ft up a 2 3/8 in round post (MUTCD R1-1); a wooden pole is 12 in at the ground.

/** Eight words a vertex: where (3 f32), its tube's radius there (f32), normal and arm weight (snorm8x4), colour as its
 * square root and roughness (unorm8x4), metal, matter, stretch weight and 0 (unorm8x4), place in the atlas (unorm16x2). */
export const VERTEX_WORDS = 8

/** What a vertex is, where its colour does not say: the shader reads it (street-furniture-view.ts). */
export const MATTER = { plain: 0, lens: 1, wood: 2, atlas: 3, plaque: 4, can: 5, bare: 6, name: 7, block: 8, cap: 9 } as const
type Matter = (typeof MATTER)[keyof typeof MATTER]

type V3 = [number, number, number]
interface Stuff {
  colour: V3
  rough: number
  metal?: number
  matter?: Matter
  /** How far it goes up with a taller post: 0 stays, 1 goes all the way. */
  stretch?: number
  /** Whether it goes with the crossarm, which hangs a little lower on some poles than on others. */
  arm?: boolean
}

/** Where a thing's face is in the atlas (0 to 1): left, top, right, bottom. */
export type Patch = readonly [number, number, number, number]
export const ATLAS = {
  stop: [0, 0, 0.5, 1], back: [0.5, 0, 0.75, 0.5], plaque: [0.75, 0, 1, 1 / 6], plaqueBack: [0.75, 0.25, 1, 0.4],
  tag: [0.75, 0.5, 0.875, 0.75],
} as const satisfies Record<string, Patch>
/** Where the parts of one street's print are in its own slot of the names' atlas: its plate, and its block's with the arrow to the left and to the right. */
export const PRINT = { name: [0, 0, 0.6875, 1], left: [0.6875, 0, 1, 0.5], right: [0.6875, 0.5, 1, 1] } as const satisfies Record<string, Patch>

class Build {
  private data = new Float32Array(1 << 14)
  private word = new Uint32Array(this.data.buffer)
  count = 0

  vertex(p: V3, n: V3, s: Stuff, stretch: number, radius = 0, uv?: readonly [number, number]): void {
    if ((this.count + 1) * VERTEX_WORDS > this.data.length) {
      const next = new Float32Array(this.data.length * 2)
      next.set(this.data)
      this.data = next
      this.word = new Uint32Array(next.buffer)
    }
    const o = this.count++ * VERTEX_WORDS
    this.data[o] = p[0]; this.data[o + 1] = p[1]; this.data[o + 2] = p[2]; this.data[o + 3] = radius
    const long = Math.hypot(n[0], n[1], n[2]) || 1
    const sn = (v: number) => Math.round(Math.max(-1, Math.min(1, v)) * 127) & 255, un = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255)
    this.word[o + 4] = (sn(n[0] / long) | (sn(n[1] / long) << 8) | (sn(n[2] / long) << 16) | (sn(s.arm ? 1 : 0) << 24)) >>> 0
    this.word[o + 5] = (un(Math.sqrt(s.colour[0])) | (un(Math.sqrt(s.colour[1])) << 8) | (un(Math.sqrt(s.colour[2])) << 16) | (un(s.rough) << 24)) >>> 0
    this.word[o + 6] = (un(s.metal ?? 0) | ((s.matter ?? 0) << 8) | (un(stretch) << 16)) >>> 0
    const u16 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 65535)
    this.word[o + 7] = uv ? (u16(uv[0]) | (u16(uv[1]) << 16)) >>> 0 : 0
  }

  quad(a: V3, b: V3, c: V3, d: V3, n: V3, s: Stuff, uv?: readonly (readonly [number, number])[]): void {
    const t = s.stretch ?? 0, p = [a, b, c, a, c, d], k = [0, 1, 2, 0, 2, 3]
    for (let i = 0; i < 6; i++) this.vertex(p[i], n, s, t, 0, uv?.[k[i]])
  }

  /** A round bar along a path of `[x, y, z, radius]`, its ends closed where asked. */
  tube(path: readonly (readonly [number, number, number, number])[], sides: number, s: Stuff, o: { from?: boolean; to?: boolean; stretch?: readonly number[] } = {}): void {
    const n = path.length, rings: { p: V3; n: V3; r: number }[][] = []
    const at = (i: number): V3 => [path[i][0], path[i][1], path[i][2]]
    const along = (i: number): V3 => unit(sub(at(Math.min(n - 1, i + 1)), at(Math.max(0, i - 1))))
    let side = unit(cross(Math.abs(along(0)[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0], along(0)))
    for (let i = 0; i < n; i++) {
      const d = along(i)
      side = unit(sub(side, scale(d, dot(side, d))))
      const up = cross(d, side), ring = []
      for (let k = 0; k < sides; k++) {
        const a = (k / sides) * Math.PI * 2, out = add(scale(side, Math.cos(a)), scale(up, Math.sin(a)))
        ring.push({ p: add(at(i), scale(out, path[i][3])), n: out, r: path[i][3] })
      }
      rings.push(ring)
    }
    const t = (i: number) => o.stretch?.[i] ?? s.stretch ?? 0
    const put = (i: number, k: number) => { const v = rings[i][k % sides]; this.vertex(v.p, v.n, s, t(i), v.r, [(k % (sides + 1)) / sides, 0]) }
    for (let i = 0; i + 1 < n; i++) for (let k = 0; k < sides; k++) { put(i, k); put(i, k + 1); put(i + 1, k + 1); put(i, k); put(i + 1, k + 1); put(i + 1, k) }
    const cap = (i: number, way: V3, turned: boolean) => {
      for (let k = 1; k + 1 < sides; k++) {
        const ring = rings[i], tri = turned ? [0, k + 1, k] : [0, k, k + 1]
        for (const j of tri) this.vertex(ring[j].p, way, s, t(i))
      }
    }
    if (o.from) cap(0, scale(along(0), -1), true)
    if (o.to) cap(n - 1, along(n - 1), false)
  }

  /** A box about `mid`, its half sizes along three ways (x, y and z unless told). */
  box(mid: V3, half: V3, s: Stuff, x: V3 = [1, 0, 0], y: V3 = [0, 1, 0]): void {
    const z = cross(x, y), ways: [V3, number, V3, number, V3, number][] = [
      [x, half[0], y, half[1], z, half[2]], [y, half[1], z, half[2], x, half[0]], [z, half[2], x, half[0], y, half[1]],
    ]
    for (const [n, hn, a, ha, b, hb] of ways) for (const w of [1, -1]) {
      const c = add(mid, scale(n, hn * w)), p = (i: number, j: number) => add(c, add(scale(a, ha * i), scale(b, hb * j * w)))
      this.quad(p(-1, -1), p(1, -1), p(1, 1), p(-1, 1), scale(n, w), s)
    }
  }

  /** A flat plate looking along +x: its outline (z, y), counted round, between two depths, each face with its patch. */
  plate(outline: readonly (readonly [number, number])[], mid: V3, thick: number, front: Stuff, back: Stuff, edge: Stuff, box: { w: number; h: number }, face: Patch, rear: Patch): void {
    const n = outline.length, x0 = mid[0] - thick / 2, x1 = mid[0] + thick / 2
    const uv = (p: readonly [number, number], at: Patch, flip: number): [number, number] => {
      const u = 0.5 - (flip * p[0]) / box.w, v = 0.5 - p[1] / box.h
      return [at[0] + (at[2] - at[0]) * u, at[1] + (at[3] - at[1]) * v]
    }
    const on = (p: readonly [number, number], x: number): V3 => [x, mid[1] + p[1], mid[2] + p[0]]
    for (let k = 1; k + 1 < n; k++) {
      for (const j of [0, k + 1, k]) this.vertex(on(outline[j], x1), [1, 0, 0], front, front.stretch ?? 0, 0, uv(outline[j], face, 1))
      for (const j of [0, k, k + 1]) this.vertex(on(outline[j], x0), [-1, 0, 0], back, back.stretch ?? 0, 0, uv(outline[j], rear, -1))
    }
    for (let k = 0; k < n; k++) {
      const a = outline[k], b = outline[(k + 1) % n], way = unit([0, a[0] - b[0], b[1] - a[1]])
      const out: V3 = dot(way, [0, a[1] + b[1], a[0] + b[0]]) >= 0 ? way : scale(way, -1)
      this.quad(on(a, x0), on(a, x1), on(b, x1), on(b, x0), out, edge)
    }
  }

  done(): Float32Array<ArrayBuffer> {
    // Wound by the normal it was given, whichever way its corners came.
    const d = this.data.slice(0, this.count * VERTEX_WORDS), w = new Uint32Array(d.buffer)
    const sn = (v: number) => ((v & 255) << 24) >> 24
    for (let i = 0; i + 2 < this.count; i += 3) {
      const at = (k: number): V3 => { const o = (i + k) * VERTEX_WORDS; return [d[o], d[o + 1], d[o + 2]] }
      const face = cross(sub(at(1), at(0)), sub(at(2), at(0)))
      let nx = 0, ny = 0, nz = 0
      for (let k = 0; k < 3; k++) { const v = w[(i + k) * VERTEX_WORDS + 4]; nx += sn(v); ny += sn(v >>> 8); nz += sn(v >>> 16) }
      if (face[0] * nx + face[1] * ny + face[2] * nz < 0) {
        const a = (i + 1) * VERTEX_WORDS, b = (i + 2) * VERTEX_WORDS, kept = w.slice(a, a + VERTEX_WORDS)
        w.copyWithin(a, b, b + VERTEX_WORDS)
        w.set(kept, b)
      }
    }
    return d
  }
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-9 ? scale(a, 1 / l) : [0, 1, 0] }

/** Hot-dip galvanised steel, weathered dull; the aluminium of a sign's back, dull from the mill (smoother, all of one flashed white in the sun as it fell); the LED head's grey paint. */
const ZINC: Stuff = { colour: [0.36, 0.375, 0.385], rough: 0.52, metal: 0.55 }
const DULL: Stuff = { colour: [0.25, 0.26, 0.265], rough: 0.62, metal: 0.45 }
const ALUMINIUM: Stuff = { colour: [0.52, 0.53, 0.54], rough: 0.6, metal: 0.45 }
const HEAD: Stuff = { colour: [0.3, 0.315, 0.33], rough: 0.45, metal: 0.2 }
const CONCRETE: Stuff = { colour: [0.36, 0.35, 0.33], rough: 0.95 }
const BLACK: Stuff = { colour: [0.02, 0.02, 0.022], rough: 0.6 }
const WOOD: Stuff = { colour: [0.235, 0.17, 0.118], rough: 0.93, matter: MATTER.wood }
const ARM_WOOD: Stuff = { colour: [0.215, 0.15, 0.1], rough: 0.95, matter: MATTER.wood, stretch: 1, arm: true }
const PORCELAIN: Stuff = { colour: [0.27, 0.29, 0.32], rough: 0.24, stretch: 1, arm: true }

/** How tall each thing's post is as its mesh is made: an instance says its own (`high`), and what is up there goes with it. */
export const NOMINAL = { lamp: 83, stop: 27, pole: 96, steelPole: 96 } as const

/** A lamp's middle of light, in its own frame: under the glass of its head. */
export const LAMP_LIGHT: V3 = [15.9, 84.2, 0]
export const LENS_DEPTH = 0.8
/** Where its wires come out when it has gone: at its foot. */
export const LAMP_FOOT: V3 = [0, 0.9, 0]

/** The city's cobra-head lamp. Its foot's concrete and bolts are a thing of their own (`lampFoot`): they stay. */
function lamp(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 18 : 6, top = NOMINAL.lamp + 1
  const r = (y: number) => 1.02 - (0.5 * y) / top
  if (fine) {
    b.box([0, 0.48, 0], [1.75, 0.16, 1.75], ZINC)
    b.tube([[0, 0.5, 0, 1.34], [0, 0.86, 0, 1.22], [0, 1.25, 0, r(1.25)]], sides, ZINC)
    // The hand hole's cover, on the side away from the road, and its screw.
    b.box([-r(5) - 0.02, 5, 0], [0.07, 1.0, 0.52], DULL)
    b.box([-r(5) - 0.09, 5, 0], [0.03, 0.09, 0.09], BLACK)
    b.plate([[-0.42, -0.62], [0.42, -0.62], [0.42, 0.62], [-0.42, 0.62]], [r(18) + 0.04, 18, 0], 0.04, { ...ALUMINIUM, matter: MATTER.atlas, rough: 0.5 }, ALUMINIUM, ALUMINIUM, { w: 0.84, h: 1.24 }, ATLAS.tag, ATLAS.tag)
  }
  const shaft: [number, number, number, number][] = (fine ? [0.6, 12, 30, 50, 70, top - 0.3] : [0, 40, top]).map((y) => [0, y, 0, r(y)])
  b.tube(shaft, sides, ZINC, { to: !fine })
  if (fine) b.tube([[0, top - 0.3, 0, r(top)], [0, top - 0.05, 0, r(top) + 0.08], [0, top + 0.2, 0, r(top) * 0.8], [0, top + 0.36, 0, 0.12]], sides, DULL, { to: true })
  // The arm: out of a clamp on the pole, up in one sweep and level where the head sits on it.
  const arm: [number, number, number, number][] = [], steps = fine ? 12 : 4
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, q = 1 - t, at = (a: number, m: number, c: number) => q * q * a + 2 * q * t * m + t * t * c
    arm.push([at(0.3, 5.2, 12.9), at(78.4, 84.7, 85.1), 0, 0.46 - 0.15 * t])
  }
  b.tube(arm, fine ? 12 : 5, ZINC)
  if (fine) {
    for (const y of [77.6, 79.3]) b.tube([[0, y - 0.22, 0, r(y) + 0.14], [0, y + 0.22, 0, r(y) + 0.14]], sides, DULL, { from: true, to: true })
    b.box([r(78.5) + 0.1, 78.45, 0], [0.2, 1.05, 0.34], DULL)
  }
  // The head: a flat shell, widest past its middle, round at the nose, with the LED glass let into its underside.
  const shell: [number, number, number, number][] = fine
    ? [[11.9, 0.42, 0.34, 0.32], [12.5, 0.62, 0.44, 0.38], [13.3, 1.0, 0.62, 0.44], [14.3, 1.42, 0.7, 0.46], [16.2, 1.62, 0.66, 0.46], [17.7, 1.5, 0.5, 0.44], [18.5, 1.1, 0.32, 0.38], [18.85, 0.5, 0.16, 0.26]]
    : [[12.1, 0.5, 0.4, 0.4], [14.3, 1.42, 0.7, 0.46], [17.7, 1.45, 0.5, 0.44], [18.8, 0.6, 0.2, 0.3]]
  const round = fine ? 14 : 8, y = 85.1
  const ring = ([x, w, up, down]: readonly number[]): { p: V3; n: V3 }[] => Array.from({ length: round }, (_, k) => {
    const a = (k / round) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a)
    // Nearly square under, domed over.
    const e = s > 0 ? 0.8 : 0.45, z = Math.sign(c) * Math.abs(c) ** e * w, v = Math.sign(s) * Math.abs(s) ** e * (s > 0 ? up : down)
    return { p: [x, y + v, z], n: [0, s / Math.max(0.2, s > 0 ? up : down), c / Math.max(0.3, w)] }
  })
  const rings = shell.map(ring)
  for (let i = 0; i + 1 < rings.length; i++) {
    const lean = (shell[i + 1][1] - shell[i][1]) / (shell[i + 1][0] - shell[i][0])
    for (let k = 0; k < round; k++) {
      const a = rings[i][k], c = rings[i][(k + 1) % round], d = rings[i + 1][(k + 1) % round], e = rings[i + 1][k]
      for (const v of [a, c, d, a, d, e]) { const n = unit(v.n); b.vertex(v.p, [-lean * 0.7, n[1], n[2]], HEAD, 0) }
    }
  }
  for (const [i, way] of [[0, -1], [rings.length - 1, 1]] as const) for (let k = 1; k + 1 < round; k++) for (const j of [0, k, k + 1]) b.vertex(rings[i][j].p, [way, 0, 0], HEAD, 0)
  // A shallow diffuser below the retaining lip. The bevel still catches
  // light when the player sees the fixture almost exactly edge-on.
  const under = LAMP_LIGHT[1] + LENS_DEPTH / 2, glass: Stuff = { colour: [0.62, 0.64, 0.62], rough: 0.16, matter: MATTER.lens }
  const pane = (h: number, x: number, z: number): V3[] =>
    [[15.85 - x, h, -z], [15.85 + x, h, -z], [15.85 + x, h, z], [15.85 - x, h, z]]
  const rim = pane(under, 1.85, 1.12), face = pane(under - LENS_DEPTH, 1.55, 0.82)
  b.quad(face[0], face[1], face[2], face[3], [0, -1, 0], glass, [[0, 0], [1, 0], [1, 1], [0, 1]])
  for (const [i, nx, nz] of [[0, 0, -1], [1, 1, 0], [2, 0, 1], [3, -1, 0]]) {
    const j = (i + 1) % 4
    b.quad(rim[i], rim[j], face[j], face[i], [nx, -0.3 / LENS_DEPTH, nz], glass)
  }
  if (fine) {
    for (const [x, z, hx, hz] of [[15.85, -1.2, 1.95, 0.09], [15.85, 1.2, 1.95, 0.09], [13.95, 0, 0.09, 1.2], [17.75, 0, 0.09, 1.2]]) b.box([x, under, z], [hx, 0.1, hz], DULL)
    // The eye that turns it on at dusk.
    b.tube([[14.6, y + 0.6, 0, 0.36], [14.6, y + 1.0, 0, 0.36], [14.6, y + 1.12, 0, 0.22]], 10, { ...BLACK, colour: [0.05, 0.055, 0.06] }, { to: true })
    for (const x of [15.6, 16.1, 16.6, 17.1]) b.box([x, y + 0.6, 0], [0.05, 0.12, 1.0], HEAD)
  }
  return b.done()
}

/** What stays where a lamp stood, and is under it while it stands: its footing and the four bolts. */
function lampFoot(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 20 : 8
  b.tube([[0, -14, 0, 2.5], [0, 0.18, 0, 2.5], [0, 0.32, 0, 2.36]], sides, CONCRETE, { to: true })
  for (const x of [-1.32, 1.32]) for (const z of [-1.32, 1.32]) {
    b.tube([[x, 0.3, z, 0.13], [x, 1.02, z, 0.13]], fine ? 8 : 4, DULL, { to: true })
    if (fine) b.tube([[x, 0.64, z, 0.25], [x, 0.86, z, 0.25]], 6, ZINC, { from: true, to: true })
  }
  if (fine) b.tube([[0.2, 0.2, 0.1, 0.34], [0.2, 0.62, 0.1, 0.34]], 10, DULL)
  return b.done()
}

/** The cable left sticking out of a lamp's footing, where it arcs. */
function torn(): Float32Array<ArrayBuffer> {
  const b = new Build()
  b.tube([[0.2, 0.3, 0.1, 0.1], [0.35, 1.0, 0.2, 0.1], [0.9, 1.5, 0.5, 0.1], [1.5, 1.45, 0.6, 0.08]], 6, BLACK, { to: true })
  b.tube([[0.1, 0.3, 0.0, 0.08], [-0.1, 1.2, -0.3, 0.08], [-0.5, 1.7, -0.9, 0.07]], 6, { ...BLACK, colour: [0.25, 0.03, 0.025] }, { to: true })
  b.tube([[1.5, 1.45, 0.6, 0.05], [1.75, 1.35, 0.65, 0.05]], 5, { colour: [0.7, 0.32, 0.14], rough: 0.3, metal: 0.9 }, { to: true })
  return b.done()
}

const octagon = (flat: number, fine: boolean): [number, number][] => {
  const out: [number, number][] = [], far = flat / Math.cos(Math.PI / 8)
  for (let k = 0; k < 8; k++) {
    const a = Math.PI / 8 + (k * Math.PI) / 4
    if (!fine) { out.push([Math.cos(a) * far, Math.sin(a) * far]); continue }
    // Its corners are cut round, 1 1/2 in.
    for (const off of [-0.055, 0, 0.055]) { const d = off ? far * 0.985 : far * 0.976; out.push([Math.cos(a + off) * d, Math.sin(a + off) * d]) }
  }
  return out
}
const slab = (w: number, h: number, round = 0.18): [number, number][] => {
  const out: [number, number][] = []
  for (const [x, y, from] of [[1, 1, 0], [-1, 1, 1], [-1, -1, 2], [1, -1, 3]]) for (const t of [0, 0.5, 1]) {
    const a = (from + t) * (Math.PI / 2)
    out.push([x * (w - round) + Math.cos(a) * round, y * (h - round) + Math.sin(a) * round])
  }
  return out
}

/** Half a stop sign from flat to flat: 30 in. */
export const SIGN_HALF = 3.81
/** How high its middle is over the pavement, and its plaque's. */
export const SIGN_AT = 25
const PLAQUE_AT = 20.3

function stop(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 14 : 5, top = NOMINAL.stop + 2.2
  const face: Stuff = { colour: [1, 1, 1], rough: 0.38, matter: MATTER.atlas }, bare: Stuff = { ...ALUMINIUM, matter: MATTER.atlas }
  b.tube([[0, -6, 0, 0.31], [0, top, 0, 0.31]], sides, ZINC, { to: !fine })
  if (fine) {
    b.tube([[0, top - 0.05, 0, 0.37], [0, top + 0.28, 0, 0.36], [0, top + 0.4, 0, 0.2]], sides, DULL, { from: true, to: true })
    b.tube([[0, -0.1, 0, 0.44], [0, 1.6, 0, 0.44], [0, 1.7, 0, 0.34]], sides, DULL)
  }
  b.plate(octagon(SIGN_HALF, fine), [0.46, SIGN_AT, 0], 0.07, face, bare, ALUMINIUM, { w: SIGN_HALF * 2, h: SIGN_HALF * 2 }, ATLAS.stop, ATLAS.back)
  const plaque: Stuff = { ...face, matter: MATTER.plaque }, hidden: Stuff = { ...ALUMINIUM, matter: MATTER.plaque }
  b.plate(slab(2.29, 0.76), [0.46, PLAQUE_AT, 0], 0.06, plaque, hidden, hidden, { w: 4.58, h: 1.52 }, ATLAS.plaque, ATLAS.plaqueBack)
  if (fine) for (const y of [SIGN_AT - 2.7, SIGN_AT + 2.7]) {
    b.tube([[0.48, y, 0, 0.17], [0.56, y, 0, 0.17]], 6, ZINC, { to: true })
    b.box([0, y, 0], [0.4, 0.2, 0.44], DULL)
  }
  return b.done()
}

/** A street's plate: 9 in high, and 30 in long for a short name (an instance says how much longer). Its block's. */
export const PLATE = { w: 7.6, h: 2.3 } as const, BLOCK_PLATE = { w: 3.0, h: 1.2 } as const
/** How high over the pavement a corner's two names are held, the post going up through them. */
export const BLADES_AT = [29.5, 33.5] as const

/**
 * One street's name on the post over a stop sign: two plates with the post between them, and its block's over them.
 * They run along z, which is turned to lie along the street with the block's houses at +z, so the arrow of the face at
 * +x points left. The post's finial is on the upper one only.
 */
function blade(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 12 : 5
  b.tube([[0, -0.9, 0, 0.31], [0, 4, 0, 0.31]], sides, ZINC)
  if (fine) b.tube([[0, -0.1, 0, 0.42], [0, 0.26, 0, 0.42], [0, 0.34, 0, 0.32]], sides, DULL, { from: true })
  const enamel: Stuff = { colour: [1, 1, 1], rough: 0.34 }
  for (const [matter, size, y, left, right] of [[MATTER.name, PLATE, 1.5, PRINT.name, PRINT.name], [MATTER.block, BLOCK_PLATE, 3.36, PRINT.left, PRINT.right]] as const) {
    const bare: Stuff = { ...ALUMINIUM, matter }, print: Stuff = { ...enamel, matter }
    const out: [number, number][] = fine ? slab(size.w / 2, size.h / 2, 0.16) : [[size.w / 2, size.h / 2], [-size.w / 2, size.h / 2], [-size.w / 2, -size.h / 2], [size.w / 2, -size.h / 2]]
    b.plate(out, [0.335, y, 0], 0.022, print, bare, bare, size, left, left)
    b.plate(out, [-0.335, y, 0], 0.022, bare, print, bare, size, right, right)
    if (fine) for (const z of [-0.5, 0.5]) for (const x of [0.36, -0.36]) b.box([x, y - size.h * 0.38, z], [0.03, 0.06, 0.06], DULL)
  }
  const cap: Stuff = { ...DULL, matter: MATTER.cap }
  b.tube([[0, 3.95, 0, 0.36], [0, 4.2, 0, 0.36], [0, 4.3, 0, 0.16], [0, 4.5, 0, 0.14], [0, 4.62, 0, 0.27], [0, 4.8, 0, 0.27], [0, 4.92, 0, 0.12], [0, 5.35, 0, 0.03]], sides, cap, { from: true, to: true })
  return b.done()
}

/** Splinters and torn steel where a thing broke off: low enough to drive over, as a real break leaves them. */
function stub(r: number, high: number, s: Stuff, teeth: number): Float32Array<ArrayBuffer> {
  const b = new Build(), ring = Array.from({ length: teeth }, (_, k) => {
    const a = (k / teeth) * Math.PI * 2, h = high * (0.35 + 0.65 * Math.abs(Math.sin(k * 2.7 + 1.3)))
    return { a, h }
  })
  const on = (k: number, y: number, by = 1): V3 => { const v = ring[k % teeth]; return [Math.cos(v.a) * r * by, y, Math.sin(v.a) * r * by] }
  const pale: Stuff = s.matter === MATTER.wood ? { ...s, colour: [0.42, 0.3, 0.17] } : s
  for (let k = 0; k < teeth; k++) {
    const a = ring[k], c = ring[(k + 1) % teeth], n: V3 = unit(add(on(k, 0), on(k + 1, 0)))
    b.quad(on(k, -8), on(k + 1, -8), on(k + 1, c.h), on(k, a.h), n, s)
    b.quad(on(k, a.h), on(k + 1, c.h), on(k + 1, c.h * 0.4, 0.45), on(k, a.h * 0.4, 0.45), unit(add(scale(n, -0.6), [0, 1, 0])), pale)
    for (const v of [on(k, a.h * 0.4, 0.45), on(k + 1, c.h * 0.4, 0.45), [0, 0.2, 0] as V3]) b.vertex(v, [0, 1, 0], pale, 0)
  }
  return b.done()
}

/** How far under its top a wooden pole's crossarm hangs: where its line runs, under its insulators (bay/street_furniture.py): a sensed pole's wire leaves 4 cells under its top. */
export const armDrop = (high: number): number => (high === NOMINAL.pole ? 8.6 : 5.8)
/** Where along the crossarm its three lines are tied, in its own frame: the other insulators are spare. */
export const LINES_AT = [-11, 3.4, 11] as const
/** The groove of the insulator at `x` of the crossarm, where a line is tied. */
export const insulator = (high: number, x: number): V3 => [x, high - armDrop(high) + 1.45, 1.5]

/** A line's insulator, from over the arm to its head: four skirts, each a little wider than the one under it, and the groove (`insulator`). */
const SKIRTS = [[0.72, 0.16], [0.75, 0.44], [0.81, 0.46], [0.86, 0.22], [0.9, 0.5], [0.96, 0.52], [1.01, 0.24], [1.05, 0.57], [1.11, 0.59], [1.16, 0.26], [1.2, 0.63], [1.27, 0.64], [1.34, 0.33], [1.45, 0.25], [1.54, 0.34], [1.68, 0.3], [1.74, 0.12]] as const

/** A wooden pole: its crossarm hangs by `arm` under the top, its transformer on one side of those that have one. */
function pole(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 16 : 6, top = NOMINAL.pole
  b.tube([[0, -10, 0, 1.6], [0, 2, 0, 1.56], [0, top * 0.5, 0, 1.34], [0, top, 0, 1.08]], sides, WOOD, { to: true, stretch: [0, 0, 0.5, 1] })
  const y = top
  b.box([0, y, 1.5], [12, 0.58, 0.46], ARM_WOOD)
  if (fine) {
    const steel: Stuff = { ...DULL, stretch: 1, arm: true }, zinc: Stuff = { ...ZINC, stretch: 1, arm: true }
    for (const side of [1, -1]) {
      const way = unit([4.2 * side, 5, 0.0]), across = unit([5, -4.2 * side, 0])
      // Flat bar, its broad side to whoever looks along the line.
      b.box([2.5 * side, y - 3.0, 2.02], [0.17, 3.3, 0.035], zinc, across, way)
    }
    // Square washers, a bolt's head on each: through the pole, at the braces, and one spare.
    for (const [x, up] of [[0, 0], [4.7, -0.2], [-4.7, -0.2], [8.9, 0.06]]) {
      b.box([x, y + up, 1.99], [0.27, 0.27, 0.04], zinc)
      b.box([x, y + up, 2.1], [0.13, 0.13, 0.1], steel)
    }
    for (const x of [-11, -7.4, -3.4, 3.4, 7.4, 11]) {
      b.tube([[x, y - 0.85, 1.5, 0.1], [x, y - 0.6, 1.5, 0.1]], 6, steel, { from: true })
      b.tube([[x, y + 0.5, 1.5, 0.1], [x, y + 0.74, 1.5, 0.1]], 6, steel)
      b.tube(SKIRTS.map(([up, r]) => [x, y + up, 1.5, r] as const), 10, PORCELAIN, { to: true })
    }
    b.tube([[0, top - 0.1, 0, 1.12], [0, top + 0.12, 0, 1.0]], sides, { ...DULL, stretch: 1 }, { to: true })
    // The ground wire in its moulding, and a conduit that goes up from the street.
    b.box([-1.45, 15, 0.35], [0.08, 14, 0.16], { ...WOOD, colour: [0.2, 0.15, 0.1] })
    b.tube([[0.9, -6, -1.5, 0.3], [0.9, 30, -1.36, 0.3]], 8, { ...ZINC, rough: 0.6 }, { to: true })
    for (const at of [3, 12, 21, 29]) b.box([0.85, at, -1.4], [0.42, 0.12, 0.3], DULL)
    b.plate([[-0.3, -0.95], [0.3, -0.95], [0.3, 0.95], [-0.3, 0.95]], [1.53, 18, 0.15], 0.04, { ...ALUMINIUM, matter: MATTER.atlas }, ALUMINIUM, ALUMINIUM, { w: 0.6, h: 1.9 }, ATLAS.tag, ATLAS.tag)
  } else b.box([0, y + 1.1, 1.5], [11, 0.5, 0.16], PORCELAIN)
  // The transformer of those that have one.
  const can: Stuff = { colour: [0.3, 0.32, 0.31], rough: 0.5, metal: 0.1, stretch: 1, matter: MATTER.can }
  const cy = top - 23, cz = -3.7
  b.tube([[0, cy, cz, 2.0], [0, cy + 0.25, cz, 2.1], [0, cy + 8.2, cz, 2.1], [0, cy + 8.4, cz, 2.22], [0, cy + 8.8, cz, 2.2], [0, cy + 9.3, cz, 1.5]], fine ? 18 : 8, can, { from: true, to: true })
  if (fine) {
    for (const h of [1.6, 7]) b.box([0, cy + h, -1.6], [0.5, 0.35, 0.7], can)
    b.tube([[0.9, cy + 9.0, cz, 0.28], [0.9, cy + 9.6, cz, 0.42], [0.9, cy + 10.0, cz, 0.26], [0.9, cy + 10.4, cz, 0.36], [0.9, cy + 11, cz, 0.14]], 8, { ...can, colour: [0.2, 0.072, 0.04], rough: 0.25 }, { to: true })
    for (const x of [-0.9, 0, 0.9]) b.tube([[x, cy + 6, cz - 2.0, 0.22], [x, cy + 6, cz - 2.6, 0.2]], 6, { ...can, colour: [0.06, 0.06, 0.06] }, { to: true })
    b.box([0, cy + 3.4, cz - 2.12], [0.6, 0.5, 0.03], { ...can, colour: [0.7, 0.55, 0.06] })
  }
  return b.done()
}

/** A steel pole of the trolley wires: thick, plain, with the bands its span wires hold to. */
function steelPole(fine: boolean): Float32Array<ArrayBuffer> {
  const b = new Build(), sides = fine ? 18 : 6, top = NOMINAL.steelPole
  const paint: Stuff = { colour: [0.2, 0.205, 0.2], rough: 0.55, metal: 0.3 }
  b.tube([[0, -10, 0, 1.6], [0, 30, 0, 1.5], [0, 30.6, 0, 1.36], [0, 62, 0, 1.26], [0, 62.6, 0, 1.1], [0, top, 0, 1.0]], sides, paint, { to: !fine, stretch: [0, 0, 0, 0, 0, 1] })
  if (fine) {
    b.tube([[0, -1, 0, 2.2], [0, 0.9, 0, 2.1], [0, 1.5, 0, 1.62]], sides, paint)
    b.tube([[0, top, 0, 1.1], [0, top + 0.35, 0, 1.05], [0, top + 0.9, 0, 0.5], [0, top + 1.0, 0, 0.2]], sides, { ...paint, stretch: 1 }, { from: true, to: true })
    for (const y of [57, 66]) {
      b.tube([[0, y - 0.3, 0, 1.46], [0, y + 0.3, 0, 1.46]], sides, DULL, { from: true, to: true })
      b.box([1.6, y, 0], [0.3, 0.2, 0.2], DULL)
    }
    b.box([-1.52, 6, 0], [0.06, 1.2, 0.6], DULL)
  }
  return b.done()
}

export const SHAPES = ['lamp', 'lampFoot', 'torn', 'stop', 'stopStub', 'blade', 'pole', 'poleStub', 'steelPole'] as const
export type Shape = (typeof SHAPES)[number]
export interface Mesh { words: Float32Array<ArrayBuffer>; /** First vertex and how many, near and far. */ ranges: Record<Shape, readonly [readonly [number, number], readonly [number, number]]> }

/** Every shape, near and far, one after another in one buffer. */
export function furnitureMesh(): Mesh {
  const make: Record<Shape, (fine: boolean) => Float32Array<ArrayBuffer>> = {
    lamp, lampFoot, torn, stop, blade, pole, steelPole, stopStub: () => stub(0.31, 0.7, ZINC, 9), poleStub: () => stub(1.56, 2.0, WOOD, 17),
  }
  const parts: Float32Array<ArrayBuffer>[] = [], ranges = {} as Record<Shape, [[number, number], [number, number]]>
  let at = 0
  for (const shape of SHAPES) {
    ranges[shape] = [true, false].map((fine) => {
      const words = make[shape](fine), n = words.length / VERTEX_WORDS
      parts.push(words)
      at += n
      return [at - n, n]
    }) as [[number, number], [number, number]]
  }
  const words = new Float32Array(at * VERTEX_WORDS)
  let o = 0
  for (const p of parts) { words.set(p, o); o += p.length }
  return { words, ranges }
}

// ── The lettering ──────────────────────────────────────────────────────────
/** Road signs' letters as one line each, in a cap ten high: drawn with a round-cornered stroke, they look like the
 * highway alphabet's on any machine, whatever fonts it has. Each is its width and its path. */
const LETTERS: Record<string, readonly [number, string]> = {
  A: [6, 'M0 10L3 0L6 10M1.1 6.7H4.9'],
  B: [5.6, 'M0 0V10H3A2.6 2.65 0 0 0 3 4.7H0M3 4.7A2.35 2.35 0 0 0 3 0H0'],
  C: [5.4, 'M5.4 2.7A2.7 2.7 0 0 0 0 2.7V7.3A2.7 2.7 0 0 0 5.4 7.3'],
  D: [5.4, 'M0 0H2.4A3 3 0 0 1 5.4 3V7A3 3 0 0 1 2.4 10H0Z'],
  E: [4.8, 'M4.8 0H0V10H4.8M0 4.8H4'],
  F: [4.8, 'M4.8 0H0V10M0 4.8H4'],
  G: [5.4, 'M5.4 2.7A2.7 2.7 0 0 0 0 2.7V7.3A2.7 2.7 0 0 0 5.4 7.3V5.4H3'],
  H: [5.4, 'M0 0V10M5.4 0V10M0 4.8H5.4'],
  I: [0, 'M0 0V10'],
  J: [4.6, 'M4.6 0V7.7A2.3 2.3 0 0 1 0 7.7V7'],
  K: [5.6, 'M0 0V10M5.4 0L0 6.2M1.9 4.1L5.6 10'],
  L: [4.6, 'M0 0V10H4.6'],
  M: [6.6, 'M0 10V0L3.3 6.5L6.6 0V10'],
  N: [5.4, 'M0 10V0L5.4 10V0'],
  O: [5.6, 'M0 2.8A2.8 2.8 0 0 1 5.6 2.8V7.2A2.8 2.8 0 0 1 0 7.2Z'],
  P: [5.5, 'M0 10V0H2.8A2.7 2.7 0 0 1 2.8 5.4H0'],
  Q: [5.8, 'M0 2.8A2.8 2.8 0 0 1 5.6 2.8V7.2A2.8 2.8 0 0 1 0 7.2ZM3.4 7.4L5.8 10.2'],
  R: [5.7, 'M0 10V0H2.8A2.7 2.7 0 0 1 2.8 5.4H0M2.9 5.4L5.7 10'],
  S: [5.3, 'M5.2 2.5A2.6 2.5 0 0 0 0 2.5C0 5.3 5.3 4.5 5.3 7.4A2.65 2.6 0 0 1 0 7.4'],
  T: [5.4, 'M0 0H5.4M2.7 0V10'],
  U: [5.4, 'M0 0V7.2A2.7 2.8 0 0 0 5.4 7.2V0'],
  V: [5.8, 'M0 0L2.9 10L5.8 0'],
  W: [8.2, 'M0 0L2 10L4.1 1L6.2 10L8.2 0'],
  X: [5.6, 'M0 0L5.6 10M5.6 0L0 10'],
  Y: [5.6, 'M0 0L2.8 5L5.6 0M2.8 5V10'],
  Z: [5.2, 'M0 0H5.2L0 10H5.2'],
  0: [5.2, 'M0 2.7A2.6 2.7 0 0 1 5.2 2.7V7.3A2.6 2.7 0 0 1 0 7.3Z'],
  1: [1.8, 'M0 2L1.8 0V10'],
  2: [5.2, 'M0 2.6A2.6 2.6 0 0 1 5.2 2.6C5.2 5 .6 7.4 0 10H5.2'],
  3: [5.2, 'M0 2.3A2.4 2.3 0 0 1 4.8 2.3A2.4 2.4 0 0 1 2.2 4.7H2.5A2.65 2.65 0 0 1 2.5 10A2.6 2.5 0 0 1 0 7.6'],
  4: [5.6, 'M4.2 10V0L0 7H5.6'],
  5: [5.2, 'M4.8 0H.7L.3 4.7C1 4.1 1.8 3.9 2.6 3.9A2.6 3 0 0 1 2.6 10A2.6 2.5 0 0 1 0 7.8'],
  6: [5.2, 'M4.9 2.3A2.45 2.3 0 0 0 0 2.6V7A2.6 3 0 0 0 5.2 7A2.6 2.8 0 0 0 0 7'],
  7: [5.2, 'M0 0H5.2L1.8 10'],
  8: [5.4, 'M2.7 4.7A2.35 2.35 0 0 1 2.7 0A2.35 2.35 0 0 1 2.7 4.7A2.65 2.65 0 0 1 2.7 10A2.65 2.65 0 0 1 2.7 4.7'],
  9: [5.2, 'M.3 7.7A2.45 2.3 0 0 0 5.2 7.4V3A2.6 3 0 0 0 0 3A2.6 2.8 0 0 0 5.2 3'],
  '-': [3, 'M0 5H3'],
  "'": [0, 'M0 -.3V2.7'],
  '.': [0, 'M0 9V10.4'],
}
type Ink = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
const spell = (word: string) => [...word.toUpperCase()].map((c) => (c === ' ' ? null : LETTERS[c] ?? LETTERS['-']))
const gapOf = (weight: number) => weight * 1.32
/** How wide a word is in those letters, its capitals `high` tall over all. */
export function wordWidth(word: string, high: number, weight = 1.5): number {
  const all = spell(word)
  let wide = weight
  for (let i = 0; i < all.length; i++) wide += (all[i]?.[0] ?? 2.2) + (i + 1 < all.length ? gapOf(weight) + (all[i] ? 0 : 0.6) : 0)
  return (wide * high) / (10 + weight)
}
/** Writes a word in those letters about a point, `high` tall, no wider than `most`: it is made narrower, not smaller. */
export function letter(ink: Ink, word: string, x: number, y: number, high: number, most: number, colour: string, weight = 1.5): void {
  const gap = gapOf(weight), all = spell(word), tall = high / (10 + weight), wide = wordWidth(word, 10 + weight, weight), narrow = Math.min(1, most / (wide * tall))
  ink.save()
  ink.translate(x, y)
  ink.scale(tall * narrow, tall)
  ink.translate(-wide / 2 + weight / 2, -5)
  ink.strokeStyle = colour
  ink.lineWidth = weight
  ink.lineJoin = 'miter'
  ink.miterLimit = 3
  ink.lineCap = 'butt'
  for (const l of all) {
    if (l) ink.stroke(new Path2D(l[1]))
    ink.translate((l?.[0] ?? 2.8) + gap, 0)
  }
  ink.restore()
}

/** How high a street's name stands on its plate, and how much longer than the least plate it needs (cells). */
const NAME_HIGH = 1.42, NAME_STROKE = 1.45
export const plateLength = (name: string): number => Math.max(1, Math.min(1.75, (wordWidth(name, NAME_HIGH, NAME_STROKE) + 1.5) / PLATE.w))

/** Prints a street's plate and its block's in a slot of `w` by `h`: black on white enamel with a black line round it. */
export function paintName(ink: Ink, x: number, y: number, w: number, h: number, name: string, block: number): void {
  ink.fillStyle = WHITE
  ink.fillRect(x, y, w, h)
  const part = (at: Patch, wide: number, high: number, paint: () => void) => {
    ink.save()
    // In cells, from its middle.
    ink.translate(x + ((at[0] + at[2]) / 2) * w, y + ((at[1] + at[3]) / 2) * h)
    ink.scale(((at[2] - at[0]) * w) / wide, ((at[3] - at[1]) * h) / high)
    ink.strokeStyle = ink.fillStyle = INK
    paint()
    ink.restore()
  }
  const line = (wide: number, high: number, in_: number, thick: number) => { ink.lineWidth = thick; ink.beginPath(); ink.roundRect(-wide / 2 + in_, -high / 2 + in_, wide - 2 * in_, high - 2 * in_, 0.13); ink.stroke() }
  const long = PLATE.w * plateLength(name)
  part(PRINT.name, long, PLATE.h, () => { line(long, PLATE.h, 0.15, 0.06); letter(ink, name, 0, 0.02, NAME_HIGH, long - 1.0, INK, NAME_STROKE) })
  if (block) for (const [at, way] of [[PRINT.left, -1], [PRINT.right, 1]] as const) part(at, BLOCK_PLATE.w, BLOCK_PLATE.h, () => {
    line(BLOCK_PLATE.w, BLOCK_PLATE.h, 0.1, 0.05)
    letter(ink, String(block), -way * 0.38, 0.02, 0.76, 1.7, INK, 1.6)
    ink.scale(way, 1)
    ink.lineWidth = 0.1
    ink.beginPath(); ink.moveTo(0.62, 0); ink.lineTo(1.06, 0); ink.stroke()
    ink.beginPath(); ink.moveTo(1.3, 0); ink.lineTo(1.0, -0.2); ink.lineTo(1.0, 0.2); ink.fill()
  })
}

const RED = '#c4161f', WHITE = '#f4f5ef', INK = '#15161a'
/** The faces of the signs, painted once. 2048 by 1024: a 30 in plate is 0.75 mm a texel. */
export function paintAtlas(ink: Ink, w: number, h: number): void {
  ink.fillStyle = '#85878a'
  ink.fillRect(0, 0, w, h)
  const area = (p: Patch) => ({ x: p[0] * w, y: p[1] * h, w: (p[2] - p[0]) * w, h: (p[3] - p[1]) * h })
  {
    const { x, y, w: s } = area(ATLAS.stop), mid = x + s / 2, down = y + s / 2
    const eight = (flat: number) => {
      const far = flat / Math.cos(Math.PI / 8)
      ink.beginPath()
      for (let k = 0; k < 8; k++) { const a = Math.PI / 8 + (k * Math.PI) / 4; ink.lineTo(mid + Math.cos(a) * far, down + Math.sin(a) * far) }
      ink.closePath()
    }
    ink.fillStyle = WHITE
    ink.fillRect(x, y, s, s)
    ink.fillStyle = RED
    eight((s / 2) * (1 - 0.054))
    ink.fill()
    // Ten inches of thirty, the word four fifths of the plate across.
    letter(ink, 'STOP', mid, down, s * 0.345, s * 0.81, WHITE, 1.72)
    ink.fillStyle = '#7c7d7c'
    for (const at of [-0.355, 0.355]) { ink.beginPath(); ink.arc(mid, down + at * s, s * 0.012, 0, 7); ink.fill() }
  }
  {
    const { x, y, w: wide, h: high } = area(ATLAS.plaque)
    ink.fillStyle = WHITE
    ink.fillRect(x, y, wide, high)
    ink.fillStyle = RED
    const edge = high * 0.075
    ink.beginPath(); ink.roundRect(x + edge, y + edge, wide - 2 * edge, high - 2 * edge, high * 0.1); ink.fill()
    letter(ink, 'ALL WAY', x + wide / 2, y + high / 2, high * 0.56, wide * 0.84, WHITE, 1.7)
  }
  {
    // A sign's back: bare aluminium with the mill's faint grain, and what people stick on it.
    const { x, y, w: s, h: t } = area(ATLAS.back)
    ink.fillStyle = '#b9bcbe'
    ink.fillRect(x, y, s, t)
    for (let i = 0; i < 240; i++) {
      const at = (i * 0.618034) % 1
      ink.fillStyle = `rgba(${i % 2 ? '255,255,255' : '60,64,70'},${0.02 + 0.03 * ((i * 0.37) % 1)})`
      ink.fillRect(x + at * s, y, 1 + (i % 3), t)
    }
    const put = (u: number, v: number, ww: number, hh: number, turn: number, paint: () => void) => {
      ink.save(); ink.translate(x + u * s, y + v * t); ink.rotate(turn); ink.scale(ww * s, hh * t); paint(); ink.restore()
    }
    put(0.3, 0.36, 0.13, 0.09, -0.16, () => { ink.fillStyle = '#e9e4d4'; ink.fillRect(-1, -1, 2, 2); ink.fillStyle = '#20242c'; ink.fillRect(-0.8, -0.35, 1.6, 0.22); ink.fillRect(-0.8, 0.15, 1.1, 0.22) })
    put(0.68, 0.3, 0.07, 0.07, 0.2, () => { ink.fillStyle = '#e0b21c'; ink.beginPath(); ink.arc(0, 0, 1, 0, 7); ink.fill(); ink.fillStyle = '#1b1d22'; ink.beginPath(); ink.arc(0, 0, 0.5, 0, 7); ink.fill() })
    put(0.64, 0.63, 0.1, 0.12, 0.09, () => { ink.fillStyle = '#1f6f78'; ink.fillRect(-1, -1, 2, 2); ink.fillStyle = '#e8a08a'; ink.beginPath(); ink.moveTo(-0.7, 0.7); ink.lineTo(0, -0.7); ink.lineTo(0.7, 0.7); ink.fill() })
    ink.fillStyle = ink.strokeStyle = '#1c1d22'
    letter(ink, 'SF 2 19', x + s * 0.36, y + t * 0.74, t * 0.035, s * 0.2, '#3a3d42', 1.3)
  }
  {
    const { x, y, w: s, h: t } = area(ATLAS.plaqueBack)
    ink.fillStyle = '#b9bcbe'
    ink.fillRect(x, y, s, t)
  }
  {
    // The number plate on a pole: black on aluminium, read from the pavement.
    const { x, y, w: s, h: t } = area(ATLAS.tag)
    ink.fillStyle = '#d6d2bf'
    ink.fillRect(x, y, s, t)
    ink.strokeStyle = '#2a2b2c'
    ink.lineWidth = s * 0.03
    ink.strokeRect(x + s * 0.05, y + t * 0.04, s * 0.9, t * 0.92)
    letter(ink, '374', x + s / 2, y + t * 0.3, t * 0.3, s * 0.72, '#1d1e20')
    letter(ink, '218', x + s / 2, y + t * 0.7, t * 0.3, s * 0.72, '#1d1e20')
  }
}

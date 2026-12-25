// Opaque SF tree templates (#2647). Right-handed, +y up. The instance supplies the
// surveyed radii and height in cells. Transform normals by the inverse transpose.
export type TreeLod = 0 | 1 | 2
export type LobeForm = 'broadleaf' | 'plane' | 'ficus' | 'gum' | 'cypress'
export type PalmForm = 'fan' | 'feather'
export const TRIANGLE_CAPS = { lobe: [160, 64, 24], palm: [220, 96, 36], stem: [64, 28, 16] } as const

/** Unindexed triangle list. Two float32x4 attributes: position.xyz, ambient
 * visibility, normal.xyz, clumpIndex (exact integer 0..31, identical at all
 * three corners). Stems don't tear. They use zero in the last lane. */
export const VERTEX_WORDS = 8
export type TreeMesh = Float32Array<ArrayBuffer>
const TRI_WORDS = 3 * VERTEX_WORDS
type V3 = [number, number, number]
const origin: V3 = [0, 0, 0]
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const unit = (a: V3) => scale(a, 1 / Math.hypot(...a))
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const centre = (points: V3[]) => scale(points.reduce(add), 1 / points.length)
// Fixed variation per corner or frond, independent of generation order and LOD.
const variation = (i: number) => (Math.imul(i + 17, 0x9e3779b9) >>> 0) / 2 ** 32

class Build {
  private words: TreeMesh
  private used = 0

  constructor(cap: number) {
    this.words = new Float32Array(cap * TRI_WORDS)
  }

  // Wind around an interior point (the individual blade's centre for palms).
  face(a: V3, b: V3, c: V3, inside: V3, clump: number, ao: (p: V3) => number, round = false): void {
    let n = unit(cross(sub(b, a), sub(c, a)))
    if (dot(n, sub(a, inside)) < 0) {
      n = scale(n, -1)
      const swap = b; b = c; c = swap
    }
    for (const p of [a, b, c]) {
      // Blend 38% flat facet normal + 62% smooth outward vertex normal (biased subtly upward for sunlit canopy wrap)
      // so crowns read as one cohesive Plaster & Chrome sunlit foliage volume with subtle facets, never harsh pyramids.
      const smooth = round ? unit(add(unit(p), [0, 0.16, 0])) : n
      const normal = round ? unit(add(scale(n, 0.38), scale(smooth, 0.62))) : n
      this.words.set([...p, ao(p), ...normal, clump], this.used)
      this.used += VERTEX_WORDS
    }
  }

  done(): TreeMesh { return this.words.slice(0, this.used) }
}

/** CPU reference for the per-instance live mask. Copy only whole triangles,
 * so clearing even bit 31 leaves no collapsed faces or dangling indices. */
export function collapseMeshByMask(mesh: TreeMesh, clumpMask32: number): TreeMesh {
  const out = new Float32Array(mesh.length)
  let used = 0
  for (let i = 0; i < mesh.length; i += TRI_WORDS) {
    if ((clumpMask32 >>> mesh[i + 7]) & 1) {
      out.set(mesh.subarray(i, i + TRI_WORDS), used)
      used += TRI_WORDS
    }
  }
  return out.slice(0, used)
}

const PHI = (1 + Math.sqrt(5)) / 2
const ICO_VERTS: readonly V3[] = ([
  [-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0],
  [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI],
  [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1],
] as V3[]).map(unit)
const ICO_FACES: readonly (readonly [number, number, number])[] = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
]

interface UnitSphereTopo {
  readonly verts: readonly V3[]
  readonly faces: readonly (readonly [number, number, number])[]
  readonly clumps: readonly number[]
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
const CLUMP_DIRS: readonly V3[] = Array.from({ length: 32 }, (_, i): V3 => {
  const y = 1 - ((i + 0.5) * 2) / 32
  const r = Math.sqrt(Math.max(0, 1 - y * y))
  const theta = GOLDEN_ANGLE * i
  return [Math.cos(theta) * r, y, Math.sin(theta) * r]
})

function assignClumps(verts: readonly V3[], faces: readonly (readonly [number, number, number])[], ensureAll32: boolean): number[] {
  const dirs = faces.map(([a, b, c]) => unit(add(add(verts[a], verts[b]), verts[c])))
  const clumps = dirs.map((d) => {
    let best = 0, bestDot = -Infinity
    for (let id = 0; id < 32; id++) {
      const s = dot(d, CLUMP_DIRS[id])
      if (s > bestDot) { bestDot = s; best = id }
    }
    return best
  })
  if (ensureAll32) {
    const counts = new Uint16Array(32)
    for (const id of clumps) counts[id]++
    for (let id = 0; id < 32; id++) {
      if (counts[id] > 0) continue
      let pick = -1, bestDot = -Infinity
      for (let f = 0; f < dirs.length; f++) {
        if (counts[clumps[f]] < 2) continue
        const s = dot(dirs[f], CLUMP_DIRS[id])
        if (s > bestDot) { bestDot = s; pick = f }
      }
      if (pick >= 0) {
        counts[clumps[pick]]--
        clumps[pick] = id
        counts[id]++
      }
    }
  }
  return clumps
}

function buildSubdividedIco(): UnitSphereTopo {
  const verts: V3[] = ICO_VERTS.slice()
  const midCache = new Map<number, number>()
  const midpoint = (u: number, v: number): number => {
    const key = u < v ? u * 64 + v : v * 64 + u
    const hit = midCache.get(key)
    if (hit !== undefined) return hit
    const idx = verts.length
    verts.push(unit(add(verts[u], verts[v])))
    midCache.set(key, idx)
    return idx
  }
  const faces: [number, number, number][] = []
  for (const [a, b, c] of ICO_FACES) {
    const ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a)
    faces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca])
  }
  return { verts, faces, clumps: assignClumps(verts, faces, true) }
}

/** Spherical pentakis dodecahedron (60 equilateral-ish faces, 32 vertices): pure icosahedral L1 bridge between L0 (80) and L2 (20). */
function buildPentakisDodeca(): UnitSphereTopo {
  const verts: V3[] = ICO_VERTS.slice()
  for (const [a, b, c] of ICO_FACES) verts.push(unit(add(add(ICO_VERTS[a], ICO_VERTS[b]), ICO_VERTS[c])))
  const faces: [number, number, number][] = []
  for (let v = 0; v < 12; v++) {
    const ring: { f: number; next: number; prev: number }[] = []
    for (let f = 0; f < ICO_FACES.length; f++) {
      const [a, b, c] = ICO_FACES[f]
      if (a === v) ring.push({ f, next: b, prev: c })
      else if (b === v) ring.push({ f, next: c, prev: a })
      else if (c === v) ring.push({ f, next: a, prev: b })
    }
    const ordered = [ring[0]]
    while (ordered.length < ring.length) {
      const prevVert = ordered[ordered.length - 1].prev
      const step = ring.find(item => item.next === prevVert)
      if (!step) break
      ordered.push(step)
    }
    for (let k = 0; k < ordered.length; k++) {
      const f0 = ordered[k].f, f1 = ordered[(k + 1) % ordered.length].f
      faces.push([v, 12 + f0, 12 + f1])
    }
  }
  return { verts, faces, clumps: assignClumps(verts, faces, false) }
}

const LOBE_TOPO: readonly [UnitSphereTopo, UnitSphereTopo, UnitSphereTopo] = [
  buildSubdividedIco(),
  buildPentakisDodeca(),
  { verts: ICO_VERTS, faces: ICO_FACES, clumps: assignClumps(ICO_VERTS, ICO_FACES, false) },
]

// Seven broad asymmetric foliage-cluster puffs (cosine lobes spanning multiple faces) so sculpted crowns read
// as billowy organic leaf pillows without spiky tufts, latitude rings, or pinhole seams.
const LOBE_PUFFS: readonly { readonly dir: V3; readonly exp: number; readonly amp: number }[] = [
  { dir: unit([0.14, 0.94, 0.31]), exp: 2.2, amp: 0.14 },
  { dir: unit([-0.82, 0.44, 0.36]), exp: 2.5, amp: 0.13 },
  { dir: unit([0.78, 0.32, -0.54]), exp: 2.5, amp: 0.13 },
  { dir: unit([-0.24, 0.28, -0.93]), exp: 2.6, amp: 0.12 },
  { dir: unit([0.86, -0.18, 0.48]), exp: 2.7, amp: 0.11 },
  { dir: unit([-0.74, -0.34, -0.58]), exp: 2.6, amp: 0.11 },
  { dir: unit([0.08, -0.78, 0.62]), exp: 2.4, amp: 0.08 },
]

/** Watertight subdivided icosphere sculpted into soft asymmetric foliage pillows.
 * L0 = 80 tris (1x icosphere), L1 = 60 tris (pentakis dodecahedron), L2 = 20 tris (icosahedron). */
export function lobeMesh(form: LobeForm, lod: TreeLod): TreeMesh {
  const topo = LOBE_TOPO[lod]
  const b = new Build(TRIANGLE_CAPS.lobe[lod])
  // Plane and broadleaf share a template; all five forms share L2 so distant instances batch into one draw.
  const dense = lod !== 2 && form === 'ficus'
  const gum = lod !== 2 && form === 'gum'
  const cypress = lod !== 2 && form === 'cypress'
  const displaced: V3[] = topo.verts.map((u) => {
    let puff = 0
    for (let k = 0; k < LOBE_PUFFS.length; k++) {
      const p = LOBE_PUFFS[k]
      // Gum clusters hang slightly lower and looser; cypress tapers softly toward its upper spire.
      const dy = gum ? -0.14 : cypress ? 0.12 : 0
      const dir = dy ? unit(add(p.dir, [0, dy, 0])) : p.dir
      const align = dot(u, dir)
      if (align > 0) puff += p.amp * (align ** p.exp)
    }
    let base = dense ? 0.805 : gum ? 0.765 : 0.78
    let ampScale = gum ? 1.16 : cypress ? 0.96 : 1.0
    const underTuck = u[1] < -0.35 ? -0.045 * (-u[1] - 0.35) : 0
    const crownLift = u[1] > 0.25 ? (cypress ? 0.05 : 0.025) * (u[1] - 0.25) : 0
    const shoulder = dense ? 0.028 * (1 - u[1] * u[1]) : cypress ? -0.025 * (1 - u[1] * u[1]) : 0
    const r = Math.max(0.76, Math.min(0.99, base + puff * ampScale + underTuck + crownLift + shoulder))
    return scale(u, r)
  })
  const ao = (p: V3) => {
    const r = Math.hypot(...p)
    const up = Math.max(0, Math.min(1, p[1] * 0.5 + 0.5))
    const crest = Math.max(0, Math.min(1, (r - 0.76) / 0.23))
    return Math.max(0.36, Math.min(1.0, 0.38 + 0.44 * up + 0.18 * crest - (dense ? 0.04 : 0)))
  }
  for (let f = 0; f < topo.faces.length; f++) {
    const [ia, ib, ic] = topo.faces[f]
    b.face(displaced[ia], displaced[ib], displaced[ic], origin, topo.clumps[f], ao, true)
  }
  return b.done()
}

/** Three whorls around the stem tip at (0,0,0), in crown radii. Each bit owns
 * one closed blade. Keep a subset of the same headings at lower detail. */
export function palmMesh(form: PalmForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.palm[lod]), fan = form === 'fan'
  const ao = (p: V3) => 0.42 + 0.46 * Math.hypot(...p) + 0.1 * p[1]
  for (const [start, count, reach, rise] of [[0, 8, 0.48, 0.76], [8, 12, 0.94, 0.1], [20, 12, 0.76, -0.48]]) {
    for (let i = 0; i < count; i += 1 << lod) {
      const id = start + i, angle = 2 * Math.PI * (i / count + variation(start))
      const x = Math.cos(angle), z = Math.sin(angle)
      const length = reach * (0.91 + 0.09 * variation(id))
      const height = rise + 0.12 * (variation(3 * id) - 0.5)
      const at = (t: number, up: number, side: number): V3 =>
        [x * length * t - z * side, height * t + up, z * length * t + x * side]
      const tip = at(1, 0, 0)
      // A fan spreads near the end of its stalk. A feather arches earlier
      // and narrows along a longer, drooping outer section.
      const t = fan ? 0.77 : 0.48, arch = fan ? 0.12 : 0.23
      const width = (fan ? 0.19 : 0.105) * (1 + lod * 0.45)
      const left = at(t, arch * 0.65, -width), right = at(t, arch * 0.65, width)
      const ridge = at(t, arch, 0)
      const inside = centre(lod === 2 ? [origin, left, right, tip] : [origin, left, right, tip, ridge])
      for (const edge of [left, right]) {
        b.face(origin, edge, tip, inside, id, ao)
        if (lod !== 2) {
          b.face(origin, ridge, edge, inside, id, ao)
          b.face(ridge, tip, edge, inside, id, ao)
        }
      }
      if (lod === 2) {
        b.face(origin, left, right, inside, id, ao)
        b.face(left, right, tip, inside, id, ao)
      }
    }
  }
  return b.done()
}

/** Closed stem, foot y=0, tip y=1, in units of the surveyed stem radius.
 * Palms keep a nearly straight shaft. Other forms flare into fluted roots. */
export function stemMesh(form: LobeForm | PalmForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.stem[lod]), sides = [10, 7, 4][lod]
  const palm = lod !== 2 && (form === 'fan' || form === 'feather')
  const ring = (y: number, radius: number, flute = 0) => Array.from({ length: sides }, (_, i): V3 => {
    const angle = 2 * Math.PI * i / sides, r = radius + (i % 2) * flute
    return [r * Math.cos(angle), y, r * Math.sin(angle)]
  })
  const rings = [ring(0, 1, lod === 0 && !palm ? 0.28 : 0)]
  if (lod === 0) rings.push(ring(0.2, palm ? 0.96 : 0.93))
  const top = ring(1, palm ? 0.84 : 0.55)
  rings.push(top)
  const inside: V3 = [0, 0.5, 0], ao = (p: V3) => 0.65 + 0.25 * p[1]
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides
    b.face(origin, rings[0][i], rings[0][next], inside, 0, ao)
    b.face([0, 1, 0], top[i], top[next], inside, 0, ao)
    for (let j = 0; j + 1 < rings.length; j++) {
      const a = rings[j], c = rings[j + 1]
      b.face(a[i], a[next], c[next], inside, 0, ao)
      b.face(a[i], c[next], c[i], inside, 0, ao)
    }
  }
  return b.done()
}

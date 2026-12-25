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

  // Wind around an interior point (the individual blade's centre for palms, or sub-puff centre for multi-puff lobes).
  face(a: V3, b: V3, c: V3, inside: V3, clump: number, ao: (p: V3) => number, round = false): void {
    let n = unit(cross(sub(b, a), sub(c, a)))
    if (dot(n, sub(a, inside)) < 0) {
      n = scale(n, -1)
      const swap = b; b = c; c = swap
    }
    for (const p of [a, b, c]) {
      let normal = n
      if (round) {
        // Blend 35% flat facet normal + 35% sub-puff outward normal + 30% overall lobe outward-upward normal
        // so each leaf puff catches crisp Plaster & Chrome facets while the whole crown wraps smoothly in sunlight.
        const puffOut = unit(sub(p, inside))
        const lobeUp = unit([p[0], p[1] + 0.25, p[2]])
        normal = unit(add(add(scale(n, 0.35), scale(puffOut, 0.35)), scale(lobeUp, 0.30)))
      }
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

// Four balanced tetrahedral directions partitioning each 20-face sub-puff into 4 contiguous 5-face clumps.
const TET_DIRS: readonly V3[] = ([
  [1, 1, 1], [-1, -1, 1], [-1, 1, -1], [1, -1, -1],
] as V3[]).map(unit)

const ICO_QUADRANTS: readonly number[] = (() => {
  const dirs = ICO_FACES.map(([a, b, c]) => unit(add(add(ICO_VERTS[a], ICO_VERTS[b]), ICO_VERTS[c])))
  const q = dirs.map((d) => {
    let best = 0, bestDot = -Infinity
    for (let k = 0; k < 4; k++) {
      const s = dot(d, TET_DIRS[k])
      if (s > bestDot) { bestDot = s; best = k }
    }
    return best
  })
  const counts = [0, 0, 0, 0]
  for (const id of q) counts[id]++
  for (let k = 0; k < 4; k++) {
    if (counts[k] > 0) continue
    let pick = -1, bestDot = -Infinity
    for (let f = 0; f < dirs.length; f++) {
      if (counts[q[f]] < 2) continue
      const s = dot(dirs[f], TET_DIRS[k])
      if (s > bestDot) { bestDot = s; pick = f }
    }
    if (pick >= 0) { counts[q[pick]]--; q[pick] = k; counts[k]++ }
  }
  return q
})()

interface PuffSpec {
  readonly center: V3
  readonly radius: number
  readonly yaw: number
  readonly pitch: number
}

// 8 asymmetric overlapping organic leaf-cluster puffs for LOD 0 (8 x 20 = 160 tris, 8 x 4 = 32 clump IDs):
// 1 slightly larger central/upper anchor puff + 7 outer organic foliage boughs breaking up any smooth egg silhouette.
const L0_PUFFS: readonly PuffSpec[] = [
  { center: [0.03, 0.14, -0.02], radius: 0.51, yaw: 0.21, pitch: 0.14 },  // central/upper core anchor
  { center: [0.14, 0.45, 0.21], radius: 0.44, yaw: 1.07, pitch: -0.28 },  // high crown-north pillow
  { center: [-0.44, 0.23, 0.17], radius: 0.44, yaw: 2.15, pitch: 0.31 },  // upper-west bough
  { center: [0.41, 0.17, -0.26], radius: 0.45, yaw: 3.18, pitch: -0.19 }, // upper-east-south bough
  { center: [-0.13, 0.13, -0.47], radius: 0.43, yaw: 4.02, pitch: 0.24 }, // mid-south cluster
  { center: [0.41, -0.21, 0.27], radius: 0.42, yaw: 4.91, pitch: -0.35 }, // lower-NE overhanging tuft
  { center: [-0.38, -0.24, -0.26], radius: 0.42, yaw: 5.58, pitch: 0.27 },// lower-SW overhanging tuft
  { center: [0.05, -0.41, 0.23], radius: 0.40, yaw: 0.78, pitch: -0.22 }, // lower-front skirt puff
]

// 3 overlapping 20-face puffs for LOD 1 (3 x 20 = 60 tris <= 64 cap) preserving the asymmetric multi-cluster outline.
const L1_PUFFS: readonly PuffSpec[] = [
  { center: [0.08, 0.32, 0.08], radius: 0.56, yaw: 0.45, pitch: 0.18 },
  { center: [-0.32, -0.10, -0.22], radius: 0.54, yaw: 2.38, pitch: -0.24 },
  { center: [0.31, -0.14, 0.18], radius: 0.54, yaw: 4.19, pitch: 0.21 },
]

// 1 gently sculpted 20-face icosahedron for LOD 2 (20 tris <= 24 cap), shared across all lobe forms.
const L2_PUFFS: readonly PuffSpec[] = [
  { center: [0, 0, 0], radius: 0.90, yaw: 0.33, pitch: 0.15 },
]

function rotateUnit(v: V3, yaw: number, pitch: number): V3 {
  const cy = Math.cos(yaw), sy = Math.sin(yaw)
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const x1 = v[0] * cy - v[2] * sy
  const z1 = v[0] * sy + v[2] * cy
  const y2 = v[1] * cp - z1 * sp
  const z2 = v[1] * sp + z1 * cp
  return [x1, y2, z2]
}

// Compute canonical L0 clump centroids on the broadleaf cluster so L1/L2 inherit matching clump IDs by direction.
const L0_CLUMP_CENTRES: readonly V3[] = (() => {
  const sums: V3[] = Array.from({ length: 32 }, () => [0, 0, 0])
  const counts = new Uint16Array(32)
  for (let pIdx = 0; pIdx < L0_PUFFS.length; pIdx++) {
    const spec = L0_PUFFS[pIdx]
    const verts = ICO_VERTS.map(v => add(spec.center, scale(rotateUnit(v, spec.yaw, spec.pitch), spec.radius)))
    for (let f = 0; f < ICO_FACES.length; f++) {
      const id = pIdx * 4 + ICO_QUADRANTS[f]
      const [ia, ib, ic] = ICO_FACES[f]
      const c = centre([verts[ia], verts[ib], verts[ic]])
      sums[id] = add(sums[id], c)
      counts[id]++
    }
  }
  return sums.map((s, id) => unit(scale(s, 1 / Math.max(1, counts[id]))))
})()

function nearestL0Clump(dir: V3): number {
  let best = 0, bestDot = -Infinity
  for (let id = 0; id < 32; id++) {
    const s = dot(dir, L0_CLUMP_CENTRES[id])
    if (s > bestDot) { bestDot = s; best = id }
  }
  return best
}

/** Multi-puff organic leaf-cluster crown inside the unit ellipsoid.
 * L0 = 8 overlapping closed 20-face icosahedron puffs (160 tris, 32 clumps);
 * L1 = 3 overlapping 20-face puffs (60 tris); L2 = 1 puffed icosahedron (20 tris, shared). */
export function lobeMesh(form: LobeForm, lod: TreeLod): TreeMesh {
  const specs = lod === 0 ? L0_PUFFS : lod === 1 ? L1_PUFFS : L2_PUFFS
  const b = new Build(TRIANGLE_CAPS.lobe[lod])
  // Plane and broadleaf share a template; all five forms share L2 so distant instances batch into one draw.
  const dense = lod !== 2 && form === 'ficus'
  const gum = lod !== 2 && form === 'gum'
  const cypress = lod !== 2 && form === 'cypress'
  const formSalt = lod === 2 ? 0 : form === 'ficus' ? 11 : form === 'gum' ? 23 : form === 'cypress' ? 37 : 0
  // Subtle species-specific puff aspect (broadleaf/ficus slightly broad pillows; cypress gently tapered & upright).
  const sx = dense ? 1.05 : cypress ? 0.90 : 1.03
  const sy = dense ? 0.92 : gum ? 0.95 : cypress ? 1.10 : 0.93
  const sz = dense ? 1.04 : cypress ? 0.90 : 1.02

  const ao = (p: V3) => {
    const r = Math.hypot(...p)
    const up = Math.max(0, Math.min(1, p[1] * 0.5 + 0.5))
    const outer = Math.max(0, Math.min(1, (r - 0.52) / 0.47))
    return Math.max(0.46, Math.min(1.0, 0.48 + 0.36 * up + 0.16 * outer - (dense ? 0.03 : 0)))
  }

  for (let pIdx = 0; pIdx < specs.length; pIdx++) {
    const spec = specs[pIdx]
    const jx = lod === 2 ? 0 : (variation(pIdx * 7 + formSalt + 1) - 0.5) * 0.05
    const jy = lod === 2 ? 0 : (variation(pIdx * 7 + formSalt + 2) - 0.5) * 0.05 + (gum ? -0.04 : cypress ? 0.04 : 0)
    const jz = lod === 2 ? 0 : (variation(pIdx * 7 + formSalt + 3) - 0.5) * 0.05
    const spread = dense ? 1.04 : gum ? 1.03 : cypress ? 0.92 : 1.0
    const puffCenter: V3 = [
      spec.center[0] * spread + jx,
      spec.center[1] * (cypress ? 1.08 : 1.0) + jy,
      spec.center[2] * spread + jz,
    ]
    const rBase = spec.radius * (dense ? 1.04 : gum ? 0.96 : 1.0)
    const yaw = spec.yaw + (lod === 2 ? 0 : (variation(pIdx * 13 + formSalt) - 0.5) * 0.4)
    const pitch = spec.pitch + (lod === 2 ? 0 : (variation(pIdx * 17 + formSalt) - 0.5) * 0.25)

    const verts: V3[] = ICO_VERTS.map((v, vi) => {
      const rot = rotateUnit(v, yaw, pitch)
      const jitter = 0.93 + 0.12 * variation(pIdx * 31 + vi * 5 + formSalt)
      const local: V3 = [rot[0] * sx * rBase * jitter, rot[1] * sy * rBase * jitter, rot[2] * sz * rBase * jitter]
      const raw = add(puffCenter, local)
      const len = Math.hypot(...raw)
      return len > 0.985 ? scale(raw, 0.985 / len) : raw
    })
    const inside = centre(verts)
    for (let f = 0; f < ICO_FACES.length; f++) {
      const [ia, ib, ic] = ICO_FACES[f]
      const a = verts[ia], c1 = verts[ib], c2 = verts[ic]
      const clump = lod === 0 ? pIdx * 4 + ICO_QUADRANTS[f] : nearestL0Clump(unit(centre([a, c1, c2])))
      b.face(a, c1, c2, inside, clump, ao, true)
    }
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

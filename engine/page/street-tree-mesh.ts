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
      // Keep the facet visible while shading each lobe as one round mass.
      const normal = round ? unit(add(n, scale(unit(p), 0.7))) : n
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

/** Unit ellipsoid. Four latitude bands of eight patches each. Near, each
 * patch has a dark shell and a raised tuft. Mid keeps the shell at the mean
 * leaf radius. Far samples the same clump IDs with six sectors and two rings. */
export function lobeMesh(form: LobeForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.lobe[lod])
  const sides = lod === 2 ? 6 : 8
  // Plane and broadleaf share a template. At distance the instance axes alone
  // distinguish crown shapes, so all five forms share the far template.
  const dense = lod !== 2 && form === 'ficus'
  const lift = lod === 2 ? 0 : form === 'gum' ? -0.16 : form === 'cypress' ? 0.13 : 0
  const levels = lod === 2 ? [-1, -0.46, 0.46, 1] : [-1, -0.57, 0, 0.57, 1]
  const rings = levels.map((y, j) => Array.from({ length: sides }, (_, i): V3 => {
    const k = j * sides + i
    const angle = (i + (j % 2) * 0.32 + 0.14 * variation(k)) * 2 * Math.PI / sides
    const r = Math.sqrt(1 - y * y)
    const radius = (lod === 0 ? 0.78 : 0.89) + (dense ? 0.04 : 0) + (r ? 0.06 * variation(3 * k) : 0.04)
    return scale([r * Math.cos(angle), y, r * Math.sin(angle)], radius)
  }))
  const ao = (p: V3) => 0.23 + 0.48 * Math.hypot(...p) + 0.24 * p[1] - (dense ? 0.06 : 0)
  for (let j = 0; j + 1 < rings.length; j++) for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides, lower = rings[j], upper = rings[j + 1]
    const sector = Math.floor((i + 0.5) * 8 / sides)
    const base = [lower[i]]
    if (j > 0) base.push(lower[next])
    base.push(upper[next])
    if (j + 2 < rings.length) base.push(upper[i])
    const band = lod === 2 && j === 2 ? 3 : j
    const id = band * 8 + sector
    b.face(base[0], base[1], base[2], origin, id, ao, true)
    if (base.length === 4) b.face(base[0], base[2], base[3], origin, lod === 2 ? id + 8 : id, ao, true)
    if (lod !== 0) continue

    const mid = centre(base)
    const tip = scale(unit(add(mid, [0, lift, 0])), 0.95 + 0.05 * variation(id))
    // Sink the edges into the shell. The darker seams separate the tufts.
    const width = dense ? 0.96 : form === 'gum' ? 0.68 : 0.84
    const rim = base.map(p => add(scale(p, width), scale(mid, 0.94 - width)))
    for (let k = 0; k < rim.length; k++) b.face(rim[k], rim[(k + 1) % rim.length], tip, origin, id, ao, true)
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

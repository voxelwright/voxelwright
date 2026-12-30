// The transparent pass draws complete triangles with *vertex* normals. A
// triangle-centre test alone gives panes a sawtooth border, and a normal map
// on the paint doesn't smooth their reflections. Clip against the actual mask
// after LOD and door cutting, keeping every fragment on its parent's hinge.
import { PACK_VERTEX_FLOATS as F } from './oracle-diff.ts'
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { MM_PER_FINE } from './husk-read.ts'
import type { Floats, HuskFrame, Picture, Vec3 } from './shapes.ts'

/** A pane's fitted surface as the modeller wrote it on the node, in the GLB's frame: a point, a normal there, how the normal changes with place (row-major 3x3) and which way the pane faces. */
export interface GlassSurface { origin: Vec3; normal: Vec3; direction: Vec3; slope: number[] }
/** The same surface in the pack's fine cells. */
export type WindowField = { origin: Vec3; normal: number[]; direction: number[]; slope: number[] }
/** Triangles after the windows were cut out: for each one its part, its pane (-1: none) and its hinge group. */
export interface CutWindows { index: Uint32Array<ArrayBuffer>; parts: number[]; panes: number[]; anim: number[] }

/** `surfaces` is what the node's extras hold. The checks here refuse anything that is not a short list of `GlassSurface`. */
export function windowFields(surfaces: unknown, frame: Pick<HuskFrame, 'sx' | 'mmPerUnit' | 'point'>): WindowField[] {
  if (!Array.isArray(surfaces) || surfaces.length > 5) throw new Error('Invalid outside glass surfaces')
  const axis = [frame.sx, 1, frame.sx]
  return surfaces.map((field: GlassSurface) => {
    for (const [key, n] of [['origin', 3], ['normal', 3], ['direction', 3], ['slope', 9]] as const) {
      const v = field?.[key]
      if (!Array.isArray(v) || v.length !== n || !v.every(Number.isFinite)) throw new Error('Invalid glass ' + key)
    }
    return {
      origin: frame.point(...field.origin),
      direction: field.direction.map((v: number, i: number) => v * axis[i]),
      normal: field.normal.map((v: number, i: number) => v * axis[i]),
      slope: field.slope.map((v: number, i: number) => v * axis[i % 3] * axis[Math.floor(i/3)] * MM_PER_FINE / frame.mmPerUnit),
    }
  })
}

// Only the glass copies of shared trim vertices receive the fitted normal.
// `index` is changed in place. `duplicate` adds a copy of a vertex with another normal and gives its number.
export function setWindowNormals(vertex: Floats, index: Uint32Array, pane: ArrayLike<number>, fields: readonly WindowField[], duplicate: (vertex: number, normal: number[]) => number): void {
  const copies = new Map<number, number>()
  const paint = new Uint8Array(vertex.length/F)
  // A clipped corner often inherits a normal from the metal roof. The
  // transparent pass uses the vertex normal directly. Accumulate normals
  // from glass faces alone so a new LOD edge cannot kink the reflection.
  const glass = new Float64Array(paint.length*3)
  for (let i = 0; i < index.length; i += 3) {
    if (pane[i/3] < 0) {
      paint[index[i]] = paint[index[i+1]] = paint[index[i+2]] = 1
      continue
    }
    const a = index[i]*F, b = index[i+1]*F, c = index[i+2]*F
    const bx = vertex[b]-vertex[a], by = vertex[b+1]-vertex[a+1], bz = vertex[b+2]-vertex[a+2]
    const cx = vertex[c]-vertex[a], cy = vertex[c+1]-vertex[a+1], cz = vertex[c+2]-vertex[a+2]
    for (let j = i; j < i+3; ++j) {
      const k = index[j]*3
      glass[k] += by*cz-bz*cy
      glass[k+1] += bz*cx-bx*cz
      glass[k+2] += bx*cy-by*cx
    }
  }
  for (let i = 0; i < index.length; ++i) {
    if (pane[Math.floor(i/3)] < 0) continue
    const v = index[i]
    if (copies.has(v)) { index[i] = copies.get(v)!; continue }
    const k = v*F
    const dot = (n: number[]) => vertex[k+3]*n[0] + vertex[k+4]*n[1] + vertex[k+5]*n[2]
    let best = .72, field: WindowField | null = null
    for (const f of fields) {
      const facing = dot(f.direction)
      if (facing > best) { field = f; best = facing }
    }
    if (!field) continue
    const { slope: m, normal, origin } = field
    const x = vertex[k]-origin[0], y = vertex[k+1]-origin[1], z = vertex[k+2]-origin[2]
    const n = normal.map((a: number, j: number) => a + x*m[3*j] + y*m[3*j+1] + z*m[3*j+2])
    const length = Math.hypot(...n)
    if (!(length > 0 && Number.isFinite(length))) continue
    const threshold = length * Math.cos(22 * Math.PI / 180)
    if (dot(n) <= threshold) {
      const j = v*3, gx = glass[j], gy = glass[j+1], gz = glass[j+2]
      if (gx*n[0]+gy*n[1]+gz*n[2] <= Math.hypot(gx,gy,gz)*threshold) continue
    }
    const unit = n.map((c: number) => c/length)
    if (!paint[v]) vertex.set(unit, k+3)
    index[i] = paint[v] ? duplicate(v, unit) : v
    copies.set(v, index[i])
  }
}

function sample(mask: Picture, u: number, v: number) {
  const { data, width, height } = mask
  const x = Math.min(width-1, Math.max(0, u*width-.5)), y = Math.min(height-1, Math.max(0, v*height-.5))
  const i = Math.floor(x), j = Math.floor(y), a = x-i, b = y-j
  const lo = 4*(j*width+i), hi = j+1 < height ? lo+4*width : lo, d = i+1 < width ? 4 : 0
  return (1-b)*((1-a)*data[lo]+a*data[lo+d]) + b*((1-a)*data[hi]+a*data[hi+d])
}

// `part`, `pane` and `anim` have a value for each triangle. `insert` adds a vertex on the edge from a to b, at the share t, and gives its number.
export function cutWindows(mask: Picture, vertex: ArrayLike<number>, index: ArrayLike<number>, part: ArrayLike<number>, pane: ArrayLike<number>, anim: ArrayLike<number>, insert: (a: number, b: number, t: number) => number): CutWindows {
  const n = vertex.length / F, member = new Int32Array(n).fill(-1), inside = new Uint8Array(n)
  // Only expand established panes. A stray classified pixel on a lamp cannot
  // create a new window or affect the damage map.
  for (let i = 0; i < index.length; i += 3) if (pane[i/3] >= 0) {
    member[index[i]] = member[index[i+1]] = member[index[i+2]] = pane[i/3]
  }
  for (let i = 0; i < n; ++i) {
    if (member[i] >= 0) inside[i] = +(sample(mask, vertex[i*F+6], vertex[i*F+7]) > 127.5)
  }
  const cuts = new Map<number, number>()
  const crossing = (a: number, b: number) => {
    const key = a < b ? a*n+b : b*n+a
    if (cuts.has(key)) return cuts.get(key)!
    const u = vertex[a*F+6], v = vertex[a*F+7]
    const du = vertex[b*F+6] - u, dv = vertex[b*F+7] - v
    let lo = 0, hi = 1
    for (let step = 0; step < 8; step++) {
      const t = (lo + hi)/2
      if (+(sample(mask, u + t*du, v + t*dv) > 127.5) === inside[a]) lo = t
      else hi = t
    }
    const point = insert(a, b, (lo + hi)/2)
    cuts.set(key, point)
    return point
  }
  const triangles: number[] = [], parts: number[] = [], panes: number[] = [], groups: number[] = []
  function write(a: number, b: number, c: number, id: number, body: number, group: number) {
    triangles.push(a, b, c)
    parts.push(id >= 0 ? HERO_PART_ID.GLASS_FIXED : body)
    panes.push(id)
    groups.push(group)
  }
  for (let i = 0; i < index.length; i += 3) {
    const f = i/3, a = index[i], b = index[i+1], c = index[i+2]
    const count = inside[a] + inside[b] + inside[c]
    const body = pane[f] < 0 ? part[f] : HERO_PART_ID.BODY
    if (!count) { write(a, b, c, -1, body, anim[f]); continue }
    const id = pane[f] >= 0 ? pane[f] : member[inside[a] ? a : inside[b] ? b : c]
    if (count === 3) { write(a, b, c, id, body, anim[f]); continue }
    // Rotate so x is the lone corner on one side of the boundary. Both
    // fragments reuse the very same crossing indices and original winding.
    const [x, y, z] = inside[b] === inside[c] ? [a,b,c] : inside[c] === inside[a] ? [b,c,a] : [c,a,b]
    const xy = crossing(x,y), xz = crossing(x,z)
    write(x, xy, xz, inside[x] ? id : -1, body, anim[f])
    write(xy, y, z, inside[y] ? id : -1, body, anim[f])
    write(xy, z, xz, inside[y] ? id : -1, body, anim[f])
  }
  return { index: Uint32Array.from(triangles), parts, panes, anim: groups }
}

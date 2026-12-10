import { getFineCore } from '../page/fine-core.ts'
import { buildCrashField, CRASH_IMPACT_FLOATS, CRASH_IMPACT_LANES, crashFieldStatus, impactSeverity, sampleCrashGrid, VehicleDeformation } from '../page/crash-field.ts'
import { heroViewEvidence } from './hero-segment.mjs'
import { blend, cross, difference, dot, heroSurface, pointAt } from './hero-mesh.mjs'

/** Bidirectional silhouette coverage distance in fine cells at eight samples per cell. */
export function heroSilhouette(source, reduced, size) {
  const scale = 8
  const src = heroViewEvidence(source.positions, source.indices, size, scale).views
  const dst = heroViewEvidence(reduced.positions, reduced.indices, size, scale).views
  const radius = 8
  const offsets = []
  for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) {
    offsets.push([x,y,x*x+y*y])
  }
  offsets.sort((a,b) => a[2]-b[2])
  return Object.fromEntries(Object.entries(src).map(([name,{ W,H,ids }]) => {
    const other = dst[name].ids
    let max = 0
    for (let i = 0; i < ids.length; i++) {
      const missing = ids[i] === 0xffffffff
      if (missing === (other[i] === 0xffffffff)) continue
      const target = missing ? ids : other
      const x = i % W, y = Math.floor(i / W)
      const nearest = offsets.find(([dx,dy]) => x+dx >= 0 && x+dx < W && y+dy >= 0 && y+dy < H && target[i+dy*W+dx] !== 0xffffffff)
      max = Math.max(max, nearest?.[2] ?? Infinity)
    }
    return [name, Math.sqrt(max) / scale]
  }))
}

export function heroCenterOfMass({ kinds, size: [w,h,d] }) {
  const core = getFineCore()
  const weights = Array.from({ length: 16 }, (_,i) => core.material_weight(i))
  let total = 0
  const sum = [0,0,0]
  for (let y=0; y<h; y++) for (let z=0; z<d; z++) for (let x=0; x<w; x++) {
    const kind = kinds[x + w*(z+d*y)]
    if (!kind) continue
    const weight = weights[kind & 15]
    total = Math.fround(total + weight)
    for (const [i,v] of [x,y,z].entries()) sum[i] = Math.fround(sum[i] + Math.fround((v+0.5)*weight))
  }
  return sum.map((v) => Math.fround(v * Math.fround(1/total)))
}

export function crashedFrontLeft({ size, centerOfMass, outside, seats, eye }) {
  const { per, low } = outside
  const tracker = new VehicleDeformation()
  const body = { pos: low, rot: [0,0,0,1], cell: 1/per, born: { com: [0,0,0], size: outside.size }, front: 0 }
  const min = [eye[0]-2,eye[1]-6,eye[2]-2], max = eye.map((x) => x+2)
  for (const seat of seats) for (let i=0; i<3; i++) {
    min[i] = Math.min(min[i], seat[i] - (i === 1 ? 0 : 2))
    max[i] = Math.max(max[i], seat[i] + (i === 1 ? 14 : 2))
  }
  const fine = (p) => p.map((x, i) => (x - low[i]) * per)
  const cabin = { min: fine(min), max: fine(max) }
  const along = size[0]*0.44, across = -size[2]*0.42
  tracker.recordImpact(0, body, [centerOfMass[0]+along,centerOfMass[1]-1,centerOfMass[2]+across], [along,0,across], 96, 8200, cabin)
  return tracker.recordImpact(0, body, [centerOfMass[0]+along*0.84,centerOfMass[1]+2,centerOfMass[2]+across*0.65], [along*0.84,0,across*0.65], 86, 5800, cabin)
}

const barycentrics = [
  [0.5,0.5,0], [0,0.5,0.5], [0.5,0,0.5], [1/3,1/3,1/3],
  [0.25,0.25,0.5], [0.25,0.5,0.25], [0.5,0.25,0.25],
  [0.75,0.25,0], [0.25,0.75,0], [0,0.75,0.25], [0,0.25,0.75], [0.75,0,0.25], [0.25,0,0.75],
]
const cachedGrids = new WeakMap()
function gridOf(state) {
  if (!state || !state.impactCount) return null
  const prev = cachedGrids.get(state)
  if (prev && prev.revision === state.revision) return prev.grid
  const built = buildCrashField(state, false)
  if (!built) {
    throw new Error(`hero-check: crash_field.rs refused to build deformation grid (${crashFieldStatus().last?.failed ?? 'unknown error'})`)
  }
  // Keep a local snapshot without mutating the page's global `showCrashGrid` table.
  const grid = { dims: [built.dims[0], built.dims[1], built.dims[2]], texel: built.texel, grid: built.view.slice(), rig: built.rig ? built.rig.slice() : null }
  cachedGrids.set(state, { revision: state.revision, grid })
  return grid
}
const warpScratch = [0, 0, 0, 0]
const warp = (p, state) => {
  const g = gridOf(state)
  if (!g) return [p[0], p[1], p[2]]
  const d = sampleCrashGrid(g, p, warpScratch)
  return [p[0] + d[0], p[1] + d[1], p[2] + d[2]]
}
function impactBalls(state) {
  const out = []
  if (!state?.impactCount || !state.impacts) return out
  const per = state.per > 0 ? state.per : 1
  const maxSpan = state.fineSize ? Math.max(state.fineSize[0], state.fineSize[2]) : 200
  for (let i = 0; i < state.impactCount; i++) {
    const o = i * CRASH_IMPACT_FLOATS
    const sev = impactSeverity(state.impacts[o + CRASH_IMPACT_LANES.closingSpeed], state.impacts[o + CRASH_IMPACT_LANES.impulse])
    const radius = Math.min((2.5 + 10.5 * Math.sqrt(sev)) * per, maxSpan * 0.45)
    out.push({ center: [state.impacts[o], state.impacts[o + 1], state.impacts[o + 2]], radius })
  }
  return out
}
const active = (p, state, margin = 0) => impactBalls(state).some((hit) => {
  const d = difference(p, hit.center)
  return hit.radius > 0.0001 && dot(d, d) <= (hit.radius + margin) ** 2
})

/** Split shared long edges until the linear mesh samples the existing dent field.
 * Per-face labels and, when present, per-face part IDs (HMS1 byte 19) follow every split. */
export function refineHeroDeformation(input, state) {
  const positions = Array.from(input.positions)
  let indices = Array.from(input.indices), labels = Array.from(input.labels)
  let parts = input.parts ? Array.from(input.parts) : null
  const point = (id) => positions.slice(id*3, id*3+3)
  const stride = 65536
  const edgeKey = (a,b) => Math.min(a,b)*stride+Math.max(a,b)
  for (let pass=0; pass<5; pass++) {
    const split = new Map()
    for (let f=0; f<labels.length; f++) {
      const ids = indices.slice(f*3, f*3+3)
      const points = ids.map(point)
      const lengths = points.map((a,i) => Math.hypot(...difference(a,points[(i+1)%3])))
      if (!active(points[0],state,Math.max(...lengths))) continue
      const moved = points.map((p) => warp(p,state))
      const exceeds = barycentrics.some((weights) => Math.hypot(...difference(warp(blend(points,weights),state),blend(moved,weights))) > 0.32)
      if (!exceeds) continue
      const i = lengths.indexOf(Math.max(...lengths)), j = (i+1)%3
      const key = edgeKey(ids[i],ids[j])
      if (!split.has(key)) {
        split.set(key, positions.length/3)
        positions.push(...blend([points[i],points[j]],[0.5,0.5]))
      }
    }
    if (!split.size) break
    const newIndices = [], newLabels = [], newParts = parts ? [] : null
    for (let f=0; f<labels.length; f++) {
      const face = indices.slice(f*3,f*3+3)
      const mids = face.map((id,i) => split.get(edgeKey(id,face[(i+1)%3])))
      const emit = (a,b,c) => { newIndices.push(a,b,c); newLabels.push(labels[f]); if (newParts) newParts.push(parts[f]) }
      const count = mids.filter((id) => id !== undefined).length
      if (count === 0) emit(...face)
      else if (count === 3) {
        const [a,b,c] = face, [x,y,z] = mids
        emit(a,x,z); emit(x,b,y); emit(z,y,c); emit(x,y,z)
      } else {
        const turn = count === 1 ? mids.findIndex((id) => id !== undefined) : (mids.findIndex((id) => id === undefined)+1)%3
        const a=face[turn], b=face[(turn+1)%3], c=face[(turn+2)%3]
        const x=mids[turn], y=mids[(turn+1)%3]
        emit(a,x,c)
        if (y === undefined) emit(x,b,c)
        else { emit(x,b,y); emit(x,y,c) }
      }
    }
    indices=newIndices; labels=newLabels; parts=newParts
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices), labels: Uint8Array.from(labels),
    ...(parts ? { parts: Uint8Array.from(parts) } : {}) }
}

const warpError = (points, state) => {
  const moved = points.map((p) => warp(p,state))
  let worst = 0
  for (const weights of barycentrics) worst = Math.max(worst, Math.hypot(...difference(warp(blend(points,weights),state),blend(moved,weights))))
  return worst
}

/**
 * Attribute-aware refinement for authored multi-part meshes (x y z nx ny nz u v
 * per vertex, four tag bytes, triangles [a, b, c, chart]). A split edge's new
 * vertex interpolates every attribute and copies the tags, so layer, subrole and
 * part stay exact. Returns the worst interpolation error after refinement.
 */
export function refineHeroAttributes(mesh, state, { limit = 0.32, passes = 6, skip = () => false } = {}) {
  const V = mesh.vertices, T = mesh.tags
  const point = (id) => [V[id*8], V[id*8+1], V[id*8+2]]
  const edgeKey = (a,b) => Math.min(a,b)*1048576+Math.max(a,b)
  for (let pass=0; pass<passes; pass++) {
    const split = new Map()
    for (const tri of mesh.triangles) {
      const ids = tri.slice(0,3)
      if (skip(T[ids[0]*4+3])) continue
      const points = ids.map(point)
      const lengths = points.map((a,i) => Math.hypot(...difference(a,points[(i+1)%3])))
      if (!active(points[0],state,Math.max(...lengths))) continue
      if (warpError(points,state) <= limit) continue
      const i = lengths.indexOf(Math.max(...lengths)), j = (i+1)%3
      const key = edgeKey(ids[i],ids[j])
      if (split.has(key)) continue
      const a = ids[i], b = ids[j]
      const attr = Array.from({length:8}, (_,k) => (V[a*8+k]+V[b*8+k])/2)
      const n = Math.hypot(attr[3],attr[4],attr[5]) || 1
      for (let k=3; k<6; k++) attr[k] /= n
      split.set(key, V.length/8)
      V.push(...attr)
      T.push(T[a*4], T[a*4+1] | T[b*4+1], T[a*4+2], T[a*4+3])
    }
    if (!split.size) break
    const next = []
    for (const tri of mesh.triangles) {
      const face = tri.slice(0,3), chart = tri[3]
      const mids = face.map((id,i) => split.get(edgeKey(id,face[(i+1)%3])))
      const emit = (a,b,c) => next.push([a,b,c,chart])
      const count = mids.filter((id) => id !== undefined).length
      if (count === 0) emit(...face)
      else if (count === 3) {
        const [a,b,c] = face, [x,y,z] = mids
        emit(a,x,z); emit(x,b,y); emit(z,y,c); emit(x,y,z)
      } else {
        const turn = count === 1 ? mids.findIndex((id) => id !== undefined) : (mids.findIndex((id) => id === undefined)+1)%3
        const a=face[turn], b=face[(turn+1)%3], c=face[(turn+2)%3]
        const x=mids[turn], y=mids[(turn+1)%3]
        emit(a,x,c)
        if (y === undefined) emit(x,b,c)
        else { emit(x,b,y); emit(x,y,c) }
      }
    }
    mesh.triangles.length = 0
    mesh.triangles.push(...next)
  }
  let worst = 0, samples = 0
  for (const tri of mesh.triangles) {
    if (skip(T[tri[0]*4+3])) continue
    const points = tri.slice(0,3).map(point)
    const lengths = points.map((a,i) => Math.hypot(...difference(a,points[(i+1)%3])))
    if (!active(points[0],state,Math.max(...lengths))) continue
    samples++
    worst = Math.max(worst, warpError(points,state))
  }
  return { deformedSurface: worst, samples }
}

/** Fine cells the reduced mesh may stray from the dent field (exclusive). */
export const DEFORM_LIMIT = 0.5
/** Whether a deform check passes: only a measurement under `DEFORM_LIMIT`. No sample, a sample with no reduced face
 * and NaN all fail. */
export const deformHolds = (deform) => deform?.status === 'measured' && deform.deformedSurface < DEFORM_LIMIT

/** The point of triangle abc closest to p (Ericson, Real-Time Collision Detection, 5.1.5). abc must have an area. */
export function closestOnTriangle(p, a, b, c) {
  const ab = difference(b,a), ac = difference(c,a), ap = difference(p,a)
  const d1 = dot(ab,ap), d2 = dot(ac,ap)
  if (d1 <= 0 && d2 <= 0) return a
  const bp = difference(p,b), d3 = dot(ab,bp), d4 = dot(ac,bp)
  if (d3 >= 0 && d4 <= d3) return b
  const vc = d1*d4 - d3*d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return blend([a,b],[1-d1/(d1-d3),d1/(d1-d3)])
  const cp = difference(p,c), d5 = dot(ab,cp), d6 = dot(ac,cp)
  if (d6 >= 0 && d5 <= d6) return c
  const vb = d5*d2 - d1*d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return blend([a,c],[1-d2/(d2-d6),d2/(d2-d6)])
  const va = d3*d6 - d5*d4
  if (va <= 0 && d4-d3 >= 0 && d5-d6 >= 0) {
    const w = (d4-d3) / ((d4-d3) + (d5-d6))
    return blend([b,c],[1-w,w])
  }
  const denom = 1 / (va+vb+vc), v = vb*denom, w = vc*denom
  return blend([a,b,c],[1-v-w,v,w])
}

/** Fine cells past a dent's support that the deform check still samples. A reduced face that spans the rim moves
 * points the field leaves still, and that error is largest just outside the rim. */
const DEFORM_NEAR = 2
/** Most fine cells between two samples along a source face's edge. */
const DEFORM_SPACING = 1
/** A source face's lattice is at most this many steps a side (a 128-cell face is still sampled every cell). */
const DEFORM_MAX_STEPS = 128
/** Twice the area under which a source face is a sliver with no surface to sample. */
const DEFORM_MIN_AREA2 = 1e-9

/**
 * Compare the reduced mesh's interpolated displacement to the dent field itself over the labelled high-resolution
 * source wherever a dent reaches (#584). A source face is taken when it meets a dent's support grown by `DEFORM_NEAR`
 * (its closest point to the dent's centre, not its centre, so a long or large face that crosses the dent counts);
 * zero-area faces are skipped and counted. Each taken face is sampled on a barycentric lattice at most
 * `DEFORM_SPACING` apart, its corners, edge midpoints, interior and centroid, keeping the points within the grown
 * support. The reference at each point is the field there, not the source face's blend of its warped corners: a large
 * flat source face (the Marconi Polygon's panels) bends under a dent its corners cannot follow.
 *
 * The result says which of three it is, and only `measured` carries `deformedSurface`:
 * - `unsampled`: no source surface lies near a dent, so nothing was compared (not a pass);
 * - `unmatched`: a sample found no reduced face of its label;
 * - `measured`: `deformedSurface` is the worst distance between the field and the reduced mesh's warp, in fine cells.
 * `centroids` is the same worst over face centroids alone (the check before 2026-12-05's sampling), and
 * `sourceLinear` the source face's own blend error, both for reading only.
 */
export function heroDeformError(source, reduced, state) {
  const dents = impactBalls(state).filter((d) => d.radius > 0.0001)
  const grown = (p, d) => { const v = difference(p,d.center); return dot(v,v) <= (d.radius+DEFORM_NEAR)**2 }
  const near = (p) => dents.some((d) => grown(p,d))
  const samples = [], query = []
  let faces = 0, degenerate = 0, sourceLinear = 0
  const lattice = new Map()
  const weightsOf = (n) => {
    if (!lattice.has(n)) {
      const out = [[1/3,1/3,1/3]]
      for (let i=0; i<=n; i++) for (let j=0; j<=n-i; j++) out.push([i/n, j/n, (n-i-j)/n])
      lattice.set(n, out)
    }
    return lattice.get(n)
  }
  for (let f=0; f<source.labels.length; f++) {
    const at = f*3
    const points = Array.from(source.indices.subarray(at,at+3), (id) => pointAt(source.positions,id))
    const lengths = points.map((a,i) => Math.hypot(...difference(a,points[(i+1)%3])))
    const reach = Math.max(...lengths)
    // Cheap reject: every point of the face is within its longest edge of its first corner.
    if (!dents.some((d) => Math.hypot(...difference(points[0],d.center)) <= d.radius+DEFORM_NEAR+reach)) continue
    if (!(Math.hypot(...cross(difference(points[1],points[0]),difference(points[2],points[0]))) > DEFORM_MIN_AREA2)) { degenerate++; continue }
    if (!dents.some((d) => grown(closestOnTriangle(d.center,...points),d))) continue
    faces++
    const corners = points.map((v) => warp(v,state))
    const n = Math.min(DEFORM_MAX_STEPS, 2*Math.max(1, Math.ceil(reach/(2*DEFORM_SPACING))))
    for (const [k, weights] of weightsOf(n).entries()) {
      const p = blend(points, weights)
      if (!near(p)) continue
      const moved = warp(p,state)
      sourceLinear = Math.max(sourceLinear, Math.hypot(...difference(blend(corners,weights), moved)))
      samples.push({ p, moved, centroid: k === 0 })
      query.push(...p,0,0,0,source.labels[f])
    }
  }
  if (!samples.length) return { status: 'unsampled', samples: 0, faces, degenerate }
  const lookup = heroSurface(reduced.positions, reduced.indices, reduced.labels)
  const chunk = 1_000_000 * 7
  const matches = new Float32Array(samples.length*5)
  for (let i=0; i<query.length; i+=chunk) matches.set(lookup(Float32Array.from(query.slice(i,i+chunk))), i/7*5)
  const warped = new Map()
  const warpedAt = (id) => {
    if (!warped.has(id)) warped.set(id, warp(pointAt(reduced.positions,id),state))
    return warped.get(id)
  }
  let displacement = 0, deformedSurface = 0, centroids = 0, worst = null
  for (let i=0; i<samples.length; i++) {
    const [face,a,b,c] = matches.subarray(i*5,i*5+5)
    if (face < 0) return { status: 'unmatched', samples: samples.length, faces, degenerate, at: samples[i].p.map((x) => +x.toFixed(2)), label: query[i*7+6] }
    const ids = Array.from(reduced.indices.subarray(face*3,face*3+3))
    const p = blend(ids.map((id) => pointAt(reduced.positions,id)),[a,b,c]), moved = blend(ids.map(warpedAt),[a,b,c])
    displacement = Math.max(displacement, Math.hypot(...difference(difference(samples[i].moved,samples[i].p),difference(moved,p))))
    const surface = Math.hypot(...difference(samples[i].moved,moved))
    if (samples[i].centroid) centroids = Math.max(centroids, surface)
    if (surface > deformedSurface) {
      deformedSurface = surface
      worst = { at: samples[i].p.map((x) => +x.toFixed(2)), label: query[i*7+6] }
    }
  }
  return { status: 'measured', displacement, deformedSurface, samples: samples.length, faces, degenerate, worst, centroids, sourceLinear }
}

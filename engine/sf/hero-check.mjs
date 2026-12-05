import { getFineCore } from '../page/fine-core.ts'
import { deformPointCpu, VehicleDeformation } from '../page/deform.ts'
import { heroViewEvidence } from './hero-segment.mjs'
import { blend, difference, dot, heroSurface, pointAt } from './hero-mesh.mjs'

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
const warp = (p, state) => deformPointCpu(p, [0,1,0], state).pos
const active = (p, state, margin = 0) => state.dents.slice(0, state.dentCount).some((dent) => {
  const d = difference(p,dent.center)
  return dent.depth > 0 && dot(d,d) <= (dent.radius+margin)**2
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

/**
 * Compare the reduced mesh's interpolated displacement to the dent field itself at the labelled high-resolution
 * source's face centres. The reference is the field at the point, not the source face's own linear blend of its
 * warped corners: a large flat source face (the Marconi Polygon's panels, #584) bends under a dent that its corners
 * cannot follow, and its blend missed the field by 0.63 cells whatever the reduced mesh did (42K and 48K triangles
 * failed with the same number at the same point). `sourceLinear` reports that source-side error, for reading only.
 */
export function heroDeformError(source, reduced, state) {
  const lookup = heroSurface(reduced.positions, reduced.indices, reduced.labels)
  const samples = []
  const query = []
  let sourceLinear = 0
  for (let f=0; f<source.labels.length; f++) {
    const at = f*3
    const points = Array.from(source.indices.subarray(at,at+3), (id) => pointAt(source.positions,id))
    const p = blend(points, [1/3,1/3,1/3])
    if (!active(p,state,2)) continue
    const moved = warp(p,state)
    sourceLinear = Math.max(sourceLinear, Math.hypot(...difference(blend(points.map((v) => warp(v,state)), [1/3,1/3,1/3]), moved)))
    samples.push({ p,moved })
    query.push(...p,0,0,0,source.labels[f])
  }
  const matches = lookup(Float32Array.from(query))
  let displacement = 0, deformedSurface = 0, worst = null
  for (let i=0; i<samples.length; i++) {
    const [face,a,b,c] = matches.subarray(i*5,i*5+5)
    if (face < 0) return { displacement: Infinity, deformedSurface: Infinity, samples: samples.length }
    const points = Array.from(reduced.indices.subarray(face*3,face*3+3), (id) => pointAt(reduced.positions,id))
    const p = blend(points,[a,b,c]), moved = blend(points.map((v) => warp(v,state)),[a,b,c])
    displacement = Math.max(displacement, Math.hypot(...difference(difference(samples[i].moved,samples[i].p),difference(moved,p))))
    const surface = Math.hypot(...difference(samples[i].moved,moved))
    if (surface > deformedSurface) {
      deformedSurface = surface
      worst = { at: samples[i].p.map((x) => +x.toFixed(2)), label: query[i*7+6] }
    }
  }
  return { displacement, deformedSurface, samples: samples.length, worst, sourceLinear }
}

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

/** Split shared long edges until the linear mesh samples the existing dent field. */
export function refineHeroDeformation(input, state) {
  const positions = Array.from(input.positions)
  let indices = Array.from(input.indices), labels = Array.from(input.labels)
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
    const newIndices = [], newLabels = []
    for (let f=0; f<labels.length; f++) {
      const face = indices.slice(f*3,f*3+3)
      const mids = face.map((id,i) => split.get(edgeKey(id,face[(i+1)%3])))
      const emit = (a,b,c) => { newIndices.push(a,b,c); newLabels.push(labels[f]) }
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
    indices=newIndices; labels=newLabels
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices), labels: Uint8Array.from(labels) }
}

/** Compare the interpolated displacement to the labelled high-resolution source. */
export function heroDeformError(source, reduced, state) {
  const lookup = heroSurface(reduced.positions, reduced.indices, reduced.labels)
  const samples = []
  const query = []
  for (let f=0; f<source.labels.length; f++) {
    const at = f*3
    const points = Array.from(source.indices.subarray(at,at+3), (id) => pointAt(source.positions,id))
    const p = blend(points, [1/3,1/3,1/3])
    if (!active(p,state,2)) continue
    const moved = blend(points.map((v) => warp(v,state)), [1/3,1/3,1/3])
    samples.push({ p,moved })
    query.push(...p,0,0,0,source.labels[f])
  }
  const matches = lookup(Float32Array.from(query))
  let displacement = 0, deformedSurface = 0
  for (let i=0; i<samples.length; i++) {
    const [face,a,b,c] = matches.subarray(i*5,i*5+5)
    if (face < 0) return { displacement: Infinity, deformedSurface: Infinity, samples: samples.length }
    const points = Array.from(reduced.indices.subarray(face*3,face*3+3), (id) => pointAt(reduced.positions,id))
    const p = blend(points,[a,b,c]), moved = blend(points.map((v) => warp(v,state)),[a,b,c])
    displacement = Math.max(displacement, Math.hypot(...difference(difference(samples[i].moved,samples[i].p),difference(moved,p))))
    deformedSurface = Math.max(deformedSurface, Math.hypot(...difference(samples[i].moved,moved)))
  }
  return { displacement, deformedSurface, samples: samples.length }
}

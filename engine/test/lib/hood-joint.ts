// Project the exported Hoshi hood and its two trim strips onto the ground in millimetres.
// A vertex check misses a long edge that cuts through the body between its endpoints.
import assert from 'node:assert/strict'
import { MM_PER_FINE } from '../../sf/husk-read.mjs'
import { readPng } from '../../sf/detail.mjs'
import { PACK_VERTEX_FLOATS as F } from '../../sf/oracle-diff.mjs'

const start = 1065, end = 1886, samples = 4
const stride = (800 - 745) * samples
const bakedStride = 170

interface JointMesh { vertex: ArrayLike<number>; index: ArrayLike<number> }

function project({ vertex, index }: JointMesh, side: number, trim: boolean, albedo?: ReturnType<typeof readPng>) {
  const inner = albedo ? 680 : 745, cols = albedo ? bakedStride : stride
  const density = albedo ? 1 : samples
  const top = new Float32Array((end - start) * cols).fill(-Infinity)
  const light = albedo && new Float32Array(top.length).fill(NaN)
  const point = i => [vertex[i] * MM_PER_FINE, vertex[i + 1] * MM_PER_FINE, side * vertex[i + 2] * MM_PER_FINE]
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i] * F
    // The joint has its own dark swatch in the finish atlas.
    if (trim && (vertex[a + 6] !== .34375 || vertex[a + 7] !== .4375)) continue
    const [x, y, z] = point(a), [u, v, w] = point(index[i + 1] * F), [r, s, t] = point(index[i + 2] * F)
    const x0 = Math.max(start, Math.floor(Math.min(x, u, r))), x1 = Math.min(end, Math.max(x, u, r))
    const z0 = Math.max(0, Math.floor((Math.min(z, w, t) - inner) * density))
    const z1 = Math.min(cols, (Math.max(z, w, t) - inner) * density)
    const det = (u - x) * (t - z) - (w - z) * (r - x)
    if (!det || z0 >= z1) continue
    for (let mm = x0; mm < x1; mm++) for (let col = z0; col < z1; col++) {
      const dx = mm + .5 - x, dz = inner + (col + .5) / density - z
      const b = (dx * (t - z) - dz * (r - x)) / det
      const c = (dz * (u - x) - dx * (w - z)) / det
      if (b < 0 || c < 0 || b + c > 1) continue
      const k = (mm - start) * cols + col, height = y + b * (v - y) + c * (s - y)
      if (height <= top[k]) continue
      top[k] = height
      if (!light) continue
      const B = index[i+1]*F, C = index[i+2]*F
      const uv = d => vertex[a+d]*(1-b-c) + vertex[B+d]*b + vertex[C+d]*c
      const px = uv(6)*albedo.width-.5, py = uv(7)*albedo.height-.5
      const X = Math.floor(px), Y = Math.floor(py)
      const read = (x,y) => {
        const j = 4*(Math.min(albedo.height-1, Math.max(y,0))*albedo.width + Math.min(albedo.width-1, Math.max(x,0)))
        return (albedo.data[j]+albedo.data[j+1]+albedo.data[j+2])/3
      }
      const line = y => read(X,y)*(X+1-px) + read(X+1,y)*(px-X)
      light[k] = line(Y)*(Y+1-py) + line(Y+1)*(py-Y)
    }
  }
  return light ?? top
}

// An automatic car has the joint in the topmost paint itself. At every
// millimetre along the hood look for a continuous feature at least 3 mm
// across, visibly darker than both its shoulders. Tangent-space ripples
// alone or the shadow off the edge of the wing cannot satisfy this.
export function bakedJoint(part: JointMesh, side: number, albedo: ReturnType<typeof readPng>) {
  const light = project(part, side, false, albedo)
  const W = bakedStride
  let missing = 0, longest = 0, gap = 0, last
  for (let i = 0; i < light.length; i += W) {
    let best = 0, pos
    for (let z = 18; z < W-18; ++z) {
      const k = i+z
      const edge = Math.min(light[k-18], light[k+18])
      const middle = Math.max(light[k-1], light[k], light[k+1])
      const contrast = edge - middle
      if (contrast > best && (last == null || Math.abs(last-z) <= gap+6)) {
        best = contrast
        pos = z
      }
    }
    if (best < 18) {
      ++missing
      longest = Math.max(longest, ++gap)
    } else {
      last = pos
      gap = 0
    }
  }
  return { missing, longest }
}

export function assertHoodJoints(pack) {
  const near = pack.levels.filter(l => l.level <= 1)
  assert.deepEqual(near.map(l => l.level), pack.header.variant === 'phone' ? [1] : [0, 1])
  const baked = !pack.parts.some(p => p.name === 'lamp_finish')
  const albedo = baked && readPng(pack.parts.find(p => p.name === 'outside').colourBytes)
  for (const { level, parts } of near) for (const side of [-1, 1]) {
    if (baked) {
      const { missing, longest } = bakedJoint(parts.find(p => p.name === 'outside'), side, albedo as ReturnType<typeof readPng>)
      assert.ok(longest < 10 && missing < (end-start)*.02,
        `Hoshi L${level} side ${side} has ${missing} mm of missing baked joint, longest gap ${longest} mm`)
      continue
    }
    const body = project(parts.find(p => p.name === 'outside'), side, false)
    const strip = project(parts.find(p => p.name === 'lamp_finish'), side, true)
    let missing = 0, floating = 0
    for (let i = 0; i < strip.length; i += stride) {
      let visible = 0
      for (let j = i; j < i + stride; j++) {
        const gap = strip[j] - body[j]
        if (gap > 0) visible++
        if (gap > 2) floating++
      }
      // Keep at least 3 mm of the 4 mm joint in view without lifting it off the lip.
      if (visible < 3 * samples) missing++
    }
    assert.ok(!missing && !floating, 'Hoshi L' + level + ' side ' + side + ': ' + missing +
      ' mm of thin or hidden hood joint, ' + floating + ' samples more than 2 mm above the body')
  }
}

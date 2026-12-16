// Project the exported Hoshi hood and its two trim strips onto the ground in millimetres.
// A vertex check misses a long edge that cuts through the body between its endpoints.
import assert from 'node:assert/strict'
import { MM_PER_FINE } from '../../sf/husk-read.mjs'
import { PACK_VERTEX_FLOATS as F } from '../../sf/oracle-diff.mjs'

const start = 1065, end = 1886, inner = 745, outer = 800, samples = 4
const stride = (outer - inner) * samples

function project({ vertex, index }, side, trim) {
  const top = new Float32Array((end - start) * stride).fill(-Infinity)
  const point = i => [vertex[i] * MM_PER_FINE, vertex[i + 1] * MM_PER_FINE, side * vertex[i + 2] * MM_PER_FINE]
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i] * F
    // The joint has its own dark swatch in the finish atlas.
    if (trim && (vertex[a + 6] !== .34375 || vertex[a + 7] !== .4375)) continue
    const [x, y, z] = point(a), [u, v, w] = point(index[i + 1] * F), [r, s, t] = point(index[i + 2] * F)
    const x0 = Math.max(start, Math.floor(Math.min(x, u, r))), x1 = Math.min(end, Math.max(x, u, r))
    const z0 = Math.max(0, Math.floor((Math.min(z, w, t) - inner) * samples))
    const z1 = Math.min(stride, (Math.max(z, w, t) - inner) * samples)
    const det = (u - x) * (t - z) - (w - z) * (r - x)
    if (!det || z0 >= z1) continue
    for (let mm = x0; mm < x1; mm++) for (let col = z0; col < z1; col++) {
      const dx = mm + .5 - x, dz = inner + (col + .5) / samples - z
      const b = (dx * (t - z) - dz * (r - x)) / det
      const c = (dz * (u - x) - dx * (w - z)) / det
      if (b < 0 || c < 0 || b + c > 1) continue
      const k = (mm - start) * stride + col
      top[k] = Math.max(top[k], y + b * (v - y) + c * (s - y))
    }
  }
  return top
}

export function assertHoodJoints(pack) {
  const near = pack.levels.filter(l => l.level <= 1)
  assert.deepEqual(near.map(l => l.level), pack.header.variant === 'phone' ? [1] : [0, 1])
  for (const { level, parts } of near) for (const side of [-1, 1]) {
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

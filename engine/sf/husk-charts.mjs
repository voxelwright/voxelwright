// Inspect the paired packs directly, including the new UV corners at
// door cuts. Shared by the local frame gate and installed-pack tests.
import { PACK_VERTEX_FLOATS as F } from './oracle-diff.mjs'
import { vertexCharts } from './normal-carry.mjs'
import { MM_PER_FINE } from './husk-read.mjs'

function area(v, a, b, c) {
  const e = [0, 1, 2].map((k) => v[b * F + k] - v[a * F + k]), f = [0, 1, 2].map((k) => v[c * F + k] - v[a * F + k])
  return Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]) / 2 * (MM_PER_FINE / 10) ** 2
}

/**
 * Body faces of `near` with corners in two charts of the full mesh's atlas. Such a face draws everything that lies between
 * them, so blue paint appears in a black insert. Returns how many, and their area.
 */
export function chartJumps(full, near) {
  const body = ({ parts }) => parts.find((p) => p.name === 'outside')
  const { vertex: v, index } = body(near), charts = vertexCharts(body(full), body(near)).near
  // A corner that a door cut added is none of the full mesh's, so its faces are judged by scale: one that reaches into another
  // chart takes far more of the atlas than its size on the car.
  const scale = (corners) => Math.max(...[[0, 1], [1, 2], [2, 0]].map(([p, q]) => {
    const a = corners[p] * F, b = corners[q] * F
    return Math.hypot(v[a + 6] - v[b + 6], v[a + 7] - v[b + 7]) / Math.max(0.4, Math.hypot(v[a] - v[b], v[a + 1] - v[b + 1], v[a + 2] - v[b + 2]))
  }))
  const faceAt = (i) => [index[i], index[i + 1], index[i + 2]], scales = []
  for (let i = 0; i < index.length; i += 3) scales.push(scale(faceAt(i)))
  const usual = scales.slice().sort((a, b) => a - b)[scales.length >> 1]
  let faces = 0, cm2 = 0
  for (let i = 0; i < index.length; i += 3) {
    const own = faceAt(i).map((c) => charts[c]), known = own.filter((c) => c >= 0)
    if (known.every((c) => c === known[0]) && (known.length === 3 || scales[i / 3] < 4 * usual)) continue
    faces++
    cm2 += area(v, index[i], index[i + 1], index[i + 2])
  }
  return { faces, cm2 }
}

/** The trim's swatches (faces whose corners share one UV) of at least 1 cm² that keep less than half their surface. */
export function lostSwatches(full, near) {
  const sum = (level) => {
    const swatches = new Map()
    for (const { name, kind, vertex: v, index } of level.parts) {
      if (kind !== 'paint' || name === 'outside') continue
      for (let i = 0; i < index.length; i += 3) {
        const [a, b, c] = index.subarray(i, i + 3), uv = (k) => `${v[k * F + 6]},${v[k * F + 7]}`
        if (uv(a) !== uv(b) || uv(b) !== uv(c)) continue
        const key = `${name} ${uv(a)}`
        swatches.set(key, (swatches.get(key) ?? 0) + area(v, a, b, c))
      }
    }
    return swatches
  }
  const kept = sum(near)
  return [...sum(full)].filter(([key, cm2]) => cm2 >= 1 && (kept.get(key) ?? 0) < cm2 / 2)
    .map(([key, cm2]) => `${key}: ${(kept.get(key) ?? 0).toFixed(1)} of ${cm2.toFixed(1)} cm²`)
}

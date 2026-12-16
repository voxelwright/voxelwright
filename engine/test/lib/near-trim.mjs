// What a car's nearest reduced mesh does to its colours (#1818), read from the pack's own triangles.
import { MM_PER_FINE } from '../../sf/husk-read.mjs'
import { PACK_VERTEX_FLOATS as F } from '../../sf/oracle-diff.mjs'

function area(v, a, b, c) {
  const e = [0, 1, 2].map((k) => v[b * F + k] - v[a * F + k]), f = [0, 1, 2].map((k) => v[c * F + k] - v[a * F + k])
  return Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]) / 2 * (MM_PER_FINE / 10) ** 2
}

/**
 * Body faces with corners in two charts of the atlas. Such a face draws everything that lies between them, so blue paint
 * appears in a black insert. An unwrap has one scale, give or take a few stretched faces, so an edge that covers over eight
 * times the median texture per millimetre has left its chart. Edges under four texels of a 2K atlas are rounding.
 */
export function chartJumps(level) {
  const { vertex: v, index } = level.parts.find((p) => p.name === 'outside')
  const edges = new Float64Array(index.length), texture = new Float64Array(index.length)
  for (let i = 0; i < index.length; i++) {
    const a = index[i] * F, b = index[i % 3 === 2 ? i - 2 : i + 1] * F
    texture[i] = Math.hypot(v[a + 6] - v[b + 6], v[a + 7] - v[b + 7])
    edges[i] = texture[i] / Math.max(1e-6, Math.hypot(v[a] - v[b], v[a + 1] - v[b + 1], v[a + 2] - v[b + 2]))
  }
  const median = edges.slice().sort()[edges.length >> 1]
  let faces = 0, cm2 = 0
  for (let i = 0; i < index.length; i += 3) {
    if (![i, i + 1, i + 2].some((e) => texture[e] > 4 / 2048 && edges[e] > 8 * median)) continue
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

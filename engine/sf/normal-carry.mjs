// Carries a tangent-space normal map from a full mesh to a reduced one on the same UVs (#1818).
//
// A normal map is written against the normals of the mesh it was baked on. Reduction keeps the UVs but drops corners, so the
// same texel is then read in a different interpolated frame: a corner left over from a groove tilts every panel it touches,
// and reflections bend wherever the mesh got coarser. Here each texel's surface normal is read on the full mesh and stored
// again in the reduced mesh's frame, so both meshes shade alike. Frames are the pack's (`vertexTangentFrames`: T, B, N per
// vertex, 9 floats), interpolated and not re-orthonormalised, as engine/page/oracle-glb.ts decodes them.
import { PACK_VERTEX_FLOATS as F } from './oracle-diff.mjs'

/** How far a texel outside every chart takes its neighbour's value, in texels: a bilinear tap and three mips of a 4K map. */
const GUTTER = 8

/** Calls `visit(texel, a, b, c, wa, wb, wc, face)` for each texel whose centre lies in a triangle's UVs (weights sum to 1). */
function eachTexel({ vertex, index }, width, height, visit) {
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i], b = index[i + 1], c = index[i + 2]
    const ax = vertex[a * F + 6] * width - 0.5, ay = vertex[a * F + 7] * height - 0.5
    const bx = vertex[b * F + 6] * width - 0.5, by = vertex[b * F + 7] * height - 0.5
    const cx = vertex[c * F + 6] * width - 0.5, cy = vertex[c * F + 7] * height - 0.5
    const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (Math.abs(det) < 1e-9) continue
    const x1 = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx))), y1 = Math.min(height - 1, Math.floor(Math.max(ay, by, cy)))
    for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= y1; y++) {
      for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= x1; x++) {
        const wb = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / det, wc = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / det
        const wa = 1 - wb - wc
        if (wa < -1e-6 || wb < -1e-6 || wc < -1e-6) continue
        visit(y * width + x, a, b, c, wa, wb, wc, i)
      }
    }
  }
}

/**
 * The chart of the UV layout each vertex belongs to, for `full` and for `near`, a reduction of it: vertices joined by faces
 * share a chart, and a reduced vertex is found among the full mesh's. One that a door cut added has none (-1).
 */
export function vertexCharts(full, near) {
  const n = full.vertex.length / F, root = Uint32Array.from({ length: n }, (_, i) => i)
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i }
  for (let i = 0; i < full.index.length; i += 3) {
    const a = find(full.index[i])
    root[find(full.index[i + 1])] = a
    root[find(full.index[i + 2])] = a
  }
  const key = ({ vertex }, i) => { const o = i * F; return `${vertex[o]},${vertex[o + 1]},${vertex[o + 2]},${vertex[o + 6]},${vertex[o + 7]}` }
  const charts = Int32Array.from({ length: n }, (_, i) => find(i)), at = new Map()
  for (let i = 0; i < n; i++) at.set(key(full, i), charts[i])
  return { full: charts, near: Int32Array.from({ length: near.vertex.length / F }, (_, i) => at.get(key(near, i)) ?? -1) }
}

/**
 * The unit surface normal each texel of `map` draws on `mesh` (`{ vertex, index, frame }`): 0 in no chart, NaN where faces of
 * the mesh overlap over 8 degrees apart, since no one value suits both. `owner` takes the chart of each texel, from `charts`, or
 * -2 where two charts share it.
 */
export function surfaceNormals(mesh, { width, height, normals }, charts = null, owner = null) {
  const out = new Float32Array(width * height * 3), { frame } = mesh
  eachTexel(mesh, width, height, (t, a, b, c, wa, wb, wc) => {
    const o = t * 3
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 3; k++) {
      const m = normals[o + k], p = k * 3
      x += m * (frame[a * 9 + p] * wa + frame[b * 9 + p] * wb + frame[c * 9 + p] * wc)
      y += m * (frame[a * 9 + p + 1] * wa + frame[b * 9 + p + 1] * wb + frame[c * 9 + p + 1] * wc)
      z += m * (frame[a * 9 + p + 2] * wa + frame[b * 9 + p + 2] * wb + frame[c * 9 + p + 2] * wc)
    }
    const l = Math.hypot(x, y, z)
    if (l < 1e-9) return
    x /= l; y /= l; z /= l
    const drawn = out[o] !== 0 || out[o + 1] !== 0 || out[o + 2] !== 0
    if (drawn && !(out[o] * x + out[o + 1] * y + out[o + 2] * z > 0.99)) x = y = z = NaN
    out[o] = x; out[o + 1] = y; out[o + 2] = z
    if (owner) owner[t] = owner[t] === -1 || owner[t] === charts[a] ? charts[a] : -2
  })
  return out
}

/** `map` (`{ width, height, normals }`, read on `full`) for `near`, a reduction of `full` that kept its UVs. */
export function carryNormals(full, near, map) {
  const { width, height } = map, size = width * height, charts = vertexCharts(full, near), owner = new Int32Array(size).fill(-1)
  const surface = surfaceNormals(full, map, charts.full, owner)
  const normals = map.normals.slice(), { frame, vertex: v } = near, f = new Float64Array(9)
  const known = (o) => surface[o] !== 0 || surface[o + 1] !== 0 || surface[o + 2] !== 0
  const spread = (edge, steps, open, fill) => {
    for (let step = 0; edge.length && step < steps; step++) {
      const next = []
      for (const t of edge) {
        const x = t % width
        for (const n of [x ? t - 1 : -1, x < width - 1 ? t + 1 : -1, t - width, t + width]) {
          if (n < 0 || n >= size || !open(n, t)) continue
          fill(n, t)
          next.push(n)
        }
      }
      edge = next
    }
  }
  // 1: the near mesh draws this texel. A collapse along a chart's border reaches past the full mesh's edge, and such a texel
  // takes the surface normal nearest to it on the chart. Where it reaches over another chart, that chart keeps its texels.
  const drawn = new Uint8Array(size), wants = new Int32Array(size).fill(-1)
  eachTexel(near, width, height, (t, a, b, c) => { drawn[t] = 1; if (!known(t * 3)) wants[t] = Math.max(charts.near[a], charts.near[b], charts.near[c]) })
  const rim = []
  for (let t = 0; t < size; t++) if (drawn[t] && surface[t * 3] === surface[t * 3] && known(t * 3)) rim.push(t)
  spread(rim, Infinity, (n, t) => drawn[n] && !known(n * 3) && (wants[n] < 0 || wants[n] === owner[t]), (n, t) => { owner[n] = owner[t]; surface.copyWithin(n * 3, t * 3, t * 3 + 3) })
  let face = -1, chart = -1, nx = 0, ny = 0, nz = 0
  const written = new Uint8Array(size)
  eachTexel(near, width, height, (t, a, b, c, wa, wb, wc, i) => {
    const o = t * 3
    if (i !== face) {
      face = i
      chart = Math.max(charts.near[a], charts.near[b], charts.near[c])
      const p = a * F, q = b * F, r = c * F
      const ex = v[q] - v[p], ey = v[q + 1] - v[p + 1], ez = v[q + 2] - v[p + 2], gx = v[r] - v[p], gy = v[r + 1] - v[p + 1], gz = v[r + 2] - v[p + 2]
      nx = ey * gz - ez * gy; ny = ez * gx - ex * gz; nz = ex * gy - ey * gx
      const l = Math.hypot(nx, ny, nz) || 1
      nx /= l; ny /= l; nz /= l
    }
    if (chart >= 0 && owner[t] >= 0 && owner[t] !== chart) return
    for (let k = 0; k < 9; k++) f[k] = frame[a * 9 + k] * wa + frame[b * 9 + k] * wb + frame[c * 9 + k] * wc
    const x = surface[o], y = surface[o + 1], z = surface[o + 2]
    // A fold the reduction flattened faced another way. Drawn on the flat face it would be a black patch, so it keeps its value.
    // So does a texel that faces of the full mesh share (NaN).
    if (!(x * nx + y * ny + z * nz >= 0.2)) return
    const c0 = f[4] * f[8] - f[5] * f[7], c1 = f[5] * f[6] - f[3] * f[8], c2 = f[3] * f[7] - f[4] * f[6]
    const det = f[0] * c0 + f[1] * c1 + f[2] * c2
    if (Math.abs(det) < 1e-6) return
    const u = (x * c0 + y * c1 + z * c2) / det
    const w = (x * (f[7] * f[2] - f[8] * f[1]) + y * (f[8] * f[0] - f[6] * f[2]) + z * (f[6] * f[1] - f[7] * f[0])) / det
    const n = (x * (f[1] * f[5] - f[2] * f[4]) + y * (f[2] * f[3] - f[0] * f[5]) + z * (f[0] * f[4] - f[1] * f[3])) / det
    const l = Math.hypot(u, w, n)
    if (!(l > 1e-9) || written[t] === 2) return
    // Two faces that need different values here: neither gets its own, so the order of the faces never shows.
    if (written[t] && !((normals[o] * u + normals[o + 1] * w + normals[o + 2] * n) / l > 0.99)) {
      written[t] = 2
      for (let k = 0; k < 3; k++) normals[o + k] = map.normals[o + k]
      return
    }
    written[t] = 1
    normals[o] = u / l; normals[o + 1] = w / l; normals[o + 2] = n / l
  })
  // A face that takes everything from one texel covers no texel's centre, but that texel is drawn all the same.
  const texel = (i) => Math.min(height - 1, Math.max(0, Math.floor(v[i * F + 7] * height))) * width + Math.min(width - 1, Math.max(0, Math.floor(v[i * F + 6] * width)))
  for (let i = 0; i < near.index.length; i += 3) {
    const t = texel(near.index[i])
    if (t === texel(near.index[i + 1]) && t === texel(near.index[i + 2])) drawn[t] = 1
  }
  const edge = []
  for (let t = 0; t < size; t++) if (drawn[t]) edge.push(t)
  spread(edge, GUTTER, (t) => !drawn[t], (n, t) => { drawn[n] = 1; normals.copyWithin(n * 3, t * 3, t * 3 + 3) })
  return { width, height, normals }
}

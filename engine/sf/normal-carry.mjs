// Carries a tangent-space normal map from a full mesh to a reduced one on the same UVs (#1818).
//
// A normal map is written against the normals of the mesh it was baked on. Reduction keeps the UVs but drops corners, so the
// same texel is then read in a different interpolated frame: a corner left over from a groove tilts every panel it touches,
// and reflections bend wherever the mesh got coarser. Here each texel's surface normal is read on the full mesh and stored
// again in the reduced mesh's frame, so both meshes shade alike. Frames are the pack's (`vertexTangentFrames`: T, B, N per
// vertex, 9 floats), interpolated and not re-orthonormalised, as engine/page/oracle-glb.ts decodes them.
import { PACK_VERTEX_FLOATS as F } from './oracle-diff.mjs'

import { getFineCore } from '../page/fine-core.ts'

/**
 * The chart of the UV layout each vertex belongs to, for `full` and for `near`, a reduction of it: vertices joined by faces
 * share a chart, and a reduced vertex is found among the full mesh's. One that a door cut added has none (-1).
 */
export function vertexCharts(full, near) {
  const n = full.vertex.length / F, root = Uint32Array.from({ length: n }, (_, i) => i)
  if (!Number.isInteger(n) || full.index.length % 3 || full.index.some(i => !Number.isInteger(i) || i < 0 || i >= n)) {
    throw new Error('Invalid vertex or face in normal transfer')
  }
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i }
  for (let i = 0; i < full.index.length; i += 3) {
    const a = find(full.index[i])
    root[find(full.index[i + 1])] = a
    root[find(full.index[i + 2])] = a
  }
  const key = ({ vertex }, i) => { const o = i * F; return `${vertex[o]},${vertex[o + 1]},${vertex[o + 2]},${vertex[o + 6]},${vertex[o + 7]}` }
  // A sharp glass edge has separate normals on identical position/UV
  // corners. Join those copies before labelling islands, or the last
  // copy visited steals the chart id from its neighbour. A UV seam at
  // the same point still has two different keys.
  const at = new Map()
  for (let i = 0; i < n; i++) {
    const id = key(full, i), earlier = at.get(id)
    if (earlier === undefined) at.set(id, i)
    else root[find(i)] = find(earlier)
  }
  const charts = Int32Array.from({ length: n }, (_, i) => find(i))
  return { full: charts, near: Int32Array.from({ length: near.vertex.length / F }, (_, i) => {
    const v = at.get(key(near, i))
    return v === undefined ? -1 : charts[v]
  }) }
}

// The only values across this ABI are flat typed arrays. Use the offline
// core (never shipped with the browser), and reacquire views after growth.
function solve(full, near, { width, height, normals }, charts, owner) {
  const core = getFineCore()
  if (!core?.car_normals_room) throw new Error('Normal transfer needs a fresh offline core (node engine/core/build.mjs)')
  for (const p of near ? [full, near] : [full]) {
    if (p.vertex.length % F || p.index.length % 3 || p.frame?.length !== p.vertex.length) throw new Error('Invalid normal transfer mesh')
  }
  const pixels = width*height
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      width > 4096 || height > 4096 || normals.length !== 3*pixels || (owner && owner.length !== pixels) ||
      !core.car_normals_room(width, height, full.vertex.length/F, full.index.length/3,
        near ? near.vertex.length/F : 0, near ? near.index.length/3 : 0)) throw new Error('Invalid normal transfer dimensions')
  const buf = (slot, type, count) => new type(core.memory.buffer, core.car_normals_buffer(slot), count)
  buf(0, Float32Array, normals.length).set(normals)
  function stage(p, slot, ids) {
    buf(slot, Float32Array, p.vertex.length).set(p.vertex)
    buf(slot + 1, Float32Array, p.frame.length).set(p.frame)
    buf(slot + 2, Uint32Array, p.index.length).set(p.index)
    const c = buf(slot + 3, Int32Array, p.vertex.length/F)
    if (!ids) c.fill(-1)
    else if (ids.length === c.length) c.set(ids)
    else throw new Error('Wrong chart count')
  }
  stage(full, 1, charts?.full)
  if (near) stage(near, 5, charts?.near)
  if (!core.car_normals_solve()) throw new Error('Invalid vertex or face in normal transfer')
  if (owner) owner.set(buf(10, Int32Array, pixels))
  return buf(near ? 0 : 9, Float32Array, normals.length).slice()
}

/** World normals per texel. Zero outside the mesh, NaN on conflicting folds. */
export function surfaceNormals(mesh, map, charts = null, owner = null) {
  return solve(mesh, null, map, { full: charts }, owner)
}

export function carryNormals(full, near, map) {
  if (!near.index.length) return { ...map, normals: map.normals.slice() }
  return { ...map, normals: solve(full, near, map, vertexCharts(full, near)) }
}

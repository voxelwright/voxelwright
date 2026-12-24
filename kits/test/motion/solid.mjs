// How deep a point is inside something drawn, for things that must not go through each other: a skinned body, or a mesh
// held or worn. A solid is a grid of 5 mm over the mesh at rest, filled from outside (so a sleeve, a lining or an open
// jacket is no hole in it), with the distance to its surface in every cell. A posed body is asked by taking the point
// back through the joints to the body at rest, weights and all. `honesty` in weapon-clearance.mjs says how well that does.
import { followerRig, poseFollowers } from '../../../engine/page/character-followers.ts'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'

const FAR = 1e9

/** Exact squared distance (in grid steps) to the nearest cell where `on` holds, by lines along each axis in turn. */
function distances(on, [nx, ny, nz]) {
  const d = new Float32Array(on.length)
  for (let i = 0; i < d.length; i++) d[i] = on[i] ? 0 : FAR
  const most = Math.max(nx, ny, nz), f = new Float64Array(most), v = new Int32Array(most), z = new Float64Array(most + 1)
  const line = (o, step, n) => {
    let any = false
    for (let i = 0; i < n; i++) { f[i] = d[o + i * step]; any ||= f[i] < FAR }
    if (!any) return
    let k = 0
    v[0] = 0; z[0] = -Infinity; z[1] = Infinity
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]))
      while (s <= z[k]) { k--; s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k])) }
      v[++k] = q; z[k] = s; z[k + 1] = Infinity
    }
    k = 0
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[o + q * step] = (q - v[k]) ** 2 + f[v[k]] }
  }
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) line(y * nx + x, nx * ny, nz)
  for (let k = 0; k < nz; k++) for (let x = 0; x < nx; x++) line(k * nx * ny + x, nx, ny)
  for (let k = 0; k < nz; k++) for (let y = 0; y < ny; y++) line((k * ny + y) * nx, 1, nx)
  return d
}

/**
 * A solid from triangles: `at(i)` is a corner, `corners` how many (three to a triangle), `step` the grid in the mesh's own units.
 * `shut`: gaps up to twice this wide are closed (an open cuff). `mark(i)` is kept for the cells nearest to that corner.
 */
export function solidOf(at, corners, step, shut = 0) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < corners; i++) { const p = at(i); for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]) } }
  const pad = 4 * step + 2 * shut
  for (let k = 0; k < 3; k++) { lo[k] -= pad; hi[k] += pad }
  const n = [0, 1, 2].map((k) => Math.ceil((hi[k] - lo[k]) / step) + 1), [nx, ny] = n, all = n[0] * n[1] * n[2]
  const skin = new Uint8Array(all), near = new Int32Array(all).fill(-1)
  const cell = (p) => Math.round((p[0] - lo[0]) / step) + nx * (Math.round((p[1] - lo[1]) / step) + ny * Math.round((p[2] - lo[2]) / step))
  for (let t = 0; t + 2 < corners; t += 3) {
    const a = [...at(t)], b = [...at(t + 1)], c = [...at(t + 2)]
    const long = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]), Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]))
    const cuts = Math.max(1, Math.ceil(long / (step * 0.7)))
    for (let i = 0; i <= cuts; i++) for (let j = 0; j <= cuts - i; j++) {
      const u = i / cuts, v = j / cuts, w = 1 - u - v
      const o = cell([a[0] * w + b[0] * u + c[0] * v, a[1] * w + b[1] * u + c[1] * v, a[2] * w + b[2] * u + c[2] * v])
      skin[o] = 1
      if (near[o] < 0) near[o] = w >= u && w >= v ? t : u >= v ? t + 1 : t + 2
    }
  }
  // Shut the gaps, fill from a corner of the box, and give back what the shutting put on.
  let wall = skin
  if (shut) { const d = distances(skin, n), r = (shut / step) ** 2; wall = d.map((x) => +(x <= r)) }
  const out = new Uint8Array(all), queue = new Int32Array(all)
  let head = 0, tail = 0
  queue[tail++] = 0; out[0] = 1
  const steps = [1, -1, nx, -nx, nx * ny, -nx * ny]
  while (head < tail) {
    const o = queue[head++], x = o % nx, y = Math.floor(o / nx) % ny, z = Math.floor(o / (nx * ny))
    for (let s = 0; s < 6; s++) {
      if (s === 0 && x === nx - 1 || s === 1 && x === 0 || s === 2 && y === ny - 1 || s === 3 && y === 0 || s === 4 && z === n[2] - 1 || s === 5 && z === 0) continue
      const q = o + steps[s]
      if (!out[q] && !wall[q]) { out[q] = 1; queue[tail++] = q }
    }
  }
  if (shut) { const d = distances(out, n), r = (shut / step) ** 2; for (let i = 0; i < all; i++) out[i] = +(d[i] <= r && !skin[i]) }
  // Which corner each cell is nearest to: spread from the skin, a step at a time.
  head = tail = 0
  for (let i = 0; i < all; i++) if (near[i] >= 0) queue[tail++] = i
  while (head < tail) {
    const o = queue[head++], x = o % nx, y = Math.floor(o / nx) % ny, z = Math.floor(o / (nx * ny))
    for (let s = 0; s < 6; s++) {
      if (s === 0 && x === nx - 1 || s === 1 && x === 0 || s === 2 && y === ny - 1 || s === 3 && y === 0 || s === 4 && z === n[2] - 1 || s === 5 && z === 0) continue
      const q = o + steps[s]
      if (near[q] < 0) { near[q] = near[o]; queue[tail++] = q }
    }
  }
  const outside = distances(out, n), inside = distances(out.map((x) => 1 - x), n), depth = new Float32Array(all)
  // (A cell the skin runs through is half in and half out.)
  for (let i = 0; i < all; i++) depth[i] = step * (out[i] ? -Math.sqrt(inside[i]) + 0.5 : Math.sqrt(outside[i]) - 0.5)
  const f = [0, 0, 0], g = [0, 0, 0]
  /** How deep (`> 0`) or how far off (`< 0`) a point of the mesh's own space is, or -Infinity outside the grid. */
  const deep = (x, y, z) => {
    f[0] = (x - lo[0]) / step; f[1] = (y - lo[1]) / step; f[2] = (z - lo[2]) / step
    for (let k = 0; k < 3; k++) { if (!(f[k] >= 0 && f[k] < n[k] - 1)) return -Infinity; g[k] = Math.floor(f[k]); f[k] -= g[k] }
    const o = g[0] + nx * (g[1] + ny * g[2]), row = (q) => depth[q] + (depth[q + 1] - depth[q]) * f[0]
    const a = row(o), b = row(o + nx), c = row(o + nx * ny), d = row(o + nx * ny + nx), lower = a + (b - a) * f[1], upper = c + (d - c) * f[1]
    return lower + (upper - lower) * f[2]
  }
  const nearest = (x, y, z) => {
    const p = [x, y, z]
    for (let k = 0; k < 3; k++) if (!(p[k] >= lo[k] && p[k] <= hi[k] - step)) return -1
    return near[cell(p)]
  }
  return { deep, nearest, litres: depth.reduce((s, d) => s + (d > 0 ? step ** 3 : 0), 0) }
}

const inverse = (J, o, out) => {
  const a = J[o], b = J[o + 4], c = J[o + 8], d = J[o + 1], e = J[o + 5], f = J[o + 9], g = J[o + 2], h = J[o + 6], i = J[o + 10], x = J[o + 12], y = J[o + 13], z = J[o + 14]
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, k = 1 / (a * A + b * B + c * C)
  const m = [A, B, C, c * h - b * i, a * i - c * g, b * g - a * h, b * f - c * e, c * d - a * f, a * e - b * d]
  for (let q = 0; q < 9; q++) out[q] = m[q] * k
  out[9] = -(out[0] * x + out[3] * y + out[6] * z); out[10] = -(out[1] * x + out[4] * y + out[7] * z); out[11] = -(out[2] * x + out[5] * y + out[8] * z)
}

const PARTS = [
  ['head', /Head|Neck/], ['left hand', /LeftHand/], ['right hand', /RightHand/], ['left forearm', /LeftForeArm/], ['right forearm', /RightForeArm/],
  ['left upper arm', /LeftArm/], ['right upper arm', /RightArm/], ['torso', /Hips|Spine|Shoulder/], ['left leg', /Left(UpLeg|Leg|Foot|Toe)/], ['right leg', /Right(UpLeg|Leg|Foot|Toe)/],
]
export const partOf = (name) => PARTS.find(([, is]) => is.test(name))?.[0] ?? null

/** The solid of a character pack: `pose(J, model)` sets it as drawn, then `into(point, parts)` is how deep a world point is in it. */
export function bodySolid(asset) {
  const V = asset.staticVertices, F = CHR_STATIC_FLOATS, I = asset.indices, W = asset.skinWeights, K = asset.skinJoints, joints = asset.jointNodes.length
  const corners = asset.levels?.[0]?.indexCount ?? I.length, p = [0, 0, 0]
  const at = (i) => { const o = I[i] * F; p[0] = V[o]; p[1] = V[o + 1]; p[2] = V[o + 2]; return p }
  let low = Infinity, high = -Infinity
  for (let v = 0; v < asset.vertexCount; v++) { low = Math.min(low, V[v * F + 1]); high = Math.max(high, V[v * F + 1]) }
  const unit = (high - low) / asset.bounds.heightCells // (the mesh's own units to a cell)
  const solid = solidOf(at, corners, 0.05 * unit, 0.12 * unit)
  const part = Array.from(asset.jointNodes, (n) => partOf(asset.nodes[n].name))
  /** The part of the body a vertex mostly goes with. */
  const lies = new Array(asset.vertexCount)
  for (let v = 0; v < asset.vertexCount; v++) {
    let best = v * 4
    for (let k = v * 4 + 1; k < v * 4 + 4; k++) if (W[k] > W[best]) best = k
    lies[v] = part[K[best]]
  }
  const M = new Float64Array(joints * 16), back = new Float64Array(joints * 12), B = new Float64Array(16), Bi = new Float64Array(12), q = new Float64Array(3)
  const through = (m, o, x, y, z) => { q[0] = m[o] * x + m[o + 3] * y + m[o + 6] * z + m[o + 9]; q[1] = m[o + 1] * x + m[o + 4] * y + m[o + 7] * z + m[o + 10]; q[2] = m[o + 2] * x + m[o + 5] * y + m[o + 8] * z + m[o + 11] }
  const follow = followerRig(asset), J = new Float32Array(joints * 16)
  let scale = 1
  return {
    solid, lies, unit,
    /** Where a joint is at rest, in the mesh's own space. */
    rest(j) { inverse(asset.inverseBindMatrices, j * 16, BACK); return [BACK[9], BACK[10], BACK[11]] },
    pose(posed, model, anchor = [0, 0, 0]) {
      // (The fingers no clip has go with the first one, as the page draws them.)
      J.set(posed.subarray(0, J.length))
      if (follow) poseFollowers(follow, J, 0)
      for (let j = 0; j < joints; j++) {
        for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) M[j * 16 + c * 4 + r] = model[r] * J[j * 16 + c * 4] + model[4 + r] * J[j * 16 + c * 4 + 1] + model[8 + r] * J[j * 16 + c * 4 + 2] + (c === 3 ? model[12 + r] + anchor[r] : 0)
        inverse(M, j * 16, BACK)
        back.set(BACK, j * 12)
      }
      scale = Math.hypot(M[0], M[1], M[2])
    },
    /** Where a vertex is drawn (cells). */
    drawn(v, out = [0, 0, 0]) {
      const o = v * F, x = V[o], y = V[o + 1], z = V[o + 2]
      let s = 0
      out[0] = out[1] = out[2] = 0
      for (let k = v * 4; k < v * 4 + 4; k++) {
        const w = W[k], j = K[k] * 16
        if (!w) continue
        s += w
        for (let r = 0; r < 3; r++) out[r] += w * (M[j + r] * x + M[j + 4 + r] * y + M[j + 8 + r] * z + M[j + 12 + r])
      }
      for (let r = 0; r < 3; r++) out[r] /= s
      return out
    },
    /** How deep a world point is in the body, cells: `into(point, wants)` says of which parts, and answers `{ deep, part }`. */
    into(point, wants) {
      let deepest = -Infinity, where = null
      for (let j = 0; j < joints; j++) {
        if (!part[j] || !wants(part[j])) continue
        through(back, j * 12, point[0], point[1], point[2])
        let d = solid.deep(q[0], q[1], q[2])
        if (d < -0.35 * unit) continue
        // The joint alone says roughly where; its neighbours pull at the skin there, so go again with that skin's own weights.
        let x = q[0], y = q[1], z = q[2], v = -1, moved = 0
        for (let n = 0; n < 6; n++) {
          const c = solid.nearest(x, y, z)
          if (c < 0) { v = -1; break }
          v = I[c]
          B.fill(0)
          let s = 0
          for (let k = v * 4; k < v * 4 + 4; k++) { const w = W[k], o = K[k] * 16; if (!w) continue; s += w; for (let e = 0; e < 16; e++) B[e] += w * M[o + e] }
          for (let e = 0; e < 16; e++) B[e] /= s
          inverse(B, 0, Bi)
          through(Bi, 0, point[0], point[1], point[2])
          moved = Math.hypot(q[0] - x, q[1] - y, q[2] - z)
          x = q[0]; y = q[1]; z = q[2]
          if (moved < 0.01 * unit) break
        }
        if (v < 0 || moved > 0.1 * unit || !wants(lies[v])) continue
        d = solid.deep(x, y, z)
        if (d > deepest) { deepest = d; where = lies[v] }
      }
      return { deep: deepest * scale, part: where }
    },
  }
}
const BACK = new Float64Array(12)

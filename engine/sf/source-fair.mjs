// Source fairing (#584): a repeatable clean-up of a generated car GLB before it is baked as a hero.
//
// Image-to-3D generators (Tripo H3.5 for the patrol and the six cars after it) leave two faults the bake cannot see,
// because it treats the source as the truth:
//   - crumple: the body's vertex normals carry millimetre noise and centimetre-scale lumps, which dark gloss paint
//     reflects as zig-zag "lightning" on every panel (`surfaceSmoothness` in oracle-diff.mjs measures it);
//   - stray details the generator invents, such as a second door handle under the mirror.
//
// `fairSourceGlb` rewrites the body's NORMAL accessor (and, inside declared erase boxes, its POSITION accessor and
// the base-colour and metallic-roughness texels under them) in place. Vertex and index order never change, so a
// reviewed mask's `components` and `componentSha256` still hold; only `sourceSha256` is re-bound to the new bytes.
//
// Normals are faired on paint only (base-colour luminance above the Otsu split of the body's texels; the studio
// sources are pale), so trim, lamps, grilles and vents keep their own facets. Two passes, both in the hero's posed
// fine-cell frame:
//   1. graph diffusion over each vertex's one-ring with a bilateral weight on the normal angle (`graph`): removes the
//      per-vertex noise while a crease's few-degree-per-edge turn stops it;
//   2. a joint-bilateral ball filter (`ball`): every paint vertex averages paint-cluster normals within R cells that
//      lie near its tangent plane and within the angle sigma of its own, which takes out lumps a few cm across that
//      graph diffusion would need thousands of rounds to reach.
//
// Usage:
//   node engine/sf/source-fair.mjs --id patrol                       (input, output and options from the registry)
//   node engine/sf/source-fair.mjs <in.glb> --out <out.glb> [--long 191 --fit-tall .282 --fit-wide .397]
//        [--erase x0,x1,y0,y1,z0,z1[,mirror]]... [--no-fair]
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Defaults the patrol was checked with (see the vehicle-pipeline skill). */
export const SOURCE_FAIR_DEFAULTS = Object.freeze({
  graph: Object.freeze({ iterations: 60, sigmaDeg: 5 }),
  ball: Object.freeze({ cell: 0.5, radius: 3, sigmaDeg: 12, passes: 2, tangentShare: 0.35 }),
})

/** Seam fairing's defaults in posed fine cells (about 2.5 cm): see `seamFairNormals`. */
export const SEAM_FAIR_DEFAULTS = Object.freeze({ tensorRadius: 0.3, minTurn: 0.02, tensorRounds: 8, iterations: 40, sharpness: 8, plane: 0.5 })

// ── GLB container ──

export function parseGlb(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  let off = 12, json = null, bin = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB has no JSON or BIN chunk')
  return { json, bin }
}

/** Rebuilds a GLB with some bufferViews' bytes replaced (any length); every other view is copied as it was. */
export function writeGlb(json, bin, replace = new Map()) {
  const out = structuredClone(json)
  const parts = []
  let at = 0
  for (const [i, view] of out.bufferViews.entries()) {
    const bytes = replace.get(i) ?? bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength)
    const pad = (4 - (at % 4)) % 4
    if (pad) { parts.push(Buffer.alloc(pad)); at += pad }
    view.byteOffset = at
    view.byteLength = bytes.byteLength
    parts.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    at += bytes.byteLength
  }
  const binChunk = Buffer.concat([...parts, Buffer.alloc((4 - (at % 4)) % 4)])
  out.buffers = [{ byteLength: binChunk.length }]
  let text = Buffer.from(JSON.stringify(out), 'utf8')
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + text.length + 8 + binChunk.length, 8)
  const ch = (len, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(len, 0); h.writeUInt32LE(type, 4); return h }
  return Buffer.concat([head, ch(text.length, 0x4e4f534a), text, ch(binChunk.length, 0x004e4942), binChunk])
}

const COMPONENT = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** A copy of an accessor's values (tightly packed views only, which is what the generators and Blender write). */
export function readAccessor(json, bin, index) {
  const acc = json.accessors[index], view = json.bufferViews[acc.bufferView]
  const Type = COMPONENT[acc.componentType], width = WIDTH[acc.type]
  if (!Type || !width) throw new Error(`accessor ${index}: unsupported ${acc.componentType}/${acc.type}`)
  if (view.byteStride && view.byteStride !== Type.BYTES_PER_ELEMENT * width) throw new Error(`accessor ${index} is interleaved`)
  const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0), count = acc.count * width
  return new Type(bin.buffer.slice(bin.byteOffset + start, bin.byteOffset + start + count * Type.BYTES_PER_ELEMENT))
}

// ── Geometry helpers ──

/** One-ring adjacency (CSR) of a triangle list. */
export function vertexRings(indices, count) {
  const degree = new Int32Array(count + 1)
  for (let i = 0; i < indices.length; i++) degree[indices[i]] += 2
  const start = new Int32Array(count + 1)
  for (let i = 0; i < count; i++) start[i + 1] = start[i] + degree[i]
  const fill = start.slice(0, count), raw = new Int32Array(start[count])
  for (let t = 0; t < indices.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = indices[t + k]
    raw[fill[a]++] = indices[t + (k + 1) % 3]
    raw[fill[a]++] = indices[t + (k + 2) % 3]
  }
  const off = new Int32Array(count + 1), ring = new Int32Array(raw.length)
  let w = 0
  for (let i = 0; i < count; i++) {
    off[i] = w
    const s = raw.subarray(start[i], start[i + 1]).sort()
    for (let j = 0; j < s.length; j++) if (j === 0 || s[j] !== s[j - 1]) ring[w++] = s[j]
  }
  off[count] = w
  return { off, ring: ring.subarray(0, w) }
}

/** Bilateral diffusion of unit normals over the one-ring; only `active` vertices move or are read. */
export function diffuseNormals(normals, rings, active, { iterations, sigmaDeg }) {
  const n = normals.length / 3, { off, ring } = rings
  let a = Float32Array.from(normals), b = Float32Array.from(normals)
  const k = 1 / (sigmaDeg * Math.PI / 180) ** 2 // exp(-θ²/2σ²) with θ² ≈ 2(1 - cos θ)
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue
      const x = a[i * 3], y = a[i * 3 + 1], z = a[i * 3 + 2]
      let sx = x, sy = y, sz = z
      for (let e = off[i]; e < off[i + 1]; e++) {
        const j = ring[e]
        if (!active[j]) continue
        const u = a[j * 3], v = a[j * 3 + 1], q = a[j * 3 + 2]
        const w = Math.exp(-(1 - (x * u + y * v + z * q)) * k)
        sx += u * w; sy += v * w; sz += q * w
      }
      const l = Math.hypot(sx, sy, sz) || 1
      b[i * 3] = sx / l; b[i * 3 + 1] = sy / l; b[i * 3 + 2] = sz / l
    }
    const t = a; a = b; b = t
  }
  return a
}

/**
 * Joint-bilateral ball filter: `active` vertices are pooled into grid clusters (cell `cell`, split by normal octant so
 * the two sides of a thin panel never merge); each active vertex takes the weighted mean of cluster normals within
 * `radius` whose centre lies within `tangentShare * radius` of its tangent plane and whose normal is within the angle
 * sigma of its own (Gaussian in distance, sigma radius / 2).
 */
export function ballFilterNormals(positions, normals, active, { cell, radius, sigmaDeg, passes, tangentShare }) {
  const n = positions.length / 3
  let cur = normals
  const range = 1 / (sigmaDeg * Math.PI / 180) ** 2, spread = 1 / (2 * (radius / 2) ** 2)
  for (let pass = 0; pass < passes; pass++) {
    const index = new Map(), acc = []
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue
      const nx = cur[i * 3], ny = cur[i * 3 + 1], nz = cur[i * 3 + 2]
      const key = `${Math.floor(positions[i * 3] / cell)},${Math.floor(positions[i * 3 + 1] / cell)},${Math.floor(positions[i * 3 + 2] / cell)},${nx > 0 ? 1 : 0}${ny > 0 ? 1 : 0}${nz > 0 ? 1 : 0}`
      let c = index.get(key)
      if (c === undefined) { c = acc.length / 7; index.set(key, c); acc.push(0, 0, 0, 0, 0, 0, 0) }
      const o = c * 7
      acc[o] += positions[i * 3]; acc[o + 1] += positions[i * 3 + 1]; acc[o + 2] += positions[i * 3 + 2]
      acc[o + 3] += nx; acc[o + 4] += ny; acc[o + 5] += nz; acc[o + 6]++
    }
    const count = acc.length / 7, C = new Float32Array(acc.length)
    for (let c = 0; c < count; c++) {
      const o = c * 7, m = acc[o + 6], l = Math.hypot(acc[o + 3], acc[o + 4], acc[o + 5]) || 1
      C.set([acc[o] / m, acc[o + 1] / m, acc[o + 2] / m, acc[o + 3] / l, acc[o + 4] / l, acc[o + 5] / l, m], o)
    }
    const buckets = new Map(), bk = (x, y, z) => `${x},${y},${z}`
    for (let c = 0; c < count; c++) {
      const key = bk(Math.floor(C[c * 7] / radius), Math.floor(C[c * 7 + 1] / radius), Math.floor(C[c * 7 + 2] / radius))
      let list = buckets.get(key)
      if (!list) buckets.set(key, list = [])
      list.push(c)
    }
    const out = Float32Array.from(cur), r2 = radius * radius, plane = tangentShare * radius
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue
      const px = positions[i * 3], py = positions[i * 3 + 1], pz = positions[i * 3 + 2]
      const gx = cur[i * 3], gy = cur[i * 3 + 1], gz = cur[i * 3 + 2]
      const bx = Math.floor(px / radius), by = Math.floor(py / radius), bz = Math.floor(pz / radius)
      let sx = 0, sy = 0, sz = 0
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const list = buckets.get(bk(bx + dx, by + dy, bz + dz))
        if (!list) continue
        for (const c of list) {
          const o = c * 7, ex = C[o] - px, ey = C[o + 1] - py, ez = C[o + 2] - pz, d2 = ex * ex + ey * ey + ez * ez
          if (d2 > r2) continue
          const cosine = gx * C[o + 3] + gy * C[o + 4] + gz * C[o + 5]
          if (cosine < 0.5 || Math.abs(ex * gx + ey * gy + ez * gz) > plane) continue
          const w = C[o + 6] * Math.exp(-d2 * spread) * Math.exp(-(1 - cosine) * range)
          sx += C[o + 3] * w; sy += C[o + 4] * w; sz += C[o + 5] * w
        }
      }
      const l = Math.hypot(sx, sy, sz)
      if (l > 0) { out[i * 3] = sx / l; out[i * 3 + 1] = sy / l; out[i * 3 + 2] = sz / l }
    }
    cur = out
  }
  return cur
}

/** Vertex ids bucketed on a grid of `size` (CSR over a hashed table); `near(x, y, z, fn)` visits the 27 buckets around. */
function vertexGrid(positions, size) {
  const n = positions.length / 3, bits = 21, mask = (1 << bits) - 1, key = new Int32Array(n), count = new Int32Array((1 << bits) + 1)
  const hash = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
  for (let i = 0; i < n; i++) count[(key[i] = hash(Math.floor(positions[i * 3] / size), Math.floor(positions[i * 3 + 1] / size), Math.floor(positions[i * 3 + 2] / size))) + 1]++
  for (let b = 0; b < 1 << bits; b++) count[b + 1] += count[b]
  const fill = count.slice(0, 1 << bits), ids = new Int32Array(n)
  for (let i = 0; i < n; i++) ids[fill[key[i]]++] = i
  return (x, y, z, fn) => {
    const bx = Math.floor(x / size), by = Math.floor(y / size), bz = Math.floor(z / size)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const h = hash(bx + dx, by + dy, bz + dz)
      for (let e = count[h]; e < count[h + 1]; e++) fn(ids[e])
    }
  }
}

/**
 * Seam fairing (#951): generated panel gaps and lamp borders are grooves whose walls wander a millimetre or two along
 * their length, which clear coat reflects as rippled bright lines. A real gap is a smooth curve, so its across-gap
 * normal profile slides along it unchanged. Per vertex, the covariance of normal differences within `tensorRadius`
 * says which way the normals turn (the across direction) and how much (a seam where the mean squared difference is
 * over `minTurn`); the covariances are averaged over `tensorRounds` one-ring rounds, so the seam's direction comes from
 * a few centimetres of it and does not follow the wobble. Then `iterations` rounds of one-ring diffusion move each
 * seam vertex's normal toward the neighbours that lie along the seam (weight `cos^sharpness` of the edge's angle to
 * the seam direction, within `plane` of the tangent plane) and none from across it, so the groove's profile and the
 * gap stay while its wobble along the seam averages out. Every vertex is read (seams are mostly dark trim, outside the
 * paint mask). Units are the positions' (posed fine cells).
 */
export function seamFairNormals(positions, normals, rings, { tensorRadius, minTurn, tensorRounds, iterations, sharpness, plane, moveCells = 0, indices = null }) {
  const n = positions.length / 3, { off, ring } = rings
  const near = vertexGrid(positions, tensorRadius), r2 = tensorRadius * tensorRadius
  let C = new Float32Array(n * 6)
  for (let i = 0; i < n; i++) {
    const px = positions[i * 3], py = positions[i * 3 + 1], pz = positions[i * 3 + 2]
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2]
    let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0, w = 0
    near(px, py, pz, (j) => {
      const ex = positions[j * 3] - px, ey = positions[j * 3 + 1] - py, ez = positions[j * 3 + 2] - pz
      if (ex * ex + ey * ey + ez * ez > r2) return
      if (nx * normals[j * 3] + ny * normals[j * 3 + 1] + nz * normals[j * 3 + 2] < 0) return
      const ux = normals[j * 3] - nx, uy = normals[j * 3 + 1] - ny, uz = normals[j * 3 + 2] - nz
      cxx += ux * ux; cxy += ux * uy; cxz += ux * uz; cyy += uy * uy; cyz += uy * uz; czz += uz * uz; w++
    })
    if (w) C.set([cxx / w, cxy / w, cxz / w, cyy / w, cyz / w, czz / w], i * 6)
  }
  for (let round = 0; round < tensorRounds; round++) {
    const D = Float32Array.from(C)
    for (let i = 0; i < n; i++) {
      const d = off[i + 1] - off[i] + 1
      for (let k = 0; k < 6; k++) {
        let s = C[i * 6 + k]
        for (let e = off[i]; e < off[i + 1]; e++) s += C[ring[e] * 6 + k]
        D[i * 6 + k] = s / d
      }
    }
    C = D
  }
  // The along-seam direction per seam vertex (zero elsewhere): n x (top eigenvector in the tangent plane).
  const T = new Float32Array(n * 3)
  let seams = 0
  for (let i = 0; i < n; i++) {
    const [cxx, cxy, cxz, cyy, cyz, czz] = C.subarray(i * 6, i * 6 + 6)
    if (cxx + cyy + czz < minTurn) continue
    let ax = 1, ay = 0.7, az = 0.4
    for (let k = 0; k < 16; k++) {
      const qx = cxx * ax + cxy * ay + cxz * az, qy = cxy * ax + cyy * ay + cyz * az, qz = cxz * ax + cyz * ay + czz * az
      const l = Math.hypot(qx, qy, qz) || 1
      ax = qx / l; ay = qy / l; az = qz / l
    }
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2]
    const tx = ny * az - nz * ay, ty = nz * ax - nx * az, tz = nx * ay - ny * ax, l = Math.hypot(tx, ty, tz)
    if (l < 0.3) continue
    T[i * 3] = tx / l; T[i * 3 + 1] = ty / l; T[i * 3 + 2] = tz / l
    seams++
  }
  let a = Float32Array.from(normals), b = Float32Array.from(normals)
  let moved = null
  if (moveCells > 0 && indices) {
    // Straighten the groove itself: seam vertices move toward their along-seam neighbours (capped at moveCells), then
    // take area-weighted face normals of the moved surface, which the normal diffusion below smooths along the seam.
    const P = Float32Array.from(positions), Q = Float32Array.from(positions)
    for (let it = 0; it < iterations; it++) {
      for (let i = 0; i < n; i++) {
        const tx = T[i * 3], ty = T[i * 3 + 1], tz = T[i * 3 + 2]
        if (!tx && !ty && !tz) continue
        let sx = 0, sy = 0, sz = 0, sw = 0
        for (let e = off[i]; e < off[i + 1]; e++) {
          const j = ring[e], ex = P[j * 3] - P[i * 3], ey = P[j * 3 + 1] - P[i * 3 + 1], ez = P[j * 3 + 2] - P[i * 3 + 2], el = Math.hypot(ex, ey, ez)
          if (!el) continue
          const w = Math.abs((ex * tx + ey * ty + ez * tz) / el) ** sharpness
          sx += ex * w; sy += ey * w; sz += ez * w; sw += w
        }
        if (sw < 1e-3) continue
        // Only the part of the move across the seam and off the surface: sliding along the seam changes nothing.
        let mx = 0.5 * sx / sw, my = 0.5 * sy / sw, mz = 0.5 * sz / sw
        const along = mx * tx + my * ty + mz * tz
        mx -= along * tx; my -= along * ty; mz -= along * tz
        let qx = P[i * 3] + mx - positions[i * 3], qy = P[i * 3 + 1] + my - positions[i * 3 + 1], qz = P[i * 3 + 2] + mz - positions[i * 3 + 2]
        const ql = Math.hypot(qx, qy, qz)
        if (ql > moveCells) { qx *= moveCells / ql; qy *= moveCells / ql; qz *= moveCells / ql }
        Q[i * 3] = positions[i * 3] + qx; Q[i * 3 + 1] = positions[i * 3 + 1] + qy; Q[i * 3 + 2] = positions[i * 3 + 2] + qz
      }
      P.set(Q)
    }
    moved = P
    const fn = new Float32Array(n * 3)
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2]
      const ux = P[i1 * 3] - P[i0 * 3], uy = P[i1 * 3 + 1] - P[i0 * 3 + 1], uz = P[i1 * 3 + 2] - P[i0 * 3 + 2]
      const vx = P[i2 * 3] - P[i0 * 3], vy = P[i2 * 3 + 1] - P[i0 * 3 + 1], vz = P[i2 * 3 + 2] - P[i0 * 3 + 2]
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
      for (const k of [i0, i1, i2]) { fn[k * 3] += cx; fn[k * 3 + 1] += cy; fn[k * 3 + 2] += cz }
    }
    for (let i = 0; i < n; i++) {
      if (!T[i * 3] && !T[i * 3 + 1] && !T[i * 3 + 2]) continue
      const l = Math.hypot(fn[i * 3], fn[i * 3 + 1], fn[i * 3 + 2])
      // Keep the stored normal's side (the generator's winding is not trusted to agree).
      if (l > 0) { const s = Math.sign(fn[i * 3] * a[i * 3] + fn[i * 3 + 1] * a[i * 3 + 1] + fn[i * 3 + 2] * a[i * 3 + 2]) || 1; for (let k = 0; k < 3; k++) a[i * 3 + k] = b[i * 3 + k] = s * fn[i * 3 + k] / l }
    }
  }
  const positionsUsed = moved ?? positions
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      const tx = T[i * 3], ty = T[i * 3 + 1], tz = T[i * 3 + 2]
      if (!tx && !ty && !tz) continue
      const px = positionsUsed[i * 3], py = positionsUsed[i * 3 + 1], pz = positionsUsed[i * 3 + 2]
      const nx = a[i * 3], ny = a[i * 3 + 1], nz = a[i * 3 + 2]
      let sx = nx, sy = ny, sz = nz
      for (let e = off[i]; e < off[i + 1]; e++) {
        const j = ring[e], ex = positionsUsed[j * 3] - px, ey = positionsUsed[j * 3 + 1] - py, ez = positionsUsed[j * 3 + 2] - pz
        const el = Math.hypot(ex, ey, ez)
        if (!el || Math.abs(ex * nx + ey * ny + ez * nz) > plane * el) continue
        const c = (ex * tx + ey * ty + ez * tz) / el, w = Math.abs(c) ** sharpness
        if (w < 1e-3 || nx * a[j * 3] + ny * a[j * 3 + 1] + nz * a[j * 3 + 2] < 0) continue
        sx += a[j * 3] * w; sy += a[j * 3 + 1] * w; sz += a[j * 3 + 2] * w
      }
      const l = Math.hypot(sx, sy, sz) || 1
      b[i * 3] = sx / l; b[i * 3 + 1] = sy / l; b[i * 3 + 2] = sz / l
    }
    for (let i = 0; i < n; i++) if (!T[i * 3] && !T[i * 3 + 1] && !T[i * 3 + 2]) { b[i * 3] = a[i * 3]; b[i * 3 + 1] = a[i * 3 + 1]; b[i * 3 + 2] = a[i * 3 + 2] }
    const t = a; a = b; b = t
  }
  return { normals: a, positions: moved, stats: { seamVertices: seams } }
}

/** Otsu split of byte luminances. */
export function otsu(hist) {
  let total = 0, sum = 0
  for (let b = 0; b < 256; b++) { total += hist[b]; sum += b * hist[b] }
  let wB = 0, sumB = 0, best = -1, split = 128
  for (let b = 0; b < 256; b++) {
    wB += hist[b]
    if (!wB) continue
    const wF = total - wB
    if (!wF) break
    sumB += b * hist[b]
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2
    if (between > best) { best = between; split = b + 1 }
  }
  return split
}

export const texel = (tex, u, v) => {
  const x = Math.min(tex.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * tex.width)))
  const y = Math.min(tex.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * tex.height)))
  return (y * tex.width + x) * 4
}

/** Least-squares affine map from `from` to `to` points (both xyz triples): returns a 3x4 row-major matrix and the residual. */
export function fitAffine(from, to) {
  const n = from.length / 3, ata = new Float64Array(16), atb = [new Float64Array(4), new Float64Array(4), new Float64Array(4)]
  for (let i = 0; i < n; i++) {
    const r = [from[i * 3], from[i * 3 + 1], from[i * 3 + 2], 1]
    for (let a = 0; a < 4; a++) { for (let b = 0; b < 4; b++) ata[a * 4 + b] += r[a] * r[b]; for (let k = 0; k < 3; k++) atb[k][a] += r[a] * to[i * 3 + k] }
  }
  const solve = (m, y) => {
    const A = Array.from({ length: 4 }, (_, r) => [...m.slice(r * 4, r * 4 + 4), y[r]])
    for (let c = 0; c < 4; c++) {
      let p = c
      for (let r = c + 1; r < 4; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
      ;[A[c], A[p]] = [A[p], A[c]]
      for (let r = 0; r < 4; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 5; k++) A[r][k] -= f * A[c][k] }
    }
    return A.map((row, r) => row[4] / row[r])
  }
  const M = [0, 1, 2].map((k) => solve(ata, atb[k]))
  let worst = 0
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = M[k][0] * from[i * 3] + M[k][1] * from[i * 3 + 1] + M[k][2] * from[i * 3 + 2] + M[k][3]
    worst = Math.max(worst, Math.abs(v - to[i * 3 + k]))
  }
  return { M, residual: worst }
}

const inv3 = (m) => {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det]
}

/**
 * Flattens the body inside each erase box onto the surface around it and paints its texels like the paint around it.
 * A box is [x0, x1, y0, y1, z0, z1] in posed fine cells; `mirror` adds its reflection across the body's mid z. The
 * depth axis is the one the paint around the box faces along. Inside the box, every vertex within `maxDepth` cells of
 * a quadratic fit depth = f(u, v) to the paint vertices in a ring 1.5 cells around it is squashed onto the fit and takes
 * the fit's normal (deeper vertices, an inner panel, stay) (each keeps `keep` of its offset from the fit, so nothing welds or flips). Returns the moved vertex ids and the faces whose three corners moved.
 */
export function eraseBoxes({ posed, normals, indices, active, boxes, midZ, maxDepth = 2, keep = 0.08 }) {
  const all = []
  for (const box of boxes) {
    all.push(box.slice(0, 6))
    if (box[6]) all.push([box[0], box[1], box[2], box[3], 2 * midZ - box[5], 2 * midZ - box[4]])
  }
  const n = posed.length / 3, moved = new Uint8Array(n), reports = []
  for (const [x0, x1, y0, y1, z0, z1] of all) {
    const lo = [x0, y0, z0], hi = [x1, y1, z1], margin = 1.5
    const within = (i, m) => [0, 1, 2].every((k) => posed[i * 3 + k] >= lo[k] - m && posed[i * 3 + k] <= hi[k] + m)
    // The depth axis is the one the paint around the box faces along; the surface is a height field over the other two.
    const mean = [0, 0, 0]
    for (let i = 0; i < n; i++) if (active[i] && within(i, margin) && !within(i, 0)) for (let k = 0; k < 3; k++) mean[k] += normals[i * 3 + k]
    const depth = mean.map(Math.abs).indexOf(Math.max(...mean.map(Math.abs))), [u, v] = [0, 1, 2].filter((k) => k !== depth)
    const inUV = (i, m) => [u, v].every((k) => posed[i * 3 + k] >= lo[k] - m && posed[i * 3 + k] <= hi[k] + m)
      && posed[i * 3 + depth] >= lo[depth] && posed[i * 3 + depth] <= hi[depth]
    const ring = [], candidates = []
    for (let i = 0; i < n; i++) {
      if (inUV(i, 0)) candidates.push(i)
      else if (active[i] && inUV(i, margin)) ring.push(i)
    }
    if (ring.length < 12 || !candidates.length) throw new Error(`erase box ${[x0, x1, y0, y1, z0, z1]} has ${candidates.length} vertices inside and ${ring.length} paint vertices around it`)
    // z = c0 + c1 u + c2 v + c3 u² + c4 uv + c5 v², centred on the box.
    const cu = (lo[u] + hi[u]) / 2, cv = (lo[v] + hi[v]) / 2
    const basis = (pu, pv) => { const a = pu - cu, b = pv - cv; return [1, a, b, a * a, a * b, b * b] }
    const ata = new Float64Array(36), aty = new Float64Array(6)
    for (const i of ring) {
      const r = basis(posed[i * 3 + u], posed[i * 3 + v]), y = posed[i * 3 + depth]
      for (let a = 0; a < 6; a++) { aty[a] += r[a] * y; for (let b = 0; b < 6; b++) ata[a * 6 + b] += r[a] * r[b] }
    }
    for (let a = 0; a < 6; a++) ata[a * 6 + a] += 1e-6
    const A = Array.from({ length: 6 }, (_, r) => [...ata.slice(r * 6, r * 6 + 6), aty[r]])
    for (let c = 0; c < 6; c++) {
      let p = c
      for (let r = c + 1; r < 6; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
      ;[A[c], A[p]] = [A[p], A[c]]
      for (let r = 0; r < 6; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 7; k++) A[r][k] -= f * A[c][k] }
    }
    const coef = A.map((row, r) => row[6] / row[r])
    // Which way the outside faces along the depth axis: the ring's mean normal.
    let sign = 0
    for (const i of ring) sign += normals[i * 3 + depth]
    sign = Math.sign(sign) || 1
    let lift = 0
    const fit = (i) => { const a = posed[i * 3 + u] - cu, b = posed[i * 3 + v] - cv; return coef[0] + coef[1] * a + coef[2] * b + coef[3] * a * a + coef[4] * a * b + coef[5] * b * b }
    // Only the skin near the fitted surface: anything deeper (an inner panel, the cabin) stays where it is.
    const inner = candidates.filter((i) => Math.abs(fit(i) - posed[i * 3 + depth]) <= maxDepth)
    for (const i of inner) {
      const a = posed[i * 3 + u] - cu, b = posed[i * 3 + v] - cv
      // Squash, not drop: a vertex keeps `keep` of its offset from the fit, so a pocket's wall top and foot stay apart
      // (dropped onto the fit they weld into a collapsed edge the hero topology check rejects) and no face flips.
      const z = fit(i), offset = posed[i * 3 + depth] - z
      lift = Math.max(lift, Math.abs(offset) * (1 - keep))
      posed[i * 3 + depth] = z + keep * offset
      // The fit's normal: (-dz/du, -dz/dv, 1) on (u, v, depth), facing outward.
      const g = [0, 0, 0]
      g[u] = -(coef[1] + 2 * coef[3] * a + coef[4] * b); g[v] = -(coef[2] + coef[4] * a + 2 * coef[5] * b); g[depth] = 1
      const l = Math.hypot(...g)
      for (let k = 0; k < 3; k++) normals[i * 3 + k] = sign * g[k] / l
      moved[i] = 1
    }
    reports.push({ box: [x0, x1, y0, y1, z0, z1].map((x) => +x.toFixed(2)), depthAxis: 'xyz'[depth], vertices: inner.length, deeperKept: candidates.length - inner.length, ring: ring.length, maxMoveCells: +lift.toFixed(3) })
  }
  const faces = []
  for (let t = 0; t < indices.length; t += 3) if (moved[indices[t]] && moved[indices[t + 1]] && moved[indices[t + 2]]) faces.push(t / 3)
  return { moved, faces, reports }
}

/**
 * Thickens thin generated parts (a blade mirror the generator left a few cm thick) about their own mid-plane. Each
 * spec is `{ box: [x0, x1, y0, y1, z0, z1], mirror, axis, factor, fade }` in posed fine cells: inside the box, every
 * vertex's offset along `axis` ('x' | 'y' | 'z') from the least-squares plane through the box's vertices (the part's
 * mid-plane, both of its faces counted) is scaled by `factor`, eased to 1 over `fade` (`{ axis, full, none }`: full
 * scale at `full`, none at `none`, so the part's mount on the body stays welded). Normals take the scale's inverse
 * transpose. `mirror` adds the box's reflection across the body's mid z (the fade's z with it). Returns the moved
 * vertex ids and per-box reports.
 */
export function thickenBoxes({ posed, normals, specs, midZ }) {
  const AXES = { x: 0, y: 1, z: 2 }
  const all = []
  for (const spec of specs) {
    all.push(spec)
    if (spec.mirror) {
      const [x0, x1, y0, y1, z0, z1] = spec.box
      const fade = spec.fade && spec.fade.axis === 'z' ? { ...spec.fade, full: 2 * midZ - spec.fade.full, none: 2 * midZ - spec.fade.none } : spec.fade
      all.push({ ...spec, box: [x0, x1, y0, y1, 2 * midZ - z1, 2 * midZ - z0], fade, mirror: false })
    }
  }
  const n = posed.length / 3, moved = new Uint8Array(n), reports = []
  for (const { box, axis = 'y', factor, fade } of all) {
    if (!(factor > 0)) throw new Error(`thicken factor ${factor} must be positive`)
    const [x0, x1, y0, y1, z0, z1] = box, lo = [x0, y0, z0], hi = [x1, y1, z1]
    const a = AXES[axis], [u, v] = [0, 1, 2].filter((k) => k !== a)
    const inside = []
    for (let i = 0; i < n; i++) if ([0, 1, 2].every((k) => posed[i * 3 + k] >= lo[k] && posed[i * 3 + k] <= hi[k])) inside.push(i)
    if (inside.length < 12) throw new Error(`thicken box ${box} has ${inside.length} vertices`)
    // Mid-plane p[a] = c0 + c1 p[u] + c2 p[v], least squares over the box's vertices.
    const m = new Float64Array(9), r = new Float64Array(3)
    for (const i of inside) {
      const row = [1, posed[i * 3 + u], posed[i * 3 + v]], y = posed[i * 3 + a]
      for (let p = 0; p < 3; p++) { r[p] += row[p] * y; for (let q = 0; q < 3; q++) m[p * 3 + q] += row[p] * row[q] }
    }
    const c = inv3(Array.from(m)), coef = [0, 1, 2].map((p) => c[p * 3] * r[0] + c[p * 3 + 1] * r[1] + c[p * 3 + 2] * r[2])
    let before = [Infinity, -Infinity], after = [Infinity, -Infinity], count = 0
    for (const i of inside) {
      const w = fade ? Math.max(0, Math.min(1, (posed[i * 3 + AXES[fade.axis]] - fade.none) / (fade.full - fade.none))) : 1
      const s = 1 + (factor - 1) * w * w * (3 - 2 * w)
      if (s === 1) continue
      const mid = coef[0] + coef[1] * posed[i * 3 + u] + coef[2] * posed[i * 3 + v], offset = posed[i * 3 + a] - mid
      before = [Math.min(before[0], offset), Math.max(before[1], offset)]
      posed[i * 3 + a] = mid + offset * s
      after = [Math.min(after[0], offset * s), Math.max(after[1], offset * s)]
      normals[i * 3 + a] /= s
      const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1
      for (let k = 0; k < 3; k++) normals[i * 3 + k] /= l
      moved[i] = 1
      count++
    }
    reports.push({ box: box.map((x) => +x.toFixed(2)), axis, factor, vertices: count, thicknessBefore: +(before[1] - before[0]).toFixed(2), thicknessAfter: +(after[1] - after[0]).toFixed(2) })
  }
  return { moved, reports }
}

/**
 * What sticks out of each side of a posed body above its belt (door mirrors), and how thick it is against how far it
 * reaches. The body's side is the outermost z of its vertices between 15% and 45% of its height (below the mirrors,
 * above the wheel arches' lips); a vertex above 45% of the height and more than `margin` cells outside that side is a
 * protrusion. Per side: `reach` (cells out from the side), `thickness` (the median, over 1-cell columns in x and z,
 * of the protrusion's height in y), `ratio` = thickness / reach, and `vertices`. A real mirror housing stands about
 * half as tall as it reaches; the pious's generated blades stood 0.2 of it and read as snapped off at traffic
 * distance (#584): `MIN_PROTRUSION_RATIO` fails one under it (source-fair throws). Measured: pious blades 0.19, its
 * housings 0.67, rove 1.13, polygon 0.76, furia 0.68-0.91, adler 1.47; the patrol and steiner mirrors stay inside the
 * lower body's width, so they read null. Null for a side with nothing sticking out.
 */
export const MIN_PROTRUSION_RATIO = 0.35

export function sideProtrusions(posed, size, { margin = 1 } = {}) {
  const n = posed.length / 3, H = size[1]
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < n; i++) {
    const y = posed[i * 3 + 1], z = posed[i * 3 + 2]
    if (y < 0.15 * H || y > 0.45 * H) continue
    lo = Math.min(lo, z); hi = Math.max(hi, z)
  }
  const sides = { near: null, far: null }
  if (!Number.isFinite(lo)) return sides
  for (const [name, out] of [['near', (z) => lo - margin - z], ['far', (z) => z - hi - margin]]) {
    const cols = new Map()
    let reach = 0, vertices = 0
    for (let i = 0; i < n; i++) {
      const y = posed[i * 3 + 1], d = out(posed[i * 3 + 2])
      if (y <= 0.45 * H || d <= 0) continue
      vertices++
      reach = Math.max(reach, d + margin)
      const k = `${Math.floor(posed[i * 3])},${Math.floor(posed[i * 3 + 2])}`
      const c = cols.get(k) ?? [Infinity, -Infinity]
      c[0] = Math.min(c[0], y); c[1] = Math.max(c[1], y)
      cols.set(k, c)
    }
    if (!vertices) continue
    const heights = [...cols.values()].map(([a, b]) => b - a).sort((a, b) => a - b)
    const thickness = heights[heights.length >> 1]
    sides[name] = { reach: +reach.toFixed(2), thickness: +thickness.toFixed(2), ratio: +(thickness / reach).toFixed(3), vertices }
  }
  return sides
}

/**
 * Paints the UV footprint of `faces` in an RGBA texture with the median colour of the texels under `ring` vertices
 * (the paint around the erased detail). Returns the number of texels written.
 */
export function inpaintFaces(tex, uvs, indices, faces, ring) {
  const samples = [[], [], [], []]
  for (const i of ring) { const o = texel(tex, uvs[i * 2], uvs[i * 2 + 1]); for (let k = 0; k < 4; k++) samples[k].push(tex.data[o + k]) }
  const median = samples.map((s) => s.sort((a, b) => a - b)[s.length >> 1] ?? 0)
  let written = 0
  const W = tex.width, H = tex.height
  for (const f of faces) {
    const p = [0, 1, 2].map((k) => { const i = indices[f * 3 + k]; return [uvs[i * 2] * W, uvs[i * 2 + 1] * H] })
    const x0 = Math.max(0, Math.floor(Math.min(p[0][0], p[1][0], p[2][0])) - 1), x1 = Math.min(W - 1, Math.ceil(Math.max(p[0][0], p[1][0], p[2][0])) + 1)
    const y0 = Math.max(0, Math.floor(Math.min(p[0][1], p[1][1], p[2][1])) - 1), y1 = Math.min(H - 1, Math.ceil(Math.max(p[0][1], p[1][1], p[2][1])) + 1)
    const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0])
    if (Math.abs(area) < 1e-12) continue
    // One texel of dilation so a bilinear fetch at the triangle's edge never reads the old detail.
    const grow = 1.5 / Math.sqrt(Math.abs(area))
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5
      const w0 = ((p[1][0] - px) * (p[2][1] - py) - (p[1][1] - py) * (p[2][0] - px)) / area
      const w1 = ((p[2][0] - px) * (p[0][1] - py) - (p[2][1] - py) * (p[0][0] - px)) / area
      if (w0 < -grow || w1 < -grow || 1 - w0 - w1 < -grow) continue
      tex.data.set(median, (y * W + x) * 4)
      written++
    }
  }
  return written
}

/** Fairs and erases one GLB's body (its largest primitive). Returns the new GLB bytes and a report. */
export async function fairSourceGlb({ glbBytes, pose, erase = [], thicken = [], fair = SOURCE_FAIR_DEFAULTS, log = () => {} }) {
  const { json, bin } = parseGlb(glbBytes)
  const { readGlb } = await import('./bake-mesh.mjs')
  const { describeCoreFailure, wasmBakeMesh } = await import('../page/fine-core.ts')
  const { readPng, writePng } = await import('./detail.mjs')
  for (const node of json.nodes ?? []) if (node.matrix || node.translation || node.rotation || node.scale) throw new Error('source fairing expects identity node transforms')
  // The body: the primitive with the most vertices.
  const prims = json.meshes.flatMap((mesh) => mesh.primitives)
  const body = prims.reduce((best, p) => (json.accessors[p.attributes.POSITION].count > json.accessors[best.attributes.POSITION].count ? p : best))
  const local = readAccessor(json, bin, body.attributes.POSITION)
  const normalsLocal = readAccessor(json, bin, body.attributes.NORMAL)
  const uvs = readAccessor(json, bin, body.attributes.TEXCOORD_0)
  const indices = readAccessor(json, bin, body.indices)
  const n = local.length / 3
  // The posed frame: the bake's own stage one over the whole GLB (body vertices first when the body is node 0).
  const glb = readGlb(glbBytes)
  const t0 = performance.now()
  const baked = wasmBakeMesh(glb.verts, glb.indices, { ...pose, largestComponentOnly: true })
  if (!baked) throw new Error(describeCoreFailure('wasmBakeMesh'))
  let first = 0
  for (let i = 0; i + n * 3 <= glb.verts.length; i += 3) if (glb.verts[i] === local[0] && glb.verts[i + 1] === local[1] && glb.verts[i + 2] === local[2]) { first = i / 3; break }
  const posedAll = baked.posedVerts.subarray(first * 3, first * 3 + n * 3)
  const { M, residual } = fitAffine(local, posedAll)
  log(`pose: stage one ${((performance.now() - t0) / 1000).toFixed(1)} s, affine residual ${residual.toExponential(2)} cells`)
  if (residual > 1e-3) throw new Error(`the posed frame is not an affine map of the GLB (residual ${residual} cells)`)
  const L = [M[0][0], M[0][1], M[0][2], M[1][0], M[1][1], M[1][2], M[2][0], M[2][1], M[2][2]], Li = inv3(L)
  const posed = new Float32Array(n * 3), normals = new Float32Array(n * 3)
  // Normals map by the inverse transpose of L.
  for (let i = 0; i < n; i++) {
    const [x, y, z] = local.subarray(i * 3, i * 3 + 3), [a, b, c] = normalsLocal.subarray(i * 3, i * 3 + 3)
    for (let k = 0; k < 3; k++) posed[i * 3 + k] = M[k][0] * x + M[k][1] * y + M[k][2] * z + M[k][3]
    const m = [Li[0] * a + Li[3] * b + Li[6] * c, Li[1] * a + Li[4] * b + Li[7] * c, Li[2] * a + Li[5] * b + Li[8] * c], l = Math.hypot(...m) || 1
    for (let k = 0; k < 3; k++) normals[i * 3 + k] = m[k] / l
  }
  // Paint: vertices whose base colour is above the Otsu split of the body's texels.
  const material = json.materials[body.material ?? 0]
  const imageOf = (info) => (info ? json.textures[info.index].source : null)
  const baseImage = imageOf(material.pbrMetallicRoughness?.baseColorTexture), mrImage = imageOf(material.pbrMetallicRoughness?.metallicRoughnessTexture)
  const imageBytes = (i) => { const v = json.bufferViews[json.images[i].bufferView]; return bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength) }
  if (baseImage === null || json.images[baseImage].mimeType !== 'image/png') throw new Error('source fairing needs a PNG base colour (run generate-car-glb first)')
  const base = readPng(imageBytes(baseImage))
  const luma = new Uint8Array(n), hist = new Float64Array(256)
  for (let i = 0; i < n; i++) {
    const o = texel(base, uvs[i * 2], uvs[i * 2 + 1])
    luma[i] = Math.round(0.2126 * base.data[o] + 0.7152 * base.data[o + 1] + 0.0722 * base.data[o + 2])
    hist[luma[i]]++
  }
  const split = otsu(hist), active = new Uint8Array(n)
  let paint = 0
  for (let i = 0; i < n; i++) if (luma[i] >= split) { active[i] = 1; paint++ }
  log(`paint: ${paint} of ${n} vertices (luminance split ${split})`)
  const report = { vertices: n, paintVertices: paint, lumaSplit: split, poseResidual: residual }
  // Erase boxes before fairing, so the fit's normals are faired into the paint around them.
  const replace = new Map()
  const rings = vertexRings(indices, n)
  let erased = null
  if (erase.length) {
    erased = eraseBoxes({ posed, normals, indices, active, boxes: erase, midZ: baked.size[2] / 2 })
    report.erase = erased.reports
    const ring = []
    for (let i = 0; i < n; i++) if (active[i] && !erased.moved[i]) {
      for (const r of erased.reports) {
        const [x0, x1, y0, y1, z0, z1] = r.box, m = 1.5, p = posed.subarray(i * 3, i * 3 + 3)
        if (p[0] >= x0 - m && p[0] <= x1 + m && p[1] >= y0 - m && p[1] <= y1 + m && p[2] >= z0 - m && p[2] <= z1 + m) { ring.push(i); break }
      }
    }
    report.inpaint = { faces: erased.faces.length, baseTexels: inpaintFaces(base, uvs, indices, erased.faces, ring) }
    replace.set(json.images[baseImage].bufferView, writePng(base.width, base.height, base.data))
    if (mrImage !== null && json.images[mrImage].mimeType === 'image/png') {
      const mr = readPng(imageBytes(mrImage))
      report.inpaint.mrTexels = inpaintFaces(mr, uvs, indices, erased.faces, ring)
      replace.set(json.images[mrImage].bufferView, writePng(mr.width, mr.height, mr.data))
    }
    for (let i = 0; i < n; i++) if (erased.moved[i]) active[i] = 1
    log(`erase: ${JSON.stringify(report.erase)}, inpaint ${JSON.stringify(report.inpaint)}`)
  }
  // Thicken after erasing and before fairing; thin parts are dark trim, which fairing leaves alone.
  let thickened = null
  if (thicken.length) {
    thickened = thickenBoxes({ posed, normals, specs: thicken, midZ: baked.size[2] / 2 })
    report.thicken = thickened.reports
    log(`thicken: ${JSON.stringify(report.thicken)}`)
  }
  // A blade where a housing should be: what sticks out of each side above the belt must stand thick enough.
  report.protrusions = sideProtrusions(posed, baked.size)
  const blades = Object.entries(report.protrusions).filter(([, p]) => p && p.ratio < MIN_PROTRUSION_RATIO)
  if (blades.length) throw new Error(`side protrusion too thin for a mirror housing (${blades.map(([side, p]) => `${side}: ${p.thickness} cells thick over ${p.reach} out, ratio ${p.ratio}`).join('; ')}; under ${MIN_PROTRUSION_RATIO}): thicken it (sourceFix.thicken)`)
  let faired = normals, seamMoved = null
  if (fair) {
    const t1 = performance.now()
    faired = diffuseNormals(faired, rings, active, fair.graph)
    faired = ballFilterNormals(posed, faired, active, fair.ball)
    if (fair.seam) {
      const t2 = performance.now(), seam = seamFairNormals(posed, faired, rings, { ...SEAM_FAIR_DEFAULTS, ...fair.seam, indices })
      faired = seam.normals
      if (seam.positions) {
        seamMoved = new Uint8Array(n)
        for (let i = 0; i < n * 3; i++) if (seam.positions[i] !== posed[i]) seamMoved[(i / 3) | 0] = 1
        posed.set(seam.positions)
      }
      report.seam = { ...seam.stats, seconds: +((performance.now() - t2) / 1000).toFixed(1) }
      log(`seam: ${JSON.stringify(report.seam)}`)
    }
    report.fair = { ...fair, seconds: +((performance.now() - t1) / 1000).toFixed(1) }
    log(`fair: ${report.fair.seconds} s`)
  }
  if (erased || thickened) {
    const { inspectHeroTopology } = await import('./hero-mesh.mjs')
    const before = inspectHeroTopology(posedAll, indices), after = inspectHeroTopology(posed, indices)
    const shape = (t) => JSON.stringify(t.components.map((c) => [c.triangles, c.invalidEdges]))
    if (shape(before) !== shape(after)) throw new Error(`erasing or thickening changed the body's topology: ${shape(before)} -> ${shape(after)}`)
  }
  // Back to the GLB's own frame.
  const outPos = Float32Array.from(local), outNrm = new Float32Array(n * 3)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++) {
    if (erased?.moved[i] || thickened?.moved[i] || seamMoved?.[i]) {
      const d = [0, 1, 2].map((k) => posed[i * 3 + k] - M[k][3])
      for (let k = 0; k < 3; k++) outPos[i * 3 + k] = Li[k * 3] * d[0] + Li[k * 3 + 1] * d[1] + Li[k * 3 + 2] * d[2]
    }
    const [a, b, c] = faired.subarray(i * 3, i * 3 + 3)
    // posed normal = Lit · local normal, so local normal ∝ Lᵀ · posed normal.
    const m = [L[0] * a + L[3] * b + L[6] * c, L[1] * a + L[4] * b + L[7] * c, L[2] * a + L[5] * b + L[8] * c], l = Math.hypot(...m) || 1
    for (let k = 0; k < 3; k++) { outNrm[i * 3 + k] = m[k] / l; min[k] = Math.min(min[k], outPos[i * 3 + k]); max[k] = Math.max(max[k], outPos[i * 3 + k]) }
  }
  const posAcc = json.accessors[body.attributes.POSITION], nrmAcc = json.accessors[body.attributes.NORMAL]
  if ((posAcc.byteOffset ?? 0) || (nrmAcc.byteOffset ?? 0)) throw new Error('source fairing expects whole-view POSITION and NORMAL accessors')
  replace.set(nrmAcc.bufferView, new Uint8Array(outNrm.buffer))
  if (erased || thickened || seamMoved) { replace.set(posAcc.bufferView, new Uint8Array(outPos.buffer)); posAcc.min = min; posAcc.max = max }
  return { bytes: writeGlb(json, bin, replace), report }
}

// ── CLI ──

async function main(argv) {
  const flag = (name, fallback = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback }
  const id = flag('id')
  let input = argv[0] && !argv[0].startsWith('--') ? argv[0] : null, out = flag('out'), pose, erase = [], thicken = [], fair = SOURCE_FAIR_DEFAULTS
  if (id) {
    const { heroVehicle } = await import('./hero-vehicles.mjs')
    const hero = heroVehicle(id)
    if (!hero?.sourceFix) throw new Error(`hero "${id}" declares no sourceFix`)
    input ??= hero.sourceFix.from
    out ??= hero.glb
    pose = hero.pose
    erase = hero.sourceFix.erase ?? []
    thicken = hero.sourceFix.thicken ?? []
    fair = hero.sourceFix.fair === false ? null : { graph: { ...SOURCE_FAIR_DEFAULTS.graph, ...hero.sourceFix.fair?.graph }, ball: { ...SOURCE_FAIR_DEFAULTS.ball, ...hero.sourceFix.fair?.ball } }
  } else {
    pose = { long: Number(flag('long', 184)), pad: Number(flag('pad', 2)), fitTall: Number(flag('fit-tall', 0)), fitWide: Number(flag('fit-wide', 0)), flipFront: argv.includes('--flip-front'), symmetrize: !argv.includes('--no-symmetrize'), bilateralIters: Number(flag('bilateral-iters', 5)), creaseCos: 0.72 }
  }
  argv.forEach((a, i) => { if (a === '--erase') erase.push(argv[i + 1].split(',').map((s, k) => (k === 6 ? s === 'mirror' : Number(s)))) })
  if (argv.includes('--no-fair')) fair = null
  if (argv.includes('--seam') && fair) fair = { ...fair, seam: Object.fromEntries((flag('seam') ?? '').split(',').filter((kv) => kv.includes('=')).map((kv) => [kv.split('=')[0], Number(kv.split('=')[1])])) }
  if (!input || !out) throw new Error('usage: source-fair.mjs (--id <hero> | <in.glb> --out <out.glb>) [--erase x0,x1,y0,y1,z0,z1[,mirror]] [--no-fair]')
  const glbBytes = readFileSync(input)
  const { bytes, report } = await fairSourceGlb({ glbBytes, pose, erase, thicken, fair, log: (s) => console.error(`source-fair: ${s}`) })
  const tmp = `${out}.${process.pid}.part`
  writeFileSync(tmp, bytes)
  renameSync(tmp, out)
  const sha = (b) => createHash('sha256').update(b).digest('hex')
  const summary = { input: resolve(input), inputSha256: sha(glbBytes), output: resolve(out), sha256: sha(bytes), byteLength: bytes.length, ...report }
  writeFileSync(join(dirname(resolve(out)), `${basename(out, '.glb')}-fair-report.json`), `${JSON.stringify(summary, null, 2)}\n`)
  console.log(JSON.stringify(summary, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.stack ?? err); process.exit(1) })
}

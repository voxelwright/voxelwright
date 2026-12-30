// Per-vertex ambient occlusion for a character, baked once at pack time in the bind pose (#1066).
//
//   node engine/sf/character-ao.ts [folder]   re-bakes every `.chr` in the folder (default: the shipped characters)
//
// `character-pack.ts` runs the same bake on every pack it builds; this command adds it to packs built before it.
//
// Each vertex casts `rays` cosine-weighted rays over the hemisphere of its normal against the character's own triangles (in cells, in the bind pose)
// and keeps how much of the sky it sees within `reach` cells: armpits, the inside of a collar, under a brim, between the
// legs and the folds of a jacket come out dark, an open chest or the top of the head light. The same stage runs for every
// character with the same numbers; nothing is tuned per character.
//
// The rays and their order are fixed (a Fibonacci hemisphere turned per vertex by a hash of its index), so a pack bakes
// to the same bytes every time. Cost: 200 to 400 ms a pack at 48 rays on an M-series Mac (`node
// engine/sf/character-ao.ts` prints each). test/character-skin.mjs checks every shipped pack carries it and re-bakes
// to the same bytes.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHR_STATIC_FLOATS, parseCharacterPack, writeCharacterPack, type CharacterAsset } from '../page/character-format.ts'
import type { CharacterManifest } from './character-pack.ts'
import type { Floats } from './shapes.ts'

/** Rays per vertex. */
export const AO_RAYS = 48
/** How far a ray looks, in cells (10 cm): the scale of a fold, a sleeve, the gap between the legs. */
export const AO_REACH = 3.5
/** Where a ray starts off its surface, in cells, so it does not hit the triangle it leaves. */
const AO_BIAS = 0.02

interface Bvh {
  /** Six numbers a node: min x, y, z, then max x, y, z. */
  boxes: Floats
  /** Two numbers a node: its children, or a leaf's first place in `order` and how many triangles it has, negated. */
  kids: Int32Array<ArrayBuffer>
  /** Triangles, those of a leaf together. */
  order: Uint32Array<ArrayBuffer>
}

/** A bounding volume hierarchy over the triangles: node boxes and the triangle order, built by median splits. */
function buildBvh(pos: Floats, indices: Uint32Array<ArrayBuffer>): Bvh {
  const triCount = indices.length / 3
  const cx = new Float32Array(triCount), cy = new Float32Array(triCount), cz = new Float32Array(triCount)
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3
    cx[t] = (pos[a] + pos[b] + pos[c]) / 3
    cy[t] = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3
    cz[t] = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3
  }
  const order = new Uint32Array(triCount)
  for (let t = 0; t < triCount; t++) order[t] = t
  // Node: min xyz, max xyz, then (left child | first triangle), (right child | triangle count, negated for a leaf).
  const boxes: number[] = [], kids: number[] = []
  const build = (lo: number, hi: number): number => {
    const node = kids.length / 2
    kids.push(0, 0)
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
    for (let i = lo; i < hi; i++) {
      const t = order[i]
      for (let k = 0; k < 3; k++) {
        const v = indices[t * 3 + k] * 3
        x0 = Math.min(x0, pos[v]); y0 = Math.min(y0, pos[v + 1]); z0 = Math.min(z0, pos[v + 2])
        x1 = Math.max(x1, pos[v]); y1 = Math.max(y1, pos[v + 1]); z1 = Math.max(z1, pos[v + 2])
      }
    }
    boxes[node * 6] = x0; boxes[node * 6 + 1] = y0; boxes[node * 6 + 2] = z0
    boxes[node * 6 + 3] = x1; boxes[node * 6 + 4] = y1; boxes[node * 6 + 5] = z1
    if (hi - lo <= 4) { kids[node * 2] = lo; kids[node * 2 + 1] = -(hi - lo); return node }
    const ex = x1 - x0, ey = y1 - y0, ez = z1 - z0
    const key = ex >= ey && ex >= ez ? cx : ey >= ez ? cy : cz
    const part = Array.from(order.subarray(lo, hi)).sort((p, q) => key[p] - key[q])
    order.set(part, lo)
    const mid = (lo + hi) >> 1
    const left = build(lo, mid), right = build(mid, hi)
    kids[node * 2] = left; kids[node * 2 + 1] = right
    return node
  }
  build(0, triCount)
  return { boxes: Float32Array.from(boxes), kids: Int32Array.from(kids), order }
}

/** Whether a ray from `o` along unit `d` hits any triangle within `far`. */
function occluded(bvh: Bvh, pos: Floats, indices: Uint32Array<ArrayBuffer>, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number, stack: Int32Array<ArrayBuffer>) {
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz
  let sp = 0
  stack[sp++] = 0
  while (sp > 0) {
    const n = stack[--sp], b = n * 6
    let t0 = 0, t1 = far
    let ta = (bvh.boxes[b] - ox) * ix, tb = (bvh.boxes[b + 3] - ox) * ix
    t0 = Math.max(t0, Math.min(ta, tb)); t1 = Math.min(t1, Math.max(ta, tb))
    ta = (bvh.boxes[b + 1] - oy) * iy; tb = (bvh.boxes[b + 4] - oy) * iy
    t0 = Math.max(t0, Math.min(ta, tb)); t1 = Math.min(t1, Math.max(ta, tb))
    ta = (bvh.boxes[b + 2] - oz) * iz; tb = (bvh.boxes[b + 5] - oz) * iz
    t0 = Math.max(t0, Math.min(ta, tb)); t1 = Math.min(t1, Math.max(ta, tb))
    if (t0 > t1) continue
    const a = bvh.kids[n * 2], c = bvh.kids[n * 2 + 1]
    if (c >= 0) { stack[sp++] = a; stack[sp++] = c; continue }
    for (let i = a; i < a - c; i++) {
      const t = bvh.order[i]
      const p0 = indices[t * 3] * 3, p1 = indices[t * 3 + 1] * 3, p2 = indices[t * 3 + 2] * 3
      // Möller–Trumbore, both faces.
      const e1x = pos[p1] - pos[p0], e1y = pos[p1 + 1] - pos[p0 + 1], e1z = pos[p1 + 2] - pos[p0 + 2]
      const e2x = pos[p2] - pos[p0], e2y = pos[p2 + 1] - pos[p0 + 1], e2z = pos[p2 + 2] - pos[p0 + 2]
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x
      const det = e1x * px + e1y * py + e1z * pz
      if (Math.abs(det) < 1e-12) continue
      const inv = 1 / det
      const sx = ox - pos[p0], sy = oy - pos[p0 + 1], sz = oz - pos[p0 + 2]
      const u = (sx * px + sy * py + sz * pz) * inv
      if (u < 0 || u > 1) continue
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x
      const v = (dx * qx + dy * qy + dz * qz) * inv
      if (v < 0 || u + v > 1) continue
      const hit = (e2x * qx + e2y * qy + e2z * qz) * inv
      if (hit > 1e-4 && hit < far) return true
    }
  }
  return false
}

/** Column-major 4x4 product `a * b`. */
function mul4(a: ArrayLike<number>, b: ArrayLike<number>) {
  const o = new Float64Array(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]
    o[c * 4 + r] = s
  }
  return o
}

/**
 * Bakes per-vertex ambient occlusion for a parsed character asset (`staticVertices` in the bind pose, in cells).
 * Returns one byte per vertex: 255 sees the whole sky over its surface, 0 sees none of it.
 */
export function bakeCharacterAo(asset: CharacterAsset, { rays = AO_RAYS, reach = AO_REACH } = {}) {
  const n = asset.vertexCount, sv = asset.staticVertices
  // The stream is in the source mesh's own units; the bind pose in cells is rootNorm x bindMeshMatrix (column-major).
  const m = mul4(asset.rootNorm, asset.bindMeshMatrix)
  const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3)
  for (let v = 0; v < n; v++) {
    const o = v * CHR_STATIC_FLOATS, x = sv[o], y = sv[o + 1], z = sv[o + 2]
    pos[v * 3] = m[0] * x + m[4] * y + m[8] * z + m[12]
    pos[v * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
    pos[v * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
    const a = sv[o + 3], b = sv[o + 4], c = sv[o + 5]
    const nx = m[0] * a + m[4] * b + m[8] * c, ny = m[1] * a + m[5] * b + m[9] * c, nz = m[2] * a + m[6] * b + m[10] * c
    const l = Math.hypot(nx, ny, nz) || 1
    nrm[v * 3] = nx / l; nrm[v * 3 + 1] = ny / l; nrm[v * 3 + 2] = nz / l
  }
  const bvh = buildBvh(pos, asset.indices)
  // Cosine-weighted Fibonacci hemisphere about +z.
  const dirs = new Float32Array(rays * 3), golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < rays; i++) {
    const r = Math.sqrt((i + 0.5) / rays), a = i * golden
    dirs[i * 3] = r * Math.cos(a); dirs[i * 3 + 1] = r * Math.sin(a); dirs[i * 3 + 2] = Math.sqrt(Math.max(0, 1 - r * r))
  }
  const out = new Uint8Array(n), stack = new Int32Array(256)
  for (let v = 0; v < n; v++) {
    const nx = nrm[v * 3], ny = nrm[v * 3 + 1], nz = nrm[v * 3 + 2]
    // A tangent frame about the normal, turned by a hash of the vertex so neighbours sample different directions.
    const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = ax ? 0 : 1
    let tx = ay * nz, ty = -ax * nz, tz = ax * ny - ay * nx
    const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl
    const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx
    const turn = ((Math.imul(v, 2654435761) >>> 0) / 4294967296) * 2 * Math.PI, c = Math.cos(turn), s = Math.sin(turn)
    const ox = pos[v * 3] + nx * AO_BIAS, oy = pos[v * 3 + 1] + ny * AO_BIAS, oz = pos[v * 3 + 2] + nz * AO_BIAS
    let open = 0
    for (let i = 0; i < rays; i++) {
      const lx = dirs[i * 3] * c - dirs[i * 3 + 1] * s, ly = dirs[i * 3] * s + dirs[i * 3 + 1] * c, lz = dirs[i * 3 + 2]
      const dx = tx * lx + bx * ly + nx * lz, dy = ty * lx + by * ly + ny * lz, dz = tz * lx + bz * ly + nz * lz
      if (!occluded(bvh, pos, asset.indices, ox, oy, oz, dx, dy, dz, reach, stack)) open++
    }
    out[v] = Math.round((open / rays) * 255)
  }
  return out
}

/** Re-bakes every pack in `dir` in place (written to a temporary file, then renamed), and its manifest's sizes. */
export function rebakeFolder(dir: string) {
  const done: { file: string; vertices: number; ms: number; mean: number }[] = [], manifestPath = join(dir, 'manifest.json')
  // (character-pack.ts writes it.)
  const manifest: CharacterManifest | null = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.chr')).sort()) {
    const path = join(dir, file), bytes = readFileSync(path)
    const asset = parseCharacterPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    const t0 = performance.now(), ao = bakeCharacterAo(asset), ms = performance.now() - t0
    const tmp = `${path}.tmp.${process.pid}`
    const packed = writeCharacterPack({ ...asset, ao })
    writeFileSync(tmp, packed)
    renameSync(tmp, path)
    const entry = manifest?.characters?.find((c) => c.file === file)
    if (entry) entry.bytes = packed.byteLength
    let sum = 0
    for (const x of ao) sum += x
    done.push({ file, vertices: asset.vertexCount, ms: Math.round(ms), mean: +(sum / ao.length / 255).toFixed(3) })
  }
  if (manifest) {
    const tmp = `${manifestPath}.tmp.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`)
    renameSync(tmp, manifestPath)
  }
  return done
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), 'characters'))
  for (const r of rebakeFolder(dir)) console.log(`${r.file}: ${r.vertices} vertices, ${r.ms} ms, mean ${r.mean}`)
}

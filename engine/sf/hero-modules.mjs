// Independent hero sub-mesh buffers (#584): bake any image-to-3D GLB (cockpit, seat, engine, bolt-on) into its
// own HMS1 payload with its own 65,535-vertex u16 space, placed in the parent car's fine rest grid; and bake one
// alloy rim centre into the wheel mesh layout (`engine/page/wheels.ts`, VERT_FLOATS = 15) for 4x instancing.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  HERO_FLAG_ALBEDO_ATLAS, HERO_FLAG_DOUBLE_SIDED, HMS1_ATLAS_SIDES, MAX_HMS_TRIANGLES, MODULAR_PART_START, MAX_HERO_PART_ID,
} from '../page/hero-limits.mjs'
import { readGlb } from './bake-mesh.mjs'
import { heroSurface, inspectHeroTopology, packHeroMesh, reduceHeroExterior, validateHeroMesh } from './hero-mesh.mjs'

// The detail look-up atlas of an untextured sub-mesh stays 128 x 128; an albedo atlas takes the smallest allowed
// side (HMS1_ATLAS_SIDES) whose 2x2 blocks hold every reduced triangle pair.
const ATLAS_SIDE = HMS1_ATLAS_SIDES[0]
const LAYER = Object.freeze({ PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4 })
const SLOTS = new Set(['cockpit', 'engineBay', 'rim', 'boltOn'])
const VISIBILITY = new Set(['always', 'cabin', 'engineBay', 'wheel'])
// wheels.ts finish kinds.
const FINISH_PLAIN = 0, FINISH_MACHINED = 3
const WHEEL_VERT_FLOATS = 15
const f16 = Math.f16round ?? ((x) => x)

export const DEFAULT_MODULE_CACHE = join(homedir(), '.village', 'engine', 'bake-cache')
// Bumped by hand for changes outside this file that alter a bake; this file's own source is hashed in too.
const CACHE_VERSION = 'hero-modules:4'
let selfDigest = null
const digests = new Map()

/** SHA-256 of a GLB: bytes are hashed directly; a path is memoised by (path, size, mtime) in memory and on disk. */
function glbDigest(src, cacheDir) {
  if (typeof src !== 'string') return createHash('sha256').update(src).digest('hex')
  const abs = resolve(src), st = statSync(abs), memo = `${abs}|${st.size}|${st.mtimeMs}`
  if (digests.has(memo)) return digests.get(memo)
  const file = join(cacheDir, 'glb-digests.json')
  let known = {}
  try { known = JSON.parse(readFileSync(file, 'utf8')) } catch { /* first use or unreadable: rebuild it */ }
  let digest = known[memo]
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    digest = createHash('sha256').update(readFileSync(abs)).digest('hex')
    try {
      mkdirSync(cacheDir, { recursive: true })
      writeFileSync(`${file}.tmp`, JSON.stringify({ ...known, [memo]: digest }))
      renameSync(`${file}.tmp`, file)
    } catch { /* the memo is best effort; the digest itself is exact */ }
  }
  digests.set(memo, digest)
  return digest
}

/**
 * Bake through `~/.village/engine/bake-cache` keyed by (GLB SHA-256, options, this module's source). Only file
 * paths are cached (`cacheDir: null` turns it off); in-memory GLB bytes always bake fresh. A cache file is
 * `[u32 meta length][meta JSON][payload bytes]`; an unreadable one is rebaked and replaced.
 */
function cachedBake(kind, src, opts, fresh, { encode, decode }) {
  const { cacheDir = DEFAULT_MODULE_CACHE, ...rest } = opts
  if (typeof src !== 'string' || !cacheDir) return fresh()
  selfDigest ??= createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex')
  const key = createHash('sha256').update(`${CACHE_VERSION}:${kind}:${selfDigest}:${glbDigest(src, cacheDir)}:`)
    .update(JSON.stringify(rest)).digest('hex')
  const path = join(cacheDir, `${key}.vwmod`)
  if (existsSync(path)) {
    try {
      const buf = readFileSync(path)
      const metaLength = buf.readUInt32LE(0)
      const meta = JSON.parse(buf.toString('utf8', 4, 4 + metaLength))
      const value = decode({ meta, bytes: new Uint8Array(buf.subarray(4 + metaLength)) })
      return { ...value, stats: { ...value.stats, cache: 'hit' } }
    } catch { /* corrupt entry: rebake below */ }
  }
  const value = fresh()
  try {
    const { meta, bytes } = encode(value)
    const head = Buffer.from(JSON.stringify(meta))
    const size = Buffer.alloc(4)
    size.writeUInt32LE(head.length)
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(`${path}.tmp`, Buffer.concat([size, head, Buffer.from(bytes ?? new Uint8Array())]))
    renameSync(`${path}.tmp`, path)
  } catch { /* the cache is best effort */ }
  return { ...value, stats: { ...value.stats, cache: 'miss' } }
}

const glbOf = (src) => readGlb(typeof src === 'string' ? readFileSync(src) : src, { hero: true })
const clamp01 = (x) => Math.max(0, Math.min(1, x))
const linear = (v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4

/** Bilinear-free nearest sample of an RGBA texture (`readPng` shape) at a wrapped UV, as 0..1 floats. */
function sampleTex(tex, u, v) {
  if (!tex) return null
  const x = Math.min(tex.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * tex.width)))
  const y = Math.min(tex.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * tex.height)))
  const i = (y * tex.width + x) * 4
  return [tex.data[i] / 255, tex.data[i + 1] / 255, tex.data[i + 2] / 255, tex.data[i + 3] / 255]
}

/** Surface look at one source UV: linear colour, albedo, alpha, metallic and roughness (glTF B and G). */
function lookAt(glb, u, v) {
  const base = sampleTex(glb.baseTex, u, v) ?? [0.8, 0.8, 0.8, 1]
  const mr = sampleTex(glb.mrTex, u, v)
  const colour = base.slice(0, 3).map(linear)
  return {
    colour, alpha: base[3],
    albedo: 0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2],
    metallic: mr ? mr[2] : 0, rough: mr ? mr[1] : 0.6,
  }
}

const NAME_HINTS = [
  [/glass|window|windscreen|lens|screen/i, LAYER.GLASS],
  [/chrome|metal|steel|alloy|alu/i, LAYER.CHROME_METAL],
  [/lamp|light|led/i, LAYER.LAMP],
  [/paint|carpaint|body/i, LAYER.PAINT],
]

/** Per-triangle HMS1 layer (0..4) from the material name, then the sampled PBR look, else `defaultLayer`. */
function classifyLayer(glb, tri, look, defaultLayer) {
  const prim = glb.hero?.primitives.find((p) => tri >= p.firstTriangle && tri < p.firstTriangle + p.triangleCount)
  const name = prim ? glb.hero.materials[prim.material]?.material?.name ?? '' : ''
  for (const [pattern, layer] of NAME_HINTS) if (pattern.test(name)) return layer
  if (!glb.baseTex && !glb.mrTex) return defaultLayer
  if (look.alpha < 0.6) return LAYER.GLASS
  if (look.metallic > 0.6) return LAYER.CHROME_METAL
  return defaultLayer
}

/** Corner UV of one source triangle's centroid. */
function centroidUv(glb, tri) {
  let u = 0, v = 0
  for (let k = 0; k < 3; k++) {
    const id = glb.indices[tri * 3 + k]
    u += glb.uvs[id * 2] / 3
    v += glb.uvs[id * 2 + 1] / 3
  }
  return [u, v]
}

function bounds(positions) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], positions[i + k])
    max[k] = Math.max(max[k], positions[i + k])
  }
  return { min, max }
}

// Rust's source surface (`hero_surface.rs`) rejects only triangles whose f32 cross product is zero.
const ZERO_AREA = 1e-30

/** Drop triangles with a repeated corner or a squared cross product at or below `minCross2`; `kept` maps back. */
function dropDegenerate(positions, indices, keep = null, minCross2 = 1e-14) {
  const out = [], kept = []
  for (let f = 0; f < indices.length / 3; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => indices[f * 3 + k])
    if (a === b || b === c || a === c) continue
    const p = (i) => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]
    const [pa, pb, pc] = [p(a), p(b), p(c)]
    const e = pb.map((x, i) => x - pa[i]), g = pc.map((x, i) => x - pa[i])
    const n = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]]
    if (!(n[0] * n[0] + n[1] * n[1] + n[2] * n[2] > minCross2)) continue
    out.push(a, b, c)
    kept.push(keep ? keep[f] : f)
  }
  return { indices: Uint32Array.from(out), kept }
}

/**
 * Deterministic vertex-grid cluster decimation for any triangle soup (non-manifold, unwelded, overlapping
 * shells): snap vertices to a uniform grid, average each cell in vertex order, drop collapsed and duplicate
 * triangles, and shrink the grid until at most `target` triangles remain. `labels` ride with their triangles.
 */
export function clusterDecimate(positions, indices, labels, target) {
  const { min, max } = bounds(positions)
  const extent = Math.max(1e-6, ...max.map((x, i) => x - min[i]))
  const run = (res) => {
    const cell = extent / res
    const key = new Map(), sums = [], remap = new Uint32Array(positions.length / 3)
    for (let v = 0; v < positions.length / 3; v++) {
      const ix = Math.floor((positions[v * 3] - min[0]) / cell), iy = Math.floor((positions[v * 3 + 1] - min[1]) / cell)
      const iz = Math.floor((positions[v * 3 + 2] - min[2]) / cell)
      const k = (ix * 4099 + iy) * 4099 + iz
      let id = key.get(k)
      if (id === undefined) { id = sums.length; key.set(k, id); sums.push([0, 0, 0, 0]) }
      const s = sums[id]
      s[0] += positions[v * 3]; s[1] += positions[v * 3 + 1]; s[2] += positions[v * 3 + 2]; s[3]++
      remap[v] = id
    }
    const seen = new Set(), tris = [], triLabels = [], kept = []
    for (let f = 0; f < indices.length / 3; f++) {
      const ids = [0, 1, 2].map((k) => remap[indices[f * 3 + k]])
      if (ids[0] === ids[1] || ids[1] === ids[2] || ids[0] === ids[2]) continue
      const sorted = [...ids].sort((a, b) => a - b).join(',') + ':' + labels[f]
      if (seen.has(sorted)) continue
      seen.add(sorted)
      tris.push(...ids); triLabels.push(labels[f]); kept.push(f)
    }
    return { sums, tris, triLabels, kept }
  }
  let lo = 2, hi = 1024, best = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = run(mid)
    if (r.tris.length / 3 <= target) { best = { res: mid, ...r }; lo = mid + 1 } else hi = mid - 1
  }
  if (!best) best = { res: 2, ...run(2) }
  const pos = new Float32Array(best.sums.length * 3)
  best.sums.forEach(([x, y, z, n], i) => pos.set([x / n, y / n, z / n], i * 3))
  const clean = dropDegenerate(pos, best.tris, best.kept)
  const labelOf = new Map(best.kept.map((f, i) => [f, best.triLabels[i]]))
  return { positions: pos, indices: clean.indices, labels: Uint8Array.from(clean.kept, (f) => labelOf.get(f)), source: clean.kept, resolution: best.res }
}

// Rust's topology and QEM weld corners on a 0.001-unit grid. A 14-cell steering wheel or the 0.72-radius unit rim
// has real bevel corners closer than that, so welding there collapses edges and makes a sound mesh look open.
// Reduction runs in a uniform frame where the soup's largest extent is QEM_SPAN units.
const QEM_SPAN = 100

function qemFrame(positions) {
  const { min, max } = bounds(positions)
  const centre = min.map((x, i) => (x + max[i]) / 2)
  return { centre, scale: QEM_SPAN / Math.max(1e-9, ...max.map((x, i) => x - min[i])) }
}
const intoFrame = (positions, { centre, scale }) => Float32Array.from(positions, (x, i) => (x - centre[i % 3]) * scale)
const outOfFrame = (positions, { centre, scale }) => Float32Array.from(positions, (x, i) => x / scale + centre[i % 3])

/**
 * Reduce to at most `target` triangles: QEM in the QEM_SPAN frame when the soup is closed and manifold there, else
 * deterministic cluster decimation of its non-degenerate triangles. `source` (cluster only) and `fallback` (why QEM
 * did not run) are in terms of the input triangles.
 */
export function reduceSoup(positions, indices, labels, target) {
  if (indices.length / 3 <= target) return { positions, indices, labels, method: 'none' }
  const frame = qemFrame(positions)
  let fallback
  try {
    const framed = intoFrame(positions, frame)
    const invalid = inspectHeroTopology(framed, indices).components.reduce((n, c) => n + c.invalidEdges, 0)
    if (invalid) fallback = `${invalid} open or non-manifold edges`
    else {
      const reduced = reduceHeroExterior(framed, indices, labels, target)
      if (reduced.indices.length / 3 <= target) return { ...reduced, positions: outOfFrame(reduced.positions, frame), method: 'qem' }
      fallback = `QEM stopped at ${reduced.indices.length / 3} triangles`
    }
  } catch (error) {
    fallback = error instanceof Error ? error.message : String(error)
  }
  const clean = dropDegenerate(positions, indices)
  const cluster = clusterDecimate(positions, clean.indices, Uint8Array.from(clean.kept, (f) => labels[f]), target)
  return {
    positions: cluster.positions, indices: cluster.indices, labels: cluster.labels, source: cluster.source.map((f) => clean.kept[f]),
    method: 'cluster', resolution: cluster.resolution, fallback,
  }
}

/** Area-weighted smooth normals per vertex. */
function vertexNormals(positions, indices) {
  const normals = new Float32Array(positions.length)
  for (let f = 0; f < indices.length; f += 3) {
    const [a, b, c] = [indices[f], indices[f + 1], indices[f + 2]]
    const e = [0, 1, 2].map((k) => positions[b * 3 + k] - positions[a * 3 + k])
    const g = [0, 1, 2].map((k) => positions[c * 3 + k] - positions[a * 3 + k])
    const n = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]]
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) normals[v * 3 + k] += n[k]
  }
  for (let v = 0; v < normals.length; v += 3) {
    const len = Math.hypot(normals[v], normals[v + 1], normals[v + 2])
    if (len > 1e-12) for (let k = 0; k < 3; k++) normals[v + k] /= len
    else normals.set([0, 1, 0], v)
  }
  return normals
}

/**
 * The input triangle each reduced triangle takes its look from: cluster output carries it, an unreduced mesh is the
 * identity, and QEM output asks `lookup` (a `heroSurface` over `surface`, whose `kept` maps back to the input).
 */
function sourceTriangles(surface, lookup, reduced) {
  if (reduced.source) return reduced.source
  if (reduced.method === 'none') return Array.from({ length: reduced.indices.length / 3 }, (_, f) => f)
  const queries = new Float32Array(reduced.indices.length / 3 * 7)
  for (let f = 0; f < reduced.indices.length / 3; f++) {
    const c = [0, 1, 2].map((k) => (reduced.positions[reduced.indices[f * 3] * 3 + k]
      + reduced.positions[reduced.indices[f * 3 + 1] * 3 + k] + reduced.positions[reduced.indices[f * 3 + 2] * 3 + k]) / 3)
    queries.set([...c, 0, 0, 0, reduced.labels[f]], f * 7)
  }
  const hits = lookup(queries, -1)
  return Array.from({ length: reduced.indices.length / 3 }, (_, f) => surface.kept[Math.max(0, hits[f * 5])])
}

/** Turn `deg` about +Y (x' = cos x + sin z), then tilt `tiltDeg` about +Z with positive tipping +Y toward +X. */
function turnAndTilt(positions, deg, tiltDeg) {
  if (!deg && !tiltDeg) return positions
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r)
  const t = tiltDeg * Math.PI / 180, ct = Math.cos(t), st = Math.sin(t)
  const out = new Float32Array(positions.length)
  for (let i = 0; i < positions.length; i += 3) {
    const x = c * positions[i] + s * positions[i + 2], y = positions[i + 1], z = -s * positions[i] + c * positions[i + 2]
    out.set([ct * x + st * y, -st * x + ct * y, z], i)
  }
  return out
}

/** Piecewise-linear remap of one coordinate through sorted `[from, to]` breakpoints; outside them it shifts with the end. */
function warpAxis(value, points) {
  if (value <= points[0][0]) return value + points[0][1] - points[0][0]
  for (let i = 1; i < points.length; i++) {
    const [a, b] = points[i - 1], [c, d] = points[i]
    if (value <= c) return b + (value - a) * (d - b) / (c - a)
  }
  const [e, f] = points[points.length - 1]
  return value + f - e
}

const AXES = ['x', 'y', 'z']
const increasing = (points) => Array.isArray(points) && points.length >= 2
  && points.every((p, i) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && (!i || (p[0] > points[i - 1][0] && p[1] > points[i - 1][1])))

function checkWarp(id, warp) {
  if (warp === undefined) return
  if (!Array.isArray(warp)) throw new Error(`hero sub-mesh "${id}" warp must be an array`)
  for (const w of warp) {
    if (!w || !AXES.includes(w.axis) || !increasing(w.points)) throw new Error(`hero sub-mesh "${id}" warp needs an axis and increasing [from, to] points`)
    const where = w.where
    if (where !== undefined && (!where || !AXES.includes(where.axis) || where.axis === w.axis
        || ![where.from, where.to, where.fade ?? 0].every(Number.isFinite) || !(where.to > where.from) || (where.fade ?? 0) < 0)) {
      throw new Error(`hero sub-mesh "${id}" warp.where needs another axis, from < to and fade >= 0`)
    }
  }
}

/** Weight 1 inside [from, to] on `where.axis`, easing to 0 over `fade` cells outside it. */
function warpWeight(where, p) {
  if (!where) return 1
  const v = p[AXES.indexOf(where.axis)], fade = where.fade ?? 0
  const out = Math.max(where.from - v, v - where.to, 0)
  return out === 0 ? 1 : fade > 0 ? Math.max(0, 1 - out / fade) : 0
}

/** Box-filtered sRGB colour and glTF roughness (metal-rough G) at a source UV, as bytes. */
function sampleAlbedo(glb, u, v, radius) {
  const tex = glb.baseTex, mr = glb.mrTex
  const at = (t, k) => {
    const cx = (u - Math.floor(u)) * t.width, cy = (v - Math.floor(v)) * t.height
    const r = Math.max(0, Math.round(radius * t.width / 4096))
    let sum = 0, n = 0
    for (let y = Math.floor(cy) - r; y <= Math.floor(cy) + r; y++) for (let x = Math.floor(cx) - r; x <= Math.floor(cx) + r; x++) {
      const xx = Math.min(t.width - 1, Math.max(0, x)), yy = Math.min(t.height - 1, Math.max(0, y))
      sum += t.data[(yy * t.width + xx) * 4 + k]; n++
    }
    return sum / n
  }
  return [at(tex, 0), at(tex, 1), at(tex, 2), mr ? at(mr, 1) : 153]
}

/**
 * Albedo + roughness atlas for a textured sub-mesh (HERO_FLAG_ALBEDO_ATLAS). The source GLB atlases are thousands
 * of islands a few dozen texels wide: a 128x128 box-downsample of the source UV space (32x32 source texels each)
 * turns them to mud. Instead every reduced triangle pair (two triangles sharing an edge) gets its own 2x2 texel
 * block holding the four corner colours sampled from the source surface; corner UVs sit on the block's texel
 * centres, so bilinear filtering at mip 0 is exactly a per-vertex (Gouraud) blend and never reads another block.
 * A lone triangle stores c10 + c01 - c00 in its fourth texel, which makes the bilinear blend exactly linear.
 * The atlas takes the smallest HMS1 side whose (side / 2)^2 blocks hold them all (128: 4,096; 256: 16,384) and
 * returns null when even the largest is full.
 */
function albedoBlocks(triangles, vertexRgba) {
  const edgeOwner = new Map(), paired = new Int32Array(triangles.length).fill(-1)
  const key = (a, b) => a * 2097152 + b
  triangles.forEach(([a, b, c], t) => { for (const [p, q] of [[a, b], [b, c], [c, a]]) edgeOwner.set(key(p, q), t) })
  const blocks = []
  for (let t = 0; t < triangles.length; t++) {
    if (paired[t] >= 0) continue
    const tri = triangles[t]
    let mate = -1, edge = -1
    for (let e = 0; e < 3 && mate < 0; e++) {
      const u = edgeOwner.get(key(tri[(e + 1) % 3], tri[e]))
      if (u !== undefined && u !== t && paired[u] < 0) { mate = u; edge = e }
    }
    if (mate < 0) { paired[t] = t; blocks.push({ t, corners: [tri[0], tri[1], tri[2]] }); continue }
    paired[t] = mate; paired[mate] = t
    // Shared edge p -> q in t; r is t's third corner, s the mate's.
    const p = tri[edge], q = tri[(edge + 1) % 3], r = tri[(edge + 2) % 3]
    const s = triangles[mate].find((v) => v !== p && v !== q)
    blocks.push({ t, mate, corners: [r, p, q, s] })
  }
  const side = HMS1_ATLAS_SIDES.find((n) => blocks.length <= (n / 2) ** 2)
  if (side === undefined) return null
  const atlas = new Uint8Array(side * side * 4)
  const uvOf = [] // per output triangle: [[vertex, u, v] x3]
  const texel = (bx, by, i, j) => [(2 * bx + i + 0.5) / side, (2 * by + j + 0.5) / side]
  blocks.forEach(({ t, mate, corners }, k) => {
    const bx = k % (side / 2), by = Math.floor(k / (side / 2))
    const put = (i, j, rgba) => atlas.set(rgba.map((x) => Math.max(0, Math.min(255, Math.round(x)))), ((2 * by + j) * side + 2 * bx + i) * 4)
    if (mate === undefined) {
      const [a, b, c] = corners.map((v) => vertexRgba[v])
      put(0, 0, a); put(1, 0, b); put(0, 1, c); put(1, 1, b.map((x, i) => x + c[i] - a[i]))
      uvOf[t] = [[corners[0], ...texel(bx, by, 0, 0)], [corners[1], ...texel(bx, by, 1, 0)], [corners[2], ...texel(bx, by, 0, 1)]]
      return
    }
    const [r, p, q, s] = corners
    put(0, 0, vertexRgba[r]); put(1, 0, vertexRgba[p]); put(0, 1, vertexRgba[q]); put(1, 1, vertexRgba[s])
    const at = { [r]: texel(bx, by, 0, 0), [p]: texel(bx, by, 1, 0), [q]: texel(bx, by, 0, 1), [s]: texel(bx, by, 1, 1) }
    uvOf[t] = triangles[t].map((v) => [v, ...at[v]])
    uvOf[mate] = triangles[mate].map((v) => [v, ...at[v]])
  })
  return { atlas, side, uvOf, blocks: blocks.length, pairs: blocks.filter((b) => b.mate !== undefined).length }
}

/** Place the GLB in the parent's fine rest grid: anchor + scale (+ warp), else uniform box fit. */
function placeSub(id, glb, { box, anchor, scale, warp, rotateY, rotateZ }) {
  if (anchor !== undefined) {
    const s = typeof scale === 'number' ? [scale, scale, scale] : scale
    if (!anchor || !Array.isArray(anchor.from) || !Array.isArray(anchor.to) || anchor.from.length !== 3 || anchor.to.length !== 3
        || ![...anchor.from, ...anchor.to].every(Number.isFinite) || !Array.isArray(s) || s.length !== 3 || !s.every((x) => Number.isFinite(x) && x > 0)) {
      throw new Error(`hero sub-mesh "${id}" needs anchor { from, to } and a positive scale`)
    }
    const local = Float32Array.from(glb.verts, (x, i) => x - anchor.from[i % 3])
    const turned = turnAndTilt(local, rotateY, rotateZ)
    const positions = new Float32Array(turned.length)
    for (let i = 0; i < turned.length; i += 3) {
      const p = [0, 1, 2].map((k) => anchor.to[k] + turned[i + k] * s[k])
      // Warps read the rigidly placed point, so a zone on one axis never depends on another warp's order.
      const placed = [...p]
      for (const w of warp ?? []) {
        const k = AXES.indexOf(w.axis), weight = warpWeight(w.where, placed)
        if (weight > 0) p[k] += (warpAxis(placed[k], w.points) - placed[k]) * weight
      }
      positions.set(p, i)
    }
    return positions
  }
  if (!Array.isArray(box) || box.length !== 6 || !box.every(Number.isFinite) || box[1] <= box[0] || box[3] <= box[2] || box[5] <= box[4]) {
    throw new Error(`hero sub-mesh "${id}" needs a box [x0, x1, y0, y1, z0, z1]`)
  }
  // Rotate, fit uniformly into the box, centre x/z, rest on y0.
  const turned = turnAndTilt(glb.verts, rotateY, rotateZ)
  const { min, max } = bounds(turned)
  const span = max.map((x, i) => x - min[i])
  const [x0, x1, y0, y1, z0, z1] = box
  const fit = Math.min((x1 - x0) / Math.max(span[0], 1e-9), (y1 - y0) / Math.max(span[1], 1e-9), (z1 - z0) / Math.max(span[2], 1e-9))
  const shift = [(x0 + x1) / 2 - (min[0] + max[0]) / 2 * fit, y0 - min[1] * fit, (z0 + z1) / 2 - (min[2] + max[2]) / 2 * fit]
  const positions = new Float32Array(turned.length)
  for (let i = 0; i < turned.length; i += 3) for (let k = 0; k < 3; k++) positions[i + k] = turned[i + k] * fit + shift[k]
  return positions
}

/**
 * Bake one GLB into an independent HMS1 sub-mesh buffer in the parent car's fine rest grid.
 * Placement: either `anchor: { from: [GLB x, y, z], to: [fine x, y, z] }` with `scale` (fine cells per GLB
 * unit, a number or per car axis [x, y, z]) and an optional per-axis piecewise-linear `warp` in fine cells
 * (`{ y: [[from, to], ...] }`), or `box` = [x0, x1, y0, y1, z0, z1] for a uniform fit (centred in x and z,
 * resting on y0). The model turns `rotateY` degrees about +Y, then tilts `rotateZ` degrees about +Z (positive
 * tips its +Y toward +X, as a steering wheel's top leans toward the windscreen). `mirrorZ` reflects it across
 * the plane z = mirrorZ (flipping winding), so a left seat bakes the right seat. Every triangle is tagged
 * `part` and `flags` (default DOUBLE_SIDED, plus ALBEDO_ATLAS when the GLB has a base colour texture), with
 * its layer (0..4) from the material name or sampled base/metal-rough textures, else `defaultLayer`.
 * Triangle counts above `targetTris` reduce by QEM when the model is closed and manifold, else by vertex-grid
 * clustering. With ALBEDO_ATLAS the atlas carries sampled sRGB albedo + roughness per vertex (`albedoBlocks`).
 */
export function bakeHeroSubMesh(glbPath, opts = {}) {
  return cachedBake('sub', glbPath, opts, () => bakeHeroSubMeshFresh(glbOf(glbPath), opts), {
    encode: (sub) => ({ meta: { ...sub, bytes: undefined }, bytes: sub.bytes }),
    decode: ({ meta, bytes }) => ({ ...meta, bytes, transform: undefined }),
  })
}

function bakeHeroSubMeshFresh(glb, {
  slot, id, part = MODULAR_PART_START, box, anchor, scale, warp, targetTris = 8000, mirrorZ = null, defaultLayer = LAYER.TRIM_MATTE,
  rotateY = 0, rotateZ = 0, flags, maxDistCells, visibility, sampleRadius = 6,
} = {}) {
  if (!SLOTS.has(slot) || typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id)) throw new Error('bakeHeroSubMesh needs a slot and an id')
  flags ??= glb.baseTex ? (HERO_FLAG_DOUBLE_SIDED | HERO_FLAG_ALBEDO_ATLAS) : HERO_FLAG_DOUBLE_SIDED
  if (!Number.isInteger(part) || part < 0 || part > MAX_HERO_PART_ID || !Number.isInteger(flags) || flags < 0 || flags > 7
      || !Number.isInteger(defaultLayer) || defaultLayer < 0 || defaultLayer > 4) throw new Error(`hero sub-mesh "${id}" has invalid tags`)
  if (visibility !== undefined && !VISIBILITY.has(visibility)) throw new Error(`hero sub-mesh "${id}" has invalid visibility`)
  if (!Number.isFinite(rotateY) || !Number.isFinite(rotateZ)) throw new Error(`hero sub-mesh "${id}" rotations must be finite`)
  checkWarp(id, warp)
  const albedo = (flags & HERO_FLAG_ALBEDO_ATLAS) !== 0
  if (albedo && !glb.baseTex) throw new Error(`hero sub-mesh "${id}" asks for an albedo atlas but the GLB has no base colour texture`)
  const triangles = glb.indices.length / 3
  if (!triangles) throw new Error(`hero sub-mesh "${id}" GLB has no triangles`)

  const positions = placeSub(id, glb, { box, anchor, scale, warp, rotateY, rotateZ })
  const indices = Uint32Array.from(glb.indices)
  if (mirrorZ !== null) {
    if (!Number.isFinite(mirrorZ)) throw new Error(`hero sub-mesh "${id}" mirrorZ must be finite`)
    for (let i = 2; i < positions.length; i += 3) positions[i] = 2 * mirrorZ - positions[i]
    for (let f = 0; f < indices.length; f += 3) [indices[f + 1], indices[f + 2]] = [indices[f + 2], indices[f + 1]]
  }

  // Classify each source triangle once; its look and layer ride through the reduction.
  const looks = Array.from({ length: triangles }, (_, f) => lookAt(glb, ...centroidUv(glb, f)))
  const sourceLabels = Uint8Array.from(looks, (look, f) => classifyLayer(glb, f, look, defaultLayer))
  // Every source triangle goes to the reduction (dropping "tiny" ones in fine cells punched holes in sound bevels and
  // forced cluster decimation). The look-up surface leaves out only exact zero-area triangles, which Rust rejects.
  const surfaceTris = dropDegenerate(positions, indices, null, ZERO_AREA)
  const surface = { positions, indices: surfaceTris.indices, labels: Uint8Array.from(surfaceTris.kept, (f) => sourceLabels[f]), kept: surfaceTris.kept }
  let target = Math.max(4, Math.min(MAX_HMS_TRIANGLES, Math.floor(targetTris)))
  for (;;) {
    const reduced = reduceSoup(positions, indices, sourceLabels, target)
    // Built after the reduction: staging any geometry in the core replaces its one source surface.
    const lookup = heroSurface(surface.positions, surface.indices, surface.labels)
    const fromSource = sourceTriangles(surface, lookup, reduced)

    // Split vertices per layer, round to float16 and drop anything that collapsed there.
    const vertexOf = new Map(), outPositions = [], outLabels = [], outTris = [], outLooks = []
    for (let f = 0; f < reduced.indices.length / 3; f++) {
      const layer = reduced.labels[f]
      const ids = [0, 1, 2].map((k) => {
        const v = reduced.indices[f * 3 + k], key = v * 8 + layer
        let out = vertexOf.get(key)
        if (out === undefined) {
          out = outPositions.length / 3
          vertexOf.set(key, out)
          outPositions.push(...[0, 1, 2].map((c) => f16(reduced.positions[v * 3 + c])))
          outLabels.push(layer)
        }
        return out
      })
      outTris.push(ids)
      outLooks.push(looks[fromSource[f]])
    }
    const packedPositions = Float32Array.from(outPositions)
    const flat = dropDegenerate(packedPositions, outTris.flat())
    if (!flat.indices.length) throw new Error(`hero sub-mesh "${id}" collapsed to nothing`)
    // Smooth area-weighted normals on the welded (per-layer) vertices, before any atlas split.
    const normals = vertexNormals(packedPositions, flat.indices)
    const tris = Array.from({ length: flat.indices.length / 3 }, (_, i) => [flat.indices[i * 3], flat.indices[i * 3 + 1], flat.indices[i * 3 + 2]])

    let atlas, corners, atlasStats = null
    if (albedo) {
      // Each welded vertex samples the source surface (same layer) where it lies: source triangle + barycentrics -> UV.
      const count = packedPositions.length / 3
      const queries = new Float32Array(count * 7)
      for (let v = 0; v < count; v++) queries.set([...packedPositions.subarray(v * 3, v * 3 + 3), 0, 0, 0, outLabels[v]], v * 7)
      const hits = lookup(queries, -1)
      const vertexRgba = Array.from({ length: count }, (_, v) => {
        const face = hits[v * 5]
        if (!(face >= 0)) return [128, 128, 128, 153]
        const tri = surface.kept[face]
        let u = 0, w = 0
        for (let k = 0; k < 3; k++) {
          const c = glb.indices[tri * 3 + k], b = hits[v * 5 + 1 + k]
          u += glb.uvs[c * 2] * b; w += glb.uvs[c * 2 + 1] * b
        }
        return sampleAlbedo(glb, u, w, sampleRadius)
      })
      const packed = albedoBlocks(tris, vertexRgba)
      if (!packed) { target = Math.floor(target * 0.88); continue }
      atlas = packed.atlas
      corners = packed.uvOf
      atlasStats = { side: packed.side, blocks: packed.blocks, pairs: packed.pairs }
    }

    // Vertex records: welded (detail look-up UVs) or one per (triangle corner, atlas block) for the albedo atlas.
    const records = [], packedIndices = [], groups = new Map()
    if (albedo) {
      const recordOf = new Map()
      tris.forEach((tri, t) => {
        const layer = outLabels[tri[0]]
        if (!groups.has(layer)) groups.set(layer, [])
        for (const [v, u, w] of corners[t]) {
          const key = `${v}:${u}:${w}`
          let r = recordOf.get(key)
          if (r === undefined) { r = records.length; recordOf.set(key, r); records.push({ v, u, w }) }
          groups.get(layer).push(r)
        }
      })
    } else {
      // Detail atlas as a (roughness, albedo) look-up: u picks roughness, v the albedo ratio to its layer median.
      const triLooks = flat.kept.map((f) => outLooks[f])
      const medians = new Map()
      for (let layer = 0; layer <= 4; layer++) {
        const values = triLooks.filter((_, i) => outLabels[flat.indices[i * 3]] === layer).map((l) => l.albedo).sort((a, b) => a - b)
        medians.set(layer, Math.max(0.003, values[values.length >> 1] ?? 1))
      }
      const vertexCount = packedPositions.length / 3
      const sums = new Float64Array(vertexCount * 3)
      triLooks.forEach((look, i) => {
        for (let k = 0; k < 3; k++) {
          const v = flat.indices[i * 3 + k]
          sums[v * 3] += look.rough; sums[v * 3 + 1] += look.albedo; sums[v * 3 + 2]++
        }
      })
      atlas = new Uint8Array(ATLAS_SIDE * ATLAS_SIDE * 4)
      for (let y = 0; y < ATLAS_SIDE; y++) for (let x = 0; x < ATLAS_SIDE; x++) {
        atlas.set([128, 128, Math.round((x + 0.5) / ATLAS_SIDE * 255), Math.round((y + 0.5) / ATLAS_SIDE * 255)], (y * ATLAS_SIDE + x) * 4)
      }
      for (let v = 0; v < vertexCount; v++) {
        const n = Math.max(1, sums[v * 3 + 2])
        const rough = clamp01(sums[v * 3] / n), ratio = clamp01(0.85 * (sums[v * 3 + 1] / n) / medians.get(outLabels[v]))
        records.push({ v, u: (Math.min(ATLAS_SIDE - 1, Math.floor(rough * ATLAS_SIDE)) + 0.5) / ATLAS_SIDE, w: (Math.min(ATLAS_SIDE - 1, Math.floor(ratio * ATLAS_SIDE)) + 0.5) / ATLAS_SIDE })
      }
      tris.forEach((tri) => {
        const layer = outLabels[tri[0]]
        if (!groups.has(layer)) groups.set(layer, [])
        groups.get(layer).push(...tri)
      })
    }
    if (records.length > 65535) {
      if (!albedo) throw new Error(`hero sub-mesh "${id}" exceeds 16-bit indices (${records.length} vertices)`)
      target = Math.floor(target * 0.88)
      continue
    }
    const vertices = new Float32Array(records.length * 8)
    const tags = new Uint8Array(records.length * 4)
    records.forEach(({ v, u, w }, r) => {
      vertices.set([...packedPositions.subarray(v * 3, v * 3 + 3), ...normals.subarray(v * 3, v * 3 + 3), u, w], r * 8)
      tags.set([outLabels[v], flags, 0, part], r * 4)
    })
    const ranges = []
    for (const [layer, group] of [...groups].sort(([a], [b]) => a - b)) {
      ranges.push(packedIndices.length, group.length, layer, 0)
      packedIndices.push(...group)
    }
    const bytes = packHeroMesh({ vertices, tags, ranges: Uint32Array.from(ranges), indices: Uint16Array.from(packedIndices), atlas })
    validateHeroMesh(bytes)
    const layers = [...groups].sort(([a], [b]) => a - b).map(([layer, group]) => ({ layer, triangles: group.length / 3 }))
    const { min, max } = bounds(packedPositions)
    return {
      slot, id, bytes,
      ...(maxDistCells !== undefined ? { maxDistCells } : {}),
      ...(visibility ? { visibility } : {}),
      transform: undefined,
      stats: {
        sourceTriangles: triangles, triangles: packedIndices.length / 3, vertices: records.length, method: reduced.method,
        ...(reduced.fallback ? { fallback: reduced.fallback } : {}), layers,
        byteLength: bytes.length, flags, ...(atlasStats ? { atlas: atlasStats } : {}),
        bounds: { min: min.map((x) => +x.toFixed(2)), max: max.map((x) => +x.toFixed(2)) },
      },
    }
  }
}

/**
 * Bake one alloy rim GLB into a wheel-mesh rim centre (`WheelLook.rimMesh`): the thinnest bounding axis becomes
 * the axle (+z, face outward), radial extents scale to `rimRadius` of the unit wheel and the axle depth maps to
 * [faceZ0, faceZ1]. Reduces to at most `targetTris`, samples base colour and metal-rough per vertex, and packs
 * `{ count, dataB64 }` in the wheels.ts layout: pos, normal, colour, [spins = 1, glow, metallic, rough],
 * [finish = MACHINED or PLAIN, along = 0].
 */
export function bakeHeroRimCenter(glbPath, opts = {}) {
  return cachedBake('rim', glbPath, opts, () => bakeHeroRimCenterFresh(glbOf(glbPath), opts), {
    encode: (rim) => ({ meta: rim, bytes: null }),
    decode: ({ meta }) => meta,
  })
}

function bakeHeroRimCenterFresh(glb, { targetTris = 1800, rimRadius = 0.72, faceZ0 = -0.18, faceZ1 = 0.44 } = {}) {
  if (!(rimRadius > 0 && faceZ1 > faceZ0)) throw new Error('bakeHeroRimCenter needs rimRadius > 0 and faceZ1 > faceZ0')
  const triangles = glb.indices.length / 3
  if (!triangles) throw new Error('rim GLB has no triangles')
  const { min, max } = bounds(glb.verts)
  const span = max.map((x, i) => x - min[i])
  const axle = span.indexOf(Math.min(...span))
  const [ax, ay] = [0, 1, 2].filter((i) => i !== axle)
  // (ax, ay, axle) -> (x, y, z): an odd permutation flips handedness, so winding flips with it.
  const odd = (axle === 1)
  const centre = [0, 1, 2].map((i) => (min[i] + max[i]) / 2)
  let radial = 1e-9
  for (let v = 0; v < glb.verts.length; v += 3) radial = Math.max(radial, Math.hypot(glb.verts[v + ax] - centre[ax], glb.verts[v + ay] - centre[ay]))
  const looks = Array.from({ length: glb.verts.length / 3 }, (_, v) => lookAt(glb, glb.uvs[v * 2], glb.uvs[v * 2 + 1]))
  // The spoke face carries most of the surface: put the heavier half of the axle span at faceZ1.
  let faceSign = 1
  {
    let front = 0, back = 0
    for (let f = 0; f < triangles; f++) {
      const ids = [0, 1, 2].map((k) => glb.indices[f * 3 + k])
      const p = ids.map((i) => [glb.verts[i * 3], glb.verts[i * 3 + 1], glb.verts[i * 3 + 2]])
      const e = p[1].map((x, i) => x - p[0][i]), g = p[2].map((x, i) => x - p[0][i])
      const area = Math.hypot(e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0])
      if ((p[0][axle] + p[1][axle] + p[2][axle]) / 3 >= centre[axle]) front += area; else back += area
    }
    if (back > front) faceSign = -1
  }
  const positions = new Float32Array(glb.verts.length)
  for (let v = 0; v < glb.verts.length; v += 3) {
    const t = (glb.verts[v + axle] - min[axle]) / Math.max(span[axle], 1e-9)
    positions.set([
      (glb.verts[v + ax] - centre[ax]) / radial * rimRadius,
      (glb.verts[v + ay] - centre[ay]) / radial * rimRadius,
      faceZ0 + (faceSign > 0 ? t : 1 - t) * (faceZ1 - faceZ0),
    ], v)
  }
  const flip = odd !== (faceSign < 0)
  const indices = Uint32Array.from(glb.indices)
  if (flip) for (let f = 0; f < indices.length; f += 3) [indices[f + 1], indices[f + 2]] = [indices[f + 2], indices[f + 1]]
  // The whole rim reduces (QEM in its own 100-unit frame); only exact zero-area triangles stay out of the look-up.
  // One uniform label: TRIM_MATTE, because QEM caps BODY_PAINT (0) edges at 10 units and fairs paint vertices.
  const rimLabel = (count) => new Uint8Array(count).fill(LAYER.TRIM_MATTE)
  const reduced = reduceSoup(positions, indices, rimLabel(indices.length / 3), Math.max(4, Math.floor(targetTris)))
  const surface = dropDegenerate(positions, indices, null, ZERO_AREA)
  // QEM may place a vertex a little past the source hull: fit the reduced rim back inside its radius and face span.
  if (reduced.method !== 'none') {
    const fitted = Float32Array.from(reduced.positions)
    let reach = 0
    for (let v = 0; v < fitted.length; v += 3) reach = Math.max(reach, Math.hypot(fitted[v], fitted[v + 1]))
    const shrink = reach > rimRadius ? rimRadius / reach : 1
    for (let v = 0; v < fitted.length; v += 3) {
      fitted[v] *= shrink; fitted[v + 1] *= shrink
      fitted[v + 2] = Math.max(faceZ0, Math.min(faceZ1, fitted[v + 2]))
    }
    reduced.positions = fitted
  }

  // Per triangle corner (the wheel layout is unindexed): normals smooth only across faces within CREASE of each
  // other, and the look sampled a quarter of the way in from the corner on a source facet facing the same way, so
  // a narrow machined spoke face keeps its own bright colour against the dark pocket beside it.
  const faceCount = reduced.indices.length / 3
  const faceNormals = new Float64Array(faceCount * 3)
  const facesOf = Array.from({ length: reduced.positions.length / 3 }, () => [])
  for (let f = 0; f < faceCount; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => reduced.indices[f * 3 + k])
    const e = [0, 1, 2].map((k) => reduced.positions[b * 3 + k] - reduced.positions[a * 3 + k])
    const g = [0, 1, 2].map((k) => reduced.positions[c * 3 + k] - reduced.positions[a * 3 + k])
    faceNormals.set([e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]], f * 3)
    for (const v of [a, b, c]) facesOf[v].push(f)
  }
  const unitNormal = (f) => {
    const n = faceNormals.subarray(f * 3, f * 3 + 3), len = Math.hypot(n[0], n[1], n[2])
    return len > 1e-20 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 1]
  }
  const CREASE = Math.cos(40 * Math.PI / 180)
  const corner = new Float64Array(reduced.indices.length * 8) // normal xyz, colour rgb, metallic, rough
  const queries = new Float32Array(reduced.indices.length * 7)
  for (let f = 0; f < faceCount; f++) {
    const own = unitNormal(f)
    const ids = [0, 1, 2].map((k) => reduced.indices[f * 3 + k])
    const centroid = [0, 1, 2].map((k) => ids.reduce((sum, v) => sum + reduced.positions[v * 3 + k], 0) / 3)
    ids.forEach((v, k) => {
      const n = [0, 0, 0]
      for (const g of facesOf[v]) {
        const u = unitNormal(g)
        if (u[0] * own[0] + u[1] * own[1] + u[2] * own[2] < CREASE) continue
        for (let j = 0; j < 3; j++) n[j] += faceNormals[g * 3 + j]
      }
      const len = Math.hypot(...n)
      corner.set(len > 1e-20 ? n.map((x) => x / len) : own, (f * 3 + k) * 8)
      const at = [0, 1, 2].map((j) => reduced.positions[v * 3 + j] * 0.75 + centroid[j] * 0.25)
      queries.set([...at, ...own, LAYER.TRIM_MATTE], (f * 3 + k) * 7)
    })
  }
  if (reduced.method === 'none') {
    for (let i = 0; i < reduced.indices.length; i++) {
      const l = looks[reduced.indices[i]]
      corner.set([...l.colour, l.metallic, l.rough], i * 8 + 3)
    }
  } else {
    const lookup = heroSurface(positions, surface.indices, rimLabel(surface.indices.length / 3))
    const hits = lookup(queries, 0.5)
    for (let i = 0; i < reduced.indices.length; i++) {
      const face = hits[i * 5]
      const bary = face >= 0 ? [hits[i * 5 + 1], hits[i * 5 + 2], hits[i * 5 + 3]] : [1, 0, 0]
      const ids = face >= 0 ? [0, 1, 2].map((k) => surface.indices[face * 3 + k]) : [0, 0, 0]
      const out = [0, 0, 0, 0, 0]
      ids.forEach((c, k) => {
        const l = looks[c]
        for (let j = 0; j < 3; j++) out[j] += l.colour[j] * bary[k]
        out[3] += l.metallic * bary[k]; out[4] += l.rough * bary[k]
      })
      corner.set(out, i * 8 + 3)
    }
  }
  const data = new Float32Array(reduced.indices.length * WHEEL_VERT_FLOATS)
  for (let i = 0; i < reduced.indices.length; i++) {
    const v = reduced.indices[i], c = corner.subarray(i * 8, i * 8 + 8)
    const metallic = clamp01(c[6]), rough = clamp01(c[7])
    data.set([
      ...reduced.positions.subarray(v * 3, v * 3 + 3), c[0], c[1], c[2],
      c[3], c[4], c[5],
      1, 0, metallic, rough,
      metallic > 0.5 && rough < 0.4 ? FINISH_MACHINED : FINISH_PLAIN, 0,
    ], i * WHEEL_VERT_FLOATS)
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return {
    count: reduced.indices.length,
    dataB64: bytes.toString('base64'),
    stats: {
      sourceTriangles: triangles, triangles: reduced.indices.length / 3, method: reduced.method,
      ...(reduced.fallback ? { fallback: reduced.fallback } : {}), axle: 'xyz'[axle], faceSign,
    },
  }
}

/** Every triangle of an HMS1 payload as 9 floats (three float16 corner positions), for bake-time ray checks. */
export function heroMeshTriangles(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const vertices = view.getUint32(8, true), indexCount = view.getUint32(12, true), ranges = view.getUint32(16, true)
  const first = 32 + ranges * 16, indexAt = first + vertices * 20
  const half = (h) => {
    const sign = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023
    return e ? sign * 2 ** (e - 15) * (1 + f / 1024) : sign * 2 ** -14 * (f / 1024)
  }
  const out = new Float32Array(indexCount * 3)
  for (let i = 0; i < indexCount; i++) {
    const v = view.getUint16(indexAt + i * 2, true)
    for (let k = 0; k < 3; k++) out[i * 3 + k] = half(view.getUint16(first + v * 20 + k * 2, true))
  }
  return out
}

/** Distances `t` (0..maxT, in units of `dir`) at which the ray `origin + t * dir` crosses any triangle. */
function rayHits(triangles, origin, dir, maxT) {
  const hits = []
  for (let i = 0; i < triangles.length; i += 9) {
    const e1 = [triangles[i + 3] - triangles[i], triangles[i + 4] - triangles[i + 1], triangles[i + 5] - triangles[i + 2]]
    const e2 = [triangles[i + 6] - triangles[i], triangles[i + 7] - triangles[i + 1], triangles[i + 8] - triangles[i + 2]]
    const p = [dir[1] * e2[2] - dir[2] * e2[1], dir[2] * e2[0] - dir[0] * e2[2], dir[0] * e2[1] - dir[1] * e2[0]]
    const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2]
    if (Math.abs(det) < 1e-12) continue
    const s = [origin[0] - triangles[i], origin[1] - triangles[i + 1], origin[2] - triangles[i + 2]]
    const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det
    if (u < 0 || u > 1) continue
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]]
    const v = (dir[0] * q[0] + dir[1] * q[1] + dir[2] * q[2]) / det
    if (v < 0 || u + v > 1) continue
    const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det
    if (t > 0 && t <= maxT) hits.push(t)
  }
  return hits
}

/**
 * Whether live screens sit on a modular cockpit: rays from the eye (fine cells) to a grid over each quad
 * (`{ center, halfW, halfH, leanDeg }` in body cells, front +x) against the cockpit sub-meshes' triangles.
 * `buried`: a surface within `buryCells` in front of the screen (it would hide or cut it); `occluded`: something
 * nearer the eye (the wheel's rim, hub or spokes), which is not a fault; `backed`: a surface within
 * `backCells` behind it (the screen is not floating).
 */
export function cockpitScreenClearance(triangles, eyeFine, quads, { buryCells = 2, backCells = 1 } = {}) {
  const out = {}
  for (const [name, q] of Object.entries(quads)) {
    if (!q) continue
    const lean = q.leanDeg * Math.PI / 180
    const centre = q.center.map((x) => x * 4)
    const hu = [0, 0, q.halfW * 4], hv = [Math.sin(lean) * q.halfH * 4, Math.cos(lean) * q.halfH * 4, 0]
    const grid = name === 'hub' ? [[0, 0]] : Array.from({ length: 9 * 13 }, (_, i) => [(i % 13) / 6 - 1, Math.floor(i / 13) / 4 - 1])
    let clear = 0, buried = 0, occluded = 0, backed = 0
    for (const [u, v] of grid) {
      const target = centre.map((x, k) => x + hu[k] * u * 0.98 + hv[k] * v * 0.98)
      const dir = target.map((x, k) => x - eyeFine[k])
      const length = Math.hypot(...dir)
      const hits = rayHits(triangles, eyeFine, dir, 1 + backCells / length)
      const before = hits.filter((t) => t < 1)
      if (before.some((t) => (1 - t) * length < buryCells)) buried++
      else if (before.length) occluded++
      else clear++
      if (hits.some((t) => t >= 1)) backed++
    }
    out[name] = { rays: grid.length, clear, buried, occluded, backed }
  }
  return out
}

// Standalone alloy rim centre baker (`bakeHeroRimCenter`) and shared triangle-soup reduction/cache
// helpers extracted from `sf/hero-modules.mjs` so `sf/wheel-pack.ts` (used by `sf/build.ts` and
// WHL1 packing) does not transitively pull in the Gen 2 HMS1 hero-module pipeline.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readGlb, type SceneMesh } from './glb-read.ts'
import { heroSurface, inspectHeroTopology, reduceHeroExterior } from './hero-mesh.ts'
import type { Bytes, Floats, Picture } from './shapes.ts'

type U32 = Uint32Array<ArrayBuffer>
/** A GLB: the path of its file, or its bytes. */
export type GlbSource = string | Uint8Array<ArrayBuffer>
/** What a bake tells about itself. `cachedBake` adds `cache` for a file's path. */
export interface BakeStats { cache?: 'hit' | 'miss' }
/** How `cachedBake` keeps a bake: `Meta` as JSON, and bytes after it. */
export interface BakeCodec<Baked, Meta> {
  encode: (baked: Baked) => { meta: Meta; bytes: Uint8Array | null }
  decode: (entry: { meta: Meta; bytes: Bytes }) => Baked
  /** The module whose source is part of the key. */
  moduleUrl?: string
}
/** Radius and axle depths of the unit wheel. A null `cacheDir` bakes afresh. */
export interface RimOptions { targetTris?: number; rimRadius?: number; faceZ0?: number; faceZ1?: number; cacheDir?: string | null }
export interface RimStats extends BakeStats { sourceTriangles: number; triangles: number; method: ReducedSoup['method']; fallback?: string; axle: string; faceSign: number }
/** `WheelLook.rimMesh` and how it was made. */
export interface RimCentre { count: number; dataB64: string; stats: RimStats }
/** `labels` has one for each triangle. */
export interface ReducedSoup {
  positions: Floats
  indices: U32
  labels: Bytes
  method: 'none' | 'qem' | 'cluster'
  /** With `cluster`: the input triangle that each came from, the grid's cells along the longest side, and why QEM did not run. */
  source?: number[]
  resolution?: number
  fallback?: string
}

export const LAYER = Object.freeze({ PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4 })
// wheels.ts finish kinds.
const FINISH_PLAIN = 0, FINISH_MACHINED = 3
const WHEEL_VERT_FLOATS = 15

export const DEFAULT_MODULE_CACHE = join(homedir(), '.village', 'engine', 'bake-cache')
// Bumped by hand for changes outside this file that alter a bake; this file's own source is hashed in too.
const CACHE_VERSION = 'hero-modules:4'
const selfDigests = new Map<string, string>()
const digests = new Map<string, string>()

/** SHA-256 of a GLB: bytes are hashed directly; a path is memoised by (path, size, mtime) in memory and on disk. */
function glbDigest(src: GlbSource, cacheDir: string) {
  if (typeof src !== 'string') return createHash('sha256').update(src).digest('hex')
  const abs = resolve(src), st = statSync(abs), memo = `${abs}|${st.size}|${st.mtimeMs}`
  if (digests.has(memo)) return digests.get(memo)
  const file = join(cacheDir, 'glb-digests.json')
  let known: Record<string, string | undefined> = {} // from disk: a value counts only when it reads as a digest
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
export function cachedBake<Baked extends { stats: BakeStats }, Meta>(kind: string, src: GlbSource, opts: { cacheDir?: string | null }, fresh: () => Baked, { encode, decode, moduleUrl = import.meta.url }: BakeCodec<Baked, Meta>): Baked {
  const { cacheDir = DEFAULT_MODULE_CACHE, ...rest } = opts
  if (typeof src !== 'string' || !cacheDir) return fresh()
  let selfDigest = selfDigests.get(moduleUrl)
  if (!selfDigest) {
    selfDigest = createHash('sha256').update(readFileSync(new URL(moduleUrl))).digest('hex')
    selfDigests.set(moduleUrl, selfDigest)
  }
  const key = createHash('sha256').update(`${CACHE_VERSION}:${kind}:${selfDigest}:${glbDigest(src, cacheDir)}:`)
    .update(JSON.stringify(rest)).digest('hex')
  const path = join(cacheDir, `${key}.vwmod`)
  if (existsSync(path)) {
    try {
      const buf = readFileSync(path)
      const metaLength = buf.readUInt32LE(0)
      const meta: Meta = JSON.parse(buf.toString('utf8', 4, 4 + metaLength)) // written below, under a key that covers this module's source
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

export const glbOf = (src: GlbSource) => readGlb(typeof src === 'string' ? readFileSync(src) : src, { hero: true })
export const clamp01 = (x: number) => Math.max(0, Math.min(1, x))
const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4

/** Bilinear-free nearest sample of an RGBA texture (`readPng` shape) at a wrapped UV, as 0..1 floats. */
function sampleTex(tex: Picture | null, u: number, v: number) {
  if (!tex) return null
  const x = Math.min(tex.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * tex.width)))
  const y = Math.min(tex.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * tex.height)))
  const i = (y * tex.width + x) * 4
  return [tex.data[i] / 255, tex.data[i + 1] / 255, tex.data[i + 2] / 255, tex.data[i + 3] / 255]
}

/** Surface look at one source UV: linear colour, albedo, alpha, metallic and roughness (glTF B and G). */
export function lookAt(glb: Pick<SceneMesh, 'baseTex' | 'mrTex'>, u: number, v: number) {
  const base = sampleTex(glb.baseTex, u, v) ?? [0.8, 0.8, 0.8, 1]
  const mr = sampleTex(glb.mrTex, u, v)
  const colour = base.slice(0, 3).map(linear)
  return {
    colour, alpha: base[3],
    albedo: 0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2],
    metallic: mr ? mr[2] : 0, rough: mr ? mr[1] : 0.6,
  }
}

export function bounds(positions: ArrayLike<number>) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], positions[i + k])
    max[k] = Math.max(max[k], positions[i + k])
  }
  return { min, max }
}

// Rust's source surface (`hero_surface.rs`) rejects only triangles whose f32 cross product is zero.
export const ZERO_AREA = 1e-30

/** Drop triangles with a repeated corner or a squared cross product at or below `minCross2`; `kept` maps back. */
export function dropDegenerate(positions: ArrayLike<number>, indices: ArrayLike<number>, keep: ArrayLike<number> | null = null, minCross2 = 1e-14): { indices: U32; kept: number[] } {
  const out: number[] = [], kept: number[] = []
  for (let f = 0; f < indices.length / 3; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => indices[f * 3 + k])
    if (a === b || b === c || a === c) continue
    const p = (i: number) => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]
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
export function clusterDecimate(positions: ArrayLike<number>, indices: ArrayLike<number>, labels: ArrayLike<number>, target: number) {
  const { min, max } = bounds(positions)
  const extent = Math.max(1e-6, ...max.map((x, i) => x - min[i]))
  const run = (res: number) => {
    const cell = extent / res
    const key = new Map<number, number>(), sums: number[][] = [], remap = new Uint32Array(positions.length / 3)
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
    const seen = new Set<string>(), tris: number[] = [], triLabels: number[] = [], kept: number[] = []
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
  let lo = 2, hi = 1024, best: { sums: number[][]; tris: number[]; triLabels: number[]; kept: number[]; res: number } | null = null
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
  return { positions: pos, indices: clean.indices, labels: Uint8Array.from(clean.kept, (f) => labelOf.get(f)!), source: clean.kept, resolution: best.res }
}

// Rust's topology and QEM weld corners on a 0.001-unit grid. A 14-cell steering wheel or the 0.72-radius unit rim
// has real bevel corners closer than that, so welding there collapses edges and makes a sound mesh look open.
// Reduction runs in a uniform frame where the soup's largest extent is QEM_SPAN units.
const QEM_SPAN = 100

function qemFrame(positions: ArrayLike<number>) {
  const { min, max } = bounds(positions)
  const centre = min.map((x, i) => (x + max[i]) / 2)
  return { centre, scale: QEM_SPAN / Math.max(1e-9, ...max.map((x, i) => x - min[i])) }
}
const intoFrame = (positions: Floats, { centre, scale }: { centre: number[]; scale: number }) => Float32Array.from(positions, (x, i) => (x - centre[i % 3]) * scale)
const outOfFrame = (positions: Floats, { centre, scale }: { centre: number[]; scale: number }) => Float32Array.from(positions, (x, i) => x / scale + centre[i % 3])

/**
 * Reduce to at most `target` triangles: QEM in the QEM_SPAN frame when the soup is closed and manifold there, else
 * deterministic cluster decimation of its non-degenerate triangles. `source` (cluster only) and `fallback` (why QEM
 * did not run) are in terms of the input triangles.
 */
export function reduceSoup(positions: Floats, indices: U32, labels: Bytes, target: number): ReducedSoup {
  if (indices.length / 3 <= target) return { positions, indices, labels, method: 'none' }
  const frame = qemFrame(positions)
  let fallback: string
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

/**
 * Bake one alloy rim GLB into a wheel-mesh rim centre (`WheelLook.rimMesh`): the thinnest bounding axis becomes
 * the axle (+z, face outward), radial extents scale to `rimRadius` of the unit wheel and the axle depth maps to
 * [faceZ0, faceZ1]. Reduces to at most `targetTris`, samples base colour and metal-rough per vertex, and packs
 * `{ count, dataB64 }` in the wheels.ts layout: pos, normal, colour, [spins = 1, glow, metallic, rough],
 * [finish = MACHINED or PLAIN, along = 0].
 */
export function bakeHeroRimCenter(glbPath: GlbSource, opts: RimOptions = {}): RimCentre {
  return cachedBake<RimCentre, RimCentre>('rim', glbPath, opts, () => bakeHeroRimCenterFresh(glbOf(glbPath), opts), {
    encode: (rim) => ({ meta: rim, bytes: null }),
    decode: ({ meta }) => meta,
  })
}

function bakeHeroRimCenterFresh(glb: SceneMesh, { targetTris = 1800, rimRadius = 0.72, faceZ0 = -0.18, faceZ1 = 0.44 }: RimOptions = {}): RimCentre {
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
  const rimLabel = (count: number) => new Uint8Array(count).fill(LAYER.TRIM_MATTE)
  const reduced = reduceSoup(positions, indices, rimLabel(indices.length / 3), Math.max(4, Math.floor(targetTris)))
  const surface = dropDegenerate(positions, indices, null, ZERO_AREA)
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

  const faceCount = reduced.indices.length / 3
  const faceNormals = new Float64Array(faceCount * 3)
  const facesOf = Array.from({ length: reduced.positions.length / 3 }, (): number[] => [])
  for (let f = 0; f < faceCount; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => reduced.indices[f * 3 + k])
    const e = [0, 1, 2].map((k) => reduced.positions[b * 3 + k] - reduced.positions[a * 3 + k])
    const g = [0, 1, 2].map((k) => reduced.positions[c * 3 + k] - reduced.positions[a * 3 + k])
    faceNormals.set([e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]], f * 3)
    for (const v of [a, b, c]) facesOf[v].push(f)
  }
  const unitNormal = (f: number) => {
    const n = faceNormals.subarray(f * 3, f * 3 + 3), len = Math.hypot(n[0], n[1], n[2])
    return len > 1e-20 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 1]
  }
  const CREASE = Math.cos(40 * Math.PI / 180)
  const corner = new Float64Array(reduced.indices.length * 8)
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

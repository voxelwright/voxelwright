// Independent hero sub-mesh buffers (#584): bake any image-to-3D GLB (cockpit, seat, engine, bolt-on) into its
// own HMS1 payload with its own 65,535-vertex u16 space, placed in the parent car's fine rest grid; and bake one
// alloy rim centre into the wheel mesh layout (`engine/page/wheels.ts`, VERT_FLOATS = 15) for 4x instancing.
import { readFileSync } from 'node:fs'
import { MAX_HMS_TRIANGLES, MODULAR_PART_START, MAX_HERO_PART_ID } from '../page/hero-limits.mjs'
import { readGlb } from './bake-mesh.mjs'
import { heroSurface, inspectHeroTopology, packHeroMesh, reduceHeroExterior, validateHeroMesh } from './hero-mesh.mjs'

const ATLAS_SIDE = 128
const LAYER = Object.freeze({ PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4 })
const SLOTS = new Set(['cockpit', 'engineBay', 'rim', 'boltOn'])
const VISIBILITY = new Set(['always', 'cabin', 'engineBay', 'wheel'])
// wheels.ts finish kinds.
const FINISH_PLAIN = 0, FINISH_MACHINED = 3
const WHEEL_VERT_FLOATS = 15
const f16 = Math.f16round ?? ((x) => x)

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

function dropDegenerate(positions, indices, keep = null) {
  const out = [], kept = []
  for (let f = 0; f < indices.length / 3; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => indices[f * 3 + k])
    if (a === b || b === c || a === c) continue
    const p = (i) => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]
    const [pa, pb, pc] = [p(a), p(b), p(c)]
    const e = pb.map((x, i) => x - pa[i]), g = pc.map((x, i) => x - pa[i])
    const n = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]]
    if (!(n[0] * n[0] + n[1] * n[1] + n[2] * n[2] > 1e-14)) continue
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

/** Reduce to at most `target` triangles: QEM when the soup is closed and manifold, cluster decimation otherwise. */
function reduceSoup(positions, indices, labels, target) {
  if (indices.length / 3 <= target) return { positions, indices, labels, method: 'none' }
  try {
    const { components } = inspectHeroTopology(positions, indices)
    if (components.every((c) => c.invalidEdges === 0)) {
      const reduced = reduceHeroExterior(positions, indices, labels, target)
      if (reduced.indices.length / 3 <= target) return { ...reduced, method: 'qem' }
    }
  } catch { /* non-manifold, degenerate or open: the cluster fallback below handles any soup */ }
  const cluster = clusterDecimate(positions, indices, labels, target)
  return { positions: cluster.positions, indices: cluster.indices, labels: cluster.labels, source: cluster.source, method: 'cluster', resolution: cluster.resolution }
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

/** Transfer each reduced triangle's look from the closest source triangle (QEM output has no source ids). */
function sourceTriangles(src, reduced) {
  if (reduced.source) return reduced.source
  if (reduced.method === 'none') return Array.from({ length: reduced.indices.length / 3 }, (_, f) => f)
  const lookup = heroSurface(src.positions, src.indices, src.labels)
  const queries = new Float32Array(reduced.indices.length / 3 * 7)
  for (let f = 0; f < reduced.indices.length / 3; f++) {
    const c = [0, 1, 2].map((k) => (reduced.positions[reduced.indices[f * 3] * 3 + k]
      + reduced.positions[reduced.indices[f * 3 + 1] * 3 + k] + reduced.positions[reduced.indices[f * 3 + 2] * 3 + k]) / 3)
    queries.set([...c, 0, 0, 0, reduced.labels[f]], f * 7)
  }
  const hits = lookup(queries, -1)
  return Array.from({ length: reduced.indices.length / 3 }, (_, f) => Math.max(0, hits[f * 5]))
}

const rotateYDeg = (positions, deg) => {
  if (!deg) return positions
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r)
  const out = new Float32Array(positions.length)
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], z = positions[i + 2]
    out.set([c * x + s * z, positions[i + 1], -s * x + c * z], i)
  }
  return out
}

/**
 * Bake one GLB into an independent HMS1 sub-mesh buffer in the parent car's fine rest grid.
 * `box` = [x0, x1, y0, y1, z0, z1] (fine cells): the model is turned `rotateY` degrees about +Y, scaled
 * uniformly to fit, centred in x and z and set on y0. `mirrorZ` reflects it across the plane z = mirrorZ
 * (flipping winding), so a left seat bakes the right seat. Every triangle is tagged `part` and `flags`
 * (default 4: double-sided and exempt from exterior support culling), with its layer (0..4) from the
 * material name or sampled base/metal-rough textures, else `defaultLayer`. Triangle counts above
 * `targetTris` reduce by QEM when the model is closed and manifold, else by vertex-grid clustering.
 */
export function bakeHeroSubMesh(glbPath, {
  slot, id, part = MODULAR_PART_START, box, targetTris = 8000, mirrorZ = null, defaultLayer = LAYER.TRIM_MATTE,
  rotateY = 0, flags = 4, maxDistCells, visibility,
} = {}) {
  if (!SLOTS.has(slot) || typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id)) throw new Error('bakeHeroSubMesh needs a slot and an id')
  if (!Array.isArray(box) || box.length !== 6 || !box.every(Number.isFinite) || box[1] <= box[0] || box[3] <= box[2] || box[5] <= box[4]) {
    throw new Error(`hero sub-mesh "${id}" needs a box [x0, x1, y0, y1, z0, z1]`)
  }
  if (!Number.isInteger(part) || part < 0 || part > MAX_HERO_PART_ID || !Number.isInteger(flags) || flags < 0 || flags > 7
      || !Number.isInteger(defaultLayer) || defaultLayer < 0 || defaultLayer > 4) throw new Error(`hero sub-mesh "${id}" has invalid tags`)
  if (visibility !== undefined && !VISIBILITY.has(visibility)) throw new Error(`hero sub-mesh "${id}" has invalid visibility`)
  const target = Math.max(4, Math.min(MAX_HMS_TRIANGLES, Math.floor(targetTris)))
  const glb = glbOf(glbPath)
  const triangles = glb.indices.length / 3
  if (!triangles) throw new Error(`hero sub-mesh "${id}" GLB has no triangles`)

  // Place: rotate, fit uniformly into the box, centre x/z, rest on y0, then optionally mirror across z.
  const turned = rotateYDeg(glb.verts, rotateY)
  const { min, max } = bounds(turned)
  const span = max.map((x, i) => x - min[i])
  const [x0, x1, y0, y1, z0, z1] = box
  const scale = Math.min((x1 - x0) / Math.max(span[0], 1e-9), (y1 - y0) / Math.max(span[1], 1e-9), (z1 - z0) / Math.max(span[2], 1e-9))
  const shift = [(x0 + x1) / 2 - (min[0] + max[0]) / 2 * scale, y0 - min[1] * scale, (z0 + z1) / 2 - (min[2] + max[2]) / 2 * scale]
  const positions = new Float32Array(turned.length)
  for (let i = 0; i < turned.length; i += 3) for (let k = 0; k < 3; k++) positions[i + k] = turned[i + k] * scale + shift[k]
  let indices = Uint32Array.from(glb.indices)
  if (mirrorZ !== null) {
    if (!Number.isFinite(mirrorZ)) throw new Error(`hero sub-mesh "${id}" mirrorZ must be finite`)
    for (let i = 2; i < positions.length; i += 3) positions[i] = 2 * mirrorZ - positions[i]
    for (let f = 0; f < indices.length; f += 3) [indices[f + 1], indices[f + 2]] = [indices[f + 2], indices[f + 1]]
  }

  // Classify each source triangle once; its look and layer ride through the reduction.
  const looks = Array.from({ length: triangles }, (_, f) => lookAt(glb, ...centroidUv(glb, f)))
  const sourceLabels = Uint8Array.from(looks, (look, f) => classifyLayer(glb, f, look, defaultLayer))
  const clean = dropDegenerate(positions, indices)
  indices = clean.indices
  const labels = Uint8Array.from(clean.kept, (f) => sourceLabels[f])
  const src = { positions, indices, labels }
  const reduced = reduceSoup(positions, indices, labels, target)
  const fromSource = sourceTriangles(src, reduced).map((f) => clean.kept[f] ?? f)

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
  const vertexCount = packedPositions.length / 3
  if (vertexCount > 65535) throw new Error(`hero sub-mesh "${id}" exceeds 16-bit indices (${vertexCount} vertices)`)
  const normals = vertexNormals(packedPositions, flat.indices)

  // Detail atlas as a (roughness, albedo) look-up: u picks roughness, v the albedo ratio to its layer median.
  const triLooks = flat.kept.map((f) => outLooks[f])
  const medians = new Map()
  for (let layer = 0; layer <= 4; layer++) {
    const values = triLooks.filter((_, i) => outLabels[flat.indices[i * 3]] === layer).map((l) => l.albedo).sort((a, b) => a - b)
    medians.set(layer, Math.max(0.003, values[values.length >> 1] ?? 1))
  }
  const sums = new Float64Array(vertexCount * 3)
  triLooks.forEach((look, i) => {
    for (let k = 0; k < 3; k++) {
      const v = flat.indices[i * 3 + k]
      sums[v * 3] += look.rough; sums[v * 3 + 1] += look.albedo; sums[v * 3 + 2]++
    }
  })
  const atlas = new Uint8Array(ATLAS_SIDE * ATLAS_SIDE * 4)
  for (let y = 0; y < ATLAS_SIDE; y++) for (let x = 0; x < ATLAS_SIDE; x++) {
    atlas.set([128, 128, Math.round((x + 0.5) / ATLAS_SIDE * 255), Math.round((y + 0.5) / ATLAS_SIDE * 255)], (y * ATLAS_SIDE + x) * 4)
  }
  const vertices = new Float32Array(vertexCount * 8)
  const tags = new Uint8Array(vertexCount * 4)
  for (let v = 0; v < vertexCount; v++) {
    const n = Math.max(1, sums[v * 3 + 2])
    const rough = clamp01(sums[v * 3] / n), ratio = clamp01(0.85 * (sums[v * 3 + 1] / n) / medians.get(outLabels[v]))
    const u = (Math.min(ATLAS_SIDE - 1, Math.floor(rough * ATLAS_SIDE)) + 0.5) / ATLAS_SIDE
    const w = (Math.min(ATLAS_SIDE - 1, Math.floor(ratio * ATLAS_SIDE)) + 0.5) / ATLAS_SIDE
    vertices.set([...packedPositions.subarray(v * 3, v * 3 + 3), ...normals.subarray(v * 3, v * 3 + 3), u, w], v * 8)
    tags.set([outLabels[v], flags, 0, part], v * 4)
  }
  const groups = new Map()
  for (let i = 0; i < flat.indices.length / 3; i++) {
    const layer = outLabels[flat.indices[i * 3]]
    if (!groups.has(layer)) groups.set(layer, [])
    groups.get(layer).push(flat.indices[i * 3], flat.indices[i * 3 + 1], flat.indices[i * 3 + 2])
  }
  const ranges = [], packedIndices = []
  for (const [layer, group] of [...groups].sort(([a], [b]) => a - b)) {
    ranges.push(packedIndices.length, group.length, layer, 0)
    packedIndices.push(...group)
  }
  const bytes = packHeroMesh({ vertices, tags, ranges: Uint32Array.from(ranges), indices: Uint16Array.from(packedIndices), atlas })
  validateHeroMesh(bytes)
  const layers = [...groups].sort(([a], [b]) => a - b).map(([layer, group]) => ({ layer, triangles: group.length / 3 }))
  return {
    slot, id, bytes,
    ...(maxDistCells !== undefined ? { maxDistCells } : {}),
    ...(visibility ? { visibility } : {}),
    transform: undefined,
    stats: { sourceTriangles: triangles, triangles: packedIndices.length / 3, vertices: vertexCount, method: reduced.method, layers, byteLength: bytes.length },
  }
}

/**
 * Bake one alloy rim GLB into a wheel-mesh rim centre (`WheelLook.rimMesh`): the thinnest bounding axis becomes
 * the axle (+z, face outward), radial extents scale to `rimRadius` of the unit wheel and the axle depth maps to
 * [faceZ0, faceZ1]. Reduces to at most `targetTris`, samples base colour and metal-rough per vertex, and packs
 * `{ count, dataB64 }` in the wheels.ts layout: pos, normal, colour, [spins = 1, glow, metallic, rough],
 * [finish = MACHINED or PLAIN, along = 0].
 */
export function bakeHeroRimCenter(glbPath, { targetTris = 1800, rimRadius = 0.72, faceZ0 = -0.18, faceZ1 = 0.44 } = {}) {
  if (!(rimRadius > 0 && faceZ1 > faceZ0)) throw new Error('bakeHeroRimCenter needs rimRadius > 0 and faceZ1 > faceZ0')
  const glb = glbOf(glbPath)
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
  const clean = dropDegenerate(positions, indices)
  const reduced = reduceSoup(positions, clean.indices, new Uint8Array(clean.indices.length / 3), Math.max(4, Math.floor(targetTris)))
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

  // Per reduced vertex: average the sampled looks of the source vertices nearest to it.
  const reducedVerts = reduced.positions.length / 3
  const acc = new Float64Array(reducedVerts * 6)
  if (reduced.method === 'none') {
    for (let v = 0; v < reducedVerts; v++) {
      const l = looks[v]
      acc.set([...l.colour, l.metallic, l.rough, 1], v * 6)
    }
  } else {
    const lookup = heroSurface(positions, clean.indices, new Uint8Array(clean.indices.length / 3))
    const queries = new Float32Array(reducedVerts * 7)
    for (let v = 0; v < reducedVerts; v++) queries.set([...reduced.positions.subarray(v * 3, v * 3 + 3), 0, 0, 0, 0], v * 7)
    const hits = lookup(queries, -1)
    for (let v = 0; v < reducedVerts; v++) {
      const face = hits[v * 5]
      const bary = face >= 0 ? [hits[v * 5 + 1], hits[v * 5 + 2], hits[v * 5 + 3]] : [1, 0, 0]
      const corners = face >= 0 ? [0, 1, 2].map((k) => clean.indices[face * 3 + k]) : [0, 0, 0]
      const out = [0, 0, 0, 0, 0, 1]
      corners.forEach((c, k) => {
        const l = looks[c]
        for (let j = 0; j < 3; j++) out[j] += l.colour[j] * bary[k]
        out[3] += l.metallic * bary[k]; out[4] += l.rough * bary[k]
      })
      acc.set(out, v * 6)
    }
  }
  const normals = vertexNormals(reduced.positions, reduced.indices)
  const data = new Float32Array(reduced.indices.length * WHEEL_VERT_FLOATS)
  for (let i = 0; i < reduced.indices.length; i++) {
    const v = reduced.indices[i]
    const metallic = clamp01(acc[v * 6 + 3]), rough = clamp01(acc[v * 6 + 4])
    data.set([
      ...reduced.positions.subarray(v * 3, v * 3 + 3), ...normals.subarray(v * 3, v * 3 + 3),
      acc[v * 6], acc[v * 6 + 1], acc[v * 6 + 2],
      1, 0, metallic, rough,
      metallic > 0.5 && rough < 0.4 ? FINISH_MACHINED : FINISH_PLAIN, 0,
    ], i * WHEEL_VERT_FLOATS)
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return {
    count: reduced.indices.length,
    dataB64: bytes.toString('base64'),
    stats: { sourceTriangles: triangles, triangles: reduced.indices.length / 3, method: reduced.method, axle: 'xyz'[axle], faceSign },
  }
}

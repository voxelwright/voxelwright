import { deflateRawSync } from 'node:zlib'
import { getFineCore } from '../page/fine-core.ts'
import { HERO_PART_ID, HMS1_ATLAS_SIDES, MAX_HERO_SUBROLE, MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from '../page/hero-limits.mjs'
export { MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from '../page/hero-limits.mjs'

export function stageHeroGeometry(positions, indices) {
  if (positions.length % 3 || indices.length % 3) {
    throw new Error('invalid hero topology input lengths')
  }
  const core = getFineCore()
  if (!core?.hero_topology_room) throw new Error('hero topology requires a fresh npm --prefix engine run core')
  const positionPtr = core.hero_topology_room(positions.length / 3, indices.length / 3)
  if (!positionPtr) {
    const v = positions.length / 3, t = indices.length / 3
    if (v < 3 || t < 1) throw new Error(`hero topology input is empty (${v} vertices, ${t} triangles)`)
    const limit = core.source_max_vertices ? ` of ${core.source_max_vertices()} vertices and ${core.source_max_triangles()} triangles` : ''
    throw new Error(`hero topology input is too large: ${v} vertices and ${t} triangles, over the core's limit${limit}`)
  }
  new Float32Array(core.memory.buffer, positionPtr, positions.length).set(positions)
  new Uint32Array(core.memory.buffer, core.hero_topology_indices(), indices.length).set(indices)
  return core
}

/**
 * Inspect positions in the actual stage-one fine-grid pose. The returned
 * membership has one sorted component ID per original triangle.
 */
export function inspectHeroTopology(positions, indices) {
  const core = stageHeroGeometry(positions, indices)
  const words = core.hero_topology_inspect()
  if (!words) throw new Error('hero topology contains invalid vertices or degenerate triangles')
  const summary = new Uint32Array(core.memory.buffer, core.hero_topology_summary(), words)
  const components = []
  for (let i = 0; i < words; i += 5) {
    const [triangles, vertices, edges, invalidEdges, firstTriangle] = summary.subarray(i, i + 5)
    components.push({ triangles, vertices, edges, invalidEdges, firstTriangle, euler: vertices - edges + triangles })
  }
  const membership = new Uint32Array(core.memory.buffer, core.hero_topology_membership(), indices.length / 3).slice()
  return { components, membership }
}

// Sub-roles are page/hero-limits.mjs's `HERO_SUBROLES`, one table per layer, read by the bake and the shader.
export { HERO_SUBROLES } from '../page/hero-limits.mjs'

const ATLAS_LENGTHS = HMS1_ATLAS_SIDES.map((side) => side * side * 4)

function hmsInput(length) {
  const core = getFineCore()
  if (!core?.hms_input_room) throw new Error('HMS1 requires a fresh npm --prefix engine run core')
  const ptr = core.hms_input_room(length)
  if (!ptr) throw new Error('HMS1 input length exceeds the core limits')
  return { core, bytes: new Uint8Array(core.memory.buffer, ptr, length) }
}

/** Check the complete packed payload before it can be published. */
export function validateHeroMesh(data) {
  if (!(data instanceof Uint8Array)) throw new Error('HMS1 input must be bytes')
  const { core, bytes } = hmsInput(data.byteLength)
  bytes.set(data)
  if (!core.hms_validate()) throw new Error('invalid HMS1 payload')
}

/** Pack eight float attributes (xyz, normal, uv) plus four byte tags per vertex, and one square RGBA8 atlas whose
 * side is one of HMS1_ATLAS_SIDES (128 x 128 unless a sub-mesh's albedo blocks need 256 x 256). */
export function packHeroMesh({ vertices, tags, ranges, indices, atlas }) {
  const vertexCount = vertices.length / 8
  const rangeCount = ranges.length / 4
  if (!Number.isInteger(vertexCount) || tags.length !== vertexCount * 4
    || !Number.isInteger(rangeCount) || !ATLAS_LENGTHS.includes(atlas.length)
    || !(vertices instanceof Float32Array) || !(ranges instanceof Uint32Array)
    || !(indices instanceof Uint16Array) || !(tags instanceof Uint8Array) || !(atlas instanceof Uint8Array)) {
    throw new Error('HMS1 input arrays have inconsistent types or lengths')
  }
  const inputLength = ranges.byteLength + vertexCount * 36 + indices.byteLength + atlas.length
  const { core, bytes } = hmsInput(inputLength)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  let offset = 0
  for (const value of ranges) {
    dv.setUint32(offset, value, true)
    offset += 4
  }
  for (let v = 0; v < vertexCount; v++) {
    for (const value of vertices.subarray(v * 8, v * 8 + 8)) {
      dv.setFloat32(offset, value, true)
      offset += 4
    }
    bytes.set(tags.subarray(v * 4, v * 4 + 4), offset)
    offset += 4
  }
  for (const index of indices) {
    dv.setUint16(offset, index, true)
    offset += 2
  }
  bytes.set(atlas, offset)
  const length = core.hms_pack(vertexCount, indices.length, rangeCount)
  if (!length || length > MAX_HMS_BYTES) {
    const estBytes = 32 + rangeCount * 16 + vertexCount * 20 + Math.ceil((indices.length * 2) / 4) * 4 + atlas.length
    const reason = diagnoseHmsRejection({ vertices, tags, ranges, indices, vertexCount, rangeCount, estBytes })
    throw new Error(`HMS1 packing rejected the mesh or byte budget (verts=${vertexCount}, tris=${indices.length / 3}, ranges=${rangeCount}, estBytes=${estBytes}, reason=${reason})`)
  }
  return new Uint8Array(core.memory.buffer, core.hms_output_ptr(), length).slice()
}

function diagnoseHmsRejection({ vertices, tags, ranges, indices, vertexCount, rangeCount, estBytes }) {
  if (estBytes > MAX_HMS_BYTES) return `estBytes>${MAX_HMS_BYTES}`
  if (indices.length / 3 > MAX_HMS_TRIANGLES) return `tris>${MAX_HMS_TRIANGLES}`
  for (let v = 0; v < vertexCount; v++) {
    const o = v * 8
    for (let k = 0; k < 3; k++) {
      if (!Number.isFinite(vertices[o + k]) || Math.abs(vertices[o + k]) > 65504) return `badPos@${v}`
    }
    const nl = Math.abs(vertices[o + 3]) + Math.abs(vertices[o + 4]) + Math.abs(vertices[o + 5])
    if (!Number.isFinite(nl) || nl === 0) return `badNormal@${v}`
    for (let k = 6; k < 8; k++) {
      const u = vertices[o + k]
      if (!Number.isFinite(u) || u < 0 || u > 1) return `badUV@${v}=${u}`
    }
    const t = v * 4
    if (tags[t] > 6) return `badLayer@${v}=${tags[t]}`
    if ((tags[t + 1] & ~7) !== 0) return `badFlags@${v}=${tags[t + 1]}`
    if (tags[t + 2] > MAX_HERO_SUBROLE) return `badSubrole@${v}=${tags[t + 2]}`
    if (tags[t + 3] > 31) return `badPart@${v}=${tags[t + 3]}`
  }
  let next = 0
  for (let r = 0; r < rangeCount; r++) {
    const first = ranges[r * 4], len = ranges[r * 4 + 1], layer = ranges[r * 4 + 2], sub = ranges[r * 4 + 3]
    if (first !== next || !len || len % 3 || layer > 6 || sub > 9) return `badRange@${r}`
    for (let i = first; i < first + len; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2]
      if (a === b || a === c || b === c) return `dupIdx@r${r}:${i}`
      for (const id of [a, b, c]) {
        if (id >= vertexCount) return `oobIdx@${id}`
        if (tags[id * 4] !== layer || tags[id * 4 + 2] !== sub) return `tagMismatch@r${r}:id${id}(${tags[id * 4]}/${tags[id * 4 + 2]}!=${layer}/${sub})`
      }
      if (sub !== 0) {
        const ua = Math.round(vertices[a * 8 + 6] * 65535), va = Math.round(vertices[a * 8 + 7] * 65535)
        const ub = Math.round(vertices[b * 8 + 6] * 65535), vb = Math.round(vertices[b * 8 + 7] * 65535)
        const uc = Math.round(vertices[c * 8 + 6] * 65535), vc = Math.round(vertices[c * 8 + 7] * 65535)
        if ((ub - ua) * (vc - va) === (vb - va) * (uc - ua)) return `degenSubUV@r${r}(layer=${layer},sub=${sub}):i${i}`
      }
    }
    next += len
  }
  return next !== indices.length ? 'rangeEndMismatch' : 'unknown'
}

const PLANE_ID = { XY: 0, XZ: 1, ZY: 2 }

function packCutOps(cuts) {
  const out = []
  for (const cut of cuts) {
    const plane = typeof cut.plane === 'number' ? cut.plane : PLANE_ID[cut.plane]
    if (plane === undefined || !cut.bounds || cut.bounds.length !== 6 || !cut.poly || cut.poly.length < 3) {
      throw new Error(`invalid hero cut spec "${cut.name ?? '?'}"`)
    }
    const targetType = cut.targetType === 'label' || cut.targetType === 1 ? 1 : 0
    const flags = (cut.invert ? 1 : 0) | (cut.noSlice ? 2 : 0)
    out.push(
      plane,
      cut.bounds[0], cut.bounds[1], cut.bounds[2], cut.bounds[3], cut.bounds[4], cut.bounds[5],
      cut.labelMask ?? 0x7f,
      targetType,
      cut.target,
      cut.mirrorZ ?? 0,
      cut.mirrorTarget ?? cut.target,
      flags,
      cut.poly.length,
    )
    for (const [u, v] of cut.poly) out.push(u, v)
  }
  return Float32Array.from(out)
}

function readStagedHeroMesh(core) {
  const verts = core.hero_mesh_vertices()
  const tris = core.hero_mesh_triangles()
  const posPtr = core.hero_mesh_positions()
  const idxPtr = core.hero_mesh_indices()
  const lblPtr = core.hero_mesh_labels()
  const prtPtr = core.hero_mesh_parts()
  return {
    positions: new Float32Array(core.memory.buffer, posPtr, verts * 3).slice(),
    indices: new Uint32Array(core.memory.buffer, idxPtr, tris * 3).slice(),
    labels: new Uint8Array(core.memory.buffer, lblPtr, tris).slice(),
    parts: new Uint8Array(core.memory.buffer, prtPtr, tris).slice(),
  }
}

/**
 * Run the zero-copy Rust/Wasm pre-QEM pipeline (despeckle -> undertray clip ->
 * smooth-SDF semantic border slicing -> declarative panel shut-line cuts + 2-3 mm
 * recess -> feature-preserving bilateral fairing) followed by `(label, partId)` QEM.
 */
export function prepareAndReduceHeroExterior(positions, indices, labels, spec) {
  if (labels.length * 3 !== indices.length) throw new Error('invalid hero pre-QEM input')
  const core = stageHeroGeometry(positions, indices)
  if (!core.hero_despeckle || !core.hero_slice_semantic || !core.hero_slice_cuts || !core.hero_bilateral_fair) {
    throw new Error('curve-sliced hero pipeline requires a fresh npm --prefix engine run core')
  }
  new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), labels.length).set(labels)

  const minIsland = spec.minIslandTris ?? 16
  if (minIsland > 1) {
    if (!core.hero_despeckle(minIsland)) throw new Error('hero despeckle rejected the geometry')
  }

  const clips = spec.undertrayClips ?? []
  if (clips.length) {
    const flat = Float32Array.from(clips.flat())
    const ptr = core.hero_param_room(flat.length)
    if (!ptr) throw new Error('hero undertray clip params exceed core limits')
    new Float32Array(core.memory.buffer, ptr, flat.length).set(flat)
    if (!core.hero_clip_undertray(clips.length)) throw new Error('hero undertray clip failed')
  }

  const semanticPasses = spec.semanticPasses ?? 6
  if (semanticPasses > 0) {
    if (!core.hero_slice_semantic(semanticPasses)) throw new Error('hero semantic border slicing failed')
  }

  const cuts = spec.cuts ?? []
  if (cuts.length) {
    const packed = packCutOps(cuts)
    const ptr = core.hero_param_room(packed.length)
    if (!ptr) throw new Error('hero panel cut params exceed core limits')
    new Float32Array(core.memory.buffer, ptr, packed.length).set(packed)
    const recess = spec.panelRecessCells ?? 0.09
    if (!core.hero_slice_cuts(cuts.length, recess)) throw new Error('hero panel cut slicing failed')
  }

  // Snapshot the clean clipped & sliced pre-QEM source BEFORE fairing & QEM for silhouette/deform checks.
  const preFair = readStagedHeroMesh(core)

  const fair = spec.fairing
  if (fair && fair.normalIters > 0 && fair.vertexIters > 0) {
    const vCount = core.hero_bilateral_fair(
      fair.normalIters,
      fair.vertexIters,
      fair.creaseDeg ?? 18.0,
      fair.maxDispCells ?? 0.38,
    )
    if (!vCount) throw new Error('hero bilateral fairing failed')
  }

  const target = spec.reduceTarget ?? 21_400
  const count = core.hero_reduce(target)
  if (!count) throw new Error('hero (label, partId) QEM reduction failed')
  const rVerts = core.hero_reduced_vertices()
  const posPtr = core.hero_reduced_positions()
  const idxPtr = core.hero_reduced_indices()
  const lblPtr = core.hero_reduced_labels()
  const prtPtr = core.hero_reduced_parts()
  return {
    preFair,
    reduced: {
      positions: new Float32Array(core.memory.buffer, posPtr, rVerts * 3).slice(),
      indices: new Uint32Array(core.memory.buffer, idxPtr, count * 3).slice(),
      labels: new Uint8Array(core.memory.buffer, lblPtr, count).slice(),
      parts: new Uint8Array(core.memory.buffer, prtPtr, count).slice(),
    },
  }
}

/** Opening and breakaway panels whose borders get a rim flange by default. */
export const HERO_RIM_PART_MASK = [
  'FRONT_BUMPER', 'REAR_BUMPER', 'HOOD', 'TAILGATE', 'DOOR_FL', 'DOOR_FR', 'DOOR_RL', 'DOOR_RR', 'FENDER_FL', 'FENDER_FR',
].reduce((mask, name) => (mask | (1 << HERO_PART_ID[name])) >>> 0, 0)
const TRIM_MATTE = 2

/**
 * Bake-time panel rim flanges (#584): for every border edge of a masked panel (its twin half-edge
 * belongs to another part, or it has none), the Rust core emits an inward return-flange quad between
 * `inset` and `depth` fine cells under the surface, along smoothed per-part vertex normals. The
 * exterior is only read, so its topology, euler and silhouette are unchanged. Returns an HMS1 extra
 * (`TRIM_MATTE`, `flags = 4` double-sided and exempt from exterior support culling) or null.
 * The 0.25 inset (was 0.08) shortens the dark dash above the kidney grille but does not remove it:
 * it vanishes with rims off and grows at inset 0.45, so the flange leaves the curved hood nose along
 * its inward normal rather than through float16 rounding (#584).
 */
export function buildHeroPanelRims(exterior, { depth = 0.55, inset = 0.25, partMask = HERO_RIM_PART_MASK } = {}) {
  const parts = exterior.parts
  if (!parts || parts.length * 3 !== exterior.indices.length) throw new Error('hero panel rims need per-face parts')
  const core = stageHeroGeometry(exterior.positions, exterior.indices)
  if (!core.hero_panel_rims) throw new Error('hero panel rims require a fresh npm --prefix engine run core')
  new Uint8Array(core.memory.buffer, core.hero_parts_ptr(), parts.length).set(parts)
  const count = core.hero_panel_rims(depth, inset, partMask >>> 0) >>> 0
  if (count === 0xffffffff) throw new Error('hero panel rims rejected the staged exterior or parameters')
  if (!count) return null
  const verts = core.hero_rims_vertices()
  const positions = new Float32Array(core.memory.buffer, core.hero_rims_positions(), verts * 3).slice()
  const normals = new Float32Array(core.memory.buffer, core.hero_rims_normals(), verts * 3).slice()
  const indices = new Uint32Array(core.memory.buffer, core.hero_rims_indices(), count * 3).slice()
  const faceParts = new Uint8Array(core.memory.buffer, core.hero_rims_parts(), count).slice()
  const vertexPart = new Uint8Array(verts)
  for (let f = 0; f < count; f++) for (let k = 0; k < 3; k++) vertexPart[indices[f * 3 + k]] = faceParts[f]
  const vertices = Array.from({ length: verts }, (_, i) => ({
    p: Array.from(positions.subarray(i * 3, i * 3 + 3)), n: Array.from(normals.subarray(i * 3, i * 3 + 3)),
    layer: TRIM_MATTE, flags: 4, part: vertexPart[i],
  }))
  const triangles = Array.from({ length: count }, (_, f) => ({ ids: Array.from(indices.subarray(f * 3, f * 3 + 3)), layer: TRIM_MATTE }))
  return { vertices, triangles }
}

/** Simplify welded exterior geometry in the core's shared fine-grid pose. */
export function reduceHeroExterior(positions, indices, labels, target, parts = null) {
  if (labels.length * 3 !== indices.length || !Number.isInteger(target) || target < 4) {
    throw new Error('invalid hero reduction input')
  }
  if (parts && parts.length !== labels.length) {
    throw new Error('invalid hero reduction part array length')
  }
  const core = stageHeroGeometry(positions, indices)
  new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), labels.length).set(labels)
  if (parts) {
    new Uint8Array(core.memory.buffer, core.hero_parts_ptr(), parts.length).set(parts)
  }
  const count = core.hero_reduce(target)
  if (!count) throw new Error('hero reduction requires closed, oriented geometry')
  const rVerts = core.hero_reduced_vertices()
  const posPtr = core.hero_reduced_positions()
  const idxPtr = core.hero_reduced_indices()
  const lblPtr = core.hero_reduced_labels()
  const prtPtr = core.hero_reduced_parts ? core.hero_reduced_parts() : 0
  return {
    positions: new Float32Array(core.memory.buffer, posPtr, rVerts * 3).slice(),
    indices: new Uint32Array(core.memory.buffer, idxPtr, count * 3).slice(),
    labels: new Uint8Array(core.memory.buffer, lblPtr, count).slice(),
    ...(parts && prtPtr ? { parts: new Uint8Array(core.memory.buffer, prtPtr, count).slice() } : {}),
  }
}

/** Stage a labelled surface, then transfer closest source face and barycentrics in one batch. */
export function heroSurface(positions, indices, labels) {
  if (labels.length * 3 !== indices.length) throw new Error('invalid hero surface input')
  const core = stageHeroGeometry(positions, indices)
  new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), labels.length).set(labels)
  if (!core.hero_source_build()) throw new Error('invalid hero source surface')
  return (queries, cosine = -1) => {
    if (!queries.length) return new Float32Array()
    if (queries.length % 7) throw new Error('invalid hero surface query')
    const ptr = core.hero_query_room(queries.length / 7)
    if (!ptr) throw new Error('hero surface query exceeds the core limits')
    new Float32Array(core.memory.buffer, ptr, queries.length).set(queries)
    const result = core.hero_query_surface(cosine)
    if (!result) throw new Error('hero source surface has expired')
    return new Float32Array(core.memory.buffer, result, queries.length / 7 * 5).slice()
  }
}

export const difference = (a, b) => a.map((x, i) => x - b[i])
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const unit = (p) => {
  const norm = Math.hypot(...p)
  return norm > 0 ? p.map((x) => x / norm) : [0, 0, 0]
}
export const pointAt = (positions, i) => Array.from(positions.subarray(i * 3, i * 3 + 3))
export const blend = (values, weights) => Array.from(values[0], (_, i) => values.reduce((v, p, j) => v + p[i] * weights[j], 0))

export function quantizeHeroExterior(exterior) {
  const core = stageHeroGeometry(exterior.positions, exterior.indices)
  const ptr = core.hero_quantize()
  if (!ptr) throw new Error('hero exterior cannot map to float16 without a degenerate or reversed triangle')
  const positions = new Float32Array(core.memory.buffer, ptr, exterior.positions.length).slice()
  return { ...exterior, positions }
}

/** Compact mechanical ownership in primary-grid coordinates. Within the box
 * each (x,y) row stores z in consecutive bits, least significant bit first. */
export function packHeroMechanical(authored, size) {
  const core = getFineCore()
  if (!(authored instanceof Uint8Array) || authored.length !== size.reduce((a,b) => a*b,1)) {
    throw new Error('invalid hero mechanical grid')
  }
  const ptr = core.hero_mechanical_room(...size)
  if (!ptr) throw new Error('hero mechanical grid exceeds the core limits')
  new Uint8Array(core.memory.buffer,ptr,authored.length).set(authored)
  const bytes = core.hero_mechanical_pack()
  if (!bytes) throw new Error('hero mechanical grid is empty or invalid')
  const bounds = new Uint32Array(core.memory.buffer,core.hero_mechanical_bounds(),6)
  const packed = new Uint8Array(core.memory.buffer,core.hero_mechanical_ptr(),bytes)
  return {
    encoding: 'deflate-z-bitset',
    low: Array.from(bounds.subarray(0,3)),
    size: Array.from(bounds.subarray(3,6)),
    bits: deflateRawSync(packed,{ level:9 }).toString('base64'),
  }
}

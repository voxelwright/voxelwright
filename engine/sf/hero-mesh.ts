import { deflateRawSync } from 'node:zlib'
import { getFineCore, type FineCore } from '../page/fine-core.ts'
import { HMS1_ATLAS_SIDES, MAX_HERO_SUBROLE, MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from '../page/hero-limits.mjs'
export { MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from '../page/hero-limits.mjs'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { Bytes, Floats, Vec3 } from './shapes.ts'

/** The core with the exports this file calls (`hero_topology.rs`, `hero_format.rs`). */
type HeroCore = FineCore & CoreSubset<
  | 'hero_topology_room' | 'hero_topology_indices' | 'hero_topology_inspect' | 'hero_topology_summary' | 'hero_topology_membership'
  | 'hero_seeds_ptr' | 'hero_parts_ptr' | 'hero_reduce' | 'hero_reduced_vertices' | 'hero_reduced_positions'
  | 'hero_reduced_indices' | 'hero_reduced_labels' | 'hero_source_build' | 'hero_query_room' | 'hero_query_surface' | 'hero_quantize'
  | 'hms_input_room' | 'hms_validate' | 'hms_pack' | 'hms_output_ptr'
  | 'hero_mechanical_room' | 'hero_mechanical_pack' | 'hero_mechanical_bounds' | 'hero_mechanical_ptr',
  'hero_reduced_parts'
>

/** A piece of a surface that hangs together by its edges. */
export interface HeroComponent { triangles: number; vertices: number; edges: number; invalidEdges: number; firstTriangle: number; euler: number }
export interface HeroTopology { components: HeroComponent[]; /** A component for each triangle. */ membership: Uint32Array<ArrayBuffer> }
export interface ReducedExterior { positions: Floats; indices: Uint32Array<ArrayBuffer>; /** One for each triangle, as given. */ labels: Bytes; parts?: Bytes }

/** What `packHeroMesh` packs. */
export interface HmsInput {
  /** Eight a vertex: position, normal, uv. */
  vertices: Float32Array
  /** Four a vertex: layer, flags, sub-role, part. */
  tags: Uint8Array
  /** Four a range: first index, how many, layer, sub-role. */
  ranges: Uint32Array
  indices: Uint16Array
  /** RGBA, square. */
  atlas: Uint8Array
}

export function stageHeroGeometry(positions: ArrayLike<number>, indices: ArrayLike<number>): HeroCore {
  if (positions.length % 3 || indices.length % 3) {
    throw new Error('invalid hero topology input lengths')
  }
  // `getFineCore` gives every export and names only the fine ones. An old core without these is refused below.
  const core = getFineCore() as HeroCore | null
  if (!core?.hero_topology_room) throw new Error('hero topology requires a fresh npm --prefix engine run core')
  const positionPtr = core.hero_topology_room(positions.length / 3, indices.length / 3)
  if (!positionPtr) {
    const v = positions.length / 3, t = indices.length / 3
    if (v < 3 || t < 1) throw new Error(`hero topology input is empty (${v} vertices, ${t} triangles)`)
    const limit = core.source_max_vertices ? ` of ${core.source_max_vertices()} vertices and ${core.source_max_triangles!()} triangles` : ''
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
export function inspectHeroTopology(positions: ArrayLike<number>, indices: ArrayLike<number>): HeroTopology {
  const core = stageHeroGeometry(positions, indices)
  const words = core.hero_topology_inspect()
  if (!words) throw new Error('hero topology contains invalid vertices or degenerate triangles')
  const summary = new Uint32Array(core.memory.buffer, core.hero_topology_summary(), words)
  const components: HeroComponent[] = []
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

function hmsInput(length: number) {
  const core = getFineCore() as HeroCore | null // as in stageHeroGeometry
  if (!core?.hms_input_room) throw new Error('HMS1 requires a fresh npm --prefix engine run core')
  const ptr = core.hms_input_room(length)
  if (!ptr) throw new Error('HMS1 input length exceeds the core limits')
  return { core, bytes: new Uint8Array(core.memory.buffer, ptr, length) }
}

/** Check the complete packed payload before it can be published. */
export function validateHeroMesh(data: Uint8Array) {
  if (!(data instanceof Uint8Array)) throw new Error('HMS1 input must be bytes')
  const { core, bytes } = hmsInput(data.byteLength)
  bytes.set(data)
  if (!core.hms_validate()) throw new Error('invalid HMS1 payload')
}

/** Pack eight float attributes (xyz, normal, uv) plus four byte tags per vertex, and one square RGBA8 atlas whose
 * side is one of HMS1_ATLAS_SIDES (128 x 128 unless a sub-mesh's albedo blocks need 256 x 256). */
export function packHeroMesh({ vertices, tags, ranges, indices, atlas }: HmsInput) {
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

function diagnoseHmsRejection({ vertices, tags, ranges, indices, vertexCount, rangeCount, estBytes }: Omit<HmsInput, 'atlas'> & { vertexCount: number; rangeCount: number; estBytes: number }) {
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

/** Simplify welded exterior geometry in the core's shared fine-grid pose. */
export function reduceHeroExterior(positions: ArrayLike<number>, indices: ArrayLike<number>, labels: ArrayLike<number>, target: number, parts: ArrayLike<number> | null = null): ReducedExterior {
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
export function heroSurface(positions: ArrayLike<number>, indices: ArrayLike<number>, labels: ArrayLike<number>) {
  if (labels.length * 3 !== indices.length) throw new Error('invalid hero surface input')
  const core = stageHeroGeometry(positions, indices)
  new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), labels.length).set(labels)
  if (!core.hero_source_build()) throw new Error('invalid hero source surface')
  return (queries: ArrayLike<number>, cosine = -1) => {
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

export const difference = (a: number[], b: ArrayLike<number>) => a.map((x, i) => x - b[i])
export const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const unit = (p: number[]) => {
  const norm = Math.hypot(...p)
  return norm > 0 ? p.map((x) => x / norm) : [0, 0, 0]
}
export const pointAt = (positions: Float32Array, i: number) => Array.from(positions.subarray(i * 3, i * 3 + 3))
export const blend = (values: ArrayLike<number>[], weights: ArrayLike<number>) => Array.from(values[0], (_, i) => values.reduce((v: number, p, j) => v + p[i] * weights[j], 0))

export function quantizeHeroExterior<T extends { positions: ArrayLike<number>; indices: ArrayLike<number> }>(exterior: T) {
  const core = stageHeroGeometry(exterior.positions, exterior.indices)
  const ptr = core.hero_quantize()
  if (!ptr) throw new Error('hero exterior cannot map to float16 without a degenerate or reversed triangle')
  const positions = new Float32Array(core.memory.buffer, ptr, exterior.positions.length).slice()
  return { ...exterior, positions }
}

/** Compact mechanical ownership in primary-grid coordinates. Within the box
 * each (x,y) row stores z in consecutive bits, least significant bit first. */
export function packHeroMechanical(authored: Uint8Array, size: Vec3) {
  const core = getFineCore() as HeroCore // as in stageHeroGeometry, but unchecked: with no core built the first call throws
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

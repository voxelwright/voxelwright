import { deflateRawSync } from 'node:zlib'
import { getFineCore } from '../page/fine-core.ts'
import { MAX_HMS_BYTES } from '../page/hero-limits.mjs'
export { MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from '../page/hero-limits.mjs'

export function stageHeroGeometry(positions, indices) {
  if (positions.length % 3 || indices.length % 3) {
    throw new Error('invalid hero topology input lengths')
  }
  const core = getFineCore()
  if (!core?.hero_topology_room) throw new Error('hero topology requires a fresh npm --prefix engine run core')
  const positionPtr = core.hero_topology_room(positions.length / 3, indices.length / 3)
  if (!positionPtr) throw new Error('hero topology input is empty or exceeds the core limits')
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

export const HERO_SUBROLE = Object.freeze({
  GENERIC: 0, LAMP_FL: 1, LAMP_FR: 2, LAMP_RL: 3, LAMP_RR: 4, ROUNDEL: 5, PLATE_FRONT: 6, PLATE_REAR: 7, FRIT: 8, SHUTLINE: 9, COCKPIT_DISPLAY: 8, GRILLE_INTAKE: 9,
})

const ATLAS_LENGTH = 128 * 128 * 4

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

/** Pack eight float attributes (xyz, normal, uv) plus four byte tags per vertex. */
export function packHeroMesh({ vertices, tags, ranges, indices, atlas }) {
  const vertexCount = vertices.length / 8
  const rangeCount = ranges.length / 4
  if (!Number.isInteger(vertexCount) || tags.length !== vertexCount * 4
    || !Number.isInteger(rangeCount) || atlas.length !== ATLAS_LENGTH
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
  if (!length || length > MAX_HMS_BYTES) throw new Error('HMS1 packing rejected the mesh or byte budget')
  return new Uint8Array(core.memory.buffer, core.hms_output_ptr(), length).slice()
}

/** Simplify welded exterior geometry in the core's shared fine-grid pose. */
export function reduceHeroExterior(positions, indices, labels, target) {
  if (labels.length * 3 !== indices.length || !Number.isInteger(target) || target < 4) {
    throw new Error('invalid hero reduction input')
  }
  const core = stageHeroGeometry(positions, indices)
  new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), labels.length).set(labels)
  const count = core.hero_reduce(target)
  if (!count) throw new Error('hero reduction requires closed, oriented geometry')
  return {
    positions: new Float32Array(core.memory.buffer, core.hero_reduced_positions(), core.hero_reduced_vertices() * 3).slice(),
    indices: new Uint32Array(core.memory.buffer, core.hero_reduced_indices(), count * 3).slice(),
    labels: new Uint8Array(core.memory.buffer, core.hero_reduced_labels(), count).slice(),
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

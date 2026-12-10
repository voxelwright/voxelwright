// Zero-dependency readers for assembled GLBs (`outside`, `cabin`, `pane_*`) and HSK1 packs (#961, #1213).
// Split out from `husk-pack.mjs` so coarse-core building, gating, and tests never pull in `meshoptimizer`.
import { PACK_VERTEX_FLOATS, readContainer } from './oracle-diff.mjs'

export const HUSK_MAGIC = 'HSK1'
export const MM_PER_FINE = 25
/** The vertex's ninth float: 0 paint, 2 cabin, 3 glass (1 is ORC1's wheel flag, left unused here). */
export const PART_KINDS = Object.freeze({ paint: 0, cabin: 2, glass: 3 })
export const partKind = (name) => name === 'outside' || /^lamp_[a-z0-9_]+$/.test(name) ? 'paint' : name === 'cabin' ? 'cabin' : /^pane_[a-z0-9_]+$/.test(name) ? 'glass' : null

/** Every node of a GLB with one primitive each: name, positions, normals, UVs (or null), u32 indices and its material. */
export function readGlbParts(glbBytes) {
  const b = Buffer.from(glbBytes)
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  let off = 12, json = null, bin = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB has no JSON or binary chunk')
  if ((json.nodes ?? []).some((nd) => nd.matrix || nd.translation || nd.rotation || nd.scale)) throw new Error('expected no node transforms')
  const read = (index, Ctor, comps) => {
    const acc = json.accessors[index], view = json.bufferViews[acc.bufferView]
    const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    if (view.byteStride && view.byteStride !== comps * Ctor.BYTES_PER_ELEMENT) throw new Error('interleaved GLB attributes are not supported')
    return new Ctor(Uint8Array.from(bin.subarray(start, start + acc.count * comps * Ctor.BYTES_PER_ELEMENT)).buffer)
  }
  const imageBytes = (img) => {
    if (!img || img.bufferView === undefined || img.mimeType !== 'image/png') return null
    const view = json.bufferViews[img.bufferView]
    return Uint8Array.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
  }
  const image = (info) => imageBytes(info ? json.images?.[json.textures?.[info.index]?.source] : null)
  return (json.nodes ?? []).filter((nd) => nd.mesh !== undefined).map((nd) => {
    const mesh = json.meshes[nd.mesh]
    if (mesh.primitives.length !== 1) throw new Error(`node ${nd.name}: expected one primitive`)
    const prim = mesh.primitives[0]
    for (const a of ['POSITION', 'NORMAL']) if (prim.attributes[a] === undefined) throw new Error(`node ${nd.name} has no ${a}`)
    const idxAcc = json.accessors[prim.indices]
    const IndexCtor = idxAcc.componentType === 5125 ? Uint32Array : idxAcc.componentType === 5123 ? Uint16Array : null
    if (!IndexCtor) throw new Error(`node ${nd.name}: unsupported index type ${idxAcc.componentType}`)
    const mat = json.materials?.[prim.material ?? -1] ?? {}
    const pbr = mat.pbrMetallicRoughness ?? {}
    return {
      name: nd.name ?? mesh.name,
      positions: read(prim.attributes.POSITION, Float32Array, 3),
      normals: read(prim.attributes.NORMAL, Float32Array, 3),
      uvs: prim.attributes.TEXCOORD_0 === undefined ? null : read(prim.attributes.TEXCOORD_0, Float32Array, 2),
      indices: Uint32Array.from(read(prim.indices, IndexCtor, 1)),
      basePng: image(pbr.baseColorTexture),
      normalPng: image(mat.normalTexture),
      maskPng: image(mat.extras?.maskTexture) ?? imageBytes(json.images?.find((im) => im.name === `${nd.name ?? mesh.name}_mask`)),
      baseColor: pbr.baseColorFactor ?? [1, 1, 1, 1],
      roughness: pbr.roughnessFactor ?? 1,
      blend: mat.alphaMode === 'BLEND',
    }
  })
}

/**
 * The manifest's frame (wells.py): mm, `outside` box centred, y from the body's lowest vertex, at `car_length_mm`
 * over the box's length. Front is the axle the manifest calls front; the pack turns the car so it faces +x.
 */
export function huskFrame(outside, manifest) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < outside.positions.length; i++) {
    const k = i % 3, v = outside.positions[i]
    if (v < lo[k]) lo[k] = v
    if (v > hi[k]) hi[k] = v
  }
  const lengthMm = Number(manifest.car_length_mm)
  if (!(lengthMm > 0)) throw new Error('manifest has no car_length_mm')
  const mmPerUnit = lengthMm / (hi[0] - lo[0])
  const wheels = Object.entries(manifest.wheels?.wheels ?? {})
  if (wheels.length !== 4) throw new Error(`manifest lists ${wheels.length} wheels, expected 4`)
  const axleX = (axle) => {
    const xs = wheels.filter(([key]) => key.startsWith(axle)).map(([, w]) => w.arch_centre_mm[0])
    if (xs.length !== 2) throw new Error(`manifest has ${xs.length} ${axle} wheels`)
    return (xs[0] + xs[1]) / 2
  }
  const sx = axleX('front') > axleX('rear') ? 1 : -1
  const groundMm = Math.min(...wheels.map(([, w]) => w.default_centre_y_mm - w.radius_mm.default))
  const centre = [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2]
  /** A GLB point (manifest units) into the pack's fine cells. */
  const point = (x, y, z) => [(x - centre[0]) * mmPerUnit * sx / MM_PER_FINE, ((y - centre[1]) * mmPerUnit - groundMm) / MM_PER_FINE, (z - centre[2]) * mmPerUnit * sx / MM_PER_FINE]
  return { mmPerUnit, sx, groundMm, centre, lengthMm, point }
}

/** The manifest's default wheels in the pack's frame: right is +z once the car faces +x. */
export function huskWheels(manifest, frame) {
  return Object.entries(manifest.wheels.wheels).map(([name, w]) => {
    const side = name.endsWith('right') ? 1 : name.endsWith('left') ? -1 : 0
    if (!side) throw new Error(`wheel ${name} is neither left nor right`)
    const radius = w.radius_mm.default, width = w.width_mm.default
    const lateral = w.default_outer_face_outboard_mm - width / 2
    return {
      name, axle: name.startsWith('front') ? 'front' : 'rear',
      centre: [w.arch_centre_mm[0] * frame.sx / MM_PER_FINE, (w.default_centre_y_mm - frame.groundMm) / MM_PER_FINE, side * lateral / MM_PER_FINE],
      radius: radius / MM_PER_FINE, width: width / MM_PER_FINE,
      arch: { centre: [w.arch_centre_mm[0] * frame.sx / MM_PER_FINE, (w.arch_centre_mm[1] - frame.groundMm) / MM_PER_FINE], radius: w.arch_radius_mm / MM_PER_FINE },
      lip: w.lip_plane_outboard_mm / MM_PER_FINE,
    }
  })
}

export function decodeHuskPack(buf) {
  const { header, section } = readContainer(buf, HUSK_MAGIC)
  const copy = (name, Ctor) => { const s = section(name); return new Ctor(s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength)) }
  const textures = (m) => ({ colourBytes: m.colour ? section(m.colour) : null, normalBytes: m.normal ? section(m.normal) : null, maskBytes: m.mask ? section(m.mask) : null })
  const topLevel = header.levels?.[0]?.level ?? 0
  const stemOf = (name, level) => (level === 0 ? name : `${name}.L${level}`)
  const parts = header.parts.map((m) => {
    const stem = stemOf(m.name, topLevel)
    return {
      ...m,
      vertex: m.vertexCount > 0 ? copy(`${stem}.vertex`, Float32Array) : new Float32Array(0),
      index: m.indexCount > 0 ? copy(`${stem}.index`, Uint32Array) : new Uint32Array(0),
      frameData: m.frame ? copy(`${stem}.frame`, Float32Array) : null,
      ...textures(m),
    }
  })
  // A version 1 pack has level 0 only.
  const levels = (header.levels ?? [{ level: 0, triangles: parts.reduce((a, p) => a + p.triangles, 0), parts: header.parts }]).map((L) => ({
    level: L.level,
    triangles: L.triangles,
    parts: L.level === 0 && !header.levels ? parts : L.parts.map((m) => {
      const stem = stemOf(m.name, L.level)
      return {
        ...header.parts.find((h) => h.name === m.name), ...m,
        vertex: copy(`${stem}.vertex`, Float32Array),
        index: copy(`${stem}.index`, Uint32Array),
        frameData: m.frame ? copy(`${stem}.frame`, Float32Array) : null,
      }
    }),
  }))
  return { header, parts, levels }
}

// A generated car's GLB plus its manifest, as the workbench source view's multi-part pack (`HSK1`, #961).
// Development only: the first in-engine look at a car that is not in the registry, not the #961 format.
//
// The container is ORC1's (oracle-diff.mjs `writeContainer`) under its own magic: ORC1 is one mesh in a registered
// bake's pose with a wheel flag, read by the diff oracle's capture and its checks; this one is several parts, each
// with its own textures and kind, in the car's own frame (it has no bake), so it gets its own reader.
//
// Frame: fine cells (2.5 cm, as ORC1, so `wheelArchFit` reads it unchanged); x forward, y up, z to the car's right;
// origin at the middle of the `outside` node's box, on the lowest default tyre bottom (the manifest's y 0 is the body's
// lowest vertex, the tyres hang below it). Node names decide the part: `outside` (paint, colour + normal map, clear
// coat), `cabin` (its own colour, no coat), `pane_*` (glass). The vertex's ninth float is the part kind.
//
//   node sf/husk-pack.mjs <car.glb> <car.json> <out.bin>

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { PACK_VERTEX_FLOATS, readContainer, vertexTangentFrames, wheelArchFit, writeContainer } from './oracle-diff.mjs'

export const HUSK_MAGIC = 'HSK1'
export const MM_PER_FINE = 25
/** The vertex's ninth float: 0 paint, 2 cabin, 3 glass (1 is ORC1's wheel flag, left unused here). */
export const PART_KINDS = Object.freeze({ paint: 0, cabin: 2, glass: 3 })
export const partKind = (name) => name === 'outside' ? 'paint' : name === 'cabin' ? 'cabin' : /^pane_[a-z0-9_]+$/.test(name) ? 'glass' : null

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
  const image = (info) => {
    const img = info ? json.images?.[json.textures?.[info.index]?.source] : null
    if (!img || img.bufferView === undefined || img.mimeType !== 'image/png') return null
    const view = json.bufferViews[img.bufferView]
    return Uint8Array.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
  }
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

/**
 * How each wheel sits in its arch opening, from the pack's `outside` vertices: `wheelArchFit`'s circle fit, read in a
 * thin band at the wheel's lip plane, since a generated body's open wells have liner and floor inside the tyre's own
 * slab. In cm: `dx`, `dy` the hub off the opening's centre, `clearance` tyre to nearest rim, `bottom` tyre to floor.
 */
export function huskArchFit(vertex, wheels, { band = 4 } = {}) {
  return wheelArchFit(vertex, wheels.map((w) => ({ centre: [w.centre[0], w.centre[1], Math.sign(w.centre[2]) * w.lip], radius: w.radius, width: 0 })), { slab: band })
}

/** Parts (as `readGlbParts` gives them) and the manifest into an HSK1 container. */
export function packHusk(parts, manifest, { source = '' } = {}) {
  const outside = parts.find((p) => p.name === 'outside')
  if (!outside) throw new Error('the GLB has no node named outside')
  const frame = huskFrame(outside, manifest)
  const sections = {}, metas = []
  for (const p of parts) {
    const kind = partKind(p.name)
    if (!kind) throw new Error(`node "${p.name}" is not outside, cabin or pane_*`)
    if (kind !== 'glass' && (!p.uvs || !p.basePng)) throw new Error(`${p.name} needs UVs and a PNG base colour`)
    const n = p.positions.length / 3
    const vertex = new Float32Array(n * PACK_VERTEX_FLOATS)
    for (let i = 0; i < n; i++) {
      const P = frame.point(p.positions[i * 3], p.positions[i * 3 + 1], p.positions[i * 3 + 2])
      const nx = p.normals[i * 3] * frame.sx, ny = p.normals[i * 3 + 1], nz = p.normals[i * 3 + 2] * frame.sx
      const nl = Math.hypot(nx, ny, nz) || 1
      vertex.set([P[0], P[1], P[2], nx / nl, ny / nl, nz / nl, p.uvs ? p.uvs[i * 2] : 0, p.uvs ? p.uvs[i * 2 + 1] : 0, PART_KINDS[kind]], i * PACK_VERTEX_FLOATS)
    }
    sections[`${p.name}.vertex`] = vertex
    sections[`${p.name}.index`] = p.indices
    const meta = { name: p.name, kind, vertexCount: n, indexCount: p.indices.length, triangles: p.indices.length / 3, colour: null, normal: null, frame: false, roughness: p.roughness, tint: null }
    if (kind === 'glass') meta.tint = p.baseColor
    if (p.basePng) { sections[`${p.name}.colour`] = p.basePng; meta.colour = `${p.name}.colour` }
    if (p.normalPng && p.uvs) {
      // Turning about y keeps handedness, so the frames turn like the normals.
      const f = vertexTangentFrames(p.positions, p.normals, p.uvs, p.indices)
      if (frame.sx < 0) for (let i = 0; i < f.length; i += 3) { f[i] = -f[i]; f[i + 2] = -f[i + 2] }
      sections[`${p.name}.frame`] = f
      sections[`${p.name}.normal`] = p.normalPng
      meta.normal = `${p.name}.normal`
      meta.frame = true
    }
    metas.push(meta)
  }
  const header = {
    version: 1, source,
    frame: 'fine cells (2.5 cm); x forward, y up, z right; origin: outside box middle on the lowest tyre bottom',
    lengthMm: frame.lengthMm, mmPerUnit: frame.mmPerUnit, groundMm: frame.groundMm, turned: frame.sx < 0,
    parts: metas, wheels: huskWheels(manifest, frame),
  }
  return writeContainer(HUSK_MAGIC, header, sections)
}

export function decodeHuskPack(buf) {
  const { header, section } = readContainer(buf, HUSK_MAGIC)
  const copy = (name, Ctor) => { const s = section(name); return new Ctor(s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength)) }
  const parts = header.parts.map((m) => ({
    ...m,
    vertex: copy(`${m.name}.vertex`, Float32Array),
    index: copy(`${m.name}.index`, Uint32Array),
    frameData: m.frame ? copy(`${m.name}.frame`, Float32Array) : null,
    colourBytes: m.colour ? section(m.colour) : null,
    normalBytes: m.normal ? section(m.normal) : null,
  }))
  return { header, parts }
}

export function buildHuskPack({ glbPath, manifestPath, outPath }) {
  const parts = readGlbParts(readFileSync(glbPath))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bytes = packHusk(parts, manifest, { source: glbPath.split('/').pop() })
  mkdirSync(dirname(outPath), { recursive: true })
  const tmp = `${outPath}.${process.pid}.part`
  writeFileSync(tmp, bytes)
  renameSync(tmp, outPath)
  return { path: outPath, bytes: bytes.byteLength }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [glbPath, manifestPath, outPath] = process.argv.slice(2)
  if (!glbPath || !manifestPath || !outPath) {
    console.error('usage: node sf/husk-pack.mjs <car.glb> <car.json> <out.bin>')
    process.exit(2)
  }
  const t0 = performance.now()
  const out = buildHuskPack({ glbPath, manifestPath, outPath })
  const { header } = decodeHuskPack(readFileSync(outPath).buffer)
  console.log(`${out.path}: ${out.bytes} bytes in ${Math.round(performance.now() - t0)} ms`)
  for (const p of header.parts) console.log(`  ${p.name.padEnd(22)} ${p.kind.padEnd(6)} ${String(p.triangles).padStart(6)} tris${p.colour ? ' colour' : ''}${p.normal ? ' normal' : ''}`)
}

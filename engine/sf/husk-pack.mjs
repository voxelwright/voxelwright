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
// coat), `cabin` (its own colour, no coat), `pane_*` (glass), `lamp_*` (a lamp cut out as its own part, drawn as paint
// is). The vertex's ninth float is the part kind.
//
// Mask map (#961): an RGBA8 PNG on the colour texture's UVs, R glass, G head lamp, B tail lamp, A reflector, named by
// the part's material as `extras.maskTexture` (a glTF texture info) or as an image called `<node>_mask`. The pack keeps
// it as `<part>.mask` with A inverted (a mask is 0 in A almost everywhere, and a browser decoding an RGBA PNG may
// premultiply or drop texels whose alpha is 0), and puts each side's head and tail lamp centre in the header (`lamps`,
// fine cells) so the light the lamps cast starts where they are.
//
// Levels of detail (#961): the pack also holds the car at five budgets (HUSK_LEVELS), each made by one meshoptimizer
// simplify per part from level 0: sections `<part>.L<n>.vertex|index|frame`, listed in `header.levels` (the header's
// `parts` and the plain `<part>.*` sections are level 0, which is all a version 1 pack has). Level building reads only
// part kinds, never names, so a route that cuts no glass panes (one uncut body plus the mask map) packs at every level:
// pane budgets apply only where panes exist. From level 2 the cabin is dropped and no part keeps a tangent frame (the
// street binds the flat normal map there); from level 2 the page draws what panes are left as opaque dark parts.
//
// Bindings (version 3, #1150, sf/husk-bindings.mjs): every part's index buffer at every level is ordered into ranges
// `[part, pane, firstIndex, indexCount]` (`<level part>.ranges`): part is a HERO_PART_ID (a breakaway panel's, glass,
// cockpit or body), pane an index into `header.bindings.panes` or -1. `header.bindings` lists the panels and the panes
// with their window zones and the body grid the panels were cut in (`body`: the record's, from the bake's own formula,
// or `--body-size` when the record is at hand). A version 2 pack has none.
//
// Phone variant (`--phone` / `{ variant: 'phone' }`, #961): top level L1 (omits L0) and caps every texture at 1024 px
// so each model's GPU allocation (geometry buffers + full RGBA8 mip chains) stays within `HUSK_PHONE_MAX_BYTES` (30 MB).
//
//   node sf/husk-pack.mjs <car.glb> <car.json> <out.bin> [--phone]

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { deflateSync } from 'node:zlib'
import { MeshoptSimplifier as Simplifier } from 'meshoptimizer'
import { readPng, writePng } from './detail.mjs'
import { PACK_VERTEX_FLOATS, readContainer, vertexTangentFrames, wheelArchFit, writeContainer } from './oracle-diff.mjs'
import { HUSK_PHONE_MAX_BYTES } from '../page/husk-car.ts'
import { bindLevelPart, bindParts } from './husk-bindings.mjs'

export { HUSK_PHONE_MAX_BYTES }
export const HUSK_MAGIC = 'HSK1'
export const MM_PER_FINE = 25
/** The vertex's ninth float: 0 paint, 2 cabin, 3 glass (1 is ORC1's wheel flag, left unused here). */
export const PART_KINDS = Object.freeze({ paint: 0, cabin: 2, glass: 3 })
/** Pack variants: desktop carries L0..L4 with full textures; phone starts at L1 with 1K textures (<= 30 MB GPU). */
export const HUSK_VARIANTS = Object.freeze({
  desktop: Object.freeze({ topLevel: 0, maxTextureSize: 0 }),
  phone: Object.freeze({ topLevel: 1, maxTextureSize: 1024 }),
})
await Simplifier.ready
/**
 * The budgets (triangles) of each level: `body` is shared by the paint parts (outside and lamps), `cabin` by the cabin,
 * `pane` is one pane's, `glass` all panes' together. 0 drops the kind. Screen height thresholds are the street's
 * (page/husk-street.ts). A part already under its budget (or within 5 %) is kept as it is.
 */
export const HUSK_LEVELS = Object.freeze([
  Object.freeze({ level: 0, body: 60000, cabin: 8000, pane: 2000, glass: 8000 }),
  Object.freeze({ level: 1, body: 15000, cabin: 2000, pane: 200, glass: 2000 }),
  Object.freeze({ level: 2, body: 4000, cabin: 0, pane: 40, glass: 400 }),
  Object.freeze({ level: 3, body: 1200, cabin: 0, pane: 12, glass: 120 }),
  Object.freeze({ level: 4, body: 300, cabin: 0, pane: 0, glass: 0 }),
])
export const BUDGET_SLACK = 1.05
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

/**
 * How each wheel sits in its arch opening, from the pack's `outside` vertices: `wheelArchFit`'s circle fit, read in a
 * thin band at the wheel's lip plane, since a generated body's open wells have liner and floor inside the tyre's own
 * slab. In cm: `dx`, `dy` the hub off the opening's centre, `clearance` tyre to nearest rim, `bottom` tyre to floor.
 */
export function huskArchFit(vertex, wheels, { band = 4 } = {}) {
  return wheelArchFit(vertex, wheels.map((w) => ({ centre: [w.centre[0], w.centre[1], Math.sign(w.centre[2]) * w.lip], radius: w.radius, width: 0 })), { slab: band })
}

const F = PACK_VERTEX_FLOATS

/** One part's vertices and indices cut down to `target` triangles (simplify, then sloppy where that stalls), vertices compacted. */
function simplifyPart(part, target) {
  const tris = part.index.length / 3
  if (tris <= Math.max(target, 1) * BUDGET_SLACK) return part
  const n = part.vertex.length / F
  const pos = new Float32Array(n * 3), attr = new Float32Array(n * 5)
  for (let i = 0; i < n; i++) {
    const o = i * F
    pos[i * 3] = part.vertex[o]; pos[i * 3 + 1] = part.vertex[o + 1]; pos[i * 3 + 2] = part.vertex[o + 2]
    attr.set(part.vertex.subarray(o + 3, o + 8), i * 5)
  }
  // Normals and UVs ride along so a collapse that would smear a chart or flip a shading edge costs more. Permissive lets the
  // simplifier cross the atlas's chart seams (without it the body stalls near 4,100 triangles with 1,700 charts).
  let [idx] = Simplifier.simplifyWithAttributes(part.index.slice(), pos, 3, attr, 5, [0.05, 0.05, 0.05, 1, 1], null, target * 3, 1.0, ['Permissive'])
  if (idx.length / 3 > target * 1.15) [idx] = Simplifier.simplifySloppy(part.index.slice(), pos, 3, null, target * 3, 1.0)
  const to = new Int32Array(n).fill(-1)
  let used = 0
  for (let i = 0; i < idx.length; i++) if (to[idx[i]] < 0) to[idx[i]] = used++
  const vertex = new Float32Array(used * F), frame = part.frame ? new Float32Array(used * 9) : null
  for (let i = 0; i < n; i++) {
    const j = to[i]
    if (j < 0) continue
    vertex.set(part.vertex.subarray(i * F, i * F + F), j * F)
    if (frame) frame.set(part.frame.subarray(i * 9, i * 9 + 9), j * 9)
  }
  return { ...part, vertex, index: idx.map((v) => to[v]), frame }
}

/**
 * The car at each of HUSK_LEVELS from its level-0 parts `{ name, kind, vertex, index, frame }` (vertices as the pack holds
 * them). Works by kind only: paint parts share `body`, the cabin has `cabin`, panes (if any) each take
 * min(`pane`, `glass` / panes). Level 2 and below drop the tangent frames; a kind with budget 0 is dropped.
 */
export function buildLevels(parts, levels = HUSK_LEVELS) {
  return levels.map((b) => {
    const out = []
    const share = (group, budget) => {
      const total = group.reduce((a, p) => a + p.index.length / 3, 0)
      for (const p of group) out.push(simplifyPart(p, Math.max(8, Math.round(budget * (p.index.length / 3) / total))))
    }
    const paint = parts.filter((p) => p.kind === 'paint'), cabin = parts.filter((p) => p.kind === 'cabin'), glass = parts.filter((p) => p.kind === 'glass')
    if (paint.length && b.body > 0) share(paint, b.body)
    if (cabin.length && b.cabin > 0) share(cabin, b.cabin)
    const pane = glass.length ? Math.min(b.pane, Math.floor(b.glass / glass.length)) : 0
    if (pane >= 4) for (const p of glass) out.push(simplifyPart(p, pane))
    const kept = b.level >= 2 ? out.map((p) => ({ ...p, frame: null })) : out
    return { level: b.level, parts: kept }
  })
}

const SRGB_TO_LIN = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
const linToSrgbByte = (v) => {
  const c = Math.max(0, Math.min(1, v))
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  return Math.round(s * 255)
}

/** Width and height from a PNG's IHDR chunk without decompressing it. */
export function pngDimensions(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: v.getUint32(16), height: v.getUint32(20) }
}

/**
 * Downsamples an RGBA pixel buffer so neither side exceeds `maxSize`, preserving aspect ratio.
 * `mode`: `'srgb'` (colour, box-averaged in linear space), `'normal'` (tangent-space normal, re-normalised), or `'linear'` (mask).
 */
export function downsampleRgba({ width, height, data }, maxSize, mode = 'linear') {
  if (!(maxSize > 0) || (width <= maxSize && height <= maxSize)) return { width, height, data }
  const scale = maxSize / Math.max(width, height)
  const tw = Math.max(1, Math.round(width * scale)), th = Math.max(1, Math.round(height * scale))
  const out = new Uint8Array(tw * th * 4)
  for (let y = 0; y < th; y++) {
    const sy0 = Math.floor(y * height / th), sy1 = Math.max(sy0 + 1, Math.ceil((y + 1) * height / th))
    for (let x = 0; x < tw; x++) {
      const sx0 = Math.floor(x * width / tw), sx1 = Math.max(sx0 + 1, Math.ceil((x + 1) * width / tw))
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (let sy = sy0; sy < sy1 && sy < height; sy++) {
        for (let sx = sx0; sx < sx1 && sx < width; sx++) {
          const i = (sy * width + sx) * 4
          if (mode === 'srgb') {
            r += SRGB_TO_LIN[data[i]]; g += SRGB_TO_LIN[data[i + 1]]; b += SRGB_TO_LIN[data[i + 2]]; a += data[i + 3]
          } else if (mode === 'normal') {
            r += data[i] / 127.5 - 1; g += data[i + 1] / 127.5 - 1; b += data[i + 2] / 127.5 - 1; a += data[i + 3]
          } else {
            r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]
          }
          n++
        }
      }
      const o = (y * tw + x) * 4
      if (mode === 'srgb') {
        out[o] = linToSrgbByte(r / n); out[o + 1] = linToSrgbByte(g / n); out[o + 2] = linToSrgbByte(b / n); out[o + 3] = Math.round(a / n)
      } else if (mode === 'normal') {
        const len = Math.hypot(r, g, b) || 1
        out[o] = Math.round((r / len * 0.5 + 0.5) * 255)
        out[o + 1] = Math.round((g / len * 0.5 + 0.5) * 255)
        out[o + 2] = Math.round((b / len * 0.5 + 0.5) * 255)
        out[o + 3] = 255
      } else {
        out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n)
      }
    }
  }
  return { width: tw, height: th, data: out }
}

/** Downsamples a PNG buffer if larger than `maxSize`; returns the input unchanged when already within bounds. */
function downsamplePng(pngBytes, maxSize, mode) {
  if (!(maxSize > 0)) return pngBytes
  const { width, height } = pngDimensions(pngBytes)
  if (width <= maxSize && height <= maxSize) return pngBytes
  const resized = downsampleRgba(readPng(pngBytes), maxSize, mode)
  return new Uint8Array(writePng(resized.width, resized.height, resized.data))
}

/**
 * Exact GPU memory allocated by `husk-view.ts` `loadSliced` for an `HSK1` pack (bytes):
 * vertex + tangent-frame + index buffers across every kept level, plus RGBA8 full mip chains (`w * h * 4 * 4/3`)
 * for each unique texture section referenced by the kept levels (normal maps are only bound below level 2).
 */
export function huskGpuBytes(buf) {
  const { header, section } = readContainer(buf, HUSK_MAGIC)
  const meta = new Map(header.parts.map((p) => [p.name, p]))
  const levels = header.levels ?? [{ level: 0, parts: header.parts }]
  let totalVertices = 0, totalIndices = 0
  const texSeen = new Map()
  const tintSeen = new Set()
  const addTex = (slot, name) => {
    const key = `${slot}:${name}`
    if (!name || texSeen.has(key)) return
    const { width, height } = pngDimensions(section(name))
    texSeen.set(key, { name, slot, width, height, bytes: Math.round(width * height * 4 * 4 / 3) })
  }
  for (const L of levels) {
    const flat = L.level >= 2
    for (const lp of L.parts) {
      totalVertices += lp.vertexCount
      totalIndices += lp.indexCount
      const m = meta.get(lp.name) ?? lp
      if (m.kind === 'glass') {
        tintSeen.add(JSON.stringify(m.tint ?? null))
      } else {
        if (m.colour) addTex('colour', m.colour)
        if (!flat && m.normal) addTex('normal', m.normal)
        if (m.mask) addTex('mask', m.mask)
      }
    }
  }
  const vertexBytes = Math.max(16, totalVertices * PACK_VERTEX_FLOATS * 4)
  const frameBytes = Math.max(16, totalVertices * 9 * 4)
  const indexBytes = Math.max(16, totalIndices * 4)
  const geometry = vertexBytes + frameBytes + indexBytes
  let textures = tintSeen.size * 4
  for (const t of texSeen.values()) textures += t.bytes
  return { total: geometry + textures, geometry, textures, vertexBytes, frameBytes, indexBytes, textureList: [...texSeen.values()] }
}

/** Parts (as `readGlbParts` gives them) and the manifest into an HSK1 container. */
export function packHusk(parts, manifest, { source = '', variant = 'desktop', maxTextureSize, bodySize = null } = {}) {
  const spec = HUSK_VARIANTS[variant]
  if (!spec) throw new Error(`unknown husk variant "${variant}" (expected desktop or phone)`)
  const capTex = maxTextureSize ?? spec.maxTextureSize
  const levelSpecs = HUSK_LEVELS.filter((b) => b.level >= spec.topLevel)
  const outside = parts.find((p) => p.name === 'outside')
  if (!outside) throw new Error('the GLB has no node named outside')
  const frame = huskFrame(outside, manifest)
  const sections = {}, metas = [], base = []
  const lampSums = { head: [[0, 0, 0, 0], [0, 0, 0, 0]], tail: [[0, 0, 0, 0], [0, 0, 0, 0]] }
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
    base.push({ name: p.name, kind, vertex, index: p.indices, frame: null })
    const meta = { name: p.name, kind, vertexCount: n, indexCount: p.indices.length, triangles: p.indices.length / 3, colour: null, normal: null, mask: null, frame: false, roughness: p.roughness, tint: null }
    if (kind === 'glass') meta.tint = p.baseColor
    if (p.basePng) { sections[`${p.name}.colour`] = downsamplePng(p.basePng, capTex, 'srgb'); meta.colour = `${p.name}.colour` }
    if (p.maskPng && p.uvs && kind !== 'glass') {
      const mask = readPng(p.maskPng)
      lampSamples(mask, vertex, p.indices, lampSums)
      sections[`${p.name}.mask`] = packMask(downsampleRgba(mask, capTex, 'linear'))
      meta.mask = `${p.name}.mask`
    }
    if (p.normalPng && p.uvs) {
      // Turning about y keeps handedness, so the frames turn like the normals.
      const f = vertexTangentFrames(p.positions, p.normals, p.uvs, p.indices)
      if (frame.sx < 0) for (let i = 0; i < f.length; i += 3) { f[i] = -f[i]; f[i + 2] = -f[i + 2] }
      base[base.length - 1].frame = f
      sections[`${p.name}.normal`] = downsamplePng(p.normalPng, capTex, 'normal')
      meta.normal = `${p.name}.normal`
      meta.frame = true
    }
    metas.push(meta)
  }
  // Panel and pane bindings (#1150, sf/husk-bindings.mjs): labelled on the unsimplified parts, each level's index
  // buffer reordered into contiguous (part, pane) ranges.
  const { labels, bindings } = bindParts(base, new Map(parts.filter((p) => p.maskPng && p.uvs).map((p) => [p.name, p.maskPng])), { lengthMm: frame.lengthMm, bodySize })
  const baseIndex = new Map(base.map((p) => [p.name, p.index]))
  const levels = buildLevels(base, levelSpecs).map((L) => ({
    level: L.level,
    triangles: L.parts.reduce((a, p) => a + p.index.length / 3, 0),
    parts: L.parts.map((p) => {
      const stem = L.level === 0 ? p.name : `${p.name}.L${L.level}`
      const { index, ranges } = bindLevelPart(labels, p, p.index === baseIndex.get(p.name))
      sections[`${stem}.vertex`] = p.vertex
      sections[`${stem}.index`] = index
      if (p.frame) sections[`${stem}.frame`] = p.frame
      return { name: p.name, kind: p.kind, vertexCount: p.vertex.length / F, indexCount: index.length, triangles: index.length / 3, frame: p.frame !== null, ranges }
    }),
  }))
  // The header's parts reflect the top level present in this pack (L0 on desktop, L1 on phone).
  for (const m of metas) {
    const top = levels[0].parts.find((p) => p.name === m.name)
    if (top) { m.vertexCount = top.vertexCount; m.indexCount = top.indexCount; m.triangles = top.triangles; m.frame = top.frame; m.ranges = top.ranges }
    else { m.vertexCount = 0; m.indexCount = 0; m.triangles = 0; m.frame = false; m.ranges = [] }
  }
  const header = {
    version: 3, variant, maxTextureSize: capTex || null, source,
    frame: 'fine cells (2.5 cm); x forward, y up, z right; origin: outside box middle on the lowest tyre bottom',
    lengthMm: frame.lengthMm, mmPerUnit: frame.mmPerUnit, groundMm: frame.groundMm, turned: frame.sx < 0,
    parts: metas, wheels: huskWheels(manifest, frame),
    lamps: lampCentres(lampSums), levels, bindings,
  }
  const container = writeContainer(HUSK_MAGIC, header, sections)
  if (variant === 'phone') {
    const gpu = huskGpuBytes(container)
    if (gpu.total > HUSK_PHONE_MAX_BYTES) {
      throw new Error(`phone husk pack GPU footprint ${(gpu.total / 1e6).toFixed(2)} MB exceeds ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB budget`)
    }
  }
  return container
}

/** A mask map as the pack keeps it: RGBA PNG, A inverted (see the head of this file). */
export function packMask({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, o = row + 1 + x * 4
      raw[o] = data[i]; raw[o + 1] = data[i + 1]; raw[o + 2] = data[i + 2]; raw[o + 3] = 255 - data[i + 3]
    }
  }
  const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length, 0); out.write(type, 4, 'latin1'); body.copy(out, 8)
    let c = -1
    for (let i = 4; i < 8 + body.length; i++) c = crcTable[(c ^ out[i]) & 255] ^ (c >>> 8)
    out.writeInt32BE(c ^ -1, 8 + body.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}

/** Adds each triangle whose middle the mask calls head lamp (G) or tail lamp (B) to its side's sum, by its area. */
function lampSamples({ width, height, data }, vertex, indices, sums) {
  const F = PACK_VERTEX_FLOATS
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * F, b = indices[t + 1] * F, c = indices[t + 2] * F
    const u = (vertex[a + 6] + vertex[b + 6] + vertex[c + 6]) / 3, v = (vertex[a + 7] + vertex[b + 7] + vertex[c + 7]) / 3
    const px = Math.min(width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * width)))
    const py = Math.min(height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * height)))
    const i = (py * width + px) * 4
    const head = data[i + 1] > 127, tail = data[i + 2] > 127
    if (!head && !tail) continue
    const e1 = [vertex[b] - vertex[a], vertex[b + 1] - vertex[a + 1], vertex[b + 2] - vertex[a + 2]]
    const e2 = [vertex[c] - vertex[a], vertex[c + 1] - vertex[a + 1], vertex[c + 2] - vertex[a + 2]]
    const area = 0.5 * Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0])
    const mid = [(vertex[a] + vertex[b] + vertex[c]) / 3, (vertex[a + 1] + vertex[b + 1] + vertex[c + 1]) / 3, (vertex[a + 2] + vertex[b + 2] + vertex[c + 2]) / 3]
    for (const [on, sum] of [[head, sums.head], [tail, sums.tail]]) {
      if (!on) continue
      const s = sum[mid[2] < 0 ? 0 : 1]
      s[0] += mid[0] * area; s[1] += mid[1] * area; s[2] += mid[2] * area; s[3] += area
    }
  }
}

/** Each side's area-weighted lamp centre (fine cells; left -z first, then right), or null where the mask has none. */
function lampCentres(sums) {
  const centre = (s) => s[3] > 0 ? s.slice(0, 3).map((v) => Math.round((v / s[3]) * 100) / 100) : null
  const pair = (two) => { const c = two.map(centre); return c.every((x) => x === null) ? null : c }
  return { head: pair(sums.head), tail: pair(sums.tail) }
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

export function buildHuskPack({ glbPath, manifestPath, outPath, variant = 'desktop', maxTextureSize, bodySize = null } = {}) {
  const parts = readGlbParts(readFileSync(glbPath))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bytes = packHusk(parts, manifest, { source: glbPath.split('/').pop(), variant, maxTextureSize, bodySize })
  const gpu = huskGpuBytes(bytes)
  mkdirSync(dirname(outPath), { recursive: true })
  const tmp = `${outPath}.${process.pid}.part`
  writeFileSync(tmp, bytes)
  renameSync(tmp, outPath)
  return { path: outPath, bytes: bytes.byteLength, variant, gpuBytes: gpu.total, gpu }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  let variant = 'desktop', bodySize = null
  const pos = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--phone') variant = 'phone'
    else if (args[i] === '--body-size' && args[i + 1]) {
      bodySize = args[++i].split(/[x,]/).map(Number)
      if (bodySize.length !== 3 || !bodySize.every((n) => Number.isInteger(n) && n > 0)) { console.error('--body-size wants the record\'s size in 10 cm cells, as 47x18x24'); process.exit(2) }
    }
    else if (args[i] === '--variant' && args[i + 1]) { variant = args[++i] }
    else pos.push(args[i])
  }
  const [glbPath, manifestPath, outPath] = pos
  if (!glbPath || !manifestPath || !outPath) {
    console.error('usage: node sf/husk-pack.mjs <car.glb> <car.json> <out.bin> [--phone | --variant desktop|phone] [--body-size WxHxD]')
    process.exit(2)
  }
  const t0 = performance.now()
  const out = buildHuskPack({ glbPath, manifestPath, outPath, variant, bodySize })
  const buf = readFileSync(outPath).buffer
  const { header, levels } = decodeHuskPack(buf)
  const gpu = huskGpuBytes(buf)
  console.log(`${out.path} (${variant}): ${out.bytes} bytes on disk, ${(gpu.total / 1e6).toFixed(2)} MB GPU (geom ${(gpu.geometry / 1e6).toFixed(2)} + tex ${(gpu.textures / 1e6).toFixed(2)}) in ${Math.round(performance.now() - t0)} ms`)
  for (const L of levels) console.log(`  L${L.level}: ${String(L.triangles).padStart(6)} tris  ${L.parts.map((p) => `${p.name} ${p.triangles}`).join(', ')}`)
  for (const p of header.parts) console.log(`  ${p.name.padEnd(22)} ${p.kind.padEnd(6)} ${String(p.triangles).padStart(6)} tris${p.colour ? ' colour' : ''}${p.normal ? ' normal' : ''}${p.mask ? ' mask' : ''}`)
  for (const t of gpu.textureList) console.log(`  tex ${t.slot.padEnd(7)} ${t.name.padEnd(24)} ${t.width}x${t.height} (${(t.bytes / 1e6).toFixed(2)} MB mipped)`)
  if (header.lamps.head || header.lamps.tail) console.log(`  lamps (fine cells, left then right): head ${JSON.stringify(header.lamps.head)} tail ${JSON.stringify(header.lamps.tail)}`)
  if (variant === 'phone' && gpu.total > HUSK_PHONE_MAX_BYTES) {
    console.error(`FAIL: phone pack GPU footprint ${(gpu.total / 1e6).toFixed(2)} MB exceeds ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB budget`)
    process.exit(1)
  }
}

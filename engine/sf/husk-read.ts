// Zero-dependency readers for assembled GLBs (`outside`, `cabin`, `pane_*`) and HSK1 packs (#961, #1213).
// Split out from the retired `husk-pack.mjs` (#2239) so coarse-core building, gating, and tests never pull in `meshoptimizer`.
import { PACK_VERTEX_FLOATS, readContainer } from './oracle-diff.ts'
import { HUSK_PHONE_MAX_BYTES, huskExtraPaintVertices } from '../page/husk-car.ts'
import { mipChainBytes } from '../page/normal-oct.ts'
import type { HuskHeader, HuskLevelMeta } from '../page/husk-view.ts'
import type { Bytes, CarManifest, Floats, GlbImage, GlbJson, GlbPart, GlbTextureInfo, HuskFrame, HuskWheel, Vec3 } from './shapes.ts'

/** A pack's header. The retired packer wrote it (#2239), and the magic before it is all that is checked. */
export interface HuskPackHeader extends HuskHeader { variant?: 'desktop' | 'phone' }
/** What the header says of a part, and of the same part at one level of detail. */
export type HuskPartMeta = HuskHeader['parts'][number]
export type HuskLevelPartMeta = HuskLevelMeta['parts'][number]

/** A part's buffers: `PACK_VERTEX_FLOATS` floats for each vertex, and nine for its tangent frame where the pack has one. */
export interface HuskGeometry { vertex: Floats; index: Uint32Array<ArrayBuffer>; frameData: Floats | null }
/** A part at the pack's first level, with its pictures as the bytes in the pack. */
export interface HuskPackPart extends HuskPartMeta, HuskGeometry { colourBytes: Bytes | null; normalBytes: Bytes | null; maskBytes: Bytes | null; materialBytes: Bytes | null }
/** A part at one level. What only the header's part list says is missing where that list does not have the part. */
export type HuskLevelPart = HuskLevelPartMeta & HuskGeometry & Partial<Omit<HuskPackPart, keyof HuskLevelPartMeta | keyof HuskGeometry>>
export interface HuskPack { header: HuskPackHeader; parts: HuskPackPart[]; levels: { level: number; triangles: number; parts: HuskLevelPart[] }[] }

/** Bytes a pack takes on the GPU (`huskGpuBytes`). */
export interface HuskGpuBytes {
  total: number
  geometry: number
  textures: number
  vertexBytes: number
  frameBytes: number
  indexBytes: number
  textureList: HuskTexture[]
}
/** A picture of a pack: its section's name and what it is bound as. */
export interface HuskTexture { name: string; slot: 'colour' | 'normal' | 'mask' | 'material'; width: number; height: number; bytes: number }

export interface InspectedHuskPack {
  id: string
  variant: 'desktop' | 'phone'
  fileName: string
  bytes: number
  gpuBytes: number
  /** With the separate paint corners that Intel cards need. */
  intelGpuBytes: number
  header: HuskPackHeader
}

export const HUSK_MAGIC = 'HSK1'
/** Workers Static Assets single-file limit (25 MiB, matching deploy/assemble.ts). */
export const HUSK_RELEASE_MAX_FILE_BYTES = 25 * 1048576
const HUSK_FILE_RE = /^([a-z0-9_-]{1,80})(\.phone)?\.bin$/i
export const MM_PER_FINE = 25
/** The vertex's ninth float: 0 paint (and the badge, lit as paint is), 2 cabin, 3 glass, 4–6 upholstered pads, bolsters and inserts (1 is ORC1's wheel flag, left unused here). */
export const PART_KINDS = Object.freeze({ paint: 0, badge: 0, cabin: 2, glass: 3 })
/** A node's part kind by its name: `outside`, `lamp_*` and `hardware*` paint, `badge` (and `badge_*`, the brand's emblem, #1373) badge, `cabin`, `pane_*` glass. */
export const partKind = (name: string): keyof typeof PART_KINDS | null => name === 'outside' || /^lamp_[a-z0-9_]+$/.test(name) || /^hardware(_[a-z0-9_]+)?$/.test(name) ? 'paint' : /^badge(_[a-z0-9_]+)?$/.test(name) ? 'badge' : name === 'cabin' ? 'cabin' : /^pane_[a-z0-9_]+$/.test(name) ? 'glass' : null
/** A clear cover over a lamp cut into the body (#1970): drawn as glass, but no window, so it has no pane or zone and never cracks with one. */
export const lampCover = (name: string) => /^pane_lamp_[a-z0-9_]+$/.test(name)
/** A dedicated lamp module (`lamp_head`, `lamp_tail`, `lamp_fog`, `lamp_bar`, `lamp_projector`, etc.) with its own capped triangle pool separate from `outside` (#1970, #2096). Excludes legacy split-trim nodes `lamp_finish` and `lamp_optics` (#1818). */
export const isLampPart = (name: string) => /^lamp_(?!finish$|optics$)[a-z0-9_]+$/.test(name)
/** Target `lamp_*` part name for a flush lens-wide emissive LOD fallback node (`lamp_*_lod` or `extras.lodFallbackFor`, #2096), or null. */
export const lampLodTarget = (name: string, extras: Record<string, unknown> | null = null): string | null => {
  if (typeof extras?.lodFallbackFor === 'string' && isLampPart(extras.lodFallbackFor)) return extras.lodFallbackFor
  const m = /^(lamp_[a-z0-9_]+)_lod$/.exec(name)
  return m && isLampPart(m[1]) ? m[1] : null
}

/** Every node of a GLB with one primitive each: name, positions, normals, UVs (or null), u32 indices and its material. */
export function readGlbParts(glbBytes: Uint8Array): GlbPart[] {
  const b = Buffer.from(glbBytes)
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  let off = 12, json: GlbJson | null = null, bin: Buffer<ArrayBuffer> | null = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB has no JSON or binary chunk')
  if ((json.nodes ?? []).some((nd) => nd.matrix || nd.translation || nd.rotation || nd.scale)) throw new Error('expected no node transforms')
  const read = <T>(index: number, Ctor: { new (bytes: ArrayBuffer): T; readonly BYTES_PER_ELEMENT: number }, comps: number): T => {
    const acc = json.accessors[index], view = json.bufferViews[acc.bufferView]
    const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    if (view.byteStride && view.byteStride !== comps * Ctor.BYTES_PER_ELEMENT) throw new Error('interleaved GLB attributes are not supported')
    return new Ctor(Uint8Array.from(bin.subarray(start, start + acc.count * comps * Ctor.BYTES_PER_ELEMENT)).buffer)
  }
  const imageBytes = (img: GlbImage | null | undefined) => {
    if (!img || img.bufferView === undefined || img.mimeType !== 'image/png') return null
    const view = json.bufferViews[img.bufferView]
    return Uint8Array.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
  }
  // A texture without a source finds no picture, as `images[undefined]` does.
  const image = (info: GlbTextureInfo | undefined) => imageBytes(info ? json.images?.[json.textures?.[info.index]?.source as number] : null)
  return (json.nodes ?? []).filter((nd) => nd.mesh !== undefined).map((nd) => {
    const mesh = json.meshes[nd.mesh!]
    if (mesh.primitives.length !== 1) throw new Error(`node ${nd.name}: expected one primitive`)
    const prim = mesh.primitives[0]
    for (const a of ['POSITION', 'NORMAL']) if (prim.attributes[a] === undefined) throw new Error(`node ${nd.name} has no ${a}`)
    const idxAcc = json.accessors[prim.indices]
    const IndexCtor = idxAcc.componentType === 5125 ? Uint32Array : idxAcc.componentType === 5123 ? Uint16Array : null
    if (!IndexCtor) throw new Error(`node ${nd.name}: unsupported index type ${idxAcc.componentType}`)
    const mat = json.materials?.[prim.material ?? -1] ?? {}
    const pbr = mat.pbrMetallicRoughness ?? {}
    return {
      // Blender and assemble/ name every mesh.
      name: nd.name ?? mesh.name!,
      positions: read(prim.attributes.POSITION, Float32Array, 3),
      normals: read(prim.attributes.NORMAL, Float32Array, 3),
      uvs: prim.attributes.TEXCOORD_0 === undefined ? null : read(prim.attributes.TEXCOORD_0, Float32Array, 2),
      indices: Uint32Array.from(read<Uint32Array | Uint16Array>(prim.indices, IndexCtor, 1)),
      basePng: image(pbr.baseColorTexture),
      normalPng: image(mat.normalTexture),
      maskPng: image(mat.extras?.maskTexture) ?? imageBytes(json.images?.find((im) => im.name === `${nd.name ?? mesh.name}_mask`)),
      materialPng: image(mat.extras?.materialTexture) ?? imageBytes(json.images?.find((im) => im.name === `${nd.name ?? mesh.name}_material`)),
      // How the two maps carry their edges (#2004): 'distance' when assemble/partmaps.py wrote them, else hard texels.
      maskEdges: mat.extras?.maskTexture?.extras?.edges ?? null,
      materialEdges: mat.extras?.materialTexture?.extras?.edges ?? null,
      baseColor: pbr.baseColorFactor ?? [1, 1, 1, 1],
      roughness: pbr.roughnessFactor ?? 1,
      blend: mat.alphaMode === 'BLEND',
      extras: nd.extras ?? null,
    }
  })
}

/**
 * The manifest's frame (wells.py): mm, `outside` box centred, y from the body's lowest vertex, at `car_length_mm`
 * over the box's length. Front is the axle the manifest calls front; the pack turns the car so it faces +x.
 */
export function huskFrame(outside: Pick<GlbPart, 'positions'>, manifest: CarManifest): HuskFrame {
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity]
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
  const axleX = (axle: HuskWheel['axle']) => {
    const xs = wheels.filter(([key]) => key.startsWith(axle)).map(([, w]) => w.arch_centre_mm[0])
    if (xs.length !== 2) throw new Error(`manifest has ${xs.length} ${axle} wheels`)
    return (xs[0] + xs[1]) / 2
  }
  const sx = axleX('front') > axleX('rear') ? 1 : -1
  const groundMm = Math.min(...wheels.map(([, w]) => w.default_centre_y_mm - w.radius_mm.default))
  const centre: Vec3 = [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2]
  /** A GLB point (manifest units) into the pack's fine cells. */
  const point = (x: number, y: number, z: number): Vec3 => [(x - centre[0]) * mmPerUnit * sx / MM_PER_FINE, ((y - centre[1]) * mmPerUnit - groundMm) / MM_PER_FINE, (z - centre[2]) * mmPerUnit * sx / MM_PER_FINE]
  return { mmPerUnit, sx, groundMm, centre, lengthMm, point }
}

/** The manifest's default wheels in the pack's frame: right is +z once the car faces +x. */
export function huskWheels(manifest: Pick<CarManifest, 'wheels'>, frame: Pick<HuskFrame, 'sx' | 'groundMm'>): HuskWheel[] {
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

/** Width and height from a PNG's IHDR chunk without decompressing it. */
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: v.getUint32(16), height: v.getUint32(20) }
}

/**
 * Exact GPU memory allocated by `husk-view.ts` `loadSliced` for an `HSK1` pack (bytes):
 * vertex + tangent-frame + index buffers across every kept level, plus full mip chains at 4 bytes a texel
 * (`mipChainBytes(w, h, 4)`: RGBA8 colour, mask and material, `rg16float` normal) for each unique texture section
 * referenced by the kept levels (normal maps are only bound above level 2). The normal map's `rg16uint` or
 * `rgba8unorm` staging texture (mip 0 only, freed once the chain is built) is transient and not counted.
 */
export function huskGpuBytes(buf: Bytes | ArrayBuffer, { separatePaintCorners = false }: { separatePaintCorners?: boolean } = {}): HuskGpuBytes {
  const { header, section } = readContainer<HuskPackHeader>(buf, HUSK_MAGIC)
  const meta = new Map(header.parts.map((p) => [p.name, p]))
  const levels = header.levels ?? [{ level: 0, parts: header.parts }]
  let totalVertices = 0, totalIndices = 0
  const texSeen = new Map<string, HuskTexture>()
  const tintSeen = new Set<string>()
  const addTex = (slot: HuskTexture['slot'], name: string, dims: { width: number; height: number } | null = null) => {
    const key = `${slot}:${name}`
    if (!name || texSeen.has(key)) return
    const { width, height } = dims ?? pngDimensions(section(name))
    texSeen.set(key, { name, slot, width, height, bytes: mipChainBytes(width, height, 4) })
  }
  for (const L of levels) {
    const flat = L.level >= 2
    for (const lp of L.parts) {
      totalVertices += lp.vertexCount
      totalIndices += lp.indexCount
      const m: HuskLevelPartMeta & Partial<HuskPartMeta> = meta.get(lp.name) ?? lp
      if (separatePaintCorners && L === levels[0]) totalVertices += huskExtraPaintVertices(m.kind, lp.vertexCount, lp.indexCount)
      if (m.kind === 'glass') {
        tintSeen.add(JSON.stringify(m.tint ?? null))
      } else {
        if (m.colour) addTex('colour', m.colour)
      }
      if (!flat && m.normal) addTex('normal', m.normal, m.normalMap ?? null)
      if (m.mask) addTex('mask', m.mask)
      if (m.material) addTex('material', m.material)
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

/**
 * Validates an HSK1 pack file for `sf/build.ts --husk` / `--husk-dir` (both `--fast` and release builds, #961):
 * accepts `<id>.bin` (desktop) and `<id>.phone.bin` (phone), verifies HSK1 container structure, enforces phone
 * L0 omission and the 30 MB phone GPU budget (`HUSK_PHONE_MAX_BYTES`), and enforces the 25 MiB static asset limit
 * on release builds.
 */
export function inspectHuskPackFile(fileName: string, buf: Bytes | ArrayBuffer, { release = false }: { release?: boolean } = {}): InspectedHuskPack {
  const m = HUSK_FILE_RE.exec(fileName)
  if (!m) throw new Error(`${fileName} is not named <id>.bin or <id>.phone.bin`)
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes.byteLength < 8 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== HUSK_MAGIC) {
    throw new Error(`${fileName} is not an HSK1 pack`)
  }
  const { header } = readContainer<HuskPackHeader>(bytes, HUSK_MAGIC)
  const id = m[1]
  const variant = m[2] ? 'phone' : 'desktop'
  const gpu = huskGpuBytes(bytes)
  const intelGpuBytes = huskGpuBytes(bytes, { separatePaintCorners: true }).total
  if (variant === 'phone') {
    if (!Array.isArray(header.levels) || header.levels.length === 0 || header.levels.some((l) => l.level === 0)) {
      throw new Error(`${fileName}: phone pack must declare levels and omit L0 (HSK1 packing was retired, #2239)`)
    }
    if (intelGpuBytes > HUSK_PHONE_MAX_BYTES) {
      throw new Error(`${fileName}: phone pack GPU footprint with separate paint corners ${(intelGpuBytes / 1e6).toFixed(2)} MB exceeds ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB budget`)
    }
  }
  if (release && bytes.byteLength > HUSK_RELEASE_MAX_FILE_BYTES) {
    throw new Error(`${fileName}: ${(bytes.byteLength / 1048576).toFixed(1)} MiB exceeds 25 MiB static asset limit`)
  }
  return { id, variant, fileName: m[0], bytes: bytes.byteLength, gpuBytes: gpu.total, intelGpuBytes, header }
}

export function decodeHuskPack(buf: Bytes | ArrayBuffer): HuskPack {
  const { header, section } = readContainer<HuskPackHeader>(buf, HUSK_MAGIC)
  const copy = <T>(name: string, Ctor: new (bytes: ArrayBuffer) => T): T => { const s = section(name); return new Ctor(s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength)) }
  const textures = (m: HuskPartMeta) => ({ colourBytes: m.colour ? section(m.colour) : null, normalBytes: m.normal ? section(m.normal) : null, maskBytes: m.mask ? section(m.mask) : null, materialBytes: m.material ? section(m.material) : null })
  const topLevel = header.levels?.[0]?.level ?? 0
  const stemOf = (name: string, level: number) => (level === 0 ? name : `${name}.L${level}`)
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
        animRanges: m.animRanges,
        vertex: copy(`${stem}.vertex`, Float32Array),
        index: copy(`${stem}.index`, Uint32Array),
        frameData: m.frame ? copy(`${stem}.frame`, Float32Array) : null,
      }
    }),
  }))
  return { header, parts, levels }
}

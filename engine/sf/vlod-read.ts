// Zero-dependency readers and validators for sculpted 5-tier vehicle packages (#2161, #2162):
//   - `<id>_base.vlod` (VLOD1 binary container: L1-L4 + shared rig, materials, and PNG textures)
//   - `<id>_hi.glb`    (glTF 2.0 binary: L0 hero exterior, wheels, and cabin, streamed on demand)
//   - `<id>_understructure.glb` (optional glTF 2.0 binary: mechanical under-structure revealed on crash, #2165)
// Mirrors `sf/husk-read.ts` so build, release, podium, and Valet tools validate sculpted cars without GPU or bundler deps.
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'

export const VLOD_MAGIC = 'VLOD'
export const VLOD_VERSION = 1
export const VLOD_VERTEX_STRIDE = 44
export const GLB_MAGIC = 0x46546c67
export const GLB_VERSION = 2
export const GLB_CHUNK_JSON = 0x4e4f534a
export const GLB_CHUNK_BIN = 0x004e4942
/** Workers Static Assets single-file limit (25 MiB, matching deploy/assemble.ts and deploy/studio.ts). */
export const SCULPTED_RELEASE_MAX_FILE_BYTES = 25 * 1048576
export const REQUIRED_VLOD_TIERS = Object.freeze([1, 2, 3, 4])

const SCULPTED_ID_RE = /^[a-z0-9_-]{1,64}$/
const HASHED_VLOD_RE = /^[0-9a-f]{64}\.vlod$/
const HASHED_GLB_RE = /^[0-9a-f]{64}\.glb$/

export const isValidSculptedId = (id: unknown): id is string => typeof id === 'string' && SCULPTED_ID_RE.test(id)
export const isHashedVlodName = (name: unknown): name is string => typeof name === 'string' && HASHED_VLOD_RE.test(name)
export const isHashedGlbName = (name: unknown): name is string => typeof name === 'string' && HASHED_GLB_RE.test(name)

/** A tier as a VLOD1 header says it: nothing of it is checked yet. */
interface SaidTier { level?: unknown; vertices?: unknown; triangles?: unknown; batches?: unknown; geoOffset?: unknown; geoBytes?: unknown; idxOffset?: unknown; idxBytes?: unknown; shadowCount?: unknown }
/** The JSON header of a VLOD1 file as the file has it. `inspectVlodFile` has checked its format, its offsets and its tiers. */
export interface VlodHeader {
  format?: unknown
  name?: unknown
  pngBytes?: unknown
  geoDeflateOffset?: unknown
  geoDeflateBytes?: unknown
  geoRawBytes?: unknown
  /** (An entry that is no tier has no level, and is refused.) */
  tiers?: SaidTier[]
  rig?: unknown
  materialCount?: unknown
  images?: unknown
  [more: string]: unknown
}
export interface VlodTier { /** 1 to 4. */ level: number; vertices: number; triangles: number; draws: number; shadowTriangles: number }
/** What `inspectVlodFile` says of a sound base pack. */
export interface VlodInfo {
  format: 'vlod1'
  name: string | null
  bytes: number
  sha256: string
  materialCount: number
  imageCount: number
  rigBones: number
  /** L1 to L4, in order. */
  tiers: VlodTier[]
  header: VlodHeader
}
/** A GLB's JSON as the file has it, as much as is read here. */
interface SaidGltf { meshes?: unknown; nodes?: unknown }
/** A node of it. `extras` is what the sculpt tools wrote on it. */
interface SaidNode { name?: unknown; extras?: { partId?: unknown; revealZone?: unknown; deformWithCrashGrid?: unknown } | null }
/** What `inspectSculptedGlbFile` says of a sound GLB. */
export interface SculptedGlbInfo {
  format: 'glb2'
  bytes: number
  sha256: string
  meshes: number
  nodes: number
  hasRotorBones: boolean
  hasPartIds: boolean
  hasUnderstructureExtras: boolean
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * Validates a VLOD1 base container (`<id>_base.vlod`) holding L1-L4 geometry, rig, materials, and textures.
 * Fails closed on truncated buffers, bad magic/version, missing L1-L4 tiers, out-of-range slices, or >25 MiB release size.
 */
export function inspectVlodFile(fileName: string, bytes: Uint8Array, { release = false }: { release?: boolean } = {}): VlodInfo {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (release && buf.byteLength > SCULPTED_RELEASE_MAX_FILE_BYTES) {
    throw new Error(`${fileName} is ${(buf.byteLength / 1048576).toFixed(2)} MiB, over the 25 MiB release asset limit`)
  }
  if (buf.byteLength < 20) throw new Error(`${fileName}: truncated VLOD1 header (${buf.byteLength} bytes)`)
  const magic = buf.toString('ascii', 0, 4)
  if (magic !== VLOD_MAGIC) throw new Error(`${fileName}: expected magic ${VLOD_MAGIC}, got ${JSON.stringify(magic)}`)
  const version = buf.readUInt32LE(4)
  if (version !== VLOD_VERSION) throw new Error(`${fileName}: unsupported VLOD version ${version}`)
  const totalBytes = buf.readUInt32LE(8)
  const jsonLen = buf.readUInt32LE(12)
  const payloadLen = buf.readUInt32LE(16)
  if (totalBytes !== buf.byteLength || jsonLen === 0 || 20 + jsonLen + payloadLen !== totalBytes) {
    throw new Error(`${fileName}: inconsistent VLOD1 frame sizes (total=${totalBytes}, actual=${buf.byteLength}, json=${jsonLen}, payload=${payloadLen})`)
  }
  let header: VlodHeader | null
  try {
    header = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
  } catch (err) {
    throw new Error(`${fileName}: invalid VLOD1 JSON header: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!header || typeof header !== 'object' || header.format !== 'VLOD1') {
    throw new Error(`${fileName}: header.format must be "VLOD1"`)
  }
  const pngBytes = Number(header.pngBytes ?? 0)
  const geoDeflateOffset = Number(header.geoDeflateOffset ?? 0)
  const geoDeflateBytes = Number(header.geoDeflateBytes ?? 0)
  const geoRawBytes = Number(header.geoRawBytes ?? 0)
  if (
    !Number.isInteger(pngBytes) || pngBytes < 0 ||
    !Number.isInteger(geoDeflateOffset) || geoDeflateOffset < pngBytes ||
    !Number.isInteger(geoDeflateBytes) || geoDeflateBytes <= 0 ||
    geoDeflateOffset + geoDeflateBytes > payloadLen ||
    !Number.isInteger(geoRawBytes) || geoRawBytes <= 0
  ) {
    throw new Error(`${fileName}: VLOD1 payload offsets exceed container payload (${payloadLen} bytes)`)
  }
  const payloadStart = 20 + jsonLen
  let inflated: Uint8Array
  try {
    inflated = inflateSync(buf.subarray(payloadStart + geoDeflateOffset, payloadStart + geoDeflateOffset + geoDeflateBytes))
  } catch (err) {
    throw new Error(`${fileName}: failed to inflate VLOD1 geometry payload: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (inflated.byteLength !== geoRawBytes) {
    throw new Error(`${fileName}: inflated VLOD1 geometry size (${inflated.byteLength}) differs from header.geoRawBytes (${geoRawBytes})`)
  }
  if (!Array.isArray(header.tiers) || header.tiers.length < REQUIRED_VLOD_TIERS.length) {
    throw new Error(`${fileName}: VLOD1 must carry tiers L1-L4`)
  }
  const seenLevels = new Set<number>()
  const tiers: VlodTier[] = []
  for (const tier of header.tiers) {
    const level = Number(tier?.level)
    if (!Number.isInteger(level) || level < 1 || level > 4 || seenLevels.has(level)) {
      throw new Error(`${fileName}: invalid or duplicate VLOD1 tier level ${tier?.level}`)
    }
    seenLevels.add(level)
    const vertices = Number(tier.vertices)
    const triangles = Number(tier.triangles)
    const geoOffset = Number(tier.geoOffset)
    const geoBytes = Number(tier.geoBytes)
    const idxOffset = Number(tier.idxOffset)
    const idxBytes = Number(tier.idxBytes)
    if (
      !Number.isInteger(vertices) || vertices <= 0 ||
      !Number.isInteger(triangles) || triangles <= 0 ||
      !Array.isArray(tier.batches) || tier.batches.length === 0 ||
      !Number.isInteger(geoOffset) || geoOffset < 0 ||
      !Number.isInteger(geoBytes) || geoBytes < vertices * VLOD_VERTEX_STRIDE ||
      geoOffset + geoBytes > geoRawBytes ||
      !Number.isInteger(idxOffset) || idxOffset < 0 ||
      !Number.isInteger(idxBytes) || idxBytes < triangles * 12 ||
      idxOffset + idxBytes > geoRawBytes
    ) {
      throw new Error(`${fileName}: malformed VLOD1 tier L${level}`)
    }
    tiers.push({
      level,
      vertices,
      triangles,
      draws: tier.batches.length,
      shadowTriangles: Number.isFinite(Number(tier.shadowCount)) ? Math.round(Number(tier.shadowCount) / 3) : 0,
    })
  }
  for (const req of REQUIRED_VLOD_TIERS) {
    if (!seenLevels.has(req)) throw new Error(`${fileName}: missing required VLOD1 tier L${req}`)
  }
  tiers.sort((a, b) => a.level - b.level)
  const rigBones = Array.isArray(header.rig) ? header.rig.length : 0
  return {
    format: 'vlod1',
    name: typeof header.name === 'string' && header.name.trim() ? header.name.trim() : null,
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
    materialCount: Number(header.materialCount ?? 0),
    imageCount: Array.isArray(header.images) ? header.images.length : 0,
    rigBones,
    tiers,
    header,
  }
}

/**
 * Validates a glTF 2.0 binary file used for sculpted L0 (`<id>_hi.glb`) or mechanical under-structure (`<id>_understructure.glb`).
 * Reads only the GLB framing and JSON chunk so large L0 assets validate quickly without decoding geometry buffers.
 */
export function inspectSculptedGlbFile(fileName: string, bytes: Uint8Array, { release = false }: { release?: boolean } = {}): SculptedGlbInfo {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (release && buf.byteLength > SCULPTED_RELEASE_MAX_FILE_BYTES) {
    throw new Error(`${fileName} is ${(buf.byteLength / 1048576).toFixed(2)} MiB, over the 25 MiB release asset limit`)
  }
  if (buf.byteLength < 20) throw new Error(`${fileName}: truncated GLB header (${buf.byteLength} bytes)`)
  if (buf.readUInt32LE(0) !== GLB_MAGIC) throw new Error(`${fileName}: bad GLB magic`)
  if (buf.readUInt32LE(4) !== GLB_VERSION) throw new Error(`${fileName}: unsupported glTF version ${buf.readUInt32LE(4)}`)
  const declaredLen = buf.readUInt32LE(8)
  if (declaredLen !== buf.byteLength) {
    throw new Error(`${fileName}: GLB length mismatch (header=${declaredLen}, actual=${buf.byteLength})`)
  }
  let off = 12, json: SaidGltf | null = null, binLen = 0
  while (off + 8 <= buf.byteLength) {
    const chunkLen = buf.readUInt32LE(off)
    const chunkType = buf.readUInt32LE(off + 4)
    if (off + 8 + chunkLen > buf.byteLength) {
      throw new Error(`${fileName}: truncated GLB chunk at offset ${off}`)
    }
    if (chunkType === GLB_CHUNK_JSON && !json) {
      try {
        json = JSON.parse(buf.toString('utf8', off + 8, off + 8 + chunkLen))
      } catch (err) {
        throw new Error(`${fileName}: invalid GLB JSON chunk: ${err instanceof Error ? err.message : String(err)}`)
      }
    } else if (chunkType === GLB_CHUNK_BIN) {
      binLen = chunkLen
    }
    off += 8 + chunkLen
  }
  if (!json || typeof json !== 'object') throw new Error(`${fileName}: GLB has no JSON chunk`)
  if (binLen <= 0) throw new Error(`${fileName}: GLB has no BIN chunk`)
  const meshes = Array.isArray(json.meshes) ? json.meshes.length : 0
  if (meshes === 0) throw new Error(`${fileName}: GLB has no meshes`)
  const nodes: (SaidNode | null)[] = Array.isArray(json.nodes) ? json.nodes : []
  const hasRotorBones = nodes.some((n) => typeof n?.name === 'string' && /_Rotor$/.test(n.name))
  const hasPartIds = nodes.some((n) => n?.extras && typeof n.extras.partId === 'number')
  const hasUnderstructureExtras = nodes.some((n) => n?.extras && (typeof n.extras.revealZone === 'string' || n.extras.deformWithCrashGrid === true))
  return {
    format: 'glb2',
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
    meshes,
    nodes: nodes.length,
    hasRotorBones,
    hasPartIds,
    hasUnderstructureExtras,
  }
}

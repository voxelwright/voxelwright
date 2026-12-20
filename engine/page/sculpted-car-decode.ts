// Vehicle-agnostic glTF 2.0 binary (.glb) PBR decoder for sculpted cars (#2162).
// Runs directly in Node (tests/tooling) or inside a dedicated browser Web Worker.
// Zero vehicle-specific names, regexes, or coordinates belong here: all per-vehicle
// rules are supplied via glTF `extras` or the caller's `SculptedCarManifest` subset.
import {
  DEFAULT_SCULPTED_CABIN_CONTROLS,
  SCULPTED_OPTICAL_ROLE_CODES,
  type SculptedCarDisplaySpec,
  type SculptedCarMaterialRules,
  type SculptedCarRigSpec,
  type SculptedOpticalRole,
  type SculptedPatternRule,
  type Vec3,
} from './sculpted-car-manifest.ts'

/** Interleaved vertex stride in bytes: pos(12) + normal(8) + tangent(8) + uv(8) + color(4) + ids(4). */
export const SCULPTED_VERTEX_STRIDE = 44
/** Packed material record width in 32-bit floats (6 x vec4f = 96 bytes). */
export const SCULPTED_MATERIAL_FLOATS = 24
/** Fixed skeletal bone count for Wave 0 sculpted rigs (0=body, 1-2=doors, 3-10=wheels, 11-15=cabin). */
export const SCULPTED_BONE_COUNT = 16

const GLB_MAGIC = 0x46546c67 // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942 // 'BIN\0'
const PNG_MAGIC = 0x89504e47
const PNG_IDAT = 0x49444154
const CORNERS = ['FL', 'FR', 'RL', 'RR'] as const
const SUPPORTED_EXTENSIONS = new Set([
  'KHR_materials_clearcoat',
  'KHR_materials_specular',
  'KHR_materials_ior',
  'KHR_materials_sheen',
  'KHR_materials_transmission',
  'KHR_materials_emissive_strength',
])

type Mat4 = readonly [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
]
type Mat3 = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
]
type TextureKind = 'srgb' | 'linear' | 'normal'
type SectionKind = 'exterior' | 'wheels' | 'interior'

interface GltfTextureInfo {
  readonly index: number
  readonly texCoord?: number
  readonly scale?: number
  readonly extensions?: Record<string, unknown>
}

interface GltfMaterialJson {
  readonly name?: string
  readonly extras?: Record<string, unknown>
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[]
    readonly baseColorTexture?: GltfTextureInfo
    readonly roughnessFactor?: number
    readonly metallicFactor?: number
    readonly metallicRoughnessTexture?: GltfTextureInfo
  }
  readonly normalTexture?: GltfTextureInfo
  readonly emissiveTexture?: GltfTextureInfo
  readonly emissiveFactor?: readonly number[]
  readonly extensions?: {
    readonly KHR_materials_clearcoat?: {
      readonly clearcoatFactor?: number
      readonly clearcoatTexture?: GltfTextureInfo
      readonly clearcoatRoughnessFactor?: number
      readonly clearcoatRoughnessTexture?: GltfTextureInfo
    }
    readonly KHR_materials_specular?: {
      readonly specularFactor?: number
      readonly specularTexture?: GltfTextureInfo
    }
    readonly KHR_materials_ior?: { readonly ior?: number }
    readonly KHR_materials_sheen?: {
      readonly sheenColorFactor?: readonly number[]
      readonly sheenColorTexture?: GltfTextureInfo
      readonly sheenRoughnessFactor?: number
    }
    readonly KHR_materials_transmission?: { readonly transmissionFactor?: number }
    readonly KHR_materials_emissive_strength?: { readonly emissiveStrength?: number }
  }
}

interface GltfPrimitiveJson {
  readonly attributes: Readonly<Record<string, number>>
  readonly indices?: number
  readonly material?: number
  readonly mode?: number
}

interface GltfMeshJson {
  readonly name?: string
  readonly primitives: readonly GltfPrimitiveJson[]
  readonly weights?: readonly number[]
}

interface GltfNodeJson {
  readonly name?: string
  readonly mesh?: number
  readonly children?: readonly number[]
  readonly translation?: readonly number[]
  readonly rotation?: readonly number[]
  readonly scale?: readonly number[]
  readonly matrix?: readonly number[]
  readonly weights?: readonly number[]
  readonly extras?: Record<string, unknown>
}

interface GltfAccessorJson {
  readonly bufferView?: number
  readonly byteOffset?: number
  readonly componentType: number
  readonly count: number
  readonly type: string
  readonly sparse?: unknown
}

interface GltfBufferViewJson {
  readonly buffer: number
  readonly byteOffset?: number
  readonly byteLength: number
  readonly byteStride?: number
}

interface GltfTextureJson {
  readonly source?: number
  readonly sampler?: number
}

interface GltfImageJson {
  readonly name?: string
  readonly mimeType?: string
  readonly bufferView?: number
  readonly uri?: string
}

interface GltfSamplerJson {
  readonly minFilter?: number
  readonly wrapS?: number
}

interface GltfDocumentJson {
  readonly extensionsRequired?: readonly string[]
  readonly scene?: number
  readonly scenes?: readonly { readonly name?: string; readonly nodes?: readonly number[] }[]
  readonly buffers?: readonly { readonly uri?: string; readonly byteLength?: number }[]
  readonly bufferViews?: readonly GltfBufferViewJson[]
  readonly accessors?: readonly GltfAccessorJson[]
  readonly meshes?: readonly GltfMeshJson[]
  readonly nodes?: readonly GltfNodeJson[]
  readonly materials?: readonly GltfMaterialJson[]
  readonly textures?: readonly GltfTextureJson[]
  readonly images?: readonly GltfImageJson[]
  readonly samplers?: readonly GltfSamplerJson[]
}

export interface SculptedCarDecodeOptions {
  /** Optional expected lowercase 64-hex SHA-256 digest. Verified when non-null. */
  readonly expectedSha256?: string | null
  /** Optional vehicle-manifest material role matching rules (extras always take precedence). */
  readonly materials?: SculptedCarMaterialRules
  /** Optional vehicle-manifest rig naming rules (extras always take precedence). */
  readonly rig?: SculptedCarRigSpec
  /** Optional vehicle-manifest dash display geometry rules. */
  readonly display?: SculptedCarDisplaySpec
  /** Default door swing angle in degrees when a door node omits `extras.openDegrees`. */
  readonly defaultDoorOpenDegrees?: number
  /** Require all 16 rig bones to be discovered in the GLB (overrides `rig.strictRig`). */
  readonly strictRig?: boolean
  /** Optional manifest wheelbase (meters); validated against decoded front/rear wheel hubs when all 4 hubs exist. */
  readonly expectedWheelbaseMeters?: number
}

export interface SculptedRigBone {
  readonly index: number
  readonly name: string
  readonly pivot: Vec3
  readonly axis: Vec3
  readonly openRadians: number
  readonly present: boolean
}

export interface SculptedDecodedImage {
  readonly name: string
  readonly width: number
  readonly height: number
  readonly srgb: boolean
  readonly nearest: boolean
  readonly kind: TextureKind
  readonly clamp: boolean
  readonly levels: Uint8Array[]
}

export interface SculptedDecodedMaterial {
  readonly name: string
  readonly tex: readonly number[]
  readonly glass: boolean
  readonly nearestMeta: boolean
  readonly paint: boolean
  readonly cabin: boolean
  readonly opticalRole: number
}

export interface SculptedDecodedBatch {
  readonly glass: boolean
  readonly cabin: boolean
  readonly tex: readonly number[]
  readonly first: number
  readonly count: number
}

export interface SculptedDecodedPart {
  readonly name: string
  readonly material: number
  readonly bone: number
  readonly role: number
  readonly triangles: number
}

export interface SculptedDecodedInfo {
  readonly sha256: string
  readonly sceneName: string
  readonly bytes: number
  readonly vertices: number
  readonly triangles: number
  readonly counts: Readonly<{ exterior: number; interior: number; wheels: number; glass: number }>
  readonly shadowTriangles: number
  readonly batches: number
  readonly primitives: number
  readonly nodes: number
  readonly materials: number
  readonly textures: number
  readonly rigPresentMask: number
  readonly missingBones: readonly string[]
  readonly wheelbaseMeters: number | null
  readonly geometryMs: number
  readonly decodeMs: number
}

export interface SculptedCarDecoded {
  readonly info: SculptedDecodedInfo
  readonly geo: ArrayBuffer
  readonly indices: Uint32Array
  readonly mats: Float32Array
  readonly materials: readonly SculptedDecodedMaterial[]
  readonly rig: readonly SculptedRigBone[]
  readonly parts: readonly SculptedDecodedPart[]
  readonly batches: readonly SculptedDecodedBatch[]
  readonly images: readonly SculptedDecodedImage[]
  readonly shadowCount: number
}

function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`SculptedCar GLB: ${reason}`)
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c
  const x = Math.abs(p - a)
  const y = Math.abs(p - b)
  const z = Math.abs(p - c)
  return x <= y && x <= z ? a : y <= z ? b : c
}

const SRGB_TO_LIN = Float32Array.from({ length: 256 }, (_, i) =>
  i <= 10 ? i / 3294.6 : Math.pow((i / 255 + 0.055) / 1.055, 2.4),
)

const LIN_TO_SRGB = Uint8Array.from({ length: 4097 }, (_, i) =>
  Math.round(255 * (i <= 12 ? (i / 4096) * 12.92 : 1.055 * Math.pow(i / 4096, 1 / 2.4) - 0.055)),
)

const packSnorm16 = (v: number): number => Math.max(-32767, Math.min(32767, Math.round(v * 32767)))

/**
 * Decodes an embedded 8-bit non-interlaced RGB/RGBA PNG without browser premultiplication or
 * color-management distortion (alpha often carries linear specular strength).
 */
export async function decodePngRgba(
  src: Uint8Array,
  srgb: boolean,
  normal: boolean,
  nearest: boolean,
): Promise<{ width: number; height: number; srgb: boolean; nearest: boolean; levels: Uint8Array[] }> {
  need(src.byteLength >= 33, 'truncated PNG header')
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  const bitDepth = src[24]
  const colorType = src[25]
  const interlace = src[28]
  need(
    view.getUint32(0) === PNG_MAGIC &&
      width > 0 &&
      height > 0 &&
      width <= 4096 &&
      height <= 4096 &&
      bitDepth === 8 &&
      (colorType === 2 || colorType === 6) &&
      interlace === 0,
    'need non-interlaced 8-bit RGB/RGBA PNG (<= 4096px)',
  )
  const channels = colorType === 6 ? 4 : 3
  const chunks: Uint8Array[] = []
  for (let at = 8; at < src.byteLength;) {
    need(at + 12 <= src.byteLength, 'truncated PNG chunk header')
    const len = view.getUint32(at)
    need(at + 12 + len <= src.byteLength, 'PNG chunk overflows buffer')
    if (view.getUint32(at + 4) === PNG_IDAT) {
      chunks.push(src.subarray(at + 8, at + 8 + len))
    }
    at += 12 + len
  }
  need(chunks.length > 0, 'PNG contains no IDAT chunks')
  const stream = new Blob(chunks as BlobPart[]).stream().pipeThrough(new DecompressionStream('deflate'))
  const raw = new Uint8Array(await new Response(stream).arrayBuffer())
  const pitch = width * channels + 1
  need(raw.length === pitch * height, 'bad PNG decompressed byte count')
  const top = new Uint8Array(width * height * 4)
  let dst = 0
  for (let y = 0; y < height; y++) {
    const f = raw[y * pitch]
    need(f <= 4, `bad PNG scanline filter ${f}`)
    for (let i = 1; i < pitch; i++) {
      const k = y * pitch + i
      const a = i > channels ? raw[k - channels] : 0
      const b = y > 0 ? raw[k - pitch] : 0
      const c = y > 0 && i > channels ? raw[k - pitch - channels] : 0
      const filt = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c)
      const val = (raw[k] = (raw[k] + filt) & 0xff)
      top[dst++] = val
      if (channels === 3 && (dst & 3) === 3) top[dst++] = 255
    }
  }
  const levels: Uint8Array[] = [top]
  for (let w = width, h = height; !nearest && (w > 1 || h > 1); w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    const nw = Math.max(1, w >> 1)
    const nh = Math.max(1, h >> 1)
    const prev = levels[levels.length - 1]
    const next = new Uint8Array(nw * nh * 4)
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const k = 4 * (y * nw + x)
        const i = 4 * (2 * y * w + 2 * x)
        const j = i + (w > 1 ? 4 : 0)
        const a = i + (h > 1 ? w * 4 : 0)
        const b = a + j - i
        for (let c = 0; c < 4; c++) {
          const s = prev[i + c]
          const t = prev[j + c]
          const u = prev[a + c]
          const v = prev[b + c]
          next[k + c] =
            srgb && c !== 3
              ? LIN_TO_SRGB[Math.round((SRGB_TO_LIN[s] + SRGB_TO_LIN[t] + SRGB_TO_LIN[u] + SRGB_TO_LIN[v]) * 1024)]
              : (s + t + u + v + 2) >> 2
        }
        if (normal) {
          const nx = next[k] - 127.5
          const ny = next[k + 1] - 127.5
          const nz = next[k + 2] - 127.5
          const r = 127.5 / Math.max(1, Math.hypot(nx, ny, nz))
          next[k] = Math.round(127.5 + nx * r)
          next[k + 1] = Math.round(127.5 + ny * r)
          next[k + 2] = Math.round(127.5 + nz * r)
        }
      }
    }
    levels.push(next)
  }
  return { width, height, srgb, nearest, levels }
}

function compilePatterns(rules: readonly SculptedPatternRule[] | undefined): RegExp[] {
  if (!rules) return []
  return rules.map((r) => new RegExp(r.pattern, r.flags ?? ''))
}

function parseOpticalRoleExtra(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 5) return raw
  if (typeof raw === 'string' && raw in SCULPTED_OPTICAL_ROLE_CODES) {
    return SCULPTED_OPTICAL_ROLE_CODES[raw as SculptedOpticalRole]
  }
  return null
}

const MAT4_IDENTITY: Mat4 = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]

function trsToMat4(
  t: readonly number[] | undefined,
  r: readonly number[] | undefined,
  s: readonly number[] | undefined,
): Mat4 {
  const tx = t?.[0] ?? 0, ty = t?.[1] ?? 0, tz = t?.[2] ?? 0
  const sx = s?.[0] ?? 1, sy = s?.[1] ?? 1, sz = s?.[2] ?? 1
  const qx = r?.[0] ?? 0, qy = r?.[1] ?? 0, qz = r?.[2] ?? 0, qw = r?.[3] ?? 1
  const qLen = Math.hypot(qx, qy, qz, qw) || 1
  const x = qx / qLen, y = qy / qLen, z = qz / qLen, w = qw / qLen
  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  return [
    (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0,
    (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0,
    (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16)
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3]
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out as unknown as Mat4
}

/** Upper-3x3 determinant and exact inverse-transpose normal matrix (cofactor matrix divided by det). */
function normalMat3FromMat4(m: Mat4): { readonly det: number; readonly normalMat: Mat3 } {
  const m00 = m[0], m10 = m[1], m20 = m[2]
  const m01 = m[4], m11 = m[5], m21 = m[6]
  const m02 = m[8], m12 = m[9], m22 = m[10]
  const c00 = m11 * m22 - m12 * m21
  const c10 = m02 * m21 - m01 * m22
  const c20 = m01 * m12 - m02 * m11
  const c01 = m12 * m20 - m10 * m22
  const c11 = m00 * m22 - m02 * m20
  const c21 = m02 * m10 - m00 * m12
  const c02 = m10 * m21 - m11 * m20
  const c12 = m01 * m20 - m00 * m21
  const c22 = m00 * m11 - m01 * m10
  const det = m00 * c00 + m01 * c01 + m02 * c02
  const invDet = Math.abs(det) > 1e-12 ? 1 / det : 0
  // Column-major inverse-transpose = cofactor matrix columns * (1 / det).
  return {
    det,
    normalMat: [
      c00 * invDet, c10 * invDet, c20 * invDet,
      c01 * invDet, c11 * invDet, c21 * invDet,
      c02 * invDet, c12 * invDet, c22 * invDet,
    ],
  }
}

function isVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
}

function componentByteSize(componentType: number): number {
  switch (componentType) {
    case 5121: return 1 // UNSIGNED_BYTE
    case 5123: return 2 // UNSIGNED_SHORT
    case 5125: return 4 // UNSIGNED_INT
    case 5126: return 4 // FLOAT
    default: return 0
  }
}

function componentsForType(type: string): number {
  switch (type) {
    case 'SCALAR': return 1
    case 'VEC2': return 2
    case 'VEC3': return 3
    case 'VEC4': return 4
    default: return 0
  }
}

function readAccessorValues(
  doc: GltfDocumentJson,
  buffer: ArrayBuffer,
  binOffset: number,
  binLength: number,
  accessorIndex: number,
  expectedComponents: number,
): Float32Array | Uint32Array | Uint16Array | Uint8Array {
  const acc = doc.accessors?.[accessorIndex]
  need(acc && acc.bufferView !== undefined && acc.count > 0 && !acc.sparse, `invalid accessor ${accessorIndex}`)
  const compCount = componentsForType(acc.type)
  need(compCount === expectedComponents, `accessor ${accessorIndex} expected ${expectedComponents} components, got ${acc.type}`)
  const elemBytes = componentByteSize(acc.componentType)
  need(elemBytes > 0, `unsupported accessor componentType ${acc.componentType}`)
  const bv = doc.bufferViews?.[acc.bufferView]
  need(bv && bv.buffer === 0, `invalid bufferView ${acc.bufferView}`)
  const bvOff = bv.byteOffset ?? 0
  const accOff = acc.byteOffset ?? 0
  const packedStride = compCount * elemBytes
  const stride = bv.byteStride ?? packedStride
  need(stride >= packedStride, `invalid bufferView byteStride ${stride}`)
  const lastByte = accOff + (acc.count - 1) * stride + packedStride
  need(bvOff >= 0 && accOff >= 0 && bvOff + lastByte <= binLength && lastByte <= bv.byteLength, `accessor ${accessorIndex} out of bounds`)
  const absOffset = binOffset + bvOff + accOff
  if (stride === packedStride && absOffset % elemBytes === 0) {
    const total = acc.count * compCount
    if (acc.componentType === 5126) return new Float32Array(buffer, absOffset, total)
    if (acc.componentType === 5125) return new Uint32Array(buffer, absOffset, total)
    if (acc.componentType === 5123) return new Uint16Array(buffer, absOffset, total)
    return new Uint8Array(buffer, absOffset, total)
  }
  const view = new DataView(buffer, binOffset + bvOff + accOff, lastByte - accOff)
  const total = acc.count * compCount
  if (acc.componentType === 5126) {
    const out = new Float32Array(total)
    for (let i = 0; i < acc.count; i++) {
      const base = i * stride
      for (let c = 0; c < compCount; c++) out[i * compCount + c] = view.getFloat32(base + c * 4, true)
    }
    return out
  }
  if (acc.componentType === 5125) {
    const out = new Uint32Array(total)
    for (let i = 0; i < acc.count; i++) {
      const base = i * stride
      for (let c = 0; c < compCount; c++) out[i * compCount + c] = view.getUint32(base + c * 4, true)
    }
    return out
  }
  if (acc.componentType === 5123) {
    const out = new Uint16Array(total)
    for (let i = 0; i < acc.count; i++) {
      const base = i * stride
      for (let c = 0; c < compCount; c++) out[i * compCount + c] = view.getUint16(base + c * 2, true)
    }
    return out
  }
  const out = new Uint8Array(total)
  for (let i = 0; i < acc.count; i++) {
    const base = i * stride
    for (let c = 0; c < compCount; c++) out[i * compCount + c] = view.getUint8(base + c)
  }
  return out
}

function readColorChannelByte(
  arr: Float32Array | Uint32Array | Uint16Array | Uint8Array,
  idx: number,
): number {
  const v = arr[idx]
  if (arr instanceof Uint8Array) return v
  if (arr instanceof Uint16Array) return Math.round((v / 65535) * 255)
  if (arr instanceof Float32Array) return Math.max(0, Math.min(255, Math.round(v * 255)))
  return Math.max(0, Math.min(255, v))
}

/**
 * Decodes a self-contained glTF 2.0 binary (`.glb`) sculpted car into GPU-ready interleaved geometry,
 * packed PBR material records, 16-bone rig metadata, draw batches, and mipmapped RGBA8 textures.
 */
export async function decodeSculptedGlb(
  buffer: ArrayBuffer,
  options: SculptedCarDecodeOptions = {},
): Promise<SculptedCarDecoded> {
  const start = performance.now()
  need(buffer.byteLength >= 28, 'truncated GLB header')
  const view = new DataView(buffer)
  const magic = view.getUint32(0, true)
  const version = view.getUint32(4, true)
  const totalLength = view.getUint32(8, true)
  need(magic === GLB_MAGIC && version === 2 && totalLength === buffer.byteLength, 'invalid glTF 2.0 binary header')

  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('')
  if (options.expectedSha256) {
    need(sha256 === options.expectedSha256, `checksum mismatch: got ${sha256}, expected ${options.expectedSha256}`)
  }

  const jsonLen = view.getUint32(12, true)
  const jsonType = view.getUint32(16, true)
  need(jsonType === GLB_CHUNK_JSON && 20 + jsonLen <= buffer.byteLength, 'invalid GLB JSON chunk')
  const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen))) as GltfDocumentJson
  const binChunkStart = 20 + jsonLen
  need(binChunkStart + 8 <= buffer.byteLength, 'missing GLB BIN chunk header')
  const binLen = view.getUint32(binChunkStart, true)
  const binType = view.getUint32(binChunkStart + 4, true)
  const binOffset = binChunkStart + 8
  need(binType === GLB_CHUNK_BIN && binOffset + binLen <= buffer.byteLength, 'invalid GLB BIN chunk')

  const sceneIndex = doc.scene ?? 0
  const scene = doc.scenes?.[sceneIndex]
  if (Array.isArray(doc.extensionsRequired)) {
    for (const ext of doc.extensionsRequired) {
      need(SUPPORTED_EXTENSIONS.has(ext), `unsupported required glTF extension "${ext}"`)
    }
  }
  need(scene && Array.isArray(scene.nodes), 'missing default glTF scene')
  need(
    Array.isArray(doc.buffers) && doc.buffers.length === 1 && !doc.buffers[0]?.uri,
    'GLB must contain a single embedded binary buffer',
  )
  need(Array.isArray(doc.materials) && doc.materials.length > 0, 'GLB must define at least one material')
  need(Array.isArray(doc.nodes) && doc.nodes.length > 0, 'GLB must define at least one node')
  need(Array.isArray(doc.meshes) && doc.meshes.length > 0, 'GLB must define at least one mesh')

  const texturesJson = doc.textures ?? []
  const imagesJson = doc.images ?? []
  const samplersJson = doc.samplers ?? []

  // Compact texture table: only decode textures referenced by materials.
  const texKindByOrig = new Map<number, TextureKind>()
  const compactIndexByOrig = new Map<number, number>()
  const referencedOrigTextures: number[] = []
  const registerTexture = (info: GltfTextureInfo | undefined, kind: TextureKind): number => {
    if (!info) return -1
    const origIdx = info.index
    const tex = texturesJson[origIdx]
    need(
      tex && Number.isInteger(tex.source) && !info.texCoord && !info.extensions,
      `unsupported texture mapping at index ${origIdx}`,
    )
    const prevKind = texKindByOrig.get(origIdx)
    need(!prevKind || prevKind === kind, `texture ${origIdx} reused with incompatible interpretation (${prevKind} vs ${kind})`)
    if (!prevKind) {
      texKindByOrig.set(origIdx, kind)
      compactIndexByOrig.set(origIdx, referencedOrigTextures.length)
      referencedOrigTextures.push(origIdx)
    }
    return compactIndexByOrig.get(origIdx)!
  }

  const paintRegexes = compilePatterns(options.materials?.paintPatterns)
  const cabinRegexes = compilePatterns(options.materials?.cabinPatterns)
  const opticalRules = (options.materials?.opticalRoles ?? []).map((r) => ({
    re: new RegExp(r.pattern, r.flags ?? ''),
    code: SCULPTED_OPTICAL_ROLE_CODES[r.role],
  }))

  const mats = new Float32Array(SCULPTED_MATERIAL_FLOATS * doc.materials.length)
  const materials: SculptedDecodedMaterial[] = doc.materials.map((m, index) => {
    const name = m.name ?? `material_${index}`
    const extras = m.extras ?? {}
    const p = m.pbrMetallicRoughness ?? {}
    const ex = m.extensions ?? {}
    const cc = ex.KHR_materials_clearcoat ?? {}
    const sp = ex.KHR_materials_specular ?? {}
    const sh = ex.KHR_materials_sheen ?? {}
    const tr = ex.KHR_materials_transmission?.transmissionFactor ?? 0
    const ior = ex.KHR_materials_ior?.ior ?? 1.5
    const strength = ex.KHR_materials_emissive_strength?.emissiveStrength ?? 1

    const tex = [
      registerTexture(p.baseColorTexture, 'srgb'),
      registerTexture(p.metallicRoughnessTexture, 'linear'),
      registerTexture(m.normalTexture, 'normal'),
      registerTexture(m.emissiveTexture, 'srgb'),
      registerTexture(cc.clearcoatRoughnessTexture, 'linear'),
      registerTexture(sh.sheenColorTexture, 'srgb'),
    ] as const

    const origBase = p.baseColorTexture?.index
    const origMr = p.metallicRoughnessTexture?.index
    need(
      !cc.clearcoatTexture || cc.clearcoatTexture.index === origMr,
      `material "${name}": clearcoatTexture must pack into metallicRoughnessTexture`,
    )
    const specIdx = sp.specularTexture?.index
    need(
      specIdx === undefined || specIdx === origBase || specIdx === origMr,
      `material "${name}": specularTexture must pack into baseColorTexture or metallicRoughnessTexture`,
    )

    let opticalRole = parseOpticalRoleExtra(extras.opticalRole) ?? 0
    if (opticalRole === 0) {
      for (let i = 0; i < opticalRules.length; i++) {
        if (opticalRules[i].re.test(name)) {
          opticalRole = opticalRules[i].code
          break
        }
      }
    }

    const paint = typeof extras.paint === 'boolean'
      ? extras.paint
      : paintRegexes.some((re) => re.test(name))
    const cabin = typeof extras.cabin === 'boolean'
      ? extras.cabin
      : cabinRegexes.some((re) => re.test(name))

    const mrTexJson = origMr !== undefined ? texturesJson[origMr] : undefined
    const mrSampler = mrTexJson?.sampler !== undefined ? samplersJson[mrTexJson.sampler] : undefined
    const nearestMeta = mrSampler?.minFilter === 9728

    const baseCol = p.baseColorFactor ?? [1, 1, 1, 1]
    const emissive = m.emissiveFactor ?? [0, 0, 0]
    const sheenCol = sh.sheenColorFactor ?? [0, 0, 0]
    const f0 = Math.pow((ior - 1) / (ior + 1), 2) * (sp.specularFactor ?? 1)
    const specSource = specIdx === undefined ? 0 : specIdx === origBase ? 1 : 2

    mats.set(
      [
        baseCol[0] ?? 1, baseCol[1] ?? 1, baseCol[2] ?? 1, baseCol[3] ?? 1,
        p.roughnessFactor ?? 1, p.metallicFactor ?? 1, cc.clearcoatFactor ?? 0, cc.clearcoatRoughnessFactor ?? 0,
        (emissive[0] ?? 0) * strength, (emissive[1] ?? 0) * strength, (emissive[2] ?? 0) * strength,
        m.normalTexture ? (m.normalTexture.scale ?? 1) : 0,
        f0, tr, specSource, cc.clearcoatTexture ? 1 : 0,
        sheenCol[0] ?? 0, sheenCol[1] ?? 0, sheenCol[2] ?? 0, sh.sheenRoughnessFactor ?? 0,
        paint ? 1 : 0, cabin ? 1 : 0, nearestMeta ? 1 : 0, opticalRole,
      ],
      index * SCULPTED_MATERIAL_FLOATS,
    )
    return { name, tex, glass: tr > 0, nearestMeta, paint, cabin, opticalRole }
  })

  const decodeImagesPromise: Promise<SculptedDecodedImage[]> = Promise.all(
    referencedOrigTextures.map(async (origTexIdx) => {
      const t = texturesJson[origTexIdx]
      const im = imagesJson[t.source!]
      const sampler = t.sampler !== undefined ? samplersJson[t.sampler] ?? {} : {}
      const kind = texKindByOrig.get(origTexIdx)!
      need(
        im && im.mimeType === 'image/png' && !im.uri && im.bufferView !== undefined,
        `texture ${origTexIdx} must reference an embedded PNG image`,
      )
      const bv = doc.bufferViews?.[im.bufferView]
      need(bv && bv.buffer === 0, `image for texture ${origTexIdx} has invalid bufferView`)
      const bvOff = bv.byteOffset ?? 0
      need(bvOff >= 0 && bvOff + bv.byteLength <= binLen, `image for texture ${origTexIdx} out of BIN bounds`)
      const src = new Uint8Array(buffer, binOffset + bvOff, bv.byteLength)
      const decoded = await decodePngRgba(src, kind === 'srgb', kind === 'normal', sampler.minFilter === 9728)
      return {
        ...decoded,
        name: im.name ?? `image_${t.source}`,
        kind,
        clamp: sampler.wrapS === 33071,
      }
    }),
  )

  // Initialize fixed 16-bone rig table with safe defaults so partial/synthetic GLBs stay ABI-valid.
  const doorFlName = options.rig?.doorNodes?.fl ?? 'Door_FL'
  const doorFrName = options.rig?.doorNodes?.fr ?? 'Door_FR'
  const cabinDoorFlName = options.rig?.doorNodes?.cabinFl ?? 'Cabin.Door.L'
  const cabinDoorFrName = options.rig?.doorNodes?.cabinFr ?? 'Cabin.Door.R'
  const wheelPrefix = options.rig?.wheelPrefix ?? 'Wheel_'
  const rollSuffix = options.rig?.rollSuffix ?? '_Roll'
  const cabinControls = options.rig?.cabinControls ?? DEFAULT_SCULPTED_CABIN_CONTROLS
  const defaultDoorRad = Math.abs(options.defaultDoorOpenDegrees ?? 62) * Math.PI / 180

  const rig: SculptedRigBone[] = [
    { index: 0, name: 'Body', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: true },
    { index: 1, name: doorFlName, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: defaultDoorRad, present: false },
    { index: 2, name: doorFrName, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: defaultDoorRad, present: false },
    { index: 3, name: `${wheelPrefix}FL`, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 4, name: `${wheelPrefix}FL${rollSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 5, name: `${wheelPrefix}FR`, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 6, name: `${wheelPrefix}FR${rollSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 7, name: `${wheelPrefix}RL`, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 8, name: `${wheelPrefix}RL${rollSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 9, name: `${wheelPrefix}RR`, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 10, name: `${wheelPrefix}RR${rollSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 11, name: cabinControls[0], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 12, name: cabinControls[1], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 13, name: cabinControls[2], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 14, name: cabinControls[3], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 15, name: cabinControls[4], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
  ]

  interface BatchItem {
    readonly prim: GltfPrimitiveJson
    readonly worldMat: Mat4
    readonly normalMat: Mat3
    readonly bone: number
    readonly role: number
    readonly name: string
  }
  interface BatchGroup {
    readonly bucket: 0 | 1 | 2
    readonly glass: boolean
    readonly cabin: boolean
    readonly tex: readonly number[]
    readonly items: BatchItem[]
  }

  const groups = new Map<string, BatchGroup>()
  const nodeNames: string[] = []
  const parts: SculptedDecodedPart[] = []
  let nverts = 0
  let nidx = 0
  const counts = { exterior: 0, interior: 0, wheels: 0, glass: 0 }
  const seenNodes = new Set<number>()

  const wheelNameToCorner = (name: string, extras?: Record<string, unknown>): number => {
    const extCorner = typeof extras?.corner === 'string' ? extras.corner : ''
    if (extCorner) {
      const idx = CORNERS.indexOf(extCorner as (typeof CORNERS)[number])
      if (idx >= 0) return idx
    }
    if (name.startsWith(wheelPrefix)) {
      const suffix = name.slice(wheelPrefix.length)
      const idx = CORNERS.indexOf(suffix as (typeof CORNERS)[number])
      if (idx >= 0) return idx
    }
    return -1
  }

  const isRollNode = (name: string, extras?: Record<string, unknown>, currentBone = 0): boolean => {
    if (currentBone !== 3 && currentBone !== 5 && currentBone !== 7 && currentBone !== 9) return false
    if (extras?.spins === true) return true
    if (name.endsWith(rollSuffix)) {
      const stem = name.slice(0, -rollSuffix.length)
      const corner = stem.startsWith(wheelPrefix) ? stem.slice(wheelPrefix.length) : stem
      return (CORNERS as readonly string[]).includes(corner)
    }
    return false
  }

  const resolveVertexRole = (name: string, extras?: Record<string, unknown>): number => {
    const lightRole = typeof extras?.lightRole === 'string' ? extras.lightRole : ''
    const role = typeof extras?.role === 'string' ? extras.role : ''
    const dispRole = typeof extras?.displayRole === 'string' ? extras.displayRole : ''
    if (lightRole === 'head' || role === 'light_head' || name.startsWith('Light_head_')) return 1
    if (lightRole === 'tail' || role === 'light_tail' || name.startsWith('Light_tail_')) return 2
    if (lightRole === 'marker' || role === 'light_marker' || name.startsWith('Light_marker_')) return 3
    if (role === 'rotor') return 4
    if (role === 'fixed' || role === 'print') return 5
    if (dispRole === 'zero') return 6
    if (dispRole === 'gear_frame') return 7
    if (dispRole === 'gear_p') return 8
    if (dispRole === 'gear_r') return 9
    if (dispRole === 'gear_n') return 10
    if (dispRole === 'gear_d') return 11
    return 0
  }

  function walk(
    id: number,
    parentSection: SectionKind,
    parentMat: Mat4,
    parentBone: number,
  ): void {
    need(!seenNodes.has(id), `cycle or duplicate node reference at node ${id}`)
    seenNodes.add(id)
    const n = doc.nodes![id]
    need(n, `missing node ${id}`)
    const name = n.name ?? `node_${id}`
    const extras = n.extras

    let section: SectionKind = parentSection
    if (name === 'Exterior' || extras?.section === 'exterior') section = 'exterior'
    else if (name === 'Wheels' || extras?.section === 'wheels') section = 'wheels'
    else if (name === 'Interior' || extras?.section === 'interior') section = 'interior'

    let localMat: Mat4
    if (n.matrix) {
      need(
        n.matrix.length === 16 && n.matrix.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
          Math.abs(n.matrix[3]) < 1e-6 && Math.abs(n.matrix[7]) < 1e-6 && Math.abs(n.matrix[11]) < 1e-6 && Math.abs(n.matrix[15] - 1) < 1e-6,
        `node "${name}": invalid affine 4x4 matrix`,
      )
      localMat = n.matrix as unknown as Mat4
    } else {
      localMat = trsToMat4(n.translation, n.rotation, n.scale)
    }
    const worldMat = mulMat4(parentMat, localMat)
    const { det, normalMat } = normalMat3FromMat4(worldMat)
    need(det > 1e-12, `node "${name}": zero or negative-determinant transform is unsupported`)
    const pos: Vec3 = [worldMat[12], worldMat[13], worldMat[14]]

    let bone = parentBone
    const animExtra = typeof extras?.anim === 'string' ? extras.anim : ''
    if (animExtra === 'DOOR_FL' || name === doorFlName) {
      bone = 1
      const openDeg = typeof extras?.openDegrees === 'number' && Number.isFinite(extras.openDegrees)
        ? Math.abs(extras.openDegrees)
        : Math.abs(options.defaultDoorOpenDegrees ?? 62)
      rig[1] = { index: 1, name, pivot: pos, axis: [0, 1, 0], openRadians: (openDeg * Math.PI) / 180, present: true }
    } else if (animExtra === 'DOOR_FR' || name === doorFrName) {
      bone = 2
      const openDeg = typeof extras?.openDegrees === 'number' && Number.isFinite(extras.openDegrees)
        ? Math.abs(extras.openDegrees)
        : Math.abs(options.defaultDoorOpenDegrees ?? 62)
      rig[2] = { index: 2, name, pivot: pos, axis: [0, 1, 0], openRadians: (openDeg * Math.PI) / 180, present: true }
    } else if (name === cabinDoorFlName) {
      bone = 1
    } else if (name === cabinDoorFrName) {
      bone = 2
    } else {
      const cornerIdx = parentBone === 0 ? wheelNameToCorner(name, extras) : -1
      if (cornerIdx >= 0) {
        bone = 3 + 2 * cornerIdx
        rig[bone] = { index: bone, name, pivot: pos, axis: [0, 1, 0], openRadians: 0, present: true }
        rig[bone + 1] = {
          index: bone + 1,
          name: `${name}${rollSuffix}`,
          pivot: pos,
          axis: [0, 0, -1],
          openRadians: 0,
          present: false,
        }
      } else if (isRollNode(name, extras, bone)) {
        bone += 1
        rig[bone] = { ...rig[bone], present: true }
      } else {
        let ctrlIdx = cabinControls.indexOf(name)
        if (ctrlIdx < 0 && typeof extras?.cabinControl === 'number' && Number.isInteger(extras.cabinControl)) {
          if (extras.cabinControl >= 0 && extras.cabinControl < 5) ctrlIdx = extras.cabinControl
        }
        if (ctrlIdx >= 0) {
          bone = 11 + ctrlIdx
          const axis: Vec3 = isVec3(extras?.axis) ? extras.axis : [0, 0, 1]
          rig[bone] = { index: bone, name, pivot: pos, axis, openRadians: 0, present: true }
        }
      }
    }

    const role = resolveVertexRole(name, extras)

    if (n.mesh !== undefined) {
      const mesh = doc.meshes![n.mesh]
      need(mesh && Array.isArray(mesh.primitives), `invalid mesh ${n.mesh} on node "${name}"`)
      need(!n.weights?.some(Boolean) && !mesh.weights?.some(Boolean), `node "${name}": morph weights are unsupported`)
      nodeNames.push(name)
      for (const prim of mesh.primitives) {
        const matIndex = prim.material ?? 0
        const m = materials[matIndex]
        need(m, `invalid material ${matIndex} on node "${name}"`)
        need(prim.mode === undefined || prim.mode === 4, `node "${name}": only triangle primitives (mode=4) supported`)
        need(prim.attributes.POSITION !== undefined && prim.attributes.NORMAL !== undefined && prim.indices !== undefined,
          `node "${name}": primitive must provide POSITION, NORMAL, and indices`)
        const posAcc = doc.accessors?.[prim.attributes.POSITION]
        const idxAcc = doc.accessors?.[prim.indices]
        need(
          posAcc && idxAcc && posAcc.type === 'VEC3' && idxAcc.type === 'SCALAR' && idxAcc.count % 3 === 0,
          `node "${name}": invalid primitive accessors`,
        )
        const bucket: 0 | 1 | 2 = m.glass ? 2 : section === 'interior' ? 1 : 0
        const key = `${bucket}/${m.tex.join('/')}`
        let group = groups.get(key)
        if (!group) {
          group = { bucket, glass: m.glass, cabin: section === 'interior', tex: m.tex, items: [] }
          groups.set(key, group)
        }
        group.items.push({ prim, worldMat, normalMat, bone, role, name })
        nverts += posAcc.count
        nidx += idxAcc.count
        const tris = idxAcc.count / 3
        counts[section] += tris
        if (m.glass) counts.glass += tris
        parts.push({ name, material: matIndex, bone, role, triangles: tris })
      }
    }

    for (const childId of n.children ?? []) {
      walk(childId, section, worldMat, bone)
    }
  }

  for (const rootId of scene.nodes!) {
    walk(rootId, 'exterior', MAT4_IDENTITY, 0)
  }

  let rigPresentMask = 0
  const missingBones: string[] = []
  for (let i = 0; i < SCULPTED_BONE_COUNT; i++) {
    if (rig[i].present) rigPresentMask |= 1 << i
    else missingBones.push(rig[i].name)
  }
  const strictRig = options.strictRig ?? options.rig?.strictRig ?? false
  if (strictRig) {
    need(missingBones.length === 0, `missing required rig bones: ${missingBones.join(', ')}`)
  }
  let decodedWheelbase: number | null = null
  if (rig[3].present && rig[5].present && rig[7].present && rig[9].present) {
    const frontX = (rig[3].pivot[0] + rig[5].pivot[0]) * 0.5
    const rearX = (rig[7].pivot[0] + rig[9].pivot[0]) * 0.5
    decodedWheelbase = Math.abs(frontX - rearX)
    if (options.expectedWheelbaseMeters !== undefined && Number.isFinite(options.expectedWheelbaseMeters)) {
      need(
        Math.abs(decodedWheelbase - options.expectedWheelbaseMeters) <= 0.15,
        `wheelbase mismatch: decoded ${decodedWheelbase.toFixed(3)} m vs manifest ${options.expectedWheelbaseMeters.toFixed(3)} m`,
      )
    }
  }
  need(nverts > 0 && nidx > 0, 'GLB contains no renderable triangles')

  const geo = new ArrayBuffer(nverts * SCULPTED_VERTEX_STRIDE)
  const f32 = new Float32Array(geo)
  const i16 = new Int16Array(geo)
  const u8 = new Uint8Array(geo)
  const indices = new Uint32Array(nidx)

  let vi = 0
  let ii = 0
  let shadowCount = 0
  const displaySpec = options.display
  const sortedGroups = Array.from(groups.values()).sort((a, b) => a.bucket - b.bucket)

  const batches: SculptedDecodedBatch[] = sortedGroups.map((group) => {
    const first = ii
    for (const { prim, worldMat, normalMat, bone, role, name } of group.items) {
      const attrs = prim.attributes
      const xyz = readAccessorValues(doc, buffer, binOffset, binLen, attrs.POSITION, 3)
      const nor = readAccessorValues(doc, buffer, binOffset, binLen, attrs.NORMAL, 3)
      const tan = attrs.TANGENT !== undefined
        ? readAccessorValues(doc, buffer, binOffset, binLen, attrs.TANGENT, 4)
        : null
      const uv = attrs.TEXCOORD_0 !== undefined
        ? readAccessorValues(doc, buffer, binOffset, binLen, attrs.TEXCOORD_0, 2)
        : null
      const colAcc = attrs.COLOR_0 !== undefined ? doc.accessors?.[attrs.COLOR_0] : undefined
      const colComp = colAcc ? componentsForType(colAcc.type) : 0
      const col = attrs.COLOR_0 !== undefined && (colComp === 3 || colComp === 4)
        ? readAccessorValues(doc, buffer, binOffset, binLen, attrs.COLOR_0, colComp)
        : null
      const ix = readAccessorValues(doc, buffer, binOffset, binLen, prim.indices!, 1)

      const vertCount = xyz.length / 3
      need(nor.length === vertCount * 3, `node "${name}": NORMAL count does not match POSITION`)
      if (tan) need(tan.length === vertCount * 4, `node "${name}": TANGENT count does not match POSITION`)
      if (uv) need(uv.length === vertCount * 2, `node "${name}": TEXCOORD_0 count does not match POSITION`)
      if (col) need(col.length === vertCount * colComp, `node "${name}": COLOR_0 count does not match POSITION`)

      const uvScale = uv instanceof Uint16Array ? 1 / 65535 : uv instanceof Uint8Array ? 1 / 255 : 1
      const matIndex = prim.material ?? 0
      need(matIndex <= 255, `material index ${matIndex} exceeds uint8 vertex attribute limit`)

      for (let i = 0; i < ix.length; i++) {
        const localIdx = ix[i]
        need(localIdx < vertCount, `node "${name}": index ${localIdx} out of vertex bounds (${vertCount})`)
        indices[ii++] = vi + localIdx
      }

      const matchDisplay = Boolean(displaySpec && name === displaySpec.nodeName)
      const zeroBounds = matchDisplay ? displaySpec!.zeroGlyphBounds : undefined
      const gearBounds = matchDisplay ? displaySpec!.gearBarBounds : undefined
      const m0 = worldMat[0], m1 = worldMat[1], m2 = worldMat[2]
      const m4 = worldMat[4], m5 = worldMat[5], m6 = worldMat[6]
      const m8 = worldMat[8], m9 = worldMat[9], m10 = worldMat[10]
      const m12 = worldMat[12], m13 = worldMat[13], m14 = worldMat[14]
      const n0 = normalMat[0], n1 = normalMat[1], n2 = normalMat[2]
      const n3 = normalMat[3], n4 = normalMat[4], n5 = normalMat[5]
      const n6 = normalMat[6], n7 = normalMat[7], n8 = normalMat[8]

      for (let i = 0; i < vertCount; i++, vi++) {
        const byteOff = vi * SCULPTED_VERTEX_STRIDE
        const fOff = byteOff >> 2
        const sOff = byteOff >> 1

        const lx = xyz[i * 3]
        const ly = xyz[i * 3 + 1]
        const lz = xyz[i * 3 + 2]
        f32[fOff] = m0 * lx + m4 * ly + m8 * lz + m12
        f32[fOff + 1] = m1 * lx + m5 * ly + m9 * lz + m13
        f32[fOff + 2] = m2 * lx + m6 * ly + m10 * lz + m14

        const nx0 = nor[i * 3], ny0 = nor[i * 3 + 1], nz0 = nor[i * 3 + 2]
        const rnx = n0 * nx0 + n3 * ny0 + n6 * nz0
        const rny = n1 * nx0 + n4 * ny0 + n7 * nz0
        const rnz = n2 * nx0 + n5 * ny0 + n8 * nz0
        const nLen = Math.hypot(rnx, rny, rnz) || 1
        i16[sOff + 6] = packSnorm16(rnx / nLen)
        i16[sOff + 7] = packSnorm16(rny / nLen)
        i16[sOff + 8] = packSnorm16(rnz / nLen)

        if (tan) {
          const tx0 = tan[i * 4], ty0 = tan[i * 4 + 1], tz0 = tan[i * 4 + 2]
          const rtx = m0 * tx0 + m4 * ty0 + m8 * tz0
          const rty = m1 * tx0 + m5 * ty0 + m9 * tz0
          const rtz = m2 * tx0 + m6 * ty0 + m10 * tz0
          const tLen = Math.hypot(rtx, rty, rtz) || 1
          i16[sOff + 10] = packSnorm16(rtx / tLen)
          i16[sOff + 11] = packSnorm16(rty / tLen)
          i16[sOff + 12] = packSnorm16(rtz / tLen)
          i16[sOff + 9] = packSnorm16(tan[i * 4 + 3])
        } else {
          i16[sOff + 9] = 0
          i16[sOff + 10] = 0
          i16[sOff + 11] = 0
          i16[sOff + 12] = 0
        }

        const uCoord = uv ? uv[i * 2] * uvScale : 0
        const vCoord = uv ? uv[i * 2 + 1] * uvScale : 0
        f32[fOff + 7] = uCoord
        f32[fOff + 8] = vCoord

        if (col) {
          const ci = i * colComp
          u8[byteOff + 36] = readColorChannelByte(col, ci)
          u8[byteOff + 37] = readColorChannelByte(col, ci + 1)
          u8[byteOff + 38] = readColorChannelByte(col, ci + 2)
          u8[byteOff + 39] = colComp === 4 ? readColorChannelByte(col, ci + 3) : 255
        } else {
          u8[byteOff + 36] = 255
          u8[byteOff + 37] = 255
          u8[byteOff + 38] = 255
          u8[byteOff + 39] = 255
        }

        let vertRole = role
        if (zeroBounds && Math.abs(lz) < zeroBounds.maxAbsZ && ly > zeroBounds.minY && ly < zeroBounds.maxY) {
          vertRole = 6
        }
        if (gearBounds && ly < gearBounds.maxY && Math.abs(lz) < gearBounds.maxAbsZ) {
          if (Math.round(uCoord * gearBounds.uvAtlasSize) === gearBounds.frameUCell) {
            vertRole = 7
          } else {
            const glyphIdx = Math.max(0, Math.min(3, Math.round((lz - gearBounds.glyphZOrigin) / gearBounds.glyphZStep)))
            vertRole = 8 + glyphIdx
          }
        }

        u8[byteOff + 40] = bone
        u8[byteOff + 41] = matIndex
        u8[byteOff + 42] = vertRole
        u8[byteOff + 43] = 0
      }
    }
    if (!group.glass && !group.cabin) shadowCount = ii
    return { glass: group.glass, cabin: group.cabin, tex: group.tex, first, count: ii - first }
  })

  need(ii === nidx && vi === nverts, 'incomplete vertex/index packing')
  const geometryMs = performance.now() - start
  const images = await decodeImagesPromise

  return {
    info: {
      sha256,
      sceneName: scene.name ?? '',
      bytes: buffer.byteLength,
      vertices: nverts,
      triangles: nidx / 3,
      counts,
      shadowTriangles: shadowCount / 3,
      batches: batches.length,
      primitives: parts.length,
      nodes: nodeNames.length,
      materials: materials.length,
      textures: images.length,
      rigPresentMask,
      missingBones,
      wheelbaseMeters: decodedWheelbase,
      geometryMs,
      decodeMs: performance.now() - start,
    },
    geo,
    indices,
    mats,
    materials,
    rig,
    parts,
    batches,
    images,
    shadowCount,
  }
}

export interface SculptedDecodeWorkerAsk {
  readonly bytes: ArrayBuffer
  readonly options?: SculptedCarDecodeOptions
}

// Dedicated browser worker entrypoint (never executes in Node or on the page's main thread).
if (typeof self !== 'undefined' && typeof document === 'undefined' && typeof (globalThis as { process?: unknown }).process === 'undefined') {
  const workerSelf = self as unknown as {
    onmessage: ((ev: MessageEvent<SculptedDecodeWorkerAsk>) => void) | null
    postMessage(message: unknown, transfer?: Transferable[]): void
  }
  workerSelf.onmessage = async ({ data }) => {
    try {
      const decoded = await decodeSculptedGlb(data.bytes, data.options)
      const transfers: Transferable[] = [
        decoded.geo,
        decoded.indices.buffer,
        decoded.mats.buffer,
        ...decoded.images.flatMap((im) => im.levels.map((lv) => lv.buffer)),
      ]
      workerSelf.postMessage(decoded, transfers)
    } catch (err) {
      const msg = err instanceof Error ? `${err.message} ${err.stack ?? ''}` : String(err)
      workerSelf.postMessage({ error: msg })
    }
  }
}

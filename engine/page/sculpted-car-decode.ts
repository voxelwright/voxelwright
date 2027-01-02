// Vehicle-agnostic glTF 2.0 binary (.glb) PBR decoder for sculpted cars (#2162).
// Runs directly in Node (tests/tooling) or inside a dedicated browser Web Worker (`sculpted-car-worker.ts`).
// Zero vehicle-specific names, regexes, or coordinates belong here: all per-vehicle
// rules are supplied via glTF `extras` or the caller's `SculptedCarManifest` subset.
import {
  DEFAULT_SCULPTED_CABIN_CONTROLS,
  SCULPTED_OPTICAL_ROLE_CODES,
  type SculptedCarDisplaySpec,
  type SculptedCarMaterialRules,
  type SculptedCarPlateSpec,
  type SculptedCarRigSpec,
  type SculptedOpticalRole,
  type SculptedPatternRule,
  type Vec3,
} from './sculpted-car-manifest.ts'
import { appendPlateGeometry, appendPlateMaterials } from './vehicle-plate-mesh.ts'

/** Interleaved vertex stride in bytes: pos(12) + normal(8) + tangent(8) + uv(8) + color(4) + ids(4). */
export const SCULPTED_VERTEX_STRIDE = 44
/** Packed material record width in 32-bit floats (8 x vec4f = 128 bytes). */
export const SCULPTED_MATERIAL_FLOATS = 32
/** Single-owner float offsets inside `SculptedMaterial` (8 x vec4f = 32 floats, 128 bytes). */
export const SCULPTED_MATERIAL_LAYOUT = Object.freeze({
  ALBEDO_OFFSET: 0,
  MR_OFFSET: 4,
  EMISSION_OFFSET: 8,
  OPTICS_OFFSET: 12,
  PILE_OFFSET: 16,
  FLAGS_OFFSET: 20,
  EXTRA0_OFFSET: 24,
  EXTRA1_OFFSET: 28,
  TOTAL_FLOATS: SCULPTED_MATERIAL_FLOATS,
})
/** Frozen 28-bone skeletal rig count shared across all sculpted cars and 5-tier LODs (#2163). */
export const SCULPTED_BONE_COUNT = 28
/** Standard rig bones (0..15) validated under strict L0/L1 decoding, excluding omitted controls. */
export const SCULPTED_CORE_BONE_COUNT = 16
/** Number of sculpted LOD tiers (L0 hero .. L4 distant). */
export const SCULPTED_LOD_COUNT = 5

/** Canonical frozen 28-bone indices (`0..27`) shared by decoder, rig evaluator, and WGSL shaders. */
export const SCULPTED_BONE = Object.freeze({
  BODY: 0,
  DOOR_FL: 1,
  DOOR_FR: 2,
  WHEEL_FL: 3,
  WHEEL_FL_ROLL: 4,
  WHEEL_FR: 5,
  WHEEL_FR_ROLL: 6,
  WHEEL_RL: 7,
  WHEEL_RL_ROLL: 8,
  WHEEL_RR: 9,
  WHEEL_RR_ROLL: 10,
  CABIN_STEERING: 11,
  CABIN_TACH: 12,
  CABIN_SPEED: 13,
  CABIN_PEDAL_ACCEL: 14,
  CABIN_PEDAL_BRAKE: 15,
  ROTOR_FL: 16,
  ROTOR_FR: 17,
  ROTOR_RL: 18,
  ROTOR_RR: 19,
  PANEL_FRONT_BUMPER: 20,
  PANEL_REAR_BUMPER: 21,
  PANEL_HOOD: 22,
  PANEL_TAILGATE: 23,
  PANEL_GRILLE_FRONT: 24,
  PANEL_AUX: 25,
  DOOR_RL: 26,
  DOOR_RR: 27,
})

/**
 * Semantic vehicle `partId` constants written into vertex `ids.w` (byte 43) and `batch.partRanges`.
 * IDs `0..23` match `HERO_PART_ID` (`hero-limits.ts`); `24..31` hold per-corner tires & wheel hubs
 * so detached panels and shredded tires skip cleanly with zero fragment `discard`.
 */
export const SCULPTED_PART_ID = Object.freeze({
  BODY: 0,
  FRONT_BUMPER: 1,
  REAR_BUMPER: 2,
  HOOD: 3,
  TAILGATE: 4,
  DOOR_FL: 5,
  DOOR_FR: 6,
  DOOR_RL: 7,
  DOOR_RR: 8,
  ENGINE_BAY: 9,
  COCKPIT: 10,
  GLASS_FIXED: 11,
  LAMPS_FRONT: 12,
  LAMPS_REAR: 13,
  FENDER_FL: 14,
  FENDER_FR: 15,
  BOLT_MIRROR_L: 16,
  BOLT_MIRROR_R: 17,
  BOLT_SPOILER: 18,
  BOLT_ROOF_RAIL_L: 19,
  BOLT_ROOF_RAIL_R: 20,
  BOLT_ANTENNA: 21,
  BOLT_EXHAUST: 22,
  BOLT_BADGE: 23,
  TIRE_FL: 24,
  TIRE_FR: 25,
  TIRE_RL: 26,
  TIRE_RR: 27,
  WHEEL_FL: 28,
  WHEEL_FR: 29,
  WHEEL_RL: 30,
  WHEEL_RR: 31,
  // Non-detachable hub hardware (brake calipers & hub-mounted rotors, ids 32..35 outside 32-bit partMask).
  HUB_FL: 32,
  HUB_FR: 33,
  HUB_RL: 34,
  HUB_RR: 35,
})

/** Semantic lamp vertex role codes packed into vertex `ids.z` (byte 42). */
export const SCULPTED_LAMP_ROLE = Object.freeze({
  HEAD: 1,
  TAIL: 2,
  MARKER: 3,
  STROBE_RED: 13,
  STROBE_BLUE: 14,
})

/** Semantic glass pane IDs recorded on `batch.partRanges` for per-window crack/shatter skipping. */
export const SCULPTED_PANE_ID = Object.freeze({
  NONE: 0,
  WINDSHIELD: 1,
  BACKLIGHT: 2,
  DOOR_FL: 3,
  DOOR_FR: 4,
  QUARTER_L: 5,
  QUARTER_R: 6,
  DOOR_RL: 7,
  DOOR_RR: 8,
  SUNROOF: 9,
})

/** Maps a semantic `paneId` to the 4 durable glass-damage zones (`0=front, 1=rear, 2=left, 3=right`, `-1=none`). */
export function sculptedPaneZone(paneId: number): number {
  switch (paneId) {
    case SCULPTED_PANE_ID.WINDSHIELD:
    case SCULPTED_PANE_ID.SUNROOF:
      return 0
    case SCULPTED_PANE_ID.BACKLIGHT:
      return 1
    case SCULPTED_PANE_ID.DOOR_FL:
    case SCULPTED_PANE_ID.QUARTER_L:
    case SCULPTED_PANE_ID.DOOR_RL:
      return 2
    case SCULPTED_PANE_ID.DOOR_FR:
    case SCULPTED_PANE_ID.QUARTER_R:
    case SCULPTED_PANE_ID.DOOR_RR:
      return 3
    default:
      return -1
  }
}

/** LOD tier capability class: `hero` (L0) & `traffic` (L1) enforce strict rig checks; `coarse` (L2..L4) allows omitting cabin/glass/controls. */
export type SculptedTierKind = 'hero' | 'traffic' | 'coarse'

const GLB_MAGIC = 0x46546c67 // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942 // 'BIN\0'
const VLOD_MAGIC = 0x444f4c56 // 'VLOD'
const VLOD_VERSION = 1
const VLOD_LEGACY_MATERIAL_FLOATS = 24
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
  readonly alphaMode?: string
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
  /** Tier capability level (`hero` L0 / `traffic` L1 keep strict validation; `coarse` L2..L4 allows omitted cabin/glass/controls). */
  readonly tierKind?: SculptedTierKind
  /** Require the manifest's configured rig on non-coarse tiers (overrides `rig.strictRig`). */
  readonly strictRig?: boolean
  /** Optional manifest wheelbase (meters); validated against decoded front/rear wheel hubs when all 4 hubs exist. */
  readonly expectedWheelbaseMeters?: number
  /** When true, decodes a mechanical under-structure GLB (`extras.revealZone`, `deformWithCrashGrid: true`, and radiator/engine anchors). */
  readonly understructure?: boolean
  /** License plate mounts to add to the mesh as its last batch (#2326). */
  readonly plates?: SculptedCarPlateSpec
}

export interface SculptedRigBone {
  readonly index: number
  readonly name: string
  readonly pivot: Vec3
  readonly axis: Vec3
  readonly openRadians: number
  readonly steerLimitRad?: number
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

export interface SculptedPartRange {
  readonly partId: number
  readonly paneId: number
  readonly first: number
  readonly count: number
}

export interface SculptedUnderstructureRange {
  readonly revealBit: number
  readonly deformWithCrashGrid: true
  readonly first: number
  readonly count: number
}

export interface SculptedUnderstructureAnchors {
  readonly radiatorAnchor: Vec3 | null
  readonly engineBaySteamAnchor: Vec3 | null
}

export interface SculptedDecodedBatch {
  readonly glass: boolean
  readonly cabin: boolean
  readonly tex: readonly number[]
  /** The license plates: this batch reads the shared lettering atlas in place of a base colour texture. */
  readonly plate?: boolean
  readonly first: number
  readonly count: number
  /** Contiguous per-(partId, paneId) index sub-ranges partitioning `[first, first + count)` cleanly. */
  readonly partRanges: readonly SculptedPartRange[]
  /** Contiguous per-`revealBit` under-structure ranges when decoded with `understructure: true`. */
  readonly understructureRanges?: readonly SculptedUnderstructureRange[]
}

export interface SculptedDecodedPart {
  readonly name: string
  readonly material: number
  readonly bone: number
  readonly role: number
  readonly partId: number
  readonly paneId: number
  readonly triangles: number
}

export interface SculptedDecodedInfo {
  readonly sha256: string
  readonly sceneName: string
  readonly tierKind: SculptedTierKind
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
  readonly hasInterior: boolean
  readonly hasGlass: boolean
  readonly hasCabinControls: boolean
  readonly hasSeparateRotors: boolean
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
  /** Extracted radiator & engine-bay anchors when decoded with `understructure: true`. */
  readonly understructureAnchors?: SculptedUnderstructureAnchors
}

export interface SculptedVlodDecodeOptions {
  /** Optional expected lowercase 64-hex SHA-256 digest. Verified when non-null. */
  readonly expectedSha256?: string | null
  /** Default door swing angle in degrees when a rig bone omits `openRadians`. */
  readonly defaultDoorOpenDegrees?: number
  /** Optional vehicle-manifest material rules (used to upgrade legacy VLOD1 strobe signal roles). */
  readonly materials?: SculptedCarMaterialRules
  /** License plate mounts to add to tiers L1..L3 (#2326). */
  readonly plates?: SculptedCarPlateSpec
}

export interface SculptedVlodTierDecoded {
  readonly level: number
  readonly tierKind: SculptedTierKind
  readonly vertices: number
  readonly triangles: number
  readonly shadowCount: number
  readonly counts: Readonly<{ exterior: number; interior: number; wheels: number; glass: number }>
  readonly batches: readonly SculptedDecodedBatch[]
  readonly geo: ArrayBuffer
  readonly indices: Uint32Array
}

export interface SculptedVlodInfo {
  readonly sha256: string
  readonly name: string
  readonly bytes: number
  readonly materials: number
  readonly textures: number
  readonly rigBones: number
  readonly geometryMs: number
  readonly decodeMs: number
  readonly tiers: readonly {
    readonly level: number
    readonly vertices: number
    readonly triangles: number
    readonly shadowTriangles: number
    readonly batches: number
    readonly counts: Readonly<{ exterior: number; interior: number; wheels: number; glass: number }>
  }[]
}

export interface SculptedVlodDecoded {
  readonly kind: 'vlod'
  readonly info: SculptedVlodInfo
  readonly rig: readonly SculptedRigBone[]
  readonly mats: Float32Array
  readonly materials: readonly SculptedDecodedMaterial[]
  readonly images: readonly SculptedDecodedImage[]
  readonly tiers: readonly SculptedVlodTierDecoded[]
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
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 8) return raw
  if (typeof raw === 'string' && raw in SCULPTED_OPTICAL_ROLE_CODES) {
    return SCULPTED_OPTICAL_ROLE_CODES[raw as SculptedOpticalRole]
  }
  return null
}

function parsePaneName(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 255) return raw
  if (typeof raw !== 'string' || !raw) return SCULPTED_PANE_ID.NONE
  const norm = raw.trim().toLowerCase()
  if (norm === 'windshield' || norm === 'windscreen' || norm === 'front') return SCULPTED_PANE_ID.WINDSHIELD
  if (norm === 'backlight' || norm === 'rear' || norm === 'rear_glass') return SCULPTED_PANE_ID.BACKLIGHT
  if (norm === 'door_fl' || norm === 'front_left' || norm === 'door_l') return SCULPTED_PANE_ID.DOOR_FL
  if (norm === 'door_fr' || norm === 'front_right' || norm === 'door_r') return SCULPTED_PANE_ID.DOOR_FR
  if (norm === 'quarter_l' || norm === 'rear_quarter_l') return SCULPTED_PANE_ID.QUARTER_L
  if (norm === 'quarter_r' || norm === 'rear_quarter_r') return SCULPTED_PANE_ID.QUARTER_R
  if (norm === 'door_rl' || norm === 'rear_left') return SCULPTED_PANE_ID.DOOR_RL
  if (norm === 'door_rr' || norm === 'rear_right') return SCULPTED_PANE_ID.DOOR_RR
  if (norm === 'sunroof' || norm === 'moonroof' || norm === 'roof') return SCULPTED_PANE_ID.SUNROOF
  return SCULPTED_PANE_ID.NONE
}

function inferPaneFromNodeName(name: string): number {
  if (/windshield|windscreen/i.test(name)) return SCULPTED_PANE_ID.WINDSHIELD
  if (/backlight/i.test(name)) return SCULPTED_PANE_ID.BACKLIGHT
  if (/glass[_.\s-]*door[_.\s-]*fl\b/i.test(name)) return SCULPTED_PANE_ID.DOOR_FL
  if (/glass[_.\s-]*door[_.\s-]*fr\b/i.test(name)) return SCULPTED_PANE_ID.DOOR_FR
  if (/glass[_.\s-]*quarter[_.\s-]*l\b/i.test(name)) return SCULPTED_PANE_ID.QUARTER_L
  if (/glass[_.\s-]*quarter[_.\s-]*r\b/i.test(name)) return SCULPTED_PANE_ID.QUARTER_R
  if (/glass[_.\s-]*door[_.\s-]*rl\b/i.test(name)) return SCULPTED_PANE_ID.DOOR_RL
  if (/glass[_.\s-]*door[_.\s-]*rr\b/i.test(name)) return SCULPTED_PANE_ID.DOOR_RR
  if (/sunroof|moonroof/i.test(name)) return SCULPTED_PANE_ID.SUNROOF
  return SCULPTED_PANE_ID.NONE
}

function parsePanelBoneExtra(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= SCULPTED_BONE.PANEL_FRONT_BUMPER && raw <= SCULPTED_BONE.PANEL_AUX) {
    return raw
  }
  if (typeof raw !== 'string' || !raw) return -1
  switch (raw.trim().toUpperCase()) {
    case 'FRONT_BUMPER': return SCULPTED_BONE.PANEL_FRONT_BUMPER
    case 'REAR_BUMPER': return SCULPTED_BONE.PANEL_REAR_BUMPER
    case 'HOOD': return SCULPTED_BONE.PANEL_HOOD
    case 'TAILGATE': return SCULPTED_BONE.PANEL_TAILGATE
    case 'GRILLE_FRONT': return SCULPTED_BONE.PANEL_GRILLE_FRONT
    case 'PANEL_AUX':
    case 'AUX':
      return SCULPTED_BONE.PANEL_AUX
    default:
      return -1
  }
}

function readExtraVec4(raw: unknown): readonly [number, number, number, number] {
  if (Array.isArray(raw) && raw.length === 4 && raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return [raw[0], raw[1], raw[2], raw[3]]
  }
  return [0, 0, 0, 0]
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
 * 32-float PBR material records, 28-bone rig metadata, part/pane draw batches, and mipmapped RGBA8 textures.
 */
export async function decodeSculptedGlb(
  buffer: ArrayBuffer,
  options: SculptedCarDecodeOptions = {},
): Promise<SculptedCarDecoded> {
  const start = performance.now()
  const tierKind: SculptedTierKind = options.tierKind ?? 'hero'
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

  const lampRoles = {
    head: SCULPTED_LAMP_ROLE.HEAD,
    tail: SCULPTED_LAMP_ROLE.TAIL,
    marker: SCULPTED_LAMP_ROLE.MARKER,
    strobe_red: SCULPTED_LAMP_ROLE.STROBE_RED,
    strobe_blue: SCULPTED_LAMP_ROLE.STROBE_BLUE,
  }
  const lampRules = (options.materials?.lampNodes ?? []).map((rule) => ({
    ...rule, role: lampRoles[rule.role], re: new RegExp(rule.pattern, rule.flags ?? ''), variants: new Map<number, number>(),
  }))
  const records: number[] = []
  const materials: SculptedDecodedMaterial[] = doc.materials.map((m, index) => {
    const name = m.name ?? `material_${index}`
    const extras = m.extras ?? {}
    const p = m.pbrMetallicRoughness ?? {}
    const ex = m.extensions ?? {}
    const cc = ex.KHR_materials_clearcoat ?? {}
    const sp = ex.KHR_materials_specular ?? {}
    const sh = ex.KHR_materials_sheen ?? {}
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
    // An alpha-blended window stores opacity in base alpha. The glass shader uses alpha
    // for the aperture mask, so transfer opacity to transmission once and leave it clear.
    const alphaWindow = opticalRole === SCULPTED_OPTICAL_ROLE_CODES.solar_glass && m.alphaMode === 'BLEND' &&
      !ex.KHR_materials_transmission
    const tr = alphaWindow ? 1 - (baseCol[3] ?? 1) : ex.KHR_materials_transmission?.transmissionFactor ?? 0
    const emissive = m.emissiveFactor ?? [0, 0, 0]
    const sheenCol = sh.sheenColorFactor ?? [0, 0, 0]
    const f0 = Math.pow((ior - 1) / (ior + 1), 2) * (sp.specularFactor ?? 1)
    const specSource = specIdx === undefined ? 0 : specIdx === origBase ? 1 : 2
    const extra0 = readExtraVec4(extras.pbrExtra0)
    const extra1 = readExtraVec4(extras.pbrExtra1)

    records.push(
      baseCol[0] ?? 1, baseCol[1] ?? 1, baseCol[2] ?? 1, alphaWindow ? 1 : baseCol[3] ?? 1,
      p.roughnessFactor ?? 1, p.metallicFactor ?? 1, cc.clearcoatFactor ?? 0, cc.clearcoatRoughnessFactor ?? 0,
      (emissive[0] ?? 0) * strength, (emissive[1] ?? 0) * strength, (emissive[2] ?? 0) * strength,
      m.normalTexture ? (m.normalTexture.scale ?? 1) : 0,
      f0, tr, specSource, cc.clearcoatTexture ? 1 : 0,
      sheenCol[0] ?? 0, sheenCol[1] ?? 0, sheenCol[2] ?? 0, sh.sheenRoughnessFactor ?? 0,
      paint ? 1 : 0, cabin ? 1 : 0, nearestMeta ? 1 : 0, opticalRole,
      extra0[0], extra0[1], extra0[2], extra0[3],
      extra1[0], extra1[1], extra1[2], extra1[3],
    )
    return { name, tex, glass: tr > 0, nearestMeta, paint, cabin, opticalRole }
  })

  // A lamp on shared metal or lens stock needs its own shader record, not another copy of the textures.
  function lampVariant(source: number, rule: (typeof lampRules)[number]): number {
    if (!rule.opticalRole && !rule.emissiveRgb) return source
    const existing = rule.variants.get(source)
    if (existing !== undefined) return existing
    const material = materials[source]
    const opticalRole = rule.opticalRole ? SCULPTED_OPTICAL_ROLE_CODES[rule.opticalRole] : material.opticalRole
    const start = source * SCULPTED_MATERIAL_FLOATS
    const values = records.slice(start, start + SCULPTED_MATERIAL_FLOATS)
    values[SCULPTED_MATERIAL_LAYOUT.FLAGS_OFFSET + 3] = opticalRole
    if (rule.emissiveRgb) values.splice(SCULPTED_MATERIAL_LAYOUT.EMISSION_OFFSET, 3, ...rule.emissiveRgb)
    records.push(...values)
    const index = materials.push({ ...material, opticalRole }) - 1
    rule.variants.set(source, index)
    return index
  }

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

  // Initialize frozen 28-bone rig table with safe defaults so coarse/partial/synthetic GLBs stay ABI-valid.
  const doors = options.rig?.doorNodes
  const doorFlName = doors?.fl ?? 'Door_FL'
  const doorFrName = doors?.fr ?? 'Door_FR'
  // A distant shell may retain door transforms for fixed mirrors even after losing its cabin.
  const doorsActive = !doors?.requireInterior || doc.nodes.some(n => n.name === 'Interior' || n.extras?.section === 'interior')
  const splitWheel = options.rig?.splitWheel
  const cabinDoorFlName = options.rig?.doorNodes?.cabinFl ?? 'Cabin.Door.L'
  const cabinDoorFrName = options.rig?.doorNodes?.cabinFr ?? 'Cabin.Door.R'
  const wheelPrefix = options.rig?.wheelPrefix ?? 'Wheel_'
  const rollSuffix = options.rig?.rollSuffix ?? '_Roll'
  const rotorSuffix = options.rig?.rotorSuffix ?? '_Rotor'
  const panelNodes = options.rig?.panelNodes
  const cabinControls = options.rig?.cabinControls ?? DEFAULT_SCULPTED_CABIN_CONTROLS
  const controlNames = cabinControls.map((ctrl, i) => typeof ctrl === 'string' ? ctrl : ctrl?.prefix ?? DEFAULT_SCULPTED_CABIN_CONTROLS[i])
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
    { index: 11, name: controlNames[0], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 12, name: controlNames[1], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 13, name: controlNames[2], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 14, name: controlNames[3], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 15, name: controlNames[4], pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 16, name: `FL${rotorSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 17, name: `FR${rotorSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 18, name: `RL${rotorSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 19, name: `RR${rotorSuffix}`, pivot: [0, 0, 0], axis: [0, 0, -1], openRadians: 0, present: false },
    { index: 20, name: panelNodes?.frontBumper ?? 'Panel_FRONT_BUMPER', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 21, name: panelNodes?.rearBumper ?? 'Panel_REAR_BUMPER', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 22, name: panelNodes?.hood ?? 'Panel_HOOD', pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 23, name: panelNodes?.tailgate ?? 'Panel_TAILGATE', pivot: [0, 0, 0], axis: [0, 0, 1], openRadians: 0, present: false },
    { index: 24, name: panelNodes?.grilleFront ?? 'Panel_GRILLE_FRONT', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 25, name: panelNodes?.aux ?? 'Panel_AUX', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 26, name: doors?.rl ?? 'Door_RL', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
    { index: 27, name: doors?.rr ?? 'Door_RR', pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: false },
  ]

  interface BatchItem {
    readonly prim: GltfPrimitiveJson
    readonly matIndex: number
    readonly worldMat: Mat4
    readonly normalMat: Mat3
    readonly bone: number
    readonly role: number
    readonly partId: number
    readonly paneId: number
    readonly revealBit: number
    readonly name: string
    readonly partIndex: number
  }
  interface BatchGroup {
    readonly bucket: 0 | 1 | 2
    readonly glass: boolean
    readonly cabin: boolean
    readonly tex: readonly number[]
    readonly items: BatchItem[]
  }

  const isUnderstructure = Boolean(options.understructure)
  const UNDERSTRUCTURE_ZONE_BITS: Readonly<Record<string, number>> = {
    front: 1 << 0,
    rear: 1 << 1,
    wheel_FL: 1 << 2,
    wheel_FR: 1 << 3,
    wheel_RL: 1 << 4,
    wheel_RR: 1 << 5,
    door_L: 1 << 6,
    door_R: 1 << 7,
  }
  let underRadiatorAnchor: Vec3 | null = null
  let underEngineBayAnchor: Vec3 | null = null
  let underRadiatorFromNode = false
  let underEngineBayFromNode = false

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

  const isRotorNode = (name: string, extras?: Record<string, unknown>, currentBone = 0): boolean => {
    if (currentBone !== 3 && currentBone !== 5 && currentBone !== 7 && currentBone !== 9) return false
    if (extras?.role === 'rotor_hub') return true
    if (extras?.detachableWithWheel === false && (extras?.spins === true || extras?.role === 'rotor')) return true
    if (name.endsWith(rotorSuffix)) {
      const stem = name.slice(0, -rotorSuffix.length)
      const corner = stem.startsWith(wheelPrefix) ? stem.slice(wheelPrefix.length) : stem
      return (CORNERS as readonly string[]).includes(corner)
    }
    return false
  }

  const isRollNode = (name: string, extras?: Record<string, unknown>, currentBone = 0): boolean => {
    if (currentBone !== 3 && currentBone !== 5 && currentBone !== 7 && currentBone !== 9) return false
    if (extras?.detachableWithWheel === false) return false
    if (extras?.spins === true) return true
    if (name.endsWith(rollSuffix)) {
      const stem = name.slice(0, -rollSuffix.length)
      const corner = stem.startsWith(wheelPrefix) ? stem.slice(wheelPrefix.length) : stem
      return (CORNERS as readonly string[]).includes(corner)
    }
    return false
  }

  const resolvePanelBone = (
    name: string,
    extras: Record<string, unknown> | undefined,
    section: SectionKind,
    explicitPartId: number | null,
  ): number => {
    const byExtra = parsePanelBoneExtra(extras?.panelBone)
    if (byExtra >= 0) return byExtra
    const byAnim = parsePanelBoneExtra(extras?.anim)
    if (byAnim >= 0) return byAnim
    if (panelNodes) {
      if (panelNodes.frontBumper && name === panelNodes.frontBumper) return SCULPTED_BONE.PANEL_FRONT_BUMPER
      if (panelNodes.rearBumper && name === panelNodes.rearBumper) return SCULPTED_BONE.PANEL_REAR_BUMPER
      if (panelNodes.hood && name === panelNodes.hood) return SCULPTED_BONE.PANEL_HOOD
      if (panelNodes.tailgate && name === panelNodes.tailgate) return SCULPTED_BONE.PANEL_TAILGATE
      if (panelNodes.grilleFront && name === panelNodes.grilleFront) return SCULPTED_BONE.PANEL_GRILLE_FRONT
      if (panelNodes.aux && name === panelNodes.aux) return SCULPTED_BONE.PANEL_AUX
    }
    if (section === 'exterior' && explicitPartId !== null) {
      if (explicitPartId === SCULPTED_PART_ID.FRONT_BUMPER) {
        return extras?.subpart === 'grille' ? SCULPTED_BONE.PANEL_GRILLE_FRONT : SCULPTED_BONE.PANEL_FRONT_BUMPER
      }
      if (explicitPartId === SCULPTED_PART_ID.REAR_BUMPER) return SCULPTED_BONE.PANEL_REAR_BUMPER
      if (explicitPartId === SCULPTED_PART_ID.HOOD) return SCULPTED_BONE.PANEL_HOOD
      if (explicitPartId === SCULPTED_PART_ID.TAILGATE) return SCULPTED_BONE.PANEL_TAILGATE
    }
    return -1
  }

  const resolveVertexRole = (name: string, extras?: Record<string, unknown>): number => {
    const lightRole = typeof extras?.lightRole === 'string' ? extras.lightRole : ''
    const role = typeof extras?.role === 'string' ? extras.role : ''
    const dispRole = typeof extras?.displayRole === 'string' ? extras.displayRole : ''
    if (lightRole === 'head' || role === 'light_head' || name.startsWith('Light_head_')) return SCULPTED_LAMP_ROLE.HEAD
    if (lightRole === 'tail' || role === 'light_tail' || name.startsWith('Light_tail_')) return SCULPTED_LAMP_ROLE.TAIL
    if (lightRole === 'marker' || role === 'light_marker' || name.startsWith('Light_marker_')) return SCULPTED_LAMP_ROLE.MARKER
    if (lightRole === 'strobe_red' || role === 'light_strobe_red' || name.startsWith('Light_strobe_red_')) return SCULPTED_LAMP_ROLE.STROBE_RED
    if (lightRole === 'strobe_blue' || role === 'light_strobe_blue' || name.startsWith('Light_strobe_blue_')) return SCULPTED_LAMP_ROLE.STROBE_BLUE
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
    parentPartId: number | null,
    parentPaneId: number,
    parentCorner: number,
    inheritedDeform?: boolean,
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
    const deformFlag = typeof extras?.deformWithCrashGrid === 'boolean' ? extras.deformWithCrashGrid : inheritedDeform
    if (isUnderstructure && extras) {
      if (extras.anchorRole === 'radiatorAnchor') {
        underRadiatorAnchor = [pos[0], pos[1], pos[2]]
        underRadiatorFromNode = true
      } else if (!underRadiatorFromNode && !underRadiatorAnchor && isVec3(extras.radiatorAnchor)) {
        underRadiatorAnchor = [extras.radiatorAnchor[0], extras.radiatorAnchor[1], extras.radiatorAnchor[2]]
      }
      if (extras.anchorRole === 'engineBaySteamAnchor') {
        underEngineBayAnchor = [pos[0], pos[1], pos[2]]
        underEngineBayFromNode = true
      } else if (!underEngineBayFromNode && !underEngineBayAnchor && isVec3(extras.engineBaySteamAnchor)) {
        underEngineBayAnchor = [extras.engineBaySteamAnchor[0], extras.engineBaySteamAnchor[1], extras.engineBaySteamAnchor[2]]
      }
    }

    const explicitPartId =
      typeof extras?.partId === 'number' && Number.isInteger(extras.partId) && extras.partId >= 0 && extras.partId <= 255
        ? extras.partId
        : parentPartId

    let paneId = parsePaneName(extras?.paneId)
    if (paneId === SCULPTED_PANE_ID.NONE) paneId = parsePaneName(extras?.pane)
    if (paneId === SCULPTED_PANE_ID.NONE) paneId = parentPaneId
    if (paneId === SCULPTED_PANE_ID.NONE) {
      const panes = options.materials?.paneNodes
      paneId = panes ? parsePaneName(panes[name]) : inferPaneFromNodeName(name)
    }

    let bone = parentBone
    let corner = parentCorner
    const animExtra = typeof extras?.anim === 'string' ? extras.anim : ''
    const doorBone =
      animExtra === 'DOOR_FL' || name === doorFlName ? SCULPTED_BONE.DOOR_FL :
      animExtra === 'DOOR_FR' || name === doorFrName ? SCULPTED_BONE.DOOR_FR :
      animExtra === 'DOOR_RL' || name === doors?.rl ? SCULPTED_BONE.DOOR_RL :
      animExtra === 'DOOR_RR' || name === doors?.rr ? SCULPTED_BONE.DOOR_RR : -1
    if (doorsActive && doorBone >= 0) {
      bone = doorBone
      const degrees = extras?.openDegrees ?? extras?.degrees
      const openRadians = typeof degrees === 'number' && Number.isFinite(degrees)
        ? Math.abs(degrees) * Math.PI / 180 : defaultDoorRad
      rig[bone] = { index: bone, name, pivot: pos, axis: [0, 1, 0], openRadians, present: true }
    } else if (doorsActive && name === cabinDoorFlName) {
      bone = SCULPTED_BONE.DOOR_FL
    } else if (doorsActive && name === cabinDoorFrName) {
      bone = SCULPTED_BONE.DOOR_FR
    } else {
      const cornerIdx = parentBone === SCULPTED_BONE.BODY ? wheelNameToCorner(name, extras) : -1
      if (cornerIdx >= 0) {
        corner = cornerIdx
        bone = SCULPTED_BONE.WHEEL_FL + 2 * cornerIdx
        const rotorBone = SCULPTED_BONE.ROTOR_FL + cornerIdx
        const steerLimitRad = typeof extras?.steer_deg === 'number' && Number.isFinite(extras.steer_deg)
          ? Math.abs(extras.steer_deg) * Math.PI / 180 : undefined
        rig[bone] = { index: bone, name, pivot: pos, axis: [0, 1, 0], openRadians: 0, steerLimitRad, present: true }
        rig[bone + 1] = {
          index: bone + 1,
          name: `${name}${rollSuffix}`,
          pivot: pos,
          axis: [0, 0, -1],
          openRadians: 0,
          present: false,
        }
        rig[rotorBone] = {
          ...rig[rotorBone],
          pivot: pos,
        }
      } else if (isRotorNode(name, extras, bone) ||
        (splitWheel && corner >= 0 && bone === SCULPTED_BONE.WHEEL_FL_ROLL + corner * 2 &&
          name === splitWheel.rotorPrefix + CORNERS[corner])) {
        bone = SCULPTED_BONE.ROTOR_FL + corner
        const axis: Vec3 = isVec3(extras?.axis) ? extras.axis : [0, 0, -1]
        rig[bone] = { index: bone, name, pivot: pos, axis, openRadians: 0, present: true }
      } else if (isRollNode(name, extras, bone) ||
        (splitWheel && corner >= 0 && bone === SCULPTED_BONE.WHEEL_FL + corner * 2 &&
          name === splitWheel.rollPrefix + CORNERS[corner])) {
        bone += 1
        rig[bone] = { ...rig[bone], name, pivot: pos, present: true }
      } else {
        let ctrlIdx = cabinControls.findIndex(ctrl =>
          typeof ctrl === 'string' ? ctrl === name : ctrl !== null && name.startsWith(ctrl.prefix))
        if (ctrlIdx < 0 && typeof extras?.cabinControl === 'number' && Number.isInteger(extras.cabinControl)) {
          if (extras.cabinControl >= 0 && extras.cabinControl < 5) ctrlIdx = extras.cabinControl
        }
        if (ctrlIdx >= 0) {
          bone = SCULPTED_BONE.CABIN_STEERING + ctrlIdx
          const ctrl = cabinControls[ctrlIdx]
          const group = typeof ctrl === 'object' ? ctrl : null
          const axis: Vec3 = isVec3(extras?.axis) ? extras.axis :
            extras?.axis === 'local X' ? [worldMat[0], worldMat[1], worldMat[2]] : group?.axis ?? [0, 0, 1]
          rig[bone] = { index: bone, name: group?.prefix ?? name, pivot: group?.pivot ?? pos, axis, openRadians: 0, present: true }
        } else if (parentBone === SCULPTED_BONE.BODY) {
          const panelBone = resolvePanelBone(name, extras, section, explicitPartId)
          if (panelBone >= SCULPTED_BONE.PANEL_FRONT_BUMPER && panelBone <= SCULPTED_BONE.PANEL_AUX) {
            bone = panelBone
            const existing = rig[bone]
            const pivot: Vec3 = isVec3(extras?.pivot) ? extras.pivot : (existing.present ? existing.pivot : pos)
            const axis: Vec3 = isVec3(extras?.axis) ? extras.axis : existing.axis
            rig[bone] = {
              index: bone,
              name: existing.present ? existing.name : name,
              pivot,
              axis,
              openRadians: existing.openRadians,
              present: true,
            }
          }
        }
      }
    }

    const lamp = lampRules.find(rule => rule.re.test(name))
    const fixedBrake = splitWheel && corner >= 0 && bone === SCULPTED_BONE.WHEEL_FL + corner * 2
    const role = resolveVertexRole(name, extras) || lamp?.role || (fixedBrake ? 5 : 0)
    let resolvedPartId: number
    if (explicitPartId !== null) {
      resolvedPartId = explicitPartId
    } else if (corner >= 0) {
      const nodeRole = typeof extras?.role === 'string' ? extras.role : ''
      const isHubBone = bone === SCULPTED_BONE.WHEEL_FL + corner * 2 || bone === SCULPTED_BONE.ROTOR_FL + corner
      if (nodeRole === 'tire' || nodeRole === 'sidecodes' ||
        (splitWheel && bone === SCULPTED_BONE.WHEEL_FL_ROLL + corner * 2 && name.startsWith(splitWheel.tirePrefix))) {
        resolvedPartId = SCULPTED_PART_ID.TIRE_FL + corner
      } else if (isHubBone || nodeRole === 'fixed' || nodeRole === 'print' || nodeRole === 'rotor') {
        resolvedPartId = SCULPTED_PART_ID.HUB_FL + corner
      } else {
        resolvedPartId = SCULPTED_PART_ID.WHEEL_FL + corner
      }
    } else if (bone === SCULPTED_BONE.DOOR_FL) {
      resolvedPartId = SCULPTED_PART_ID.DOOR_FL
    } else if (bone === SCULPTED_BONE.DOOR_FR) {
      resolvedPartId = SCULPTED_PART_ID.DOOR_FR
    } else if (bone === SCULPTED_BONE.DOOR_RL) {
      resolvedPartId = SCULPTED_PART_ID.DOOR_RL
    } else if (bone === SCULPTED_BONE.DOOR_RR) {
      resolvedPartId = SCULPTED_PART_ID.DOOR_RR
    } else if (section === 'interior') {
      resolvedPartId = SCULPTED_PART_ID.COCKPIT
    } else if (role === 1) {
      resolvedPartId = SCULPTED_PART_ID.LAMPS_FRONT
    } else if (role === 2) {
      resolvedPartId = SCULPTED_PART_ID.LAMPS_REAR
    } else if (paneId !== SCULPTED_PANE_ID.NONE) {
      resolvedPartId = SCULPTED_PART_ID.GLASS_FIXED
    } else {
      resolvedPartId = SCULPTED_PART_ID.BODY
    }

    if (n.mesh !== undefined) {
      let revealBit = 0
      if (isUnderstructure) {
        const zoneName = typeof extras?.revealZone === 'string' ? extras.revealZone : ''
        revealBit = UNDERSTRUCTURE_ZONE_BITS[zoneName] ?? 0
        need(revealBit !== 0, `under-structure node "${name}": missing valid extras.revealZone`)
        need(deformFlag === true, `under-structure node "${name}": must set deformWithCrashGrid: true`)
      }
      const mesh = doc.meshes![n.mesh]
      need(mesh && Array.isArray(mesh.primitives), `invalid mesh ${n.mesh} on node "${name}"`)
      need(!n.weights?.some(Boolean) && !mesh.weights?.some(Boolean), `node "${name}": morph weights are unsupported`)
      nodeNames.push(name)
      for (const prim of mesh.primitives) {
        const source = prim.material ?? 0
        need(doc.materials?.[source], `invalid material ${source} on node "${name}"`)
        const matIndex = lamp ? lampVariant(source, lamp) : source
        const m = materials[matIndex]
        const primRole = splitWheel && corner >= 0 && bone === SCULPTED_BONE.ROTOR_FL + corner &&
          m.name === splitWheel.rotorSurface ? 4 : role
        need(prim.mode === undefined || prim.mode === 4, `node "${name}": only triangle primitives (mode=4) supported`)
        need(prim.attributes.POSITION !== undefined && prim.attributes.NORMAL !== undefined && prim.indices !== undefined,
          `node "${name}": primitive must provide POSITION, NORMAL, and indices`)
        const posAcc = doc.accessors?.[prim.attributes.POSITION]
        const idxAcc = doc.accessors?.[prim.indices]
        need(
          posAcc && idxAcc && posAcc.type === 'VEC3' && idxAcc.type === 'SCALAR' && idxAcc.count % 3 === 0,
          `node "${name}": invalid primitive accessors`,
        )
        const partSection = m.cabin ? 'interior' : section
        const bucket: 0 | 1 | 2 = m.glass ? 2 : partSection === 'interior' ? 1 : 0
        const key = `${bucket}/${m.tex.join('/')}`
        let group = groups.get(key)
        if (!group) {
          group = { bucket, glass: m.glass, cabin: partSection === 'interior', tex: m.tex, items: [] }
          groups.set(key, group)
        }
        const isFrit = m.opticalRole === SCULPTED_OPTICAL_ROLE_CODES.ceramic_frit
        const primBone = isUnderstructure ? SCULPTED_BONE.BODY : bone
        const primPartId = isUnderstructure
          ? SCULPTED_PART_ID.ENGINE_BAY
          : isFrit && resolvedPartId === SCULPTED_PART_ID.GLASS_FIXED
            ? SCULPTED_PART_ID.BODY
            : resolvedPartId
        const primPaneId = isUnderstructure || isFrit ? SCULPTED_PANE_ID.NONE : paneId
        const resolvedRole = isUnderstructure ? 0 : primRole
        const partIndex = parts.length
        group.items.push({ prim, matIndex, worldMat, normalMat, bone: primBone, role: resolvedRole, partId: primPartId, paneId: primPaneId, revealBit, name, partIndex })
        nverts += posAcc.count
        nidx += idxAcc.count
        const tris = idxAcc.count / 3
        counts[partSection] += tris
        if (m.glass) counts.glass += tris
        parts.push({ name, material: matIndex, bone: primBone, role: resolvedRole, partId: primPartId, paneId: primPaneId, triangles: tris })
      }
    }

    for (const childId of n.children ?? []) {
      walk(childId, section, worldMat, bone, explicitPartId, paneId, corner, deformFlag)
    }
  }

  for (const rootId of scene.nodes!) {
    walk(rootId, 'exterior', MAT4_IDENTITY, SCULPTED_BONE.BODY, null, SCULPTED_PANE_ID.NONE, -1)
  }

  let rigPresentMask = 0
  const missingBones: string[] = []
  for (let i = 0; i < SCULPTED_BONE_COUNT; i++) {
    if (rig[i].present) {
      rigPresentMask = (rigPresentMask | (1 << i)) >>> 0
    } else if (tierKind !== 'coarse') {
      const required = i < SCULPTED_BONE.CABIN_STEERING ||
        (i < SCULPTED_CORE_BONE_COUNT && cabinControls[i - SCULPTED_BONE.CABIN_STEERING] !== null) ||
        (splitWheel && i >= SCULPTED_BONE.ROTOR_FL && i <= SCULPTED_BONE.ROTOR_RR) ||
        (i === SCULPTED_BONE.DOOR_RL && doors?.rl) || (i === SCULPTED_BONE.DOOR_RR && doors?.rr)
      if (required) missingBones.push(rig[i].name)
    }
  }
  const strictRig = tierKind === 'coarse' ? false : (options.strictRig ?? options.rig?.strictRig ?? false)
  if (strictRig) {
    need(missingBones.length === 0, `missing required rig bones: ${missingBones.join(', ')}`)
  }
  const hasInterior = counts.interior > 0
  const hasGlass = counts.glass > 0
  const hasCabinControls = cabinControls.some(ctrl => ctrl !== null) &&
    cabinControls.every((ctrl, i) => ctrl === null || rig[SCULPTED_BONE.CABIN_STEERING + i].present)
  const hasSeparateRotors =
    rig[SCULPTED_BONE.ROTOR_FL].present ||
    rig[SCULPTED_BONE.ROTOR_FR].present ||
    rig[SCULPTED_BONE.ROTOR_RL].present ||
    rig[SCULPTED_BONE.ROTOR_RR].present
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
  const partVertStart = new Int32Array(parts.length)
  const partVertEnd = new Int32Array(parts.length)
  const sortedGroups = Array.from(groups.values()).sort((a, b) => a.bucket - b.bucket)

  const batches: SculptedDecodedBatch[] = sortedGroups.map((group) => {
    // Group items by (partId, paneId) (or revealBit for under-structure) in deterministic first-seen
    // traversal order so every semantic part, glass pane, or reveal zone forms one contiguous range
    // WITHOUT reordering alpha-blended glass draw order relative to the authored GLB hierarchy.
    const firstSeen = new Map<number, number>()
    for (let k = 0; k < group.items.length; k++) {
      const it = group.items[k]
      const pk = isUnderstructure ? it.revealBit : ((it.partId << 8) | it.paneId)
      if (!firstSeen.has(pk)) firstSeen.set(pk, k)
    }
    group.items.sort((a, b) => {
      const ka = isUnderstructure ? a.revealBit : ((a.partId << 8) | a.paneId)
      const kb = isUnderstructure ? b.revealBit : ((b.partId << 8) | b.paneId)
      return firstSeen.get(ka)! - firstSeen.get(kb)!
    })
    const first = ii
    const partRanges: SculptedPartRange[] = []
    const understructureRanges: SculptedUnderstructureRange[] = []
    let curPartId = -1
    let curPaneId = -1
    let curRevealBit = 0
    let curRangeFirst = ii
    let curUnderFirst = ii

    for (const { prim, matIndex, worldMat, normalMat, bone, role, partId, paneId, revealBit, name, partIndex } of group.items) {
      if (partId !== curPartId || paneId !== curPaneId) {
        if (curPartId >= 0 && ii > curRangeFirst) {
          partRanges.push({ partId: curPartId, paneId: curPaneId, first: curRangeFirst, count: ii - curRangeFirst })
        }
        curPartId = partId
        curPaneId = paneId
        curRangeFirst = ii
      }
      if (isUnderstructure && revealBit !== curRevealBit) {
        if (curRevealBit !== 0 && ii > curUnderFirst) {
          understructureRanges.push({ revealBit: curRevealBit, deformWithCrashGrid: true, first: curUnderFirst, count: ii - curUnderFirst })
        }
        curRevealBit = revealBit
        curUnderFirst = ii
      }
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

      partVertStart[partIndex] = vi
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
        u8[byteOff + 43] = partId
      }
      partVertEnd[partIndex] = vi
    }
    if (curPartId >= 0 && ii > curRangeFirst) {
      partRanges.push({ partId: curPartId, paneId: curPaneId, first: curRangeFirst, count: ii - curRangeFirst })
    }
    if (isUnderstructure && curRevealBit !== 0 && ii > curUnderFirst) {
      understructureRanges.push({ revealBit: curRevealBit, deformWithCrashGrid: true, first: curUnderFirst, count: ii - curUnderFirst })
    }
    if (!group.glass && !group.cabin) shadowCount = ii
    return {
      glass: group.glass,
      cabin: group.cabin,
      tex: group.tex,
      first,
      count: ii - first,
      partRanges,
      ...(isUnderstructure ? { understructureRanges } : {}),
    }
  })

  need(ii === nidx && vi === nverts, 'incomplete vertex/index packing')
  if (!isUnderstructure && bindPanelMountedRearLamps(geo, indices, rig) > 0) {
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi]
      if (part.partId !== SCULPTED_PART_ID.LAMPS_REAR || part.bone !== SCULPTED_BONE.BODY) continue
      const v0 = partVertStart[pi]
      const v1 = partVertEnd[pi]
      if (v1 <= v0) continue
      const firstBone = u8[v0 * SCULPTED_VERTEX_STRIDE + 40]
      if (firstBone === SCULPTED_BONE.BODY) continue
      let uniform = true
      for (let k = v0 + 1; k < v1; k++) {
        if (u8[k * SCULPTED_VERTEX_STRIDE + 40] !== firstBone) {
          uniform = false
          break
        }
      }
      if (uniform) parts[pi] = { ...part, bone: firstBone }
    }
  }
  const rows = Float32Array.from(records)
  const plated = options.plates && !isUnderstructure
    ? withPlates({ geo, indices, batches }, rows, materials, options.plates, tierKind === 'coarse' ? 1 : 2)
    : { geo, indices, batches, mats: rows, materials }
  const geometryMs = performance.now() - start
  const images = await decodeImagesPromise

  return {
    info: {
      sha256,
      sceneName: scene.name ?? '',
      tierKind,
      bytes: buffer.byteLength,
      vertices: plated.geo.byteLength / SCULPTED_VERTEX_STRIDE,
      triangles: plated.indices.length / 3,
      counts,
      shadowTriangles: shadowCount / 3,
      batches: plated.batches.length,
      primitives: parts.length,
      nodes: nodeNames.length,
      materials: plated.materials.length,
      textures: images.length,
      rigPresentMask,
      missingBones,
      hasInterior,
      hasGlass,
      hasCabinControls,
      hasSeparateRotors,
      wheelbaseMeters: decodedWheelbase,
      geometryMs,
      decodeMs: performance.now() - start,
    },
    ...plated,
    rig,
    parts,
    images,
    shadowCount,
    ...(isUnderstructure ? {
      understructureAnchors: {
        radiatorAnchor: underRadiatorAnchor,
        engineBaySteamAnchor: underEngineBayAnchor,
      },
    } : {}),
  }
}

const REAR_LAMP_SHELL_CELL_M = 0.05
const REAR_LAMP_CLUSTER_CELL_M = 0.06
const REAR_LAMP_SEARCH_RADIUS_M = 0.12
const REAR_LAMP_SEARCH_RADIUS_SQ = REAR_LAMP_SEARCH_RADIUS_M * REAR_LAMP_SEARCH_RADIUS_M
const REAR_LAMP_PROPAGATE_RADIUS_M = 0.18
const REAR_LAMP_PROPAGATE_RADIUS_SQ = REAR_LAMP_PROPAGATE_RADIUS_M * REAR_LAMP_PROPAGATE_RADIUS_M
const REAR_LAMP_CELL_BIAS = 512
const REAR_LAMP_CELL_MAX = 1023
const REAR_LAMP_CELL_CAP = 6
const REAR_LAMP_SAMPLE_LIMIT = 240
const REAR_LAMP_TIE_EPS_M = 1e-4
const REAR_LAMP_TAILGATE_PRIMARY_AREA_FRAC = 0.08
const REAR_LAMP_SEAM_SCAN_BACK_M = 0.04
const REAR_LAMP_SEAM_SCAN_AHEAD_M = 0.01
const REAR_LAMP_SEAM_SCAN_STEP_M = 0.002
const REAR_LAMP_SEAM_STRADDLE_PAD_M = 0.005

function packSpatialCell(cx: number, cy: number, cz: number): number {
  const bx = cx + REAR_LAMP_CELL_BIAS
  const by = cy + REAR_LAMP_CELL_BIAS
  const bz = cz + REAR_LAMP_CELL_BIAS
  if (bx < 0 || bx > REAR_LAMP_CELL_MAX || by < 0 || by > REAR_LAMP_CELL_MAX || bz < 0 || bz > REAR_LAMP_CELL_MAX) {
    return -1
  }
  return bx + by * 1024 + bz * 1048576
}

function ufFind(parent: Int32Array, x: number): number {
  let root = x
  while (parent[root] !== root) root = parent[root]
  let cur = x
  while (parent[cur] !== root) {
    const next = parent[cur]
    parent[cur] = root
    cur = next
  }
  return root
}

function ufUnion(parent: Int32Array, a: number, b: number): void {
  const ra = ufFind(parent, a)
  const rb = ufFind(parent, b)
  if (ra !== rb) parent[rb] = ra
}

interface LampClusterBuild {
  readonly vertCell: Int32Array
  readonly parent: Int32Array
  readonly groups: Map<number, number[]>
}

/**
 * Detects a split-tailgate rear lamp seam near the primary tailgate lateral edge (`tgMaxAbsZ`):
 * returns the lateral `|z|` cut plane when substantial `BODY`-bound `LAMPS_REAR` geometry sits
 * on both sides of the liftgate edge and `< 2%` of lamp vertices belong to triangle-connected
 * components straddling the cut. Returns `0` when rear lamps do not split across a tailgate seam.
 */
function findTailgateLampSeamZ(
  f32: Float32Array,
  u8: Uint8Array,
  nverts: number,
  indices: Uint32Array,
  tgMaxAbsZ: number,
): number {
  if (!(tgMaxAbsZ > 0.1)) return 0
  let lampVerts = 0
  let minLampAbsZ = Infinity
  let maxLampAbsZ = 0
  for (let vi = 0; vi < nverts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[bo + 40] !== SCULPTED_BONE.BODY) continue
    const az = Math.abs(f32[(bo >> 2) + 2])
    if (!Number.isFinite(az)) continue
    lampVerts++
    if (az < minLampAbsZ) minLampAbsZ = az
    if (az > maxLampAbsZ) maxLampAbsZ = az
  }
  if (lampVerts === 0) return 0
  // Require substantial lamp geometry both inboard and well outboard (> 5 cm) of the primary tailgate edge.
  if (!(minLampAbsZ < tgMaxAbsZ - 0.08 && maxLampAbsZ > tgMaxAbsZ + 0.05)) return 0

  const triParent = new Int32Array(nverts)
  for (let i = 0; i < nverts; i++) triParent[i] = i
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]
    const b = indices[i + 1]
    const c = indices[i + 2]
    if (u8[a * SCULPTED_VERTEX_STRIDE + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[a * SCULPTED_VERTEX_STRIDE + 40] !== SCULPTED_BONE.BODY) {
      continue
    }
    if (u8[b * SCULPTED_VERTEX_STRIDE + 43] === SCULPTED_PART_ID.LAMPS_REAR && u8[b * SCULPTED_VERTEX_STRIDE + 40] === SCULPTED_BONE.BODY) {
      ufUnion(triParent, a, b)
    }
    if (u8[c * SCULPTED_VERTEX_STRIDE + 43] === SCULPTED_PART_ID.LAMPS_REAR && u8[c * SCULPTED_VERTEX_STRIDE + 40] === SCULPTED_BONE.BODY) {
      ufUnion(triParent, a, c)
    }
  }

  interface CompSpan {
    n: number
    az0: number
    az1: number
    zSum: number
  }
  const comps = new Map<number, CompSpan>()
  for (let vi = 0; vi < nverts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[bo + 40] !== SCULPTED_BONE.BODY) continue
    const az = Math.abs(f32[(bo >> 2) + 2])
    if (!Number.isFinite(az)) continue
    const root = ufFind(triParent, vi)
    let span = comps.get(root)
    if (!span) {
      span = { n: 0, az0: Infinity, az1: 0, zSum: 0 }
      comps.set(root, span)
    }
    span.n++
    if (az < span.az0) span.az0 = az
    if (az > span.az1) span.az1 = az
    span.zSum += az
  }

  const compList = Array.from(comps.values())
  const lo = Math.max(0.1, tgMaxAbsZ - REAR_LAMP_SEAM_SCAN_BACK_M)
  const hi = tgMaxAbsZ + REAR_LAMP_SEAM_SCAN_AHEAD_M
  let bestZ = 0
  let bestScore = Infinity
  let bestStraddle = Infinity
  for (let z = lo; z <= hi + 1e-6; z += REAR_LAMP_SEAM_SCAN_STEP_M) {
    let straddleVerts = 0
    let inVerts = 0
    let outVerts = 0
    let nearVerts = 0
    for (let i = 0; i < compList.length; i++) {
      const c = compList[i]
      if (c.az0 < z - REAR_LAMP_SEAM_STRADDLE_PAD_M && c.az1 > z + REAR_LAMP_SEAM_STRADDLE_PAD_M) {
        straddleVerts += c.n
      } else if (c.zSum / c.n < z) {
        inVerts += c.n
      } else {
        outVerts += c.n
      }
      if (c.az0 < z && c.az1 > z) nearVerts += c.n
    }
    if (inVerts < lampVerts * 0.12 || outVerts < lampVerts * 0.12) continue
    const score = straddleVerts * 10 + nearVerts
    if (score < bestScore) {
      bestScore = score
      bestZ = z
      bestStraddle = straddleVerts
    }
  }
  return bestZ > 0 && bestStraddle <= lampVerts * 0.02 ? bestZ : 0
}

function clusterBodyRearLampVertices(
  f32: Float32Array,
  u8: Uint8Array,
  nverts: number,
  indices: Uint32Array,
  seamZ = 0,
): LampClusterBuild | null {
  // When a split-tailgate seam exists, classify every triangle-connected component to one side of the seam
  // first so spatial cell adjacency never bridges across the liftgate shut line.
  const vertSide = seamZ > 0 ? new Uint8Array(nverts) : null
  if (vertSide) {
    const triParent = new Int32Array(nverts)
    for (let i = 0; i < nverts; i++) triParent[i] = i
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const a = indices[i]
      const b = indices[i + 1]
      const c = indices[i + 2]
      if (u8[a * SCULPTED_VERTEX_STRIDE + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[a * SCULPTED_VERTEX_STRIDE + 40] !== SCULPTED_BONE.BODY) {
        continue
      }
      if (u8[b * SCULPTED_VERTEX_STRIDE + 43] === SCULPTED_PART_ID.LAMPS_REAR && u8[b * SCULPTED_VERTEX_STRIDE + 40] === SCULPTED_BONE.BODY) {
        ufUnion(triParent, a, b)
      }
      if (u8[c * SCULPTED_VERTEX_STRIDE + 43] === SCULPTED_PART_ID.LAMPS_REAR && u8[c * SCULPTED_VERTEX_STRIDE + 40] === SCULPTED_BONE.BODY) {
        ufUnion(triParent, a, c)
      }
    }
    const compStats = new Map<number, { n: number; zSum: number }>()
    for (let vi = 0; vi < nverts; vi++) {
      const bo = vi * SCULPTED_VERTEX_STRIDE
      if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[bo + 40] !== SCULPTED_BONE.BODY) continue
      const az = Math.abs(f32[(bo >> 2) + 2])
      if (!Number.isFinite(az)) continue
      const root = ufFind(triParent, vi)
      let st = compStats.get(root)
      if (!st) {
        st = { n: 0, zSum: 0 }
        compStats.set(root, st)
      }
      st.n++
      st.zSum += az
    }
    for (let vi = 0; vi < nverts; vi++) {
      const bo = vi * SCULPTED_VERTEX_STRIDE
      if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[bo + 40] !== SCULPTED_BONE.BODY) continue
      const st = compStats.get(ufFind(triParent, vi))
      if (st && st.n > 0) vertSide[vi] = st.zSum / st.n < seamZ ? 0 : 1
    }
  }

  const cellToId = new Map<number, number>()
  const cellCoords: number[] = []
  const vertCell = new Int32Array(nverts)
  vertCell.fill(-1)
  let lampVertCount = 0

  for (let vi = 0; vi < nverts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    if (u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR || u8[bo + 40] !== SCULPTED_BONE.BODY) continue
    const fo = bo >> 2
    const x = f32[fo], y = f32[fo + 1], z = f32[fo + 2]
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
    const cx = Math.floor(x / REAR_LAMP_CLUSTER_CELL_M)
    const cy = Math.floor(y / REAR_LAMP_CLUSTER_CELL_M)
    const cz = Math.floor(z / REAR_LAMP_CLUSTER_CELL_M)
    const baseKey = packSpatialCell(cx, cy, cz)
    if (baseKey < 0) continue
    const side = vertSide ? vertSide[vi] : 0
    const key = baseKey * 2 + side
    let cid = cellToId.get(key)
    if (cid === undefined) {
      cid = cellCoords.length / 4
      cellToId.set(key, cid)
      cellCoords.push(cx, cy, cz, side)
    }
    vertCell[vi] = cid
    lampVertCount++
  }
  if (lampVertCount === 0) return null

  const numCells = cellCoords.length / 4
  const parent = new Int32Array(numCells)
  for (let i = 0; i < numCells; i++) parent[i] = i

  // Group multi-layer lamp stacks (housing + reflector + light pipe + lens) within 3x3x3 same-side adjacent cells.
  for (let cid = 0; cid < numCells; cid++) {
    const cx = cellCoords[cid * 4]
    const cy = cellCoords[cid * 4 + 1]
    const cz = cellCoords[cid * 4 + 2]
    const side = cellCoords[cid * 4 + 3]
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue
          const nk = packSpatialCell(cx + dx, cy + dy, cz + dz)
          if (nk < 0) continue
          const nid = cellToId.get(nk * 2 + side)
          if (nid !== undefined) ufUnion(parent, cid, nid)
        }
      }
    }
  }

  // Guarantee triangle integrity: never split a single triangle across two different bones.
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const c0 = vertCell[indices[i]]
    const c1 = vertCell[indices[i + 1]]
    const c2 = vertCell[indices[i + 2]]
    if (c0 >= 0 && c1 >= 0 && c0 !== c1) ufUnion(parent, c0, c1)
    if (c0 >= 0 && c2 >= 0 && c0 !== c2) ufUnion(parent, c0, c2)
    if (c1 >= 0 && c2 >= 0 && c1 !== c2) ufUnion(parent, c1, c2)
  }

  const groups = new Map<number, number[]>()
  for (let vi = 0; vi < nverts; vi++) {
    const cid = vertCell[vi]
    if (cid < 0) continue
    const root = ufFind(parent, cid)
    let list = groups.get(root)
    if (!list) {
      list = []
      groups.set(root, list)
    }
    list.push(vi)
  }
  return { vertCell, parent, groups }
}

/**
 * Vehicle-agnostic post-decode binding for rear lamp sub-assemblies (`SCULPTED_PART_ID.LAMPS_REAR`)
 * physically embedded inside an articulated `PANEL_REAR_BUMPER` (bone 21) or `PANEL_TAILGATE` (bone 23).
 * Filters tailgate voting shells to primary sheet-metal/glass components (ignoring stray thin gaskets or
 * flank vents), detects split-tailgate lamp seams so outer quarter-panel lamps stay on `BODY` while
 * inner liftgate lamps bind to `PANEL_TAILGATE`, and guarantees 0 split triangles while preserving
 * `partId = LAMPS_REAR` for lamp optics and lens-cracking shaders. Returns the number of rebound vertices.
 */
export function bindPanelMountedRearLamps(
  geo: ArrayBuffer,
  indices: Uint32Array,
  rig?: readonly SculptedRigBone[] | null,
): number {
  return bindPanelMountedRearLampsInternal(geo, indices, rig).rebound
}

function bindPanelMountedRearLampsInternal(
  geo: ArrayBuffer,
  indices: Uint32Array,
  rig?: readonly SculptedRigBone[] | null,
): { readonly rebound: number; readonly seamZ: number } {
  const hasRearBumperBone = rig ? Boolean(rig[SCULPTED_BONE.PANEL_REAR_BUMPER]?.present) : true
  const hasTailgateBone = rig ? Boolean(rig[SCULPTED_BONE.PANEL_TAILGATE]?.present) : true
  if (!hasRearBumperBone && !hasTailgateBone) return { rebound: 0, seamZ: 0 }

  const nverts = Math.floor(geo.byteLength / SCULPTED_VERTEX_STRIDE)
  if (nverts <= 0) return { rebound: 0, seamZ: 0 }
  const f32 = new Float32Array(geo)
  const u8 = new Uint8Array(geo)

  // Fast pass: compute AABB of BODY-bound LAMPS_REAR and verify at least one rear panel vertex exists.
  let lampCount = 0
  let panelCount = 0
  let hasTailgateShellVerts = false
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let vi = 0; vi < nverts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    const bone = u8[bo + 40]
    const partId = u8[bo + 43]
    if (partId === SCULPTED_PART_ID.LAMPS_REAR && bone === SCULPTED_BONE.BODY) {
      const fo = bo >> 2
      const x = f32[fo], y = f32[fo + 1], z = f32[fo + 2]
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      lampCount++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    } else if (hasRearBumperBone && bone === SCULPTED_BONE.PANEL_REAR_BUMPER) {
      panelCount++
    } else if (hasTailgateBone && (bone === SCULPTED_BONE.PANEL_TAILGATE || bone === SCULPTED_BONE.PANEL_AUX)) {
      panelCount++
      hasTailgateShellVerts = true
    }
  }
  if (lampCount === 0 || panelCount === 0) return { rebound: 0, seamZ: 0 }

  // Identify primary TAILGATE shell connected components (>= 8% of largest component area) so tiny stray
  // gasket/outlet slivers tagged TAILGATE cannot pull BODY quarter-panel lamps onto bone 23.
  let tgParent: Int32Array | null = null
  let tgCompArea: Map<number, number> | null = null
  let tgMaxArea = 0
  let tgMaxAbsZ = 0
  if (hasTailgateShellVerts) {
    tgParent = new Int32Array(nverts)
    for (let i = 0; i < nverts; i++) tgParent[i] = i
    const isTgShell = (vi: number): boolean => {
      const bo = vi * SCULPTED_VERTEX_STRIDE
      const bone = u8[bo + 40]
      return (bone === SCULPTED_BONE.PANEL_TAILGATE || bone === SCULPTED_BONE.PANEL_AUX) &&
        u8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR
    }
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2]
      if (!isTgShell(a)) continue
      if (isTgShell(b)) ufUnion(tgParent, a, b)
      if (isTgShell(c)) ufUnion(tgParent, a, c)
    }
    tgCompArea = new Map()
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2]
      if (!isTgShell(a)) continue
      const root = ufFind(tgParent, a)
      const oa = (a * SCULPTED_VERTEX_STRIDE) >> 2
      const ob = (b * SCULPTED_VERTEX_STRIDE) >> 2
      const oc = (c * SCULPTED_VERTEX_STRIDE) >> 2
      const ux = f32[ob] - f32[oa], uy = f32[ob + 1] - f32[oa + 1], uz = f32[ob + 2] - f32[oa + 2]
      const vx = f32[oc] - f32[oa], vy = f32[oc + 1] - f32[oa + 1], vz = f32[oc + 2] - f32[oa + 2]
      const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
      if (!Number.isFinite(area)) continue
      const next = (tgCompArea.get(root) ?? 0) + area
      tgCompArea.set(root, next)
      if (next > tgMaxArea) tgMaxArea = next
    }
  }

  minX -= REAR_LAMP_SEARCH_RADIUS_M
  minY -= REAR_LAMP_SEARCH_RADIUS_M
  minZ -= REAR_LAMP_SEARCH_RADIUS_M
  maxX += REAR_LAMP_SEARCH_RADIUS_M
  maxY += REAR_LAMP_SEARCH_RADIUS_M
  maxZ += REAR_LAMP_SEARCH_RADIUS_M

  // Index nearby shell vertices into 3 owner buckets: 0 = BODY, 1 = REAR_BUMPER, 2 = primary TAILGATE.
  const shellBuckets: readonly [Map<number, number[]>, Map<number, number[]>, Map<number, number[]>] = [
    new Map(),
    new Map(),
    new Map(),
  ]
  for (let vi = 0; vi < nverts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    const bone = u8[bo + 40]
    const partId = u8[bo + 43]
    let owner = -1
    if (bone === SCULPTED_BONE.BODY && partId === SCULPTED_PART_ID.BODY) {
      owner = 0
    } else if (hasRearBumperBone && bone === SCULPTED_BONE.PANEL_REAR_BUMPER && partId !== SCULPTED_PART_ID.LAMPS_REAR) {
      owner = 1
    } else if (
      hasTailgateBone &&
      (bone === SCULPTED_BONE.PANEL_TAILGATE || bone === SCULPTED_BONE.PANEL_AUX) &&
      partId !== SCULPTED_PART_ID.LAMPS_REAR
    ) {
      const keep = !tgParent || !tgCompArea || tgMaxArea === 0 ||
        (tgCompArea.get(ufFind(tgParent, vi)) ?? 0) >= tgMaxArea * REAR_LAMP_TAILGATE_PRIMARY_AREA_FRAC
      if (keep) {
        owner = 2
        const az = Math.abs(f32[(bo >> 2) + 2])
        if (Number.isFinite(az) && az > tgMaxAbsZ) tgMaxAbsZ = az
      }
    }
    if (owner < 0) continue

    const fo = bo >> 2
    const x = f32[fo], y = f32[fo + 1], z = f32[fo + 2]
    if (x < minX || x > maxX || y < minY || y > maxY || z < minZ || z > maxZ) continue
    const key = packSpatialCell(
      Math.floor(x / REAR_LAMP_SHELL_CELL_M),
      Math.floor(y / REAR_LAMP_SHELL_CELL_M),
      Math.floor(z / REAR_LAMP_SHELL_CELL_M),
    )
    if (key < 0) continue
    const map = shellBuckets[owner]
    let pts = map.get(key)
    if (!pts) {
      pts = []
      map.set(key, pts)
    }
    if (pts.length < REAR_LAMP_CELL_CAP * 3) pts.push(x, y, z)
  }
  if (shellBuckets[1].size === 0 && shellBuckets[2].size === 0) return { rebound: 0, seamZ: 0 }

  const seamZ = findTailgateLampSeamZ(f32, u8, nverts, indices, tgMaxAbsZ)
  const clustered = clusterBodyRearLampVertices(f32, u8, nverts, indices, seamZ)
  if (!clustered) return { rebound: 0, seamZ }

  const nearestDistSq = (owner: 0 | 1 | 2, x: number, y: number, z: number): number => {
    const map = shellBuckets[owner]
    if (map.size === 0) return Infinity
    const cx = Math.floor(x / REAR_LAMP_SHELL_CELL_M)
    const cy = Math.floor(y / REAR_LAMP_SHELL_CELL_M)
    const cz = Math.floor(z / REAR_LAMP_SHELL_CELL_M)
    let best = Infinity
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          const nk = packSpatialCell(cx + dx, cy + dy, cz + dz)
          if (nk < 0) continue
          const pts = map.get(nk)
          if (!pts) continue
          for (let p = 0; p < pts.length; p += 3) {
            const rx = pts[p] - x
            const ry = pts[p + 1] - y
            const rz = pts[p + 2] - z
            const d2 = rx * rx + ry * ry + rz * rz
            if (d2 < best) best = d2
          }
        }
      }
    }
    return best
  }

  let rebound = 0
  for (const verts of clustered.groups.values()) {
    let wBody = 0
    let wBumper = 0
    let wTailgate = 0
    const step = Math.max(1, Math.floor(verts.length / REAR_LAMP_SAMPLE_LIMIT))
    for (let i = 0; i < verts.length; i += step) {
      const fo = (verts[i] * SCULPTED_VERTEX_STRIDE) >> 2
      const x = f32[fo], y = f32[fo + 1], z = f32[fo + 2]
      const d0 = nearestDistSq(0, x, y, z)
      const d1 = nearestDistSq(1, x, y, z)
      const d2 = nearestDistSq(2, x, y, z)
      const bestSq = Math.min(d0, d1, d2)
      if (bestSq > REAR_LAMP_SEARCH_RADIUS_SQ) continue
      const r0 = Math.sqrt(d0)
      const r1 = Math.sqrt(d1)
      const r2 = Math.sqrt(d2)
      // Tie-break strictly in favor of BODY so coinciding synthetic meshes never spuriously rebind.
      if (r0 <= r1 + REAR_LAMP_TIE_EPS_M && r0 <= r2 + REAR_LAMP_TIE_EPS_M) {
        wBody++
      } else if (r1 <= r2) {
        wBumper++
      } else {
        wTailgate++
      }
    }
    const total = wBody + wBumper + wTailgate
    if (total === 0) continue
    const targetBone = wBumper >= wTailgate ? SCULPTED_BONE.PANEL_REAR_BUMPER : SCULPTED_BONE.PANEL_TAILGATE
    const bestVotes = Math.max(wBumper, wTailgate)
    if (bestVotes >= total * 0.55 && bestVotes > wBody * 1.5) {
      for (let i = 0; i < verts.length; i++) {
        u8[verts[i] * SCULPTED_VERTEX_STRIDE + 40] = targetBone
      }
      rebound += verts.length
    }
  }
  return { rebound, seamZ }
}

/**
 * Propagates resolved rear-lamp panel bone bindings from a higher-detail VLOD tier (L1) onto
 * decimated coarser tiers (L2..L4) so rear lamps keep 100% LOD-consistent bone ownership across
 * every LOD transition even when coarse geometry drops detail.
 */
function propagateRearLampBonesFromTier(
  srcGeo: ArrayBuffer,
  dstGeo: ArrayBuffer,
  dstIndices: Uint32Array,
  seamZ = 0,
): number {
  const dstVerts = Math.floor(dstGeo.byteLength / SCULPTED_VERTEX_STRIDE)
  if (dstVerts <= 0) return 0
  const dstF32 = new Float32Array(dstGeo)
  const dstU8 = new Uint8Array(dstGeo)
  const clustered = clusterBodyRearLampVertices(dstF32, dstU8, dstVerts, dstIndices, seamZ)
  if (!clustered) return 0

  const srcVerts = Math.floor(srcGeo.byteLength / SCULPTED_VERTEX_STRIDE)
  const srcF32 = new Float32Array(srcGeo)
  const srcU8 = new Uint8Array(srcGeo)
  const srcMap = new Map<number, number[]>()
  for (let vi = 0; vi < srcVerts; vi++) {
    const bo = vi * SCULPTED_VERTEX_STRIDE
    if (srcU8[bo + 43] !== SCULPTED_PART_ID.LAMPS_REAR) continue
    const bone = srcU8[bo + 40]
    if (bone !== SCULPTED_BONE.BODY && bone !== SCULPTED_BONE.PANEL_REAR_BUMPER && bone !== SCULPTED_BONE.PANEL_TAILGATE) {
      continue
    }
    const fo = bo >> 2
    const x = srcF32[fo], y = srcF32[fo + 1], z = srcF32[fo + 2]
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
    const key = packSpatialCell(
      Math.floor(x / REAR_LAMP_CLUSTER_CELL_M),
      Math.floor(y / REAR_LAMP_CLUSTER_CELL_M),
      Math.floor(z / REAR_LAMP_CLUSTER_CELL_M),
    )
    if (key < 0) continue
    let pts = srcMap.get(key)
    if (!pts) {
      pts = []
      srcMap.set(key, pts)
    }
    if (pts.length < REAR_LAMP_CELL_CAP * 4) pts.push(x, y, z, bone)
  }
  if (srcMap.size === 0) return 0

  let rebound = 0
  for (const verts of clustered.groups.values()) {
    let wBody = 0
    let wBumper = 0
    let wTailgate = 0
    const step = Math.max(1, Math.floor(verts.length / REAR_LAMP_SAMPLE_LIMIT))
    for (let i = 0; i < verts.length; i += step) {
      const fo = (verts[i] * SCULPTED_VERTEX_STRIDE) >> 2
      const x = dstF32[fo], y = dstF32[fo + 1], z = dstF32[fo + 2]
      const cx = Math.floor(x / REAR_LAMP_CLUSTER_CELL_M)
      const cy = Math.floor(y / REAR_LAMP_CLUSTER_CELL_M)
      const cz = Math.floor(z / REAR_LAMP_CLUSTER_CELL_M)
      let bestSq = REAR_LAMP_PROPAGATE_RADIUS_SQ
      let bestBone = -1
      for (let dx = -3; dx <= 3; dx++) {
        for (let dy = -3; dy <= 3; dy++) {
          for (let dz = -3; dz <= 3; dz++) {
            const nk = packSpatialCell(cx + dx, cy + dy, cz + dz)
            if (nk < 0) continue
            const pts = srcMap.get(nk)
            if (!pts) continue
            for (let p = 0; p < pts.length; p += 4) {
              const rx = pts[p] - x
              const ry = pts[p + 1] - y
              const rz = pts[p + 2] - z
              const d2 = rx * rx + ry * ry + rz * rz
              if (d2 <= bestSq) {
                bestSq = d2
                bestBone = pts[p + 3]
              }
            }
          }
        }
      }
      if (bestBone === SCULPTED_BONE.PANEL_REAR_BUMPER) wBumper++
      else if (bestBone === SCULPTED_BONE.PANEL_TAILGATE) wTailgate++
      else if (bestBone === SCULPTED_BONE.BODY) wBody++
    }
    const total = wBody + wBumper + wTailgate
    if (total === 0) continue
    const targetBone = wBumper >= wTailgate ? SCULPTED_BONE.PANEL_REAR_BUMPER : SCULPTED_BONE.PANEL_TAILGATE
    const bestVotes = Math.max(wBumper, wTailgate)
    if (bestVotes >= total * 0.5 && bestVotes > wBody) {
      for (let i = 0; i < verts.length; i++) {
        dstU8[verts[i] * SCULPTED_VERTEX_STRIDE + 40] = targetBone
      }
      rebound += verts.length
    }
  }
  return rebound
}

/** Adds the license plates of one tier: its rows go behind the material table, its triangles behind the index buffer. */
function withPlates<T extends Pick<SculptedCarDecoded, 'geo' | 'indices' | 'batches'>>(
  tier: T,
  mats: Float32Array,
  materials: readonly SculptedDecodedMaterial[],
  spec: SculptedCarPlateSpec,
  detail: 1 | 2,
): T & Pick<SculptedCarDecoded, 'mats' | 'materials'> {
  const table = appendPlateMaterials(mats, materials)
  need(table.materials.length <= 256, 'the license plates do not fit in the uint8 material table')
  return { ...appendPlateGeometry(tier, spec, table.first, detail), mats: table.mats, materials: table.materials }
}

interface VlodHeaderJson {
  readonly format?: string
  readonly name?: string
  readonly materialCount?: number
  readonly materialBytes?: number
  readonly materialFloats?: number
  readonly pngBytes?: number
  readonly geoDeflateOffset?: number
  readonly geoDeflateBytes?: number
  readonly geoRawBytes?: number
  readonly rig?: readonly {
    readonly index?: number
    readonly name?: string
    readonly pivot?: readonly number[]
    readonly axis?: readonly number[]
    readonly openRadians?: number
    readonly steerLimitRad?: number
    readonly present?: boolean
  }[]
  readonly materials?: readonly {
    readonly name?: string
    readonly tex?: readonly number[]
    readonly glass?: boolean
    readonly nearestMeta?: boolean
    readonly paint?: boolean
    readonly cabin?: boolean
    readonly opticalRole?: number
  }[]
  readonly images?: readonly {
    readonly name?: string
    readonly kind?: string
    readonly nearest?: boolean
    readonly clamp?: boolean
    readonly byteOffset: number
    readonly byteLength: number
  }[]
  readonly tiers?: readonly {
    readonly level: number
    readonly vertices: number
    readonly triangles: number
    readonly shadowCount?: number
    readonly counts?: { readonly exterior?: number; readonly interior?: number; readonly wheels?: number; readonly glass?: number }
    readonly geoOffset: number
    readonly geoBytes: number
    readonly idxOffset: number
    readonly idxBytes: number
    readonly batches: readonly {
      readonly glass?: boolean
      readonly cabin?: boolean
      readonly tex?: readonly number[]
      readonly first: number
      readonly count: number
      readonly partRanges?: readonly SculptedPartRange[]
    }[]
  }[]
}

function needVlod(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`SculptedCar VLOD1: ${reason}`)
}

/**
 * Decodes a `VLOD1` base container (`<id>_base.vlod`) holding tiers `L1..L4`, shared rig bones,
 * deduplicated PBR materials (upgraded seamlessly from 24-float v1 or 32-float extended records
 * into the frozen 32-float `SculptedMaterial` GPU layout), and shared mipmapped RGBA8 PNG textures.
 */
export async function decodeSculptedVlod(
  buffer: ArrayBuffer,
  options: SculptedVlodDecodeOptions = {},
): Promise<SculptedVlodDecoded> {
  const start = performance.now()
  needVlod(buffer.byteLength >= 20, 'truncated VLOD1 header')
  const view = new DataView(buffer)
  const magic = view.getUint32(0, true)
  const version = view.getUint32(4, true)
  const totalBytes = view.getUint32(8, true)
  const jsonLen = view.getUint32(12, true)
  const payloadLen = view.getUint32(16, true)
  needVlod(
    magic === VLOD_MAGIC && version === VLOD_VERSION && totalBytes === buffer.byteLength,
    'invalid VLOD1 header',
  )
  const payloadStart = 20 + jsonLen
  needVlod(jsonLen > 0 && payloadStart + payloadLen === buffer.byteLength, 'inconsistent VLOD1 payload bounds')

  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('')
  if (options.expectedSha256) {
    needVlod(sha256 === options.expectedSha256, `checksum mismatch: got ${sha256}, expected ${options.expectedSha256}`)
  }

  let header: VlodHeaderJson
  try {
    header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen))) as VlodHeaderJson
  } catch (err) {
    throw new Error(`SculptedCar VLOD1: invalid JSON header: ${err instanceof Error ? err.message : String(err)}`)
  }
  needVlod(header && header.format === 'VLOD1', 'header.format must be "VLOD1"')
  needVlod(Array.isArray(header.tiers) && header.tiers.length >= 4, 'VLOD1 must contain tiers L1..L4')
  needVlod(Array.isArray(header.rig) && header.rig.length >= SCULPTED_CORE_BONE_COUNT, 'VLOD1 missing core 16-bone rig')

  const geoDeflateOffset = Number(header.geoDeflateOffset ?? -1)
  const geoDeflateBytes = Number(header.geoDeflateBytes ?? 0)
  const geoRawBytes = Number(header.geoRawBytes ?? 0)
  const pngBytes = Number(header.pngBytes ?? 0)
  needVlod(
    Number.isInteger(pngBytes) && pngBytes >= 0 &&
    Number.isInteger(geoDeflateOffset) && geoDeflateOffset >= pngBytes &&
    Number.isInteger(geoDeflateBytes) && geoDeflateBytes > 0 &&
    geoDeflateOffset + geoDeflateBytes <= payloadLen &&
    Number.isInteger(geoRawBytes) && geoRawBytes > 0,
    'VLOD1 payload offsets exceed container bounds',
  )

  const headerImages = Array.isArray(header.images) ? header.images : []
  const pngJobs: Promise<SculptedDecodedImage[]> = Promise.all(
    headerImages.map(async (im, idx) => {
      needVlod(
        Number.isInteger(im.byteOffset) && im.byteOffset >= 0 &&
        Number.isInteger(im.byteLength) && im.byteLength > 0 &&
        im.byteOffset + im.byteLength <= payloadLen,
        `image[${idx}] out of VLOD1 payload bounds`,
      )
      const kind: TextureKind = im.kind === 'srgb' ? 'srgb' : im.kind === 'normal' ? 'normal' : 'linear'
      const src = new Uint8Array(buffer, payloadStart + im.byteOffset, im.byteLength)
      const dec = await decodePngRgba(src, kind === 'srgb', kind === 'normal', Boolean(im.nearest))
      return {
        ...dec,
        name: im.name ?? `vlod_image_${idx}`,
        kind,
        clamp: Boolean(im.clamp),
      }
    }),
  )

  const deflated = new Uint8Array(buffer, payloadStart + geoDeflateOffset, geoDeflateBytes)
  const inflatedStream = new Blob([deflated as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
  const raw = new Uint8Array(await new Response(inflatedStream).arrayBuffer())
  needVlod(raw.byteLength === geoRawBytes, `decompressed VLOD1 size mismatch (${raw.byteLength} vs ${geoRawBytes})`)

  const materialCount = Number(header.materialCount ?? 0)
  const materialBytes = Number(header.materialBytes ?? 0)
  needVlod(
    Number.isInteger(materialCount) && materialCount > 0 &&
    Number.isInteger(materialBytes) && materialBytes > 0 &&
    materialBytes <= geoRawBytes && (materialBytes & 3) === 0,
    'invalid VLOD1 material table bounds',
  )
  const floatsPerMat = materialBytes / (materialCount * 4)
  needVlod(
    floatsPerMat === VLOD_LEGACY_MATERIAL_FLOATS || floatsPerMat === SCULPTED_MATERIAL_FLOATS,
    `unsupported VLOD1 material float width ${floatsPerMat} (expected 24 or 32)`,
  )
  const rawMats = new Float32Array(raw.buffer, raw.byteOffset, materialCount * floatsPerMat)
  const mats = new Float32Array(materialCount * SCULPTED_MATERIAL_FLOATS)
  if (floatsPerMat === SCULPTED_MATERIAL_FLOATS) {
    mats.set(rawMats)
  } else {
    for (let mi = 0; mi < materialCount; mi++) {
      const srcOff = mi * VLOD_LEGACY_MATERIAL_FLOATS
      const dstOff = mi * SCULPTED_MATERIAL_FLOATS
      for (let k = 0; k < VLOD_LEGACY_MATERIAL_FLOATS; k++) {
        mats[dstOff + k] = rawMats[srcOff + k]
      }
    }
  }

  const headerMaterials = Array.isArray(header.materials) ? header.materials : null
  const materials: SculptedDecodedMaterial[] = Array.from({ length: materialCount }, (_, mi) => {
    const hm = headerMaterials?.[mi]
    const dstOff = mi * SCULPTED_MATERIAL_FLOATS
    const glass = hm?.glass !== undefined ? Boolean(hm.glass) : mats[dstOff + 13] > 0
    const paint = hm?.paint !== undefined ? Boolean(hm.paint) : mats[dstOff + 20] > 0.5
    const cabin = hm?.cabin !== undefined ? Boolean(hm.cabin) : mats[dstOff + 21] > 0.5
    const nearestMeta = hm?.nearestMeta !== undefined ? Boolean(hm.nearestMeta) : mats[dstOff + 22] > 0.5
    const opticalRole = hm?.opticalRole !== undefined ? hm.opticalRole : Math.round(mats[dstOff + 23])
    return {
      name: hm?.name ?? `vlod_mat_${mi}`,
      tex: Array.isArray(hm?.tex) ? hm.tex : [-1, -1, -1, -1, -1, -1],
      glass,
      nearestMeta,
      paint,
      cabin,
      opticalRole,
    }
  })

  const defaultDoorRad = Math.abs(options.defaultDoorOpenDegrees ?? 62) * Math.PI / 180
  const rig: SculptedRigBone[] = Array.from({ length: SCULPTED_BONE_COUNT }, (_, bi) => {
    const rb = header.rig?.[bi]
    const pivot: Vec3 = Array.isArray(rb?.pivot) && rb.pivot.length === 3
      ? [Number(rb.pivot[0]) || 0, Number(rb.pivot[1]) || 0, Number(rb.pivot[2]) || 0]
      : [0, 0, 0]
    const axis: Vec3 = Array.isArray(rb?.axis) && rb.axis.length === 3
      ? [Number(rb.axis[0]) || 0, Number(rb.axis[1]) || 0, Number(rb.axis[2]) || 0]
      : (bi === 4 || bi === 6 || bi === 8 || bi === 10 || (bi >= 16 && bi <= 19) ? [0, 0, -1] : [0, 1, 0])
    const isDoor = bi === SCULPTED_BONE.DOOR_FL || bi === SCULPTED_BONE.DOOR_FR
    const openRadians = typeof rb?.openRadians === 'number' && Number.isFinite(rb.openRadians)
      ? rb.openRadians
      : (isDoor ? defaultDoorRad : 0)
    const present = rb !== undefined && rb !== null
      ? (typeof rb.present === 'boolean' ? rb.present : true)
      : false
    return {
      index: bi,
      name: rb?.name ?? `Bone_${bi}`,
      pivot,
      axis,
      openRadians,
      ...(typeof rb?.steerLimitRad === 'number' && Number.isFinite(rb.steerLimitRad)
        ? { steerLimitRad: Math.abs(rb.steerLimitRad) } : {}),
      present,
    }
  })

  // Legacy VLOD1 packs baked emergency signal variants with `role = 3` (marker) and manifest `emissiveRgb`.
  // Upgrade matching vertices on decode to `STROBE_RED` (13) / `STROBE_BLUE` (14) without touching regular side markers.
  const strobeRules = (options.materials?.lampNodes ?? []).filter(
    (r): r is typeof r & { readonly role: 'strobe_red' | 'strobe_blue'; readonly emissiveRgb: Vec3 } =>
      (r.role === 'strobe_red' || r.role === 'strobe_blue') && r.emissiveRgb !== undefined,
  )
  let strobeRoleByMat: Uint8Array | null = null
  if (strobeRules.length > 0) {
    const table = new Uint8Array(materialCount)
    let matched = false
    for (let mi = 0; mi < materialCount; mi++) {
      if (materials[mi].opticalRole !== 0) continue
      const emOff = mi * SCULPTED_MATERIAL_FLOATS + SCULPTED_MATERIAL_LAYOUT.EMISSION_OFFSET
      const er = mats[emOff], eg = mats[emOff + 1], eb = mats[emOff + 2]
      for (let ri = 0; ri < strobeRules.length; ri++) {
        const rule = strobeRules[ri]
        const [rr, rg, rb] = rule.emissiveRgb
        if (Math.abs(er - rr) <= 1e-3 && Math.abs(eg - rg) <= 1e-3 && Math.abs(eb - rb) <= 1e-3) {
          table[mi] = rule.role === 'strobe_red' ? SCULPTED_LAMP_ROLE.STROBE_RED : SCULPTED_LAMP_ROLE.STROBE_BLUE
          matched = true
          break
        }
      }
    }
    if (matched) strobeRoleByMat = table
  }

  const seenLevels = new Set<number>()
  const tiers: SculptedVlodTierDecoded[] = []
  for (const t of header.tiers) {
    const level = Number(t.level)
    needVlod(Number.isInteger(level) && level >= 1 && level <= 4 && !seenLevels.has(level), `invalid or duplicate tier L${t.level}`)
    seenLevels.add(level)
    const vertices = Number(t.vertices)
    const triangles = Number(t.triangles)
    const geoOffset = Number(t.geoOffset)
    const geoBytes = Number(t.geoBytes)
    const idxOffset = Number(t.idxOffset)
    const idxBytes = Number(t.idxBytes)
    needVlod(
      Number.isInteger(vertices) && vertices > 0 &&
      Number.isInteger(triangles) && triangles > 0 &&
      Number.isInteger(geoOffset) && geoOffset >= 0 &&
      geoBytes === vertices * SCULPTED_VERTEX_STRIDE &&
      geoOffset + geoBytes <= geoRawBytes &&
      Number.isInteger(idxOffset) && idxOffset >= 0 &&
      idxBytes === triangles * 12 &&
      idxOffset + idxBytes <= geoRawBytes &&
      Array.isArray(t.batches) && t.batches.length > 0,
      `malformed VLOD1 tier L${level}`,
    )
    const geo = raw.buffer.slice(raw.byteOffset + geoOffset, raw.byteOffset + geoOffset + geoBytes)
    if (strobeRoleByMat) {
      const geoU8 = new Uint8Array(geo)
      for (let v = 0; v < vertices; v++) {
        const base = v * SCULPTED_VERTEX_STRIDE
        if (geoU8[base + 42] !== SCULPTED_LAMP_ROLE.MARKER) continue
        const matIdx = geoU8[base + 41]
        const upgraded = matIdx < strobeRoleByMat.length ? strobeRoleByMat[matIdx] : 0
        if (upgraded !== 0) geoU8[base + 42] = upgraded
      }
    }
    const idxBuf = raw.buffer.slice(raw.byteOffset + idxOffset, raw.byteOffset + idxOffset + idxBytes)
    const indices = new Uint32Array(idxBuf)
    const indexCount = triangles * 3
    const batches: SculptedDecodedBatch[] = (t.batches as NonNullable<VlodHeaderJson['tiers']>[number]['batches']).map((b, bi: number) => {
      needVlod(
        Number.isInteger(b.first) && b.first >= 0 &&
        Number.isInteger(b.count) && b.count > 0 &&
        b.first + b.count <= indexCount,
        `L${level} batch[${bi}] out of index bounds`,
      )
      const partRanges: SculptedPartRange[] = Array.isArray(b.partRanges) && b.partRanges.length > 0
        ? b.partRanges.map((pr: SculptedPartRange) => ({
            partId: Number(pr.partId) || 0,
            paneId: Number(pr.paneId) || 0,
            first: Number(pr.first) || 0,
            count: Number(pr.count) || 0,
          }))
        : [{ partId: 0, paneId: 0, first: b.first, count: b.count }]
      return {
        glass: Boolean(b.glass),
        cabin: Boolean(b.cabin),
        tex: Array.isArray(b.tex) ? b.tex : [-1, -1, -1, -1, -1, -1],
        first: b.first,
        count: b.count,
        partRanges,
      }
    })
    const shadowCount = Number.isInteger(t.shadowCount) && t.shadowCount! >= 0 && t.shadowCount! <= indexCount
      ? t.shadowCount!
      : batches.reduce((acc, b) => (!b.glass && !b.cabin ? Math.max(acc, b.first + b.count) : acc), 0)
    tiers.push({
      level,
      tierKind: level === 1 ? 'traffic' : 'coarse',
      vertices,
      triangles,
      shadowCount,
      counts: {
        exterior: Number(t.counts?.exterior ?? 0),
        interior: Number(t.counts?.interior ?? 0),
        wheels: Number(t.counts?.wheels ?? 0),
        glass: Number(t.counts?.glass ?? 0),
      },
      batches,
      geo,
      indices,
    })
  }
  for (let req = 1; req <= 4; req++) {
    needVlod(seenLevels.has(req), `missing required tier L${req}`)
  }
  tiers.sort((a, b) => a.level - b.level)
  if (rig[SCULPTED_BONE.PANEL_REAR_BUMPER]?.present || rig[SCULPTED_BONE.PANEL_TAILGATE]?.present) {
    const baseRes = bindPanelMountedRearLampsInternal(tiers[0].geo, tiers[0].indices, rig)
    if (baseRes.rebound > 0) {
      for (let ti = 1; ti < tiers.length; ti++) {
        propagateRearLampBonesFromTier(tiers[0].geo, tiers[ti].geo, tiers[ti].indices, baseRes.seamZ)
      }
    }
  }
  const table = options.plates ? appendPlateMaterials(mats, materials) : { mats, materials, first: 0 }
  needVlod(table.materials.length <= 256, 'the license plates do not fit in the uint8 material table')
  // Beside L0 in traffic a plate is legible; past L3 (450 m) it is under a pixel.
  const plated = options.plates
    ? tiers.map((t) => {
        const out = appendPlateGeometry(t, options.plates!, table.first, t.level === 1 ? 2 : t.level < 4 ? 1 : 0)
        return { ...out, vertices: out.geo.byteLength / SCULPTED_VERTEX_STRIDE, triangles: out.indices.length / 3 }
      })
    : tiers

  const geometryMs = performance.now() - start
  const images = await pngJobs
  return {
    kind: 'vlod',
    info: {
      sha256,
      name: typeof header.name === 'string' ? header.name : '',
      bytes: buffer.byteLength,
      materials: table.materials.length,
      textures: images.length,
      rigBones: header.rig.length,
      geometryMs,
      decodeMs: performance.now() - start,
      tiers: plated.map((t) => ({
        level: t.level,
        vertices: t.vertices,
        triangles: t.triangles,
        shadowTriangles: Math.round(t.shadowCount / 3),
        batches: t.batches.length,
        counts: t.counts,
      })),
    },
    rig,
    mats: table.mats,
    materials: table.materials,
    images,
    tiers: plated,
  }
}

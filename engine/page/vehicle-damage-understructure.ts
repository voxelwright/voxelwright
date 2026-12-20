// Vehicle-agnostic mechanical under-structure reveal, radiator/engine-bay effect anchors,
// and occupant cabin survival-envelope coherence for sculpted cars (#2188).
//
// Strictly vehicle-agnostic, zero DOM/WebGPU dependencies, zero Rust ABI changes, and
// zero steady-state per-frame allocations on hot paths. Consumed by `sculpted-car-runtime.ts`
// and `husk-street.ts` in Wave 4 integration.
import type { CoreSubset } from './core-abi.d.ts'
import {
  CRASH_IMPACT_FLOATS,
  CRASH_IMPACT_LANES,
  CRASH_MAX_IMPACTS,
  CRASH_MAX_WHEELS,
  CRASH_WHEEL_FLOATS,
  CRASH_WHEEL_LANES,
  ENGINE_FIRE,
  engineLevel,
  sampleCrashGrid,
  type CabinBox,
  type CrashGridShown,
  type CrashWheel,
  type DeformState,
} from './crash-field.ts'
import { FINE_LOOK_PER, HERO_ALL_PARTS } from './hero-limits.mjs'
import { HUSK_DOOR_OPEN_EPS } from './husk-car.ts'
import { SCULPTED_BONE, SCULPTED_PART_ID } from './sculpted-car-decode.ts'
import type { SculptedCarManifest, SculptedCarRigSpec, Vec3 } from './sculpted-car-manifest.ts'
import {
  detachedWheelCornersFromFeet,
  glbMetersToCrashFineCell,
  resolveSculptedScaleFit,
  SCULPTED_PANEL_INDEX,
  type SculptedScaleFitInput,
} from './vehicle-damage-map.ts'
import { PANEL_BUCKLE_START_HEALTH } from './vehicle-damage-panels.ts'
import { wheelHealthByCornerFromFeet } from './vehicle-damage-wheels.ts'
import { wasmPtr, wasmView } from './wasm.ts'

// ── Canonical 8 Under-Structure Reveal Zones & Thresholds ──────────────────

/** Canonical 8 mechanical under-structure reveal zones shared by manifests, GLB `extras.revealZone`, and culling. */
export const UNDERSTRUCTURE_REVEAL_ZONE_NAMES = Object.freeze([
  'front',
  'rear',
  'wheel_FL',
  'wheel_FR',
  'wheel_RL',
  'wheel_RR',
  'door_L',
  'door_R',
] as const)

export type UnderstructureRevealZoneName = (typeof UNDERSTRUCTURE_REVEAL_ZONE_NAMES)[number]

/** Zero-based index for each canonical under-structure reveal zone (`0..7`). */
export const UNDERSTRUCTURE_REVEAL_ZONE = Object.freeze({
  FRONT: 0,
  REAR: 1,
  WHEEL_FL: 2,
  WHEEL_FR: 3,
  WHEEL_RL: 4,
  WHEEL_RR: 5,
  DOOR_L: 6,
  DOOR_R: 7,
} as const)

/** 8-bit reveal mask bits (`0` = fully occluded intact fast path, `0xff` = all 8 zones revealed). */
export const UNDERSTRUCTURE_REVEAL_BIT = Object.freeze({
  NONE: 0,
  FRONT: 1 << UNDERSTRUCTURE_REVEAL_ZONE.FRONT,
  REAR: 1 << UNDERSTRUCTURE_REVEAL_ZONE.REAR,
  WHEEL_FL: 1 << UNDERSTRUCTURE_REVEAL_ZONE.WHEEL_FL,
  WHEEL_FR: 1 << UNDERSTRUCTURE_REVEAL_ZONE.WHEEL_FR,
  WHEEL_RL: 1 << UNDERSTRUCTURE_REVEAL_ZONE.WHEEL_RL,
  WHEEL_RR: 1 << UNDERSTRUCTURE_REVEAL_ZONE.WHEEL_RR,
  DOOR_L: 1 << UNDERSTRUCTURE_REVEAL_ZONE.DOOR_L,
  DOOR_R: 1 << UNDERSTRUCTURE_REVEAL_ZONE.DOOR_R,
  ALL: 0xff,
} as const)

const WHEEL_ZONE_BITS = Object.freeze([
  UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FL,
  UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FR,
  UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RL,
  UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RR,
] as const)

const WHEEL_PART_IDS = Object.freeze([
  [SCULPTED_PART_ID.WHEEL_FL, SCULPTED_PART_ID.TIRE_FL],
  [SCULPTED_PART_ID.WHEEL_FR, SCULPTED_PART_ID.TIRE_FR],
  [SCULPTED_PART_ID.WHEEL_RL, SCULPTED_PART_ID.TIRE_RL],
  [SCULPTED_PART_ID.WHEEL_RR, SCULPTED_PART_ID.TIRE_RR],
] as const)

/** Single-owner thresholds governing selective intact occlusion culling & instant under-structure reveal. */
export const UNDERSTRUCTURE_REVEAL_THRESHOLDS = Object.freeze({
  /** Matches `PANEL_BUCKLE_START_HEALTH` (`0.75`): reveal begins the instant a hood/bumper/tailgate/door unlatches or buckles. */
  panelHealthBelow: PANEL_BUCKLE_START_HEALTH,
  /** `DeformState.hoodDamage` onset revealing `front` well before steam (`0.25`) begins. */
  hoodDamageAt: 0.18,
  /** Authoritative coarse hull crush (10 cm body cells) revealing `front` or `rear` even before panel breakaway. */
  hullCrushCellsAt: 0.8,
  /** Authoritative `wheel_health[c]` ceiling below/at which heavy suspension buckling reveals `wheel_*`. */
  wheelHealthAtOrBelow: 0.35,
  /** Matches `HUSK_DOOR_OPEN_EPS` (`0.005` rad): opening a door exposes its jamb/sill immediately. */
  doorOpenRadAbove: HUSK_DOOR_OPEN_EPS,
} as const)

/** Single-owner `puffs.ts` engine steam/smoke/fire intensity thresholds aligned with `crash-field.ts`. */
export const UNDERSTRUCTURE_EFFECT_THRESHOLDS = Object.freeze({
  steamMin: 0.25,
  smokeMin: 0.52,
  fireMin: ENGINE_FIRE,
} as const)

/** Vehicle-agnostic proportional fallback anchor ratios inside a car's authored meter AABB (`+X` nose, `+Y` up). */
const FALLBACK_ANCHOR_RATIOS = Object.freeze({
  radiatorX: 0.915,
  radiatorY: 0.42,
  engineBayX: 0.82,
  engineBayY: 0.60,
})

/** Default coarse height/width ratios relative to authored length when only length is available. */
const DEFAULT_ASPECT_HEIGHT_OVER_LENGTH = 0.27
const DEFAULT_ASPECT_WIDTH_OVER_LENGTH = 0.39

/** Parses an untrusted `revealZone` string into a canonical `UnderstructureRevealZoneName`, or `null`. */
export function parseUnderstructureRevealZone(raw: unknown): UnderstructureRevealZoneName | null {
  if (typeof raw !== 'string') return null
  for (let i = 0; i < UNDERSTRUCTURE_REVEAL_ZONE_NAMES.length; i++) {
    if (UNDERSTRUCTURE_REVEAL_ZONE_NAMES[i] === raw) return UNDERSTRUCTURE_REVEAL_ZONE_NAMES[i]
  }
  return null
}

/** Returns the single-zone bit (`1 << index`) for a canonical reveal zone name. */
export function understructureRevealZoneBit(zone: UnderstructureRevealZoneName): number {
  switch (zone) {
    case 'front': return UNDERSTRUCTURE_REVEAL_BIT.FRONT
    case 'rear': return UNDERSTRUCTURE_REVEAL_BIT.REAR
    case 'wheel_FL': return UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FL
    case 'wheel_FR': return UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FR
    case 'wheel_RL': return UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RL
    case 'wheel_RR': return UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RR
    case 'door_L': return UNDERSTRUCTURE_REVEAL_BIT.DOOR_L
    case 'door_R': return UNDERSTRUCTURE_REVEAL_BIT.DOOR_R
    default: {
      const _exhaustive: never = zone
      return _exhaustive
    }
  }
}

// ── Under-Structure Sub-Mesh Metadata, GLB Reader & Crash-Grid Pipeline Mode ─

export interface UnderstructureSubmeshSpec {
  readonly name: string
  readonly revealZone: UnderstructureRevealZoneName
  readonly revealBit: number
  /** Mandatory `true`: under-structure geometry must deform with the car's `crashGrid` so it never pokes through crumpled skin. */
  readonly deformWithCrashGrid: true
  readonly componentGroup: string
  readonly triangles: number
  readonly primitives: number
}

export interface UnderstructureMetadata {
  readonly submeshes: readonly UnderstructureSubmeshSpec[]
  readonly zoneMaskPresent: number
  readonly totalTriangles: number
  readonly allDeformWithCrashGrid: boolean
  readonly radiatorAnchor: Vec3 | null
  readonly engineBaySteamAnchor: Vec3 | null
}

export interface UnderstructureDrawRange {
  readonly revealBit: number
  readonly deformWithCrashGrid: true
  readonly first: number
  readonly count: number
}

export interface UnderstructureVisibleSpan {
  first: number
  count: number
}

export type UnderstructurePipelineMode = 'culled' | 'undeformed' | 'crash_deformed'

function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    typeof v[1] === 'number' &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  )
}

function asVec3Copy(v: Vec3): [number, number, number] {
  return [v[0], v[1], v[2]]
}

function assertDeformWithCrashGrid(flag: unknown, label: string): asserts flag is true {
  if (flag !== true) {
    throw new Error(`Under-structure sub-mesh "${label}" must set deformWithCrashGrid: true`)
  }
}

/**
 * Parses and validates a sculpted vehicle under-structure manifest JSON.
 * Enforces `deformWithCrashGrid === true` on every mesh node.
 */
export function parseUnderstructureManifest(raw: unknown): UnderstructureMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Under-structure manifest must be a JSON object')
  }
  const obj = raw as Record<string, unknown>
  const output = obj.output && typeof obj.output === 'object' ? (obj.output as Record<string, unknown>) : null
  const stats = output?.stats && typeof output.stats === 'object' ? (output.stats as Record<string, unknown>) : null
  const rawNodes = Array.isArray(stats?.meshNodes)
    ? stats.meshNodes
    : Array.isArray(obj.meshNodes)
      ? obj.meshNodes
      : null
  if (!rawNodes || rawNodes.length === 0) {
    throw new Error('Under-structure manifest contains no meshNodes')
  }

  let radiatorAnchor: Vec3 | null = null
  let engineBaySteamAnchor: Vec3 | null = null
  const anchorsObj = obj.anchors && typeof obj.anchors === 'object' ? (obj.anchors as Record<string, unknown>) : null
  if (anchorsObj) {
    if (isFiniteVec3(anchorsObj.radiatorAnchor)) radiatorAnchor = asVec3Copy(anchorsObj.radiatorAnchor)
    if (isFiniteVec3(anchorsObj.engineBaySteamAnchor)) engineBaySteamAnchor = asVec3Copy(anchorsObj.engineBaySteamAnchor)
  }

  const submeshes: UnderstructureSubmeshSpec[] = []
  let zoneMaskPresent = 0
  let totalTriangles = 0

  for (let i = 0; i < rawNodes.length; i++) {
    const item = rawNodes[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Under-structure manifest meshNodes[${i}] must be an object`)
    }
    const rec = item as Record<string, unknown>
    const extras = rec.extras && typeof rec.extras === 'object' ? (rec.extras as Record<string, unknown>) : null
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `submesh_${i}`
    const zone = parseUnderstructureRevealZone(rec.revealZone ?? extras?.revealZone)
    if (!zone) {
      throw new Error(`Under-structure manifest node "${name}" has invalid revealZone`)
    }
    const deformFlag = extras?.deformWithCrashGrid ?? rec.deformWithCrashGrid
    assertDeformWithCrashGrid(deformFlag, name)

    const revealBit = understructureRevealZoneBit(zone)
    const triangles = typeof rec.triangles === 'number' && Number.isFinite(rec.triangles) && rec.triangles >= 0
      ? Math.round(rec.triangles)
      : 0
    const primitives = typeof rec.primitives === 'number' && Number.isFinite(rec.primitives) && rec.primitives >= 0
      ? Math.round(rec.primitives)
      : 0
    const componentGroup = typeof extras?.componentGroup === 'string' && extras.componentGroup
      ? extras.componentGroup
      : name

    if (!radiatorAnchor && isFiniteVec3(extras?.radiatorAnchor)) {
      radiatorAnchor = asVec3Copy(extras.radiatorAnchor)
    }
    if (!engineBaySteamAnchor && isFiniteVec3(extras?.engineBaySteamAnchor)) {
      engineBaySteamAnchor = asVec3Copy(extras.engineBaySteamAnchor)
    }

    zoneMaskPresent |= revealBit
    totalTriangles += triangles
    submeshes.push(Object.freeze({
      name,
      revealZone: zone,
      revealBit,
      deformWithCrashGrid: true,
      componentGroup,
      triangles,
      primitives,
    }))
  }

  return Object.freeze({
    submeshes: Object.freeze(submeshes),
    zoneMaskPresent,
    totalTriangles,
    allDeformWithCrashGrid: submeshes.length > 0,
    radiatorAnchor: radiatorAnchor ? Object.freeze(radiatorAnchor) : null,
    engineBaySteamAnchor: engineBaySteamAnchor ? Object.freeze(engineBaySteamAnchor) : null,
  })
}

const GLB_MAGIC = 0x46546c67 // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a // 'JSON'

interface GlbMat4 {
  readonly m: readonly number[]
}

const GLB_MAT4_ID: GlbMat4 = {
  m: [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ],
}

function glbTrsMat4(
  t: readonly number[] | undefined,
  r: readonly number[] | undefined,
  s: readonly number[] | undefined,
): GlbMat4 {
  const tx = t?.[0] ?? 0, ty = t?.[1] ?? 0, tz = t?.[2] ?? 0
  const sx = s?.[0] ?? 1, sy = s?.[1] ?? 1, sz = s?.[2] ?? 1
  const qx = r?.[0] ?? 0, qy = r?.[1] ?? 0, qz = r?.[2] ?? 0, qw = r?.[3] ?? 1
  const qLen = Math.hypot(qx, qy, qz, qw) || 1
  const x = qx / qLen, y = qy / qLen, z = qz / qLen, w = qw / qLen
  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  return {
    m: [
      (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0,
      (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0,
      (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0,
      tx, ty, tz, 1,
    ],
  }
}

function glbMulMat4(a: GlbMat4, b: GlbMat4): GlbMat4 {
  const am = a.m, bm = b.m
  const out = new Array<number>(16)
  for (let col = 0; col < 4; col++) {
    const b0 = bm[col * 4], b1 = bm[col * 4 + 1], b2 = bm[col * 4 + 2], b3 = bm[col * 4 + 3]
    out[col * 4] = am[0] * b0 + am[4] * b1 + am[8] * b2 + am[12] * b3
    out[col * 4 + 1] = am[1] * b0 + am[5] * b1 + am[9] * b2 + am[13] * b3
    out[col * 4 + 2] = am[2] * b0 + am[6] * b1 + am[10] * b2 + am[14] * b3
    out[col * 4 + 3] = am[3] * b0 + am[7] * b1 + am[11] * b2 + am[15] * b3
  }
  return { m: out }
}

/**
 * Parses an under-structure glTF 2.0 binary (`.glb`) JSON chunk with zero GPU dependencies:
 * extracts every sub-mesh's `revealZone`, enforces `deformWithCrashGrid === true`, counts triangles,
 * and reads `radiatorAnchor` & `engineBaySteamAnchor` from anchor nodes or `extras`.
 */
export function parseUnderstructureGlbMetadata(buffer: ArrayBuffer | Uint8Array): UnderstructureMetadata {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : new Uint8Array(buffer)
  if (bytes.byteLength < 20) {
    throw new Error('Under-structure GLB: truncated header')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = view.getUint32(0, true)
  const version = view.getUint32(4, true)
  const totalLength = view.getUint32(8, true)
  if (magic !== GLB_MAGIC || version !== 2 || totalLength > bytes.byteLength) {
    throw new Error('Under-structure GLB: invalid glTF 2.0 binary header')
  }
  const jsonLen = view.getUint32(12, true)
  const jsonType = view.getUint32(16, true)
  if (jsonType !== GLB_CHUNK_JSON || 20 + jsonLen > bytes.byteLength) {
    throw new Error('Under-structure GLB: invalid JSON chunk')
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Under-structure GLB: root JSON must be an object')
  }
  const doc = parsed as {
    readonly scene?: number
    readonly scenes?: readonly { readonly nodes?: readonly number[] }[]
    readonly nodes?: readonly {
      readonly name?: string
      readonly mesh?: number
      readonly children?: readonly number[]
      readonly translation?: readonly number[]
      readonly rotation?: readonly number[]
      readonly scale?: readonly number[]
      readonly matrix?: readonly number[]
      readonly extras?: Record<string, unknown>
    }[]
    readonly meshes?: readonly {
      readonly primitives?: readonly {
        readonly indices?: number
        readonly attributes?: Readonly<Record<string, number>>
        readonly mode?: number
      }[]
    }[]
    readonly accessors?: readonly { readonly count?: number }[]
  }
  const nodes = doc.nodes ?? []
  const meshes = doc.meshes ?? []
  const accessors = doc.accessors ?? []
  const sceneIdx = doc.scene ?? 0
  let rootIds: readonly number[]
  if (doc.scenes?.[sceneIdx]?.nodes) {
    rootIds = doc.scenes[sceneIdx].nodes!
  } else {
    const childIds = new Set<number>()
    for (let i = 0; i < nodes.length; i++) {
      const ch = nodes[i]?.children
      if (ch) {
        for (let j = 0; j < ch.length; j++) childIds.add(ch[j])
      }
    }
    const roots: number[] = []
    for (let i = 0; i < nodes.length; i++) {
      if (!childIds.has(i)) roots.push(i)
    }
    rootIds = roots
  }

  const submeshes: UnderstructureSubmeshSpec[] = []
  const seen = new Set<number>()
  let zoneMaskPresent = 0
  let totalTriangles = 0
  let radiatorAnchor: Vec3 | null = null
  let engineBaySteamAnchor: Vec3 | null = null
  let radiatorFromNode = false
  let engineBayFromNode = false

  const walk = (nodeIdx: number, parentMat: GlbMat4, inheritedDeform: boolean | undefined): void => {
    if (seen.has(nodeIdx)) throw new Error(`Under-structure GLB: duplicate or cyclic node ${nodeIdx}`)
    const node = nodes[nodeIdx]
    if (!node) throw new Error(`Under-structure GLB: missing node ${nodeIdx}`)
    seen.add(nodeIdx)
    const localMat = Array.isArray(node.matrix) && node.matrix.length === 16
      ? { m: node.matrix }
      : glbTrsMat4(node.translation, node.rotation, node.scale)
    const worldMat = glbMulMat4(parentMat, localMat)
    const worldPos: [number, number, number] = [worldMat.m[12], worldMat.m[13], worldMat.m[14]]
    const extras = node.extras
    const deformFlag = extras?.deformWithCrashGrid !== undefined ? extras.deformWithCrashGrid : inheritedDeform

    if (extras) {
      if (extras.anchorRole === 'radiatorAnchor' && isFiniteVec3(worldPos)) {
        radiatorAnchor = worldPos
        radiatorFromNode = true
      } else if (!radiatorFromNode && !radiatorAnchor && isFiniteVec3(extras.radiatorAnchor)) {
        radiatorAnchor = asVec3Copy(extras.radiatorAnchor)
      }
      if (extras.anchorRole === 'engineBaySteamAnchor' && isFiniteVec3(worldPos)) {
        engineBaySteamAnchor = worldPos
        engineBayFromNode = true
      } else if (!engineBayFromNode && !engineBaySteamAnchor && isFiniteVec3(extras.engineBaySteamAnchor)) {
        engineBaySteamAnchor = asVec3Copy(extras.engineBaySteamAnchor)
      }
    }

    if (node.mesh !== undefined) {
      const name = node.name ?? `node_${nodeIdx}`
      const zone = parseUnderstructureRevealZone(extras?.revealZone)
      if (!zone) {
        throw new Error(`Under-structure GLB mesh node "${name}" missing valid extras.revealZone`)
      }
      assertDeformWithCrashGrid(deformFlag, name)
      const mesh = meshes[node.mesh]
      if (!mesh || !Array.isArray(mesh.primitives)) {
        throw new Error(`Under-structure GLB node "${name}" references invalid mesh ${node.mesh}`)
      }
      let tris = 0
      for (let pi = 0; pi < mesh.primitives.length; pi++) {
        const prim = mesh.primitives[pi]
        if (prim.mode !== undefined && prim.mode !== 4) continue
        const count = prim.indices !== undefined
          ? (accessors[prim.indices]?.count ?? 0)
          : (prim.attributes?.POSITION !== undefined ? (accessors[prim.attributes.POSITION]?.count ?? 0) : 0)
        tris += Math.floor(count / 3)
      }
      const revealBit = understructureRevealZoneBit(zone)
      zoneMaskPresent |= revealBit
      totalTriangles += tris
      submeshes.push(Object.freeze({
        name,
        revealZone: zone,
        revealBit,
        deformWithCrashGrid: true,
        componentGroup: typeof extras?.componentGroup === 'string' && extras.componentGroup ? extras.componentGroup : name,
        triangles: tris,
        primitives: mesh.primitives.length,
      }))
    }

    const children = node.children
    if (children) {
      const nextInherited = typeof deformFlag === 'boolean' ? deformFlag : inheritedDeform
      for (let i = 0; i < children.length; i++) {
        walk(children[i], worldMat, nextInherited)
      }
    }
  }

  for (let i = 0; i < rootIds.length; i++) {
    walk(rootIds[i], GLB_MAT4_ID, undefined)
  }
  if (submeshes.length === 0) {
    throw new Error('Under-structure GLB contains no mesh sub-nodes')
  }
  return Object.freeze({
    submeshes: Object.freeze(submeshes),
    zoneMaskPresent,
    totalTriangles,
    allDeformWithCrashGrid: true,
    radiatorAnchor: radiatorAnchor ? Object.freeze(radiatorAnchor) : null,
    engineBaySteamAnchor: engineBaySteamAnchor ? Object.freeze(engineBaySteamAnchor) : null,
  })
}

/**
 * Selects only revealed under-structure sub-meshes into caller-owned `out` (zero allocations).
 * Intact fast path (`revealMask === 0`): clears `out` immediately (0 draw calls).
 */
export function selectUnderstructureSubmeshesInto<T extends Pick<UnderstructureSubmeshSpec, 'revealBit' | 'deformWithCrashGrid'>>(
  submeshes: readonly T[],
  revealMask: number,
  out: T[],
): T[] {
  out.length = 0
  const mask = revealMask & UNDERSTRUCTURE_REVEAL_BIT.ALL
  if (mask === 0) return out
  for (let i = 0; i < submeshes.length; i++) {
    const s = submeshes[i]
    if ((mask & s.revealBit) !== 0 && s.deformWithCrashGrid === true) {
      out.push(s)
    }
  }
  return out
}

/**
 * Coalesces contiguous visible under-structure index spans into caller-owned `out` (zero steady-state
 * allocations when reusing span objects). Intact fast path (`revealMask === 0`) emits 0 spans (0 draws).
 */
export function filterUnderstructureRangesInto(
  ranges: readonly UnderstructureDrawRange[],
  revealMask: number,
  out: UnderstructureVisibleSpan[],
): number {
  const mask = revealMask & UNDERSTRUCTURE_REVEAL_BIT.ALL
  if (mask === 0) {
    out.length = 0
    return 0
  }
  let written = 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.count <= 0 || !r.deformWithCrashGrid || (mask & r.revealBit) === 0) continue
    if (written > 0) {
      const prev = out[written - 1]
      if (prev.first + prev.count === r.first) {
        prev.count += r.count
        continue
      }
    }
    if (written < out.length) {
      out[written].first = r.first
      out[written].count = r.count
    } else {
      out.push({ first: r.first, count: r.count })
    }
    written++
  }
  out.length = written
  return written
}

/** Resolves the Wave 4 render pipeline mode for an under-structure mesh given `revealMask` and live `crashGrid` state. */
export function resolveUnderstructurePipelineMode(
  revealMask: number,
  hasCrashGrid: boolean,
): UnderstructurePipelineMode {
  if ((revealMask & UNDERSTRUCTURE_REVEAL_BIT.ALL) === 0) return 'culled'
  return hasCrashGrid ? 'crash_deformed' : 'undeformed'
}

// ── 1. Selective Intact Occlusion Culling & Reveal Mask ────────────────────

export interface UnderstructureRevealInput {
  /** Authoritative `vehicle.rs` 6-panel health `[frontBumper, rearBumper, hood, tailgate, doorL, doorR]` in `[0, 1]`. */
  readonly panelHealth?: ArrayLike<number> | null
  /** Alias matching `PhysicalVehicleDamage.panel_health`. */
  readonly panel_health?: ArrayLike<number> | null
  /** Authoritative 6-bit `vehicle.rs` detached panel bitmask (`0..5`). */
  readonly detachedPanels?: number
  /** Alias matching `PhysicalVehicleDamage.detached_panels`. */
  readonly detached_panels?: number
  /** 4-bit canonical sculpted detached wheel corner bitmask (`0: FL, 1: FR, 2: RL, 3: RR`). */
  readonly detachedWheels?: number
  /** Raw `PhysicalVehicleDamage.detached_wheels` bitmask indexed by `motor.feet` (remapped via `feet` when provided). */
  readonly detached_wheels?: number
  /** Canonical 4-corner wheel health `[FL, FR, RL, RR]` in `[0, 1]`. */
  readonly wheelHealth?: ArrayLike<number> | null
  /** Raw `PhysicalVehicleDamage.wheel_health` indexed by `motor.feet` (remapped via `feet` when provided). */
  readonly wheel_health?: ArrayLike<number> | null
  /** Optional `motor.feet` layout (`[{ at: [x, y, z] }]`) used to remap `motor.feet`-indexed `detached_wheels` / `wheel_health` into canonical `[FL, FR, RL, RR]` corners. */
  readonly feet?: readonly { readonly at: readonly [number, number, number] }[] | null
  /** Front-left (driver) door open angle in radians (`0` closed). */
  readonly doorFL?: number
  /** Front-right (passenger) door open angle in radians (`0` closed). */
  readonly doorFR?: number
  /** Front engine/bonnet crumple severity (`DeformState.hoodDamage`, `[0, 1]`). */
  readonly hoodDamage?: number
  /** Explicit front hull crush depth in 10 cm body cells (`>= 0`). */
  readonly frontCrushCells?: number
  /** Explicit rear hull crush depth in 10 cm body cells (`>= 0`). */
  readonly rearCrushCells?: number
  /** Authoritative `Hull::restore_crush` 6-face crush depths `[loX, loY, loZ, hiX, hiY, hiZ]` in 10 cm body cells. */
  readonly hullCrush?: ArrayLike<number> | null
  /** Alias matching `PhysicalVehicleDamage.hull_crush`. */
  readonly hull_crush?: ArrayLike<number> | null
  /** Vehicle forward axis (`0: +X, 1: -X, 2: +Z, 3: -Z`; defaults to `0`). */
  readonly front?: 0 | 1 | 2 | 3
  /** Optional `DeformState` subset supplying `hoodDamage` and `front` when not passed explicitly. */
  readonly deform?: Pick<DeformState, 'hoodDamage' | 'front'> | null
  /** Optional 32-bit sculpted `partMask` (`1` = visible, `0` = hidden; defaults to `HERO_ALL_PARTS`). */
  readonly partMask?: number
}

const finiteHealth = (arr: ArrayLike<number> | null | undefined, idx: number): number => {
  if (!arr || idx >= arr.length) return 1
  const v = arr[idx]
  return Number.isFinite(v) ? v : 1
}

const finiteNonNeg = (v: number | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0

const wheelHealthCornerScratch: [number, number, number, number] = [1, 1, 1, 1]

/**
 * Evaluates the 8-bit mechanical under-structure reveal mask (`0`..`0xff`) from live vehicle state.
 * Zero allocations.
 *
 * - **Intact fast path:** Returns `0` (`0` under-structure draw calls) when exterior panels, bumpers,
 *   doors, and wheels are intact and closed.
 * - **Instant reveal:** Reveals `front`, `rear`, `door_L`, `door_R`, and `wheel_FL/FR/RL/RR` the moment
 *   the covering panel/wheel unlatches, buckles, opens, crushes past threshold, or detaches.
 * - **Foot-order safety:** Raw `PhysicalVehicleDamage` snake_case fields (`detached_wheels`, `wheel_health`)
 *   are indexed by `motor.feet` (which may be rear-first) and are remapped into canonical `[FL, FR, RL, RR]`
 *   corners via `detachedWheelCornersFromFeet` / `wheelHealthByCornerFromFeet` whenever `feet` is provided.
 */
export function computeUnderstructureRevealMask(
  input: UnderstructureRevealInput | null | undefined,
): number {
  if (!input) return UNDERSTRUCTURE_REVEAL_BIT.NONE

  const frontAxis = (input.front ?? input.deform?.front ?? 0) & 3
  const feet = input.feet ?? undefined
  const panelHealth = input.panelHealth ?? input.panel_health ?? null
  const detachedPanels = (((input.detachedPanels ?? 0) | (input.detached_panels ?? 0)) & 0x3f) >>> 0
  const rawDetachedFeet = (input.detached_wheels ?? 0) & 0x0f
  const mappedDetachedFeet = rawDetachedFeet !== 0
    ? detachedWheelCornersFromFeet(rawDetachedFeet, feet, frontAxis)
    : 0
  const detachedWheels = (((input.detachedWheels ?? 0) & 0x0f) | mappedDetachedFeet) >>> 0

  let wheelHealth: ArrayLike<number> | null = input.wheelHealth ?? null
  if (input.wheel_health) {
    const mapped = wheelHealthByCornerFromFeet(wheelHealthCornerScratch, input.wheel_health, feet, frontAxis)
    if (wheelHealth) {
      for (let c = 0; c < 4; c++) {
        const canonical = finiteHealth(wheelHealth, c)
        if (canonical < mapped[c]) mapped[c] = canonical
      }
    }
    wheelHealth = mapped
  }
  const hullCrush = input.hullCrush ?? input.hull_crush ?? null
  const partMask = input.partMask !== undefined ? (input.partMask >>> 0) : (HERO_ALL_PARTS >>> 0)
  const partHidden = (~partMask) >>> 0

  const doorFL = finiteNonNeg(input.doorFL)
  const doorFR = finiteNonNeg(input.doorFR)
  const hoodDamage = finiteNonNeg(input.hoodDamage ?? input.deform?.hoodDamage)

  const frontFace = frontAxis === 0 ? 3 : frontAxis === 1 ? 0 : frontAxis === 2 ? 5 : 2
  const rearFace = frontAxis === 0 ? 0 : frontAxis === 1 ? 3 : frontAxis === 2 ? 2 : 5
  const frontCrush = Math.max(
    finiteNonNeg(input.frontCrushCells),
    hullCrush && hullCrush.length > frontFace ? finiteNonNeg(hullCrush[frontFace]) : 0,
  )
  const rearCrush = Math.max(
    finiteNonNeg(input.rearCrushCells),
    hullCrush && hullCrush.length > rearFace ? finiteNonNeg(hullCrush[rearFace]) : 0,
  )

  const T = UNDERSTRUCTURE_REVEAL_THRESHOLDS
  const P = SCULPTED_PANEL_INDEX
  let mask = 0

  // 1. Front engine bay / radiator / crash beam & frame rails
  const frontDetached = (detachedPanels & ((1 << P.FRONT_BUMPER) | (1 << P.HOOD))) !== 0
  const frontPartHidden =
    (partHidden & ((1 << SCULPTED_PART_ID.FRONT_BUMPER) | (1 << SCULPTED_PART_ID.HOOD))) !== 0
  if (
    frontDetached ||
    frontPartHidden ||
    finiteHealth(panelHealth, P.HOOD) < T.panelHealthBelow ||
    finiteHealth(panelHealth, P.FRONT_BUMPER) < T.panelHealthBelow ||
    hoodDamage >= T.hoodDamageAt ||
    frontCrush >= T.hullCrushCellsAt
  ) {
    mask |= UNDERSTRUCTURE_REVEAL_BIT.FRONT
  }

  // 2. Rear crash beam & trunk tub
  const rearDetached = (detachedPanels & ((1 << P.REAR_BUMPER) | (1 << P.TAILGATE))) !== 0
  const rearPartHidden =
    (partHidden & ((1 << SCULPTED_PART_ID.REAR_BUMPER) | (1 << SCULPTED_PART_ID.TAILGATE))) !== 0
  if (
    rearDetached ||
    rearPartHidden ||
    finiteHealth(panelHealth, P.REAR_BUMPER) < T.panelHealthBelow ||
    finiteHealth(panelHealth, P.TAILGATE) < T.panelHealthBelow ||
    rearCrush >= T.hullCrushCellsAt
  ) {
    mask |= UNDERSTRUCTURE_REVEAL_BIT.REAR
  }

  // 3. Left & right door jambs / sills
  const doorLHidden =
    (detachedPanels & (1 << P.DOOR_L)) !== 0 ||
    (partHidden & ((1 << SCULPTED_PART_ID.DOOR_FL) | (1 << SCULPTED_PART_ID.DOOR_RL))) !== 0
  if (doorLHidden || finiteHealth(panelHealth, P.DOOR_L) < T.panelHealthBelow || doorFL > T.doorOpenRadAbove) {
    mask |= UNDERSTRUCTURE_REVEAL_BIT.DOOR_L
  }

  const doorRHidden =
    (detachedPanels & (1 << P.DOOR_R)) !== 0 ||
    (partHidden & ((1 << SCULPTED_PART_ID.DOOR_FR) | (1 << SCULPTED_PART_ID.DOOR_RR))) !== 0
  if (doorRHidden || finiteHealth(panelHealth, P.DOOR_R) < T.panelHealthBelow || doorFR > T.doorOpenRadAbove) {
    mask |= UNDERSTRUCTURE_REVEAL_BIT.DOOR_R
  }

  // 4. Four suspension / wheelhouse corners
  for (let c = 0; c < 4; c++) {
    const cornerDetached = (detachedWheels & (1 << c)) !== 0
    const [wheelPart, tirePart] = WHEEL_PART_IDS[c]
    const cornerPartHidden = (partHidden & ((1 << wheelPart) | (1 << tirePart))) !== 0
    if (cornerDetached || cornerPartHidden || finiteHealth(wheelHealth, c) <= T.wheelHealthAtOrBelow) {
      mask |= WHEEL_ZONE_BITS[c]
    }
  }

  return mask
}

// ── 2. Radiator & Engine-Bay Steam / Smoke / Fire Anchors ──────────────────

export type UnderstructureEngineEffectStage = 'none' | 'steam' | 'smoke' | 'fire'

export interface UnderstructureAnchorBoundsMeters {
  readonly min: Vec3
  readonly max: Vec3
}

export interface UnderstructurePoseLike {
  /** World body position (10 cm world cells). */
  readonly pos: Vec3
  /** Unit body rotation quaternion `[qx, qy, qz, qw]`. */
  readonly rot: readonly [number, number, number, number]
  /** Optional body-local point at `pos` (`HuskCarPose.off`, 10 cm body cells). Defaults to `[size[0]*0.5, 0, size[2]*0.5]`. */
  readonly off?: Vec3
  /** Optional coarse body box `[sx, sy, sz]` in 10 cm body cells (`HuskCarPose.size`). */
  readonly size?: Vec3
}

export interface UnderstructureEffectAnchorInput {
  readonly pose: UnderstructurePoseLike
  /** Dimensionless `scaleFit`, `SculptedCarFit`, or manifest length pair (`lengthMm` / `authoredLengthMeters`). */
  readonly scaleFit: SculptedScaleFitInput
  /** Optional pre-resolved `cellsPerMeter` (`10 * fit`) to skip `scaleFit` lookup on hot paths. */
  readonly cellsPerMeter?: number
  /** Optional authored anchors from manifest or parsed GLB metadata (`+X` nose, `+Y` up, `-Z` driver left, meters). */
  readonly anchors?: {
    readonly radiatorAnchor?: Vec3 | null
    readonly engineBaySteamAnchor?: Vec3 | null
  } | null
  /** Optional vehicle bounding box in authored GLB meters for vehicle-agnostic fallback when anchors are absent. */
  readonly boundsMeters?: UnderstructureAnchorBoundsMeters | null
  /** Optional sculpted car manifest used for vehicle-agnostic fallback bounds when `boundsMeters` is omitted. */
  readonly manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'lamps' | 'cabin'> | null
  /** Optional world render origin subtracted from world coordinates (defaults to `[0, 0, 0]`). */
  readonly origin?: Vec3
  /** Front hood damage severity (`DeformState.hoodDamage`, `[0, 1]`). */
  readonly hoodDamage: number
  /** Authoritative chassis wear/wreck state (`told.ts` `LIVE` wear & wrecked flag). */
  readonly chassis?: { readonly wear?: number; readonly wrecked?: boolean } | undefined
  /** Fallback visual health (`DeformState.health`, `[0, 1]`) used by `engineLevel` when `chassis.wear` is absent. */
  readonly health: number
  /** Optional active `CrashGridShown` to displace anchors coherently with the crushed front end. */
  readonly crashGrid?: CrashGridShown | null
  /** Optional coarse body box `[sx, sy, sz]` in 10 cm cells for `crashGrid` sampling (defaults to `pose.size`). */
  readonly coarseSize?: Vec3
  /** Fine cells per 10 cm coarse cell (defaults to `FINE_LOOK_PER = 4` when sampling `crashGrid`). */
  readonly per?: number
  /** Optional coarse crop low offset in 10 cm cells (defaults to `[0, 0, 0]` when sampling `crashGrid`). */
  readonly low?: Vec3
}

export interface UnderstructureEffectAnchorsResult {
  /** Live radiator anchor in world 10 cm cells (relative to `origin` if supplied). */
  readonly radiatorWorld: [number, number, number]
  /** Live engine-bay anchor in world 10 cm cells (relative to `origin` if supplied). */
  readonly engineBayWorld: [number, number, number]
  /** Active primary emitter point for `puffs.ts` `engine(...)` (`radiatorWorld` for steam, `engineBayWorld` for smoke/fire). */
  readonly primaryEmitWorld: [number, number, number]
  /** Horizontal unit outward nose vector in world space for `puffs.ts` `engine(..., out)` plume clearing. */
  readonly outDir: [number, number, number]
  /** Resolved local radiator anchor in authored GLB meters (including `crashGrid` offset when provided). */
  readonly radiatorMeters: [number, number, number]
  /** Resolved local engine-bay anchor in authored GLB meters (including `crashGrid` offset when provided). */
  readonly engineBayMeters: [number, number, number]
  /** Whether `radiatorAnchor` came from authored metadata or vehicle-agnostic bounds fallback. */
  radiatorSource: 'authored' | 'fallback'
  /** Whether `engineBaySteamAnchor` came from authored metadata or vehicle-agnostic bounds fallback. */
  engineBaySource: 'authored' | 'fallback'
  /** Exact `crash-field.ts` `engineLevel(hoodDamage, chassis, health)` intensity in `[0, 1]`. */
  level: number
  /** Classified `puffs.ts` emission stage: `'none' | 'steam' | 'smoke' | 'fire'`. */
  stage: UnderstructureEngineEffectStage
  /** True when `stage !== 'none'` (`level >= 0.25`). */
  active: boolean
  /** True when a live `crashGrid` was sampled and applied to the anchor positions (`false` when omitted). */
  crashApplied: boolean
  /** True when `pose.off` + `pose.size` box-center offset was applied to the world transform. */
  boxOffsetApplied: boolean
}

/** Allocates one reusable scratch record for zero-allocation `computeUnderstructureEffectAnchorsInto`. */
export function createUnderstructureEffectAnchorsScratch(): UnderstructureEffectAnchorsResult {
  return {
    radiatorWorld: [0, 0, 0],
    engineBayWorld: [0, 0, 0],
    primaryEmitWorld: [0, 0, 0],
    outDir: [1, 0, 0],
    radiatorMeters: [0, 0, 0],
    engineBayMeters: [0, 0, 0],
    radiatorSource: 'fallback',
    engineBaySource: 'fallback',
    level: 0,
    stage: 'none',
    active: false,
    crashApplied: false,
    boxOffsetApplied: false,
  }
}

/** Classifies `engineLevel` into the exact `puffs.ts` `engine(...)` visual emission stage. */
export function classifyUnderstructureEngineStage(level: number): UnderstructureEngineEffectStage {
  if (!Number.isFinite(level) || level < UNDERSTRUCTURE_EFFECT_THRESHOLDS.steamMin) return 'none'
  if (level < UNDERSTRUCTURE_EFFECT_THRESHOLDS.smokeMin) return 'steam'
  if (level < UNDERSTRUCTURE_EFFECT_THRESHOLDS.fireMin) return 'smoke'
  return 'fire'
}

const anchorCrashScratch = [0, 0, 0, 0]
const anchorFinePtScratch: [number, number, number] = [0, 0, 0]
const ZERO_ORIGIN: Vec3 = Object.freeze([0, 0, 0])

function resolveFallbackBoundsMeters(
  bounds: UnderstructureAnchorBoundsMeters | null | undefined,
  manifest: UnderstructureEffectAnchorInput['manifest'],
  poseSize: Vec3 | undefined,
  cellsPerMeter: number,
  outMin: [number, number, number],
  outMax: [number, number, number],
): void {
  if (bounds && isFiniteVec3(bounds.min) && isFiniteVec3(bounds.max) &&
    bounds.max[0] > bounds.min[0] && bounds.max[1] > bounds.min[1] && bounds.max[2] >= bounds.min[2]) {
    outMin[0] = bounds.min[0]; outMin[1] = bounds.min[1]; outMin[2] = bounds.min[2]
    outMax[0] = bounds.max[0]; outMax[1] = bounds.max[1]; outMax[2] = bounds.max[2]
    return
  }
  const lengthM =
    manifest && Number.isFinite(manifest.authoredLengthMeters) && manifest.authoredLengthMeters > 0
      ? manifest.authoredLengthMeters
      : poseSize && Number.isFinite(poseSize[0]) && poseSize[0] > 0 && cellsPerMeter > 0
        ? poseSize[0] / cellsPerMeter
        : 4.5
  const heightM =
    poseSize && Number.isFinite(poseSize[1]) && poseSize[1] > 0 && cellsPerMeter > 0
      ? poseSize[1] / cellsPerMeter
      : manifest && manifest.cabin && Number.isFinite(manifest.cabin.floorYMeters) && Number.isFinite(manifest.cabin.ceilHeightCells)
        ? Math.max(lengthM * DEFAULT_ASPECT_HEIGHT_OVER_LENGTH, manifest.cabin.floorYMeters + manifest.cabin.ceilHeightCells / cellsPerMeter)
        : lengthM * DEFAULT_ASPECT_HEIGHT_OVER_LENGTH
  const widthM =
    poseSize && Number.isFinite(poseSize[2]) && poseSize[2] > 0 && cellsPerMeter > 0
      ? poseSize[2] / cellsPerMeter
      : lengthM * DEFAULT_ASPECT_WIDTH_OVER_LENGTH
  outMin[0] = -lengthM * 0.5
  outMin[1] = 0
  outMin[2] = -widthM * 0.5
  outMax[0] = lengthM * 0.5
  outMax[1] = heightM
  outMax[2] = widthM * 0.5
}

const fallbackMinScratch: [number, number, number] = [0, 0, 0]
const fallbackMaxScratch: [number, number, number] = [0, 0, 0]

/** Zero-allocation scalar extraction of `cellsPerMeter` (`10 * fit`) from `SculptedScaleFitInput`. */
function resolveCellsPerMeterFast(scaleFit: SculptedScaleFitInput, explicitCpm?: number): number {
  if (explicitCpm !== undefined) {
    if (!Number.isFinite(explicitCpm) || !(explicitCpm > 0)) {
      throw new RangeError(`cellsPerMeter must be a finite positive number (got ${String(explicitCpm)})`)
    }
    return explicitCpm
  }
  let fit: number
  if (typeof scaleFit === 'number') {
    fit = scaleFit
  } else if ('fit' in scaleFit) {
    fit = scaleFit.fit
  } else {
    fit = (scaleFit.lengthMm / 1000) / scaleFit.authoredLengthMeters
  }
  if (!Number.isFinite(fit) || !(fit > 0)) {
    throw new RangeError(`scaleFit must be a finite positive number (got ${String(fit)})`)
  }
  return 10 * fit
}

/**
 * Transforms one authored GLB meter point `[mx, my, mz]` into world 10 cm cells using the exact
 * `huskModelMatrix` + `fillSculptedRig` rigid-body convention (`pos - origin + R(rot) * (boxCenterOffset + m * cellsPerMeter)`).
 * Zero allocations. Throws `RangeError` if `pose.off` is supplied without a valid `pose.size`.
 */
export function transformGlbAnchorToWorldInto(
  pointMeters: Vec3,
  pose: UnderstructurePoseLike,
  cellsPerMeter: number,
  out: [number, number, number],
  origin: Vec3 = ZERO_ORIGIN,
): [number, number, number] {
  const q = pose.rot
  const q0 = q[0], q1 = q[1], q2 = q[2], q3 = q[3]
  const qLen = Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2 + q3 * q3)
  const x = qLen > 1e-8 ? q0 / qLen : 0
  const y = qLen > 1e-8 ? q1 / qLen : 0
  const z = qLen > 1e-8 ? q2 / qLen : 0
  const w = qLen > 1e-8 ? q3 / qLen : 1

  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  const r00 = 1 - 2 * (yy + zz), r10 = 2 * (xy + wz), r20 = 2 * (xz - wy)
  const r01 = 2 * (xy - wz), r11 = 1 - 2 * (xx + zz), r21 = 2 * (yz + wx)
  const r02 = 2 * (xz + wy), r12 = 2 * (yz - wx), r22 = 1 - 2 * (xx + yy)

  const hasOff = pose.off !== undefined
  const hasSize = pose.size !== undefined && isFiniteVec3(pose.size)
  if (hasOff && (!isFiniteVec3(pose.off) || !hasSize)) {
    throw new RangeError('transformGlbAnchorToWorldInto: pose.off requires a valid finite pose.size')
  }
  const hasBoxOffset = hasOff && hasSize
  const tx = hasBoxOffset ? pose.size![0] * 0.5 - pose.off![0] : 0
  const ty = hasBoxOffset ? -pose.off![1] : 0
  const tz = hasBoxOffset ? pose.size![2] * 0.5 - pose.off![2] : 0

  const lx = tx + pointMeters[0] * cellsPerMeter
  const ly = ty + pointMeters[1] * cellsPerMeter
  const lz = tz + pointMeters[2] * cellsPerMeter

  out[0] = pose.pos[0] - origin[0] + r00 * lx + r01 * ly + r02 * lz
  out[1] = pose.pos[1] - origin[1] + r10 * lx + r11 * ly + r12 * lz
  out[2] = pose.pos[2] - origin[2] + r20 * lx + r21 * ly + r22 * lz
  return out
}

function applyOptionalCrashGridOffset(
  meters: [number, number, number],
  crashGrid: CrashGridShown,
  cellsPerMeter: number,
  coarseSize: Vec3,
  per: number,
  low: Vec3,
): boolean {
  // Exact match to `glbMetersToCrashFineCell` & `crashFineDeltaToGlbMeters` with zero allocations.
  anchorFinePtScratch[0] = (coarseSize[0] * 0.5 + meters[0] * cellsPerMeter - low[0]) * per
  anchorFinePtScratch[1] = (meters[1] * cellsPerMeter - low[1]) * per
  anchorFinePtScratch[2] = (coarseSize[2] * 0.5 + meters[2] * cellsPerMeter - low[2]) * per
  const disp = sampleCrashGrid(crashGrid, anchorFinePtScratch, anchorCrashScratch)
  if (!Number.isFinite(disp[0] + disp[1] + disp[2])) return false
  const invScale = 1 / (cellsPerMeter * per)
  meters[0] += disp[0] * invScale
  meters[1] += disp[1] * invScale
  meters[2] += disp[2] * invScale
  return true
}

/**
 * Zero-allocation radiator & engine-bay steam/smoke/fire anchor solver writing into caller-owned `out`.
 * Reads authored manifest/GLB anchors (falling back vehicle-agnostically to car bounds when absent),
 * transforms them into live world 10 cm cells across arbitrary yaw/pitch/roll, and computes exact
 * `crash-field.ts` `engineLevel` steam -> smoke -> fire progression for `puffs.ts`.
 */
export function computeUnderstructureEffectAnchorsInto(
  input: UnderstructureEffectAnchorInput,
  out: UnderstructureEffectAnchorsResult,
): UnderstructureEffectAnchorsResult {
  const cellsPerMeter = resolveCellsPerMeterFast(input.scaleFit, input.cellsPerMeter)
  const origin = input.origin ?? ZERO_ORIGIN
  const rawRad = input.anchors?.radiatorAnchor
  const rawEng = input.anchors?.engineBaySteamAnchor
  const needFallback = !isFiniteVec3(rawRad) || !isFiniteVec3(rawEng)
  if (needFallback) {
    resolveFallbackBoundsMeters(
      input.boundsMeters,
      input.manifest,
      input.pose.size,
      cellsPerMeter,
      fallbackMinScratch,
      fallbackMaxScratch,
    )
  }

  const lenX = fallbackMaxScratch[0] - fallbackMinScratch[0]
  const heightY = fallbackMaxScratch[1] - fallbackMinScratch[1]
  const midZ = (fallbackMinScratch[2] + fallbackMaxScratch[2]) * 0.5

  if (isFiniteVec3(rawRad)) {
    out.radiatorMeters[0] = rawRad[0]
    out.radiatorMeters[1] = rawRad[1]
    out.radiatorMeters[2] = rawRad[2]
    out.radiatorSource = 'authored'
  } else {
    out.radiatorMeters[0] = fallbackMinScratch[0] + lenX * FALLBACK_ANCHOR_RATIOS.radiatorX
    out.radiatorMeters[1] = fallbackMinScratch[1] + heightY * FALLBACK_ANCHOR_RATIOS.radiatorY
    out.radiatorMeters[2] = midZ
    out.radiatorSource = 'fallback'
  }

  if (isFiniteVec3(rawEng)) {
    out.engineBayMeters[0] = rawEng[0]
    out.engineBayMeters[1] = rawEng[1]
    out.engineBayMeters[2] = rawEng[2]
    out.engineBaySource = 'authored'
  } else {
    out.engineBayMeters[0] = fallbackMinScratch[0] + lenX * FALLBACK_ANCHOR_RATIOS.engineBayX
    out.engineBayMeters[1] = fallbackMinScratch[1] + heightY * FALLBACK_ANCHOR_RATIOS.engineBayY
    out.engineBayMeters[2] = midZ
    out.engineBaySource = 'fallback'
  }

  let crashApplied = false
  if (input.crashGrid) {
    const coarse = input.coarseSize ?? input.pose.size
    if (!coarse || !isFiniteVec3(coarse) || !(coarse[0] > 0 && coarse[1] > 0 && coarse[2] > 0)) {
      throw new RangeError('computeUnderstructureEffectAnchorsInto: crashGrid requires positive coarseSize or pose.size')
    }
    const per = input.per && Number.isFinite(input.per) && input.per > 0 ? input.per : FINE_LOOK_PER
    const low = input.low ?? ZERO_ORIGIN
    const rOk = applyOptionalCrashGridOffset(out.radiatorMeters, input.crashGrid, cellsPerMeter, coarse, per, low)
    const eOk = applyOptionalCrashGridOffset(out.engineBayMeters, input.crashGrid, cellsPerMeter, coarse, per, low)
    crashApplied = rOk && eOk
  }
  out.crashApplied = crashApplied
  out.boxOffsetApplied = input.pose.off !== undefined && input.pose.size !== undefined

  transformGlbAnchorToWorldInto(out.radiatorMeters, input.pose, cellsPerMeter, out.radiatorWorld, origin)
  transformGlbAnchorToWorldInto(out.engineBayMeters, input.pose, cellsPerMeter, out.engineBayWorld, origin)

  // Horizontal outward nose vector (+X rotated by pose.rot, projected onto XZ for puffs.ts engine plume clearing).
  const q = input.pose.rot
  const q0 = q[0], q1 = q[1], q2 = q[2], q3 = q[3]
  const qLen = Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2 + q3 * q3)
  if (qLen > 1e-8) {
    const x = q0 / qLen, y = q1 / qLen, z = q2 / qLen, w = q3 / qLen
    const fx = 1 - 2 * (y * y + z * z)
    const fz = 2 * (x * z - w * y)
    const hLen = Math.sqrt(fx * fx + fz * fz)
    if (hLen > 1e-4) {
      out.outDir[0] = fx / hLen
      out.outDir[1] = 0
      out.outDir[2] = fz / hLen
    } else {
      out.outDir[0] = 0
      out.outDir[1] = 0
      out.outDir[2] = 0
    }
  } else {
    out.outDir[0] = 1
    out.outDir[1] = 0
    out.outDir[2] = 0
  }

  const level = engineLevel(input.hoodDamage, input.chassis, input.health)
  const stage = classifyUnderstructureEngineStage(level)
  out.level = level
  out.stage = stage
  out.active = stage !== 'none'

  const src = stage === 'steam' ? out.radiatorWorld : out.engineBayWorld
  out.primaryEmitWorld[0] = src[0]
  out.primaryEmitWorld[1] = src[1]
  out.primaryEmitWorld[2] = src[2]
  return out
}

/** Allocates and computes live world radiator/engine-bay anchors and `engineLevel` steam/smoke/fire state. */
export function computeUnderstructureEffectAnchors(
  input: UnderstructureEffectAnchorInput,
): UnderstructureEffectAnchorsResult {
  return computeUnderstructureEffectAnchorsInto(input, createUnderstructureEffectAnchorsScratch())
}

// ── 3. Occupant Cabin Survival Envelope & `core.wasm` Intrusion Proof ──────

export interface CabinNodeBoundsInput {
  readonly name: string
  readonly minMeters: Vec3
  readonly maxMeters: Vec3
  readonly partId?: number
  readonly bone?: number
  readonly operation?: string
}

export interface OccupantReferencePoint {
  readonly name: string
  readonly meters: readonly [number, number, number]
  readonly fine: readonly [number, number, number]
}

export interface OccupantSurvivalEnvelopeInput {
  readonly manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'cabin' | 'door'> & {
    readonly display?: Pick<NonNullable<SculptedCarManifest['display']>, 'planeOriginMeters'>
    readonly rig?: Pick<SculptedCarRigSpec, 'doorNodes'>
  }
  /** Vehicle coarse 10 cm body box `[sx, sy, sz]`. */
  readonly coarseSize: Vec3
  /** Fine cells per 10 cm body cell (defaults to `FINE_LOOK_PER = 4`). */
  readonly per?: number
  /** Optional coarse crop low offset in 10 cm body cells (defaults to `[0, 0, 0]`). */
  readonly low?: Vec3
  /** Optional explicit fine-cell grid upper extent (e.g. `sculptedCrashRestBox().size` when cropped). */
  readonly fineSize?: Vec3
  /** Optional authored cabin node AABBs; moving outer door trim nodes are explicitly excluded. */
  readonly cabinNodes?: readonly CabinNodeBoundsInput[] | null
}

export interface OccupantSurvivalEnvelope {
  /** Rigid occupant survival box in `crash_field.rs` fine-cell space (`CabinBox`). */
  readonly cabinBox: CabinBox
  /** Same rigid occupant survival box in authored GLB meters (`+X` nose, `+Y` up, `-Z` driver left). */
  readonly boxMeters: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] }
  /** Canonical driver/passenger/steering/footwell/head/cowl reference points (unclamped true occupant coordinates). */
  readonly referencePoints: readonly OccupantReferencePoint[]
  /** Rigid cabin core node names included when `cabinNodes` were supplied. */
  readonly includedCoreNodes: readonly string[]
  /** Moving outer door-trim node names explicitly excluded (e.g. `Cabin.Door.L`, `Cabin.Door.R`). */
  readonly excludedDoorTrimNodes: readonly string[]
  /** Included core nodes whose authored bounds exceeded outer body/door clearance and had to be clipped (empty when every core node fits cleanly). */
  readonly clippedCoreNodes: readonly string[]
  /** Supplied `cabinNodes` that were neither excluded door trim nor matched occupant core nodes (e.g. `Cabin.Fixed` outer shell). */
  readonly unmatchedCabinNodes: readonly string[]
}

const DOOR_TRIM_NAME_RE =
  /^(?:Cabin\.(?:Door|Release|Key\.Door)\b|Door_[FR][LR]\b|Interior[_.\s-]*Door\b|.*(?:DoorTrim|DoorPanel|DoorCard))/i
const CORE_OCCUPANT_NODE_RE =
  /(?:Seat|Steering|Pedal|Display|Dash|Cowl|Footwell|Console|Headrest|Paddle|Horn|Stalk|Tach|Speed|Gear)/i

/**
 * Returns `true` for moving outer door or interior door-trim nodes (`Cabin.Door.L/R`, `Door_FL/FR`,
 * `partId` in `DOOR_*`, or `bone` in `DOOR_FL/DOOR_FR`) so they are strictly excluded from the rigid
 * occupant survival envelope and never over-constrain exterior side/door crumple.
 */
export function isExcludedDoorTrimNode(
  node: Pick<CabinNodeBoundsInput, 'name' | 'partId' | 'bone'>,
  rig?: Pick<SculptedCarRigSpec, 'doorNodes'> | null,
): boolean {
  if (
    node.partId === SCULPTED_PART_ID.DOOR_FL ||
    node.partId === SCULPTED_PART_ID.DOOR_FR ||
    node.partId === SCULPTED_PART_ID.DOOR_RL ||
    node.partId === SCULPTED_PART_ID.DOOR_RR
  ) {
    return true
  }
  if (node.bone === SCULPTED_BONE.DOOR_FL || node.bone === SCULPTED_BONE.DOOR_FR) {
    return true
  }
  const dn = rig?.doorNodes
  if (dn && (node.name === dn.fl || node.name === dn.fr || node.name === dn.cabinFl || node.name === dn.cabinFr)) {
    return true
  }
  return DOOR_TRIM_NAME_RE.test(node.name)
}

function isValidBoundsMeters(min: Vec3, max: Vec3): boolean {
  return (
    isFiniteVec3(min) &&
    isFiniteVec3(max) &&
    min[0] <= max[0] &&
    min[1] <= max[1] &&
    min[2] <= max[2]
  )
}

/**
 * Computes a vehicle-agnostic rigid occupant survival envelope (`CabinBox` in `crash_field.rs` fine-cell space)
 * strictly from the rigid cabin core (seats, steering wheel, footwell, head clearance, cowl/dash) while
 * explicitly excluding moving outer door trim (`Cabin.Door.L/R`) so doors bend, open, and detach cleanly
 * without over-constraining exterior crumple zones.
 */
export function computeOccupantSurvivalEnvelope(
  input: OccupantSurvivalEnvelopeInput,
): OccupantSurvivalEnvelope {
  const { manifest, coarseSize } = input
  const per = input.per ?? FINE_LOOK_PER
  const low = input.low ?? ZERO_ORIGIN
  if (!isFiniteVec3(coarseSize) || !(coarseSize[0] > 0 && coarseSize[1] > 0 && coarseSize[2] > 0)) {
    throw new RangeError('coarseSize dimensions must be finite positive numbers')
  }
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`per must be a finite positive number (got ${String(per)})`)
  }

  const fit = resolveSculptedScaleFit(manifest)
  const cpm = fit.cellsPerMeter
  const bodyWidthMeters = coarseSize[2] / cpm
  const bodyLengthMeters = Math.min(manifest.authoredLengthMeters, coarseSize[0] / cpm)
  const seat = manifest.cabin.seatOffsetMeters
  const floorY = manifest.cabin.floorYMeters
  const ceilY = floorY + manifest.cabin.ceilHeightCells / cpm
  const seatHalfWidthM = manifest.cabin.halfWidthCells / cpm

  // Lateral rigid occupant core: spans both driver & passenger seats while remaining inboard of door trim.
  const lateralCap = Math.max(0.45, Math.min(bodyWidthMeters * 0.36, Math.abs(seat[2]) + Math.min(0.28, seatHalfWidthM * 0.72)))
  let minX = seat[0] - 0.45
  let maxX = seat[0] + 0.85
  let minY = Math.max(0.18, floorY - 0.14)
  let maxY = Math.min(ceilY, seat[1] + 0.92)
  let minZ = -lateralCap
  let maxZ = lateralCap

  const sw = manifest.cabin.steeringWheel
  if (sw) {
    const swFront = sw.centerMeters[0] + sw.radiusMeters + 0.35
    if (swFront > maxX) maxX = swFront
    const swTop = sw.centerMeters[1] + sw.radiusMeters + 0.08
    if (swTop > maxY) maxY = Math.min(ceilY, swTop)
    const swLoZ = sw.centerMeters[2] - sw.radiusMeters - 0.02
    const swHiZ = sw.centerMeters[2] + sw.radiusMeters + 0.02
    if (swLoZ < minZ) minZ = swLoZ
    if (swHiZ > maxZ) maxZ = swHiZ
  }
  if (manifest.display && isFiniteVec3(manifest.display.planeOriginMeters)) {
    const cowlX = manifest.display.planeOriginMeters[0] + 0.22
    if (cowlX > maxX) maxX = cowlX
  }

  // Track inner face of any excluded door trim nodes so rigid cabin lateral bounds stay strictly clear of moving doors.
  const includedCoreNodes: string[] = []
  const excludedDoorTrimNodes: string[] = []
  const unmatchedCabinNodes: string[] = []
  const coreNodeRecords: CabinNodeBoundsInput[] = []
  let doorInnerAbsZ = Infinity

  if (input.cabinNodes) {
    for (let i = 0; i < input.cabinNodes.length; i++) {
      const node = input.cabinNodes[i]
      if (!node || !isValidBoundsMeters(node.minMeters, node.maxMeters)) continue
      if (isExcludedDoorTrimNode(node, manifest.rig)) {
        excludedDoorTrimNodes.push(node.name)
        const innerFace = Math.min(Math.abs(node.minMeters[2]), Math.abs(node.maxMeters[2]))
        if (innerFace > 0.35 && innerFace < doorInnerAbsZ) {
          doorInnerAbsZ = innerFace
        }
        continue
      }
      if (!CORE_OCCUPANT_NODE_RE.test(node.name)) {
        unmatchedCabinNodes.push(node.name)
        continue
      }
      includedCoreNodes.push(node.name)
      coreNodeRecords.push(node)
      if (node.minMeters[0] < minX) minX = node.minMeters[0]
      if (node.maxMeters[0] > maxX) maxX = node.maxMeters[0]
      if (node.minMeters[1] < minY) minY = node.minMeters[1]
      if (node.maxMeters[1] > maxY) maxY = node.maxMeters[1]
      if (node.minMeters[2] < minZ) minZ = node.minMeters[2]
      if (node.maxMeters[2] > maxZ) maxZ = node.maxMeters[2]
    }
  }

  // Keep bounds strictly inside the physical body shell (leaving at least a 0.12 m outer skin margin so cab-forward
  // pedal boxes stay fully protected while never overflowing outside the vehicle) and strictly inboard of door trim.
  const maxLongHalf = Math.max(0.6, bodyLengthMeters * 0.5 - 0.12)
  minX = Math.max(-maxLongHalf, minX)
  maxX = Math.min(maxLongHalf, maxX)
  if (Number.isFinite(doorInnerAbsZ)) {
    const safeDoorZ = Math.max(0.45, doorInnerAbsZ - 0.04)
    minZ = Math.max(-safeDoorZ, minZ)
    maxZ = Math.min(safeDoorZ, maxZ)
  } else {
    const maxSafeZ = Math.max(0.45, bodyWidthMeters * 0.37)
    minZ = Math.max(-maxSafeZ, minZ)
    maxZ = Math.min(maxSafeZ, maxZ)
  }
  if (minX >= maxX) {
    const mid = (minX + maxX) * 0.5
    minX = mid - 0.45
    maxX = mid + 0.45
  }
  if (minY >= maxY) {
    maxY = minY + 0.85
  }
  if (minZ >= maxZ) {
    minZ = -0.55
    maxZ = 0.55
  }

  // Record any included core node whose authored extent had to be clipped by outer shell / door clearance.
  const clippedCoreNodes: string[] = []
  const CLIP_EPS = 1e-4
  for (let i = 0; i < coreNodeRecords.length; i++) {
    const n = coreNodeRecords[i]
    if (
      n.minMeters[0] < minX - CLIP_EPS ||
      n.maxMeters[0] > maxX + CLIP_EPS ||
      n.minMeters[1] < minY - CLIP_EPS ||
      n.maxMeters[1] > maxY + CLIP_EPS ||
      n.minMeters[2] < minZ - CLIP_EPS ||
      n.maxMeters[2] > maxZ + CLIP_EPS
    ) {
      clippedCoreNodes.push(n.name)
    }
  }

  const rawMinFine = glbMetersToCrashFineCell([minX, minY, minZ], fit, coarseSize, per, low)
  const rawMaxFine = glbMetersToCrashFineCell([maxX, maxY, maxZ], fit, coarseSize, per, low)
  const fineMaxX = input.fineSize && isFiniteVec3(input.fineSize) ? input.fineSize[0] : Math.max(0, (coarseSize[0] - low[0]) * per)
  const fineMaxY = input.fineSize && isFiniteVec3(input.fineSize) ? input.fineSize[1] : Math.max(0, (coarseSize[1] - low[1]) * per)
  const fineMaxZ = input.fineSize && isFiniteVec3(input.fineSize) ? input.fineSize[2] : Math.max(0, (coarseSize[2] - low[2]) * per)

  const fineMin: [number, number, number] = [
    Math.max(0, Math.min(fineMaxX, rawMinFine[0])),
    Math.max(0, Math.min(fineMaxY, rawMinFine[1])),
    Math.max(0, Math.min(fineMaxZ, rawMinFine[2])),
  ]
  const fineMax: [number, number, number] = [
    Math.max(fineMin[0], Math.min(fineMaxX, rawMaxFine[0])),
    Math.max(fineMin[1], Math.min(fineMaxY, rawMaxFine[1])),
    Math.max(fineMin[2], Math.min(fineMaxZ, rawMaxFine[2])),
  ]

  const clampedMetersMin: [number, number, number] = [minX, minY, minZ]
  const clampedMetersMax: [number, number, number] = [maxX, maxY, maxZ]

  // Keep true unclamped occupant coordinates so any gap in survival-box coverage fails verification honestly.
  const seatZ = seat[2] !== 0 ? seat[2] : -0.35
  const rawRefs: readonly [string, Vec3][] = [
    ['driver_seat_hip', [seat[0], floorY + 0.06, seatZ]],
    ['driver_head_clearance', [seat[0] - 0.12, Math.min(ceilY - 0.06, seat[1] + 0.72), seatZ]],
    ['passenger_seat_hip', [seat[0], floorY + 0.06, -seatZ]],
    ['steering_wheel_center', sw ? sw.centerMeters : [seat[0] + 0.28, floorY + 0.48, seatZ]],
    ['driver_footwell', [maxX - 0.08, Math.max(minY + 0.04, floorY - 0.04), seatZ * 0.85]],
    ['cowl_dash_center', [
      manifest.display ? manifest.display.planeOriginMeters[0] : maxX - 0.12,
      manifest.display ? manifest.display.planeOriginMeters[1] : (minY + maxY) * 0.62,
      0,
    ]],
  ]

  const referencePoints: OccupantReferencePoint[] = rawRefs.map(([name, pt]) => {
    const m: [number, number, number] = [pt[0], pt[1], pt[2]]
    const f = glbMetersToCrashFineCell(m, fit, coarseSize, per, low)
    return Object.freeze({
      name,
      meters: Object.freeze(m),
      fine: Object.freeze(f),
    })
  })

  return Object.freeze({
    cabinBox: Object.freeze({
      min: Object.freeze(fineMin),
      max: Object.freeze(fineMax),
    }),
    boxMeters: Object.freeze({
      min: Object.freeze(clampedMetersMin),
      max: Object.freeze(clampedMetersMax),
    }),
    referencePoints: Object.freeze(referencePoints),
    includedCoreNodes: Object.freeze(includedCoreNodes),
    excludedDoorTrimNodes: Object.freeze(excludedDoorTrimNodes),
    clippedCoreNodes: Object.freeze(clippedCoreNodes),
    unmatchedCabinNodes: Object.freeze(unmatchedCabinNodes),
  })
}

export type CrashFieldCoreWasm = CoreSubset<
  | 'crash_field_impacts_room'
  | 'crash_field_wheels_room'
  | 'crash_field_build'
  | 'crash_field_out_ptr'
  | 'crash_field_dim'
>

export interface CrashImpactRecord {
  /** Hit point in `crash_field.rs` fine cells. */
  readonly point: Vec3
  /** Inward direction into the vehicle body (normalized by core). */
  readonly inward: Vec3
  /** Closing speed in 10 cm body cells/s (`>= 278` for 100+ km/h). */
  readonly closingSpeed: number
  /** Collision impulse (`kg·cells/s`, `>= 0`). */
  readonly impulse: number
}

export interface CabinCoherenceSamplePoint {
  readonly name: string
  /** Sample point in fine-cell space (`crash_field.rs` coordinates). */
  readonly fine: Vec3
  /** `'interior'` expects strictly 0 displacement; `'exterior'` expects 0 intrusion into `survivalBox` after displacement. */
  readonly role?: 'interior' | 'exterior'
}

export type CabinCoherenceSampleInput = Vec3 | CabinCoherenceSamplePoint

export interface VerifyCabinCoherenceOptions {
  /** Vehicle coarse 10 cm body box `[sx, sy, sz]`. Inferred conservatively from `survivalBox` + `impacts` when omitted. */
  readonly coarseSize?: Vec3
  /** Fine cells per 10 cm body cell (defaults to `FINE_LOOK_PER = 4`). */
  readonly per?: number
  /** Build half-resolution phone crash grid when `true` (default `false`). */
  readonly halfRes?: boolean
  /** Optional `scaleFit` for exact millimetre conversion (`mmPerFineCell = 1000 / fineCellsPerMeter`; defaults to `25 mm/fineCell`). */
  readonly scaleFit?: SculptedScaleFitInput
  /** Optional wheel envelopes in fine cells passed alongside `survivalBox` to `crash_field_build`. */
  readonly wheels?: readonly CrashWheel[]
}

export interface CabinCoherencePointResult {
  readonly name: string
  readonly role: 'interior' | 'exterior'
  readonly restFine: readonly [number, number, number]
  readonly displacementFine: readonly [number, number, number]
  readonly displacementMm: number
  readonly intrusionFine: number
  readonly intrusionMm: number
  readonly strain: number
  readonly clear: boolean
}

export interface CabinCoherenceReport {
  readonly ok: boolean
  readonly dims: readonly [number, number, number]
  readonly texel: number
  readonly impactCount: number
  readonly maxInteriorDisplacementFine: number
  readonly maxInteriorDisplacementMm: number
  readonly maxIntrusionFine: number
  readonly maxIntrusionMm: number
  readonly maxGridDisplacementFine: number
  readonly maxGridDisplacementMm: number
  /** Whole-grid exterior sweep maximum penetration into `survivalBox` across every exterior texel (`0.0 mm` when clear). */
  readonly maxGridExteriorIntrusionMm: number
  readonly failedPoints: readonly CabinCoherencePointResult[]
  readonly points: readonly CabinCoherencePointResult[]
  readonly grid: CrashGridShown
}

function pointInsideBox(p: Vec3, box: CabinBox): boolean {
  return (
    p[0] >= box.min[0] && p[0] <= box.max[0] &&
    p[1] >= box.min[1] && p[1] <= box.max[1] &&
    p[2] >= box.min[2] && p[2] <= box.max[2]
  )
}

/** Penetration depth of `p` strictly inside `box` (`0` when outside or on boundary). */
function penetrationDepthIntoBox(p: Vec3, box: CabinBox): number {
  const dx = Math.min(p[0] - box.min[0], box.max[0] - p[0])
  const dy = Math.min(p[1] - box.min[1], box.max[1] - p[1])
  const dz = Math.min(p[2] - box.min[2], box.max[2] - p[2])
  if (dx <= 0 || dy <= 0 || dz <= 0) return 0
  return Math.min(dx, dy, dz)
}

function inferCoarseSizeFromInputs(
  survivalBox: CabinBox,
  impacts: readonly CrashImpactRecord[],
  samples: readonly CabinCoherenceSamplePoint[],
  per: number,
): [number, number, number] {
  let maxX = survivalBox.max[0] + per * 8
  let maxY = survivalBox.max[1] + per * 2
  let maxZ = survivalBox.max[2] + per * 4
  for (let i = 0; i < impacts.length; i++) {
    const p = impacts[i].point
    if (p[0] + per > maxX) maxX = p[0] + per
    if (p[1] + per > maxY) maxY = p[1] + per
    if (p[2] + per > maxZ) maxZ = p[2] + per
  }
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i].fine
    if (p[0] + per > maxX) maxX = p[0] + per
    if (p[1] + per > maxY) maxY = p[1] + per
    if (p[2] + per > maxZ) maxZ = p[2] + per
  }
  return [
    Math.max(1, Math.ceil(maxX / per)),
    Math.max(1, Math.ceil(maxY / per)),
    Math.max(1, Math.ceil(maxZ / per)),
  ]
}

let f16DecodeTableLazy: Float32Array | null = null
function getF16DecodeTable(): Float32Array {
  if (!f16DecodeTableLazy) {
    const t = new Float32Array(1 << 16)
    for (let h = 0; h < t.length; h++) {
      const e = (h >> 10) & 31, f = h & 1023, sign = h & 0x8000 ? -1 : 1
      t[h] = e === 0 ? sign * f * 2 ** -24 : e === 31 ? (f ? NaN : sign * Infinity) : sign * (1 + f / 1024) * 2 ** (e - 15)
    }
    f16DecodeTableLazy = t
  }
  return f16DecodeTableLazy
}

/**
 * Evaluates interior displacement and whole-grid + sampled exterior intrusion against `survivalBox`
 * on an already-built `CrashGridShown` (used internally by `verifyCabinCoherence` and available for
 * negative unclamped-grid comparison checks).
 */
export function evaluateCabinCoherenceOnGrid(
  grid: CrashGridShown,
  survivalBox: CabinBox,
  samplePoints: readonly CabinCoherenceSampleInput[],
  mmPerFineCell: number,
  impactCount = 0,
): CabinCoherenceReport {
  if (!isValidBoundsMeters(survivalBox.min, survivalBox.max)) {
    throw new RangeError('evaluateCabinCoherenceOnGrid: survivalBox min/max must be finite with min <= max')
  }
  if (!Array.isArray(samplePoints) || samplePoints.length === 0) {
    throw new RangeError('evaluateCabinCoherenceOnGrid: samplePoints must contain at least one point')
  }
  if (!Number.isFinite(mmPerFineCell) || !(mmPerFineCell > 0)) {
    throw new RangeError(`evaluateCabinCoherenceOnGrid: mmPerFineCell must be finite positive (got ${String(mmPerFineCell)})`)
  }
  const normalizedSamples: CabinCoherenceSamplePoint[] = samplePoints.map((entry, idx) => {
    if (Array.isArray(entry)) {
      if (!isFiniteVec3(entry)) {
        throw new RangeError(`evaluateCabinCoherenceOnGrid: samplePoints[${idx}] must be a finite Vec3`)
      }
      const role: 'interior' | 'exterior' = pointInsideBox(entry, survivalBox) ? 'interior' : 'exterior'
      return { name: `point_${idx}`, fine: entry, role }
    }
    const obj = entry as CabinCoherenceSamplePoint
    if (!obj || !isFiniteVec3(obj.fine)) {
      throw new RangeError(`evaluateCabinCoherenceOnGrid: samplePoints[${idx}].fine must be a finite Vec3`)
    }
    const role: 'interior' | 'exterior' = obj.role ?? (pointInsideBox(obj.fine, survivalBox) ? 'interior' : 'exterior')
    return { name: obj.name || `point_${idx}`, fine: obj.fine, role }
  })

  const f16DecodeTable = getF16DecodeTable()
  const packedCopy = grid.grid
  const [nx, ny, nz] = grid.dims
  const texel = grid.texel
  let maxGridDispFine = 0
  let maxGridExtIntrusionFine = 0
  for (let z = 0, idx = 0; z < nz; z++) {
    const cz = (z + 0.5) * texel
    for (let y = 0; y < ny; y++) {
      const cy = (y + 0.5) * texel
      for (let x = 0; x < nx; x++, idx += 4) {
        const dx = f16DecodeTable[packedCopy[idx]]
        const dy = f16DecodeTable[packedCopy[idx + 1]]
        const dz = f16DecodeTable[packedCopy[idx + 2]]
        const mag = Math.sqrt(dx * dx + dy * dy + dz * dz)
        if (mag > maxGridDispFine) maxGridDispFine = mag
        if (mag > 0) {
          const cx = (x + 0.5) * texel
          if (!pointInsideBox([cx, cy, cz], survivalBox)) {
            const pen = penetrationDepthIntoBox([cx + dx, cy + dy, cz + dz], survivalBox)
            if (pen > maxGridExtIntrusionFine) maxGridExtIntrusionFine = pen
          }
        }
      }
    }
  }

  const scratch = [0, 0, 0, 0]
  const points: CabinCoherencePointResult[] = []
  const failedPoints: CabinCoherencePointResult[] = []
  let maxInteriorDispFine = 0
  let maxIntrusionFine = 0

  for (let i = 0; i < normalizedSamples.length; i++) {
    const sp = normalizedSamples[i]
    const d = sampleCrashGrid(grid, sp.fine, scratch)
    const dispFine = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2])
    const dispMm = dispFine * mmPerFineCell
    const moved: Vec3 = [sp.fine[0] + d[0], sp.fine[1] + d[1], sp.fine[2] + d[2]]

    let intrusionFine = 0
    let clear = true
    if (sp.role === 'interior') {
      if (dispFine > maxInteriorDispFine) maxInteriorDispFine = dispFine
      // Interior occupant points inside the survival envelope must remain strictly undeformed (`0.0 mm`).
      intrusionFine = dispFine
      clear = dispFine === 0
    } else {
      intrusionFine = penetrationDepthIntoBox(moved, survivalBox)
      clear = intrusionFine === 0
    }
    if (intrusionFine > maxIntrusionFine) maxIntrusionFine = intrusionFine

    const result: CabinCoherencePointResult = Object.freeze({
      name: sp.name,
      role: sp.role ?? 'interior',
      restFine: Object.freeze([sp.fine[0], sp.fine[1], sp.fine[2]] as const),
      displacementFine: Object.freeze([d[0], d[1], d[2]] as const),
      displacementMm: dispMm,
      intrusionFine,
      intrusionMm: intrusionFine * mmPerFineCell,
      strain: d[3],
      clear,
    })
    points.push(result)
    if (!clear) failedPoints.push(result)
  }

  const maxGridExtIntrusionMm = maxGridExtIntrusionFine * mmPerFineCell
  if (maxGridExtIntrusionFine > maxIntrusionFine) maxIntrusionFine = maxGridExtIntrusionFine

  return Object.freeze({
    ok: failedPoints.length === 0 && maxGridExtIntrusionFine === 0,
    dims: grid.dims,
    texel,
    impactCount,
    maxInteriorDisplacementFine: maxInteriorDispFine,
    maxInteriorDisplacementMm: maxInteriorDispFine * mmPerFineCell,
    maxIntrusionFine,
    maxIntrusionMm: maxIntrusionFine * mmPerFineCell,
    maxGridDisplacementFine: maxGridDispFine,
    maxGridDisplacementMm: maxGridDispFine * mmPerFineCell,
    maxGridExteriorIntrusionMm: maxGridExtIntrusionMm,
    failedPoints: Object.freeze(failedPoints),
    points: Object.freeze(points),
    grid,
  })
}

/**
 * Deterministic `core.wasm` `crash_field.rs` cabin-coherence verifier.
 * Builds a real `core.wasm` 3D crash-field grid clamped by `survivalBox` across the supplied impacts
 * and proves **0.0 mm intrusion** into the occupant survival envelope (exact 0.0 mm displacement
 * for every interior driver/seat/steering/footwell/head/cowl point and 0.0 mm exterior penetration
 * across both sampled probes and a whole-grid exterior texel sweep).
 */
export function verifyCabinCoherence(
  coreWasm: CrashFieldCoreWasm,
  survivalBox: CabinBox,
  impacts: readonly CrashImpactRecord[],
  samplePoints: readonly CabinCoherenceSampleInput[],
  options: VerifyCabinCoherenceOptions = {},
): CabinCoherenceReport {
  if (
    !coreWasm ||
    !coreWasm.memory ||
    typeof coreWasm.crash_field_impacts_room !== 'function' ||
    typeof coreWasm.crash_field_wheels_room !== 'function' ||
    typeof coreWasm.crash_field_build !== 'function' ||
    typeof coreWasm.crash_field_out_ptr !== 'function' ||
    typeof coreWasm.crash_field_dim !== 'function'
  ) {
    throw new Error('verifyCabinCoherence requires a live core.wasm instance with crash_field exports')
  }
  if (!isValidBoundsMeters(survivalBox.min, survivalBox.max)) {
    throw new RangeError('verifyCabinCoherence: survivalBox min/max must be finite with min <= max')
  }
  if (!Array.isArray(impacts) || impacts.length === 0 || impacts.length > CRASH_MAX_IMPACTS) {
    throw new RangeError(`verifyCabinCoherence: impacts count must be in 1..${CRASH_MAX_IMPACTS}`)
  }
  if (!Array.isArray(samplePoints) || samplePoints.length === 0) {
    throw new RangeError('verifyCabinCoherence: samplePoints must contain at least one point')
  }

  const per = options.per ?? FINE_LOOK_PER
  if (!Number.isFinite(per) || !(per > 0)) {
    throw new RangeError(`verifyCabinCoherence: per must be finite positive (got ${String(per)})`)
  }
  const halfRes = Boolean(options.halfRes)
  const mmPerFineCell = options.scaleFit !== undefined
    ? 1000 / resolveSculptedScaleFit(options.scaleFit).fineCellsPerMeter
    : 100 / per

  const normalizedSamples: CabinCoherenceSamplePoint[] = samplePoints.map((entry, idx) => {
    if (Array.isArray(entry)) {
      if (!isFiniteVec3(entry)) {
        throw new RangeError(`verifyCabinCoherence: samplePoints[${idx}] must be a finite Vec3`)
      }
      const role: 'interior' | 'exterior' = pointInsideBox(entry, survivalBox) ? 'interior' : 'exterior'
      return { name: `point_${idx}`, fine: entry, role }
    }
    const obj = entry as CabinCoherenceSamplePoint
    if (!obj || !isFiniteVec3(obj.fine)) {
      throw new RangeError(`verifyCabinCoherence: samplePoints[${idx}].fine must be a finite Vec3`)
    }
    const role: 'interior' | 'exterior' = obj.role ?? (pointInsideBox(obj.fine, survivalBox) ? 'interior' : 'exterior')
    return { name: obj.name || `point_${idx}`, fine: obj.fine, role }
  })

  const coarseSize = options.coarseSize
    ? [Math.ceil(options.coarseSize[0]), Math.ceil(options.coarseSize[1]), Math.ceil(options.coarseSize[2])] as [number, number, number]
    : inferCoarseSizeFromInputs(survivalBox, impacts, normalizedSamples, per)
  if (!(coarseSize[0] > 0 && coarseSize[1] > 0 && coarseSize[2] > 0)) {
    throw new RangeError('verifyCabinCoherence: coarseSize dimensions must be positive')
  }

  const impactRoom = coreWasm.crash_field_impacts_room(impacts.length)
  if (!impactRoom) {
    throw new Error(`verifyCabinCoherence: core.wasm refused room for ${impacts.length} impacts`)
  }
  const impactBuf = wasmView(Float32Array, coreWasm.memory, impactRoom, impacts.length * CRASH_IMPACT_FLOATS)
  const IL = CRASH_IMPACT_LANES
  for (let i = 0; i < impacts.length; i++) {
    const hit = impacts[i]
    if (
      !isFiniteVec3(hit.point) ||
      !isFiniteVec3(hit.inward) ||
      !Number.isFinite(hit.closingSpeed) ||
      !Number.isFinite(hit.impulse) ||
      hit.impulse < 0
    ) {
      throw new RangeError(`verifyCabinCoherence: invalid impact record at index ${i}`)
    }
    const o = i * CRASH_IMPACT_FLOATS
    impactBuf[o + IL.point + 0] = hit.point[0]
    impactBuf[o + IL.point + 1] = hit.point[1]
    impactBuf[o + IL.point + 2] = hit.point[2]
    impactBuf[o + IL.inward + 0] = hit.inward[0]
    impactBuf[o + IL.inward + 1] = hit.inward[1]
    impactBuf[o + IL.inward + 2] = hit.inward[2]
    impactBuf[o + IL.closingSpeed] = hit.closingSpeed
    impactBuf[o + IL.impulse] = hit.impulse
  }

  const wheels = options.wheels ?? []
  if (wheels.length > CRASH_MAX_WHEELS) {
    throw new RangeError(`verifyCabinCoherence: wheels count exceeds CRASH_MAX_WHEELS (${CRASH_MAX_WHEELS})`)
  }
  const wheelRoom = coreWasm.crash_field_wheels_room(wheels.length)
  if (!wheelRoom) {
    throw new Error(`verifyCabinCoherence: core.wasm refused room for ${wheels.length} wheels`)
  }
  if (wheels.length > 0) {
    const wheelBuf = wasmView(Float32Array, coreWasm.memory, wheelRoom, wheels.length * CRASH_WHEEL_FLOATS)
    const WL = CRASH_WHEEL_LANES
    for (let i = 0; i < wheels.length; i++) {
      const w = wheels[i]
      const o = i * CRASH_WHEEL_FLOATS
      wheelBuf[o + WL.center + 0] = w.center[0]
      wheelBuf[o + WL.center + 1] = w.center[1]
      wheelBuf[o + WL.center + 2] = w.center[2]
      wheelBuf[o + WL.radius] = w.radius
      wheelBuf[o + WL.halfWidth] = w.halfWidth
      wheelBuf[o + WL.axis] = w.axis
    }
  }

  const texels = coreWasm.crash_field_build(
    coarseSize[0],
    coarseSize[1],
    coarseSize[2],
    per,
    survivalBox.min[0],
    survivalBox.min[1],
    survivalBox.min[2],
    survivalBox.max[0],
    survivalBox.max[1],
    survivalBox.max[2],
    Number(halfRes),
    impacts.length,
    wheels.length,
  )
  if (!texels) {
    throw new Error('verifyCabinCoherence: core.wasm crash_field_build refused inputs')
  }

  const dims: readonly [number, number, number] = [
    coreWasm.crash_field_dim(0),
    coreWasm.crash_field_dim(1),
    coreWasm.crash_field_dim(2),
  ]
  const outPtr = wasmPtr(coreWasm.crash_field_out_ptr())
  const packedCopy = new Uint16Array(coreWasm.memory.buffer, outPtr, texels * 4).slice()
  const texel = per * (halfRes ? 2 : 1)
  const grid: CrashGridShown = {
    revision: 1,
    dims,
    texel,
    grid: packedCopy,
    rig: null,
  }

  return evaluateCabinCoherenceOnGrid(grid, survivalBox, normalizedSamples, mmPerFineCell, impacts.length)
}

export interface SevereCabinCrashScenario {
  readonly kind: 'frontal' | 'pole' | 'side_tbone' | 'rollover'
  readonly speedKmh: number
  readonly impacts: readonly CrashImpactRecord[]
  readonly exteriorProbes: readonly CabinCoherenceSamplePoint[]
}

/**
 * Constructs deterministic 100+ km/h (`>= 278 cells/s`) severe **frontal**, **pole**, **side T-bone**,
 * and **rollover** impact scenarios in fine-cell space for any sculpted vehicle bounding box & survival envelope.
 */
export function buildSevereCabinCrashScenarios(
  coarseSize: Vec3,
  per: number = FINE_LOOK_PER,
): readonly [
  SevereCabinCrashScenario,
  SevereCabinCrashScenario,
  SevereCabinCrashScenario,
  SevereCabinCrashScenario,
] {
  const fx = coarseSize[0] * per
  const fy = coarseSize[1] * per
  const fz = coarseSize[2] * per
  const kmhToCellsPerSec = (kmh: number): number => kmh / 0.36

  const frontal: SevereCabinCrashScenario = Object.freeze({
    kind: 'frontal',
    speedKmh: 120,
    impacts: Object.freeze([
      Object.freeze({
        point: Object.freeze([fx * 0.99, fy * 0.44, fz * 0.50] as const),
        inward: Object.freeze([-1, 0, 0] as const),
        closingSpeed: kmhToCellsPerSec(120),
        impulse: 38_000,
      }),
      Object.freeze({
        point: Object.freeze([fx * 0.98, fy * 0.46, fz * 0.32] as const),
        inward: Object.freeze([-0.96, 0, 0.28] as const),
        closingSpeed: kmhToCellsPerSec(115),
        impulse: 32_000,
      }),
    ]),
    exteriorProbes: Object.freeze([
      Object.freeze({ name: 'front_bumper_center', fine: Object.freeze([fx * 0.98, fy * 0.42, fz * 0.50] as const), role: 'exterior' as const }),
      Object.freeze({ name: 'hood_leading_edge', fine: Object.freeze([fx * 0.88, fy * 0.62, fz * 0.50] as const), role: 'exterior' as const }),
      Object.freeze({ name: 'front_radiator_core', fine: Object.freeze([fx * 0.91, fy * 0.44, fz * 0.50] as const), role: 'exterior' as const }),
    ]),
  })

  const pole: SevereCabinCrashScenario = Object.freeze({
    kind: 'pole',
    speedKmh: 110,
    impacts: Object.freeze([
      Object.freeze({
        point: Object.freeze([fx * 0.99, fy * 0.50, fz * 0.50] as const),
        inward: Object.freeze([-1, 0, 0] as const),
        closingSpeed: kmhToCellsPerSec(110),
        impulse: 34_000,
      }),
      Object.freeze({
        point: Object.freeze([fx * 0.96, fy * 0.52, fz * 0.50] as const),
        inward: Object.freeze([-1, -0.05, 0] as const),
        closingSpeed: kmhToCellsPerSec(110),
        impulse: 34_000,
      }),
    ]),
    exteriorProbes: Object.freeze([
      Object.freeze({ name: 'pole_nose_apex', fine: Object.freeze([fx * 0.98, fy * 0.50, fz * 0.50] as const), role: 'exterior' as const }),
      Object.freeze({ name: 'pole_hood_crease', fine: Object.freeze([fx * 0.84, fy * 0.66, fz * 0.50] as const), role: 'exterior' as const }),
    ]),
  })

  const sideTbone: SevereCabinCrashScenario = Object.freeze({
    kind: 'side_tbone',
    speedKmh: 108,
    impacts: Object.freeze([
      Object.freeze({
        point: Object.freeze([fx * 0.52, fy * 0.46, fz * 0.01] as const),
        inward: Object.freeze([0, 0, 1] as const),
        closingSpeed: kmhToCellsPerSec(108),
        impulse: 36_000,
      }),
      Object.freeze({
        point: Object.freeze([fx * 0.46, fy * 0.46, fz * 0.99] as const),
        inward: Object.freeze([0, 0, -1] as const),
        closingSpeed: kmhToCellsPerSec(108),
        impulse: 36_000,
      }),
    ]),
    exteriorProbes: Object.freeze([
      Object.freeze({ name: 'left_door_skin', fine: Object.freeze([fx * 0.52, fy * 0.46, fz * 0.02] as const), role: 'exterior' as const }),
      Object.freeze({ name: 'right_door_skin', fine: Object.freeze([fx * 0.46, fy * 0.46, fz * 0.98] as const), role: 'exterior' as const }),
    ]),
  })

  const rollover: SevereCabinCrashScenario = Object.freeze({
    kind: 'rollover',
    speedKmh: 105,
    impacts: Object.freeze([
      Object.freeze({
        point: Object.freeze([fx * 0.52, fy * 0.99, fz * 0.08] as const),
        inward: Object.freeze([0, -0.82, 0.57] as const),
        closingSpeed: kmhToCellsPerSec(105),
        impulse: 30_000,
      }),
      Object.freeze({
        point: Object.freeze([fx * 0.46, fy * 0.99, fz * 0.92] as const),
        inward: Object.freeze([0, -0.82, -0.57] as const),
        closingSpeed: kmhToCellsPerSec(105),
        impulse: 30_000,
      }),
    ]),
    exteriorProbes: Object.freeze([
      Object.freeze({ name: 'roof_rail_left', fine: Object.freeze([fx * 0.52, fy * 0.98, fz * 0.08] as const), role: 'exterior' as const }),
      Object.freeze({ name: 'roof_rail_right', fine: Object.freeze([fx * 0.46, fy * 0.98, fz * 0.92] as const), role: 'exterior' as const }),
    ]),
  })

  return Object.freeze([frontal, pole, sideTbone, rollover])
}

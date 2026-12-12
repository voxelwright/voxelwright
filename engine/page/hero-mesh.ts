import type { DriverDoor } from './car-entry.ts'
// HMS1 exterior skins. Drawn over the coarse 10 cm structural core (with optional legacy 1:1 grid in tests).
import { HERO_ALL_PARTS, HERO_FLAG_ALBEDO_ATLAS, HERO_PART_ID, HERO_SUBROLE_WGSL, HERO_SUBROLES, MAX_HERO_SUBROLE, HMS1_ATLAS_SIDES, MAX_HERO_PART_ID, MAX_HMS_BYTES, MAX_HMS_TRIANGLES, MODULAR_PART_START } from './hero-limits.mjs'
import { DEPTH, shader } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, NIGHT_LIFT, NIGHT_LIFT_FALLOFF, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { HERO_NIGHT_GLOW, HERO_NIGHT_LIFT, HERO_NIGHT_NO_GI, HERO_NIGHT_NO_PROBE, NIGHT_GLOW, NIGHT_GLOW_PALE, STYLE_C } from './style.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { TUBE_LIGHTS_STRUCT, TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_BYTES } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT, WORKBENCH_KNOBS_BYTES } from './workbench-knobs.ts'
import { LAMP_AUX_WHITE, LAMP_HEAD, LAMP_HEAD_SHIFT, LAMP_NO_BROW, LAMP_TAIL, LAMP_TAIL_SHIFT, LIVERY_BARE_MOUNTS, LIVERY_BLANK_PLATES, LIVERY_GRILLE, LIVERY_GRILLE_SHIFT, LIVERY_ON, LIVERY_SECONDARY, packLamps, packLivery, type HeroLamps, type HeroLivery } from './hero-livery.ts'
import { SHADER_PROBE_STRUCTS_WGSL, SHADER_PROBE_FIND_WGSL, SHADER_PROBE_QUERY_BYTES, type ShaderProbeGpu } from './shader-probe.ts'

import { SKY_IRRADIANCE_WGSL, SKY_LUT_DIMS, SKY_VIEW_SAMPLE_WGSL, type SkyLut } from './sky-lut.ts'
import { DYN_SHADOW_STRUCTS_WGSL } from './march-shade-wgsl.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { buildCrashField, CRASH_RIG_GROUP_IN, CRASH_RIG_GROUPS, CRASH_RIG_IN_FLOATS, CRASH_RIG_OUT_FLOATS, CRASH_SHADING_WGSL, crashCpuCounts, crashGridShown, crashSettings, crashSettingsRevision, hideCrashGrid, sampleCrashGrid, showCrashGrid, type CrashGridShown, type DeformState, type DeformVec3 } from './crash-field.ts'
import { DEVICE } from './bay.ts'
import { releaseBuffer } from './wasm.ts'

export const HERO_INSTANCE_BYTES = 848
export const HERO_SHADOW_BYTES = 640
// Style C adds one vec4f to the view (`night`, #1117 round 5: x is 1 where the frame draws voxel GI, 0 where it does not).
export const HERO_VIEW_BYTES = STYLE_C ? 288 : 272
export const HERO_CUT_CORE = 7
import { HERO_SOOT, patrolPulseMask } from './hero-constants.ts'
export { HERO_SOOT, patrolPulseMask } from './hero-constants.ts'
// The inward cowl is below and forward of its backing at the windshield foot.
export const HERO_COWL_BACKING = [-3, 2, 0] as const
/** Rest-normal offsets for exterior paint, trim, and fascia whose primary backing is recessed. */
export const HERO_BACKING_OFFSETS = [-.5,-1,-1.5,-2,1,-2.5,2,-3,3,-4] as const
/** GPU-only vertex copy flag marking intact triangles backed by `heroSurfaceOccupancy` (bit 3, outside HMS1). */
export const HERO_GPU_FLAG_BASELINE_SUPPORTED = 8
const HERO_BODY_PANEL_MASK = (1 << HERO_PART_ID.FRONT_BUMPER) | (1 << HERO_PART_ID.REAR_BUMPER)
  | (1 << HERO_PART_ID.HOOD) | (1 << HERO_PART_ID.TAILGATE)
  | (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_FR)
  | (1 << HERO_PART_ID.DOOR_RL) | (1 << HERO_PART_ID.DOOR_RR)
  | (1 << HERO_PART_ID.FENDER_FL) | (1 << HERO_PART_ID.FENDER_FR)
const VERTEX_BYTES = 20
/** How far behind a kidney's chrome (rest cells) its matte slats and backing still belong to it (#584). */
const KIDNEY_DEPTH = 6
const CRASH_RIG_NONE = new Float32Array(CRASH_RIG_OUT_FLOATS)
const CAP_VERTEX_BYTES = 36
/**
 * Frames between two builds of one car's crash field (#958). A car's first blow builds its field on that frame; the blows
 * that follow it (a chase's crash lands a dozen in as many frames) are gathered into the next build, at most this many
 * frames on. On a ROG Ally each build was 2.3 to 7.5 ms, and one ran in seven of the crash's eleven slow frames.
 */
export const CRASH_FIELD_GAP = 4
const align = (bytes: number, step: number) => Math.ceil(bytes / step) * step
type V3 = readonly [number, number, number]
type V4 = readonly [number, number, number, number]
export type HeroPlane = V4
export type ShaderDebugView = 'beauty' | 'role' | 'material' | 'atlas' | 'normal' | 'deform'
export const HERO_DEBUG_VIEWS = ['beauty', 'role', 'material', 'atlas', 'normal', 'deform'] as const satisfies readonly ShaderDebugView[]
export const heroDebugMode = (mode: ShaderDebugView) => HERO_DEBUG_VIEWS.indexOf(mode)

export interface HeroDescriptor {
  readonly version: 1
  readonly url: string
  readonly sha256: string
  readonly byteLength: number
}
/**
 * Lossless square RGBA8 PNG over the LOD0 atlas UVs (`heroSurfaceMask`): R trim (0 paint .. 1 black trim),
 * G shut-line darkness, B piano-black trim, A 1 inside a paint/trim chart. Absent for sub-meshes and the LOD1.
 */
export interface HeroSurfaceMaskDescriptor {
  readonly url: string
  readonly sha256: string
  readonly byteLength: number
  readonly side: number
}
export const MAX_SURFACE_MASK_BYTES = 16 << 20
export const MAX_SURFACE_MASK_SIDE = 4096
/** A phone uploads the mask at most this side (its 1024 mip): 5.6 MB of VRAM with mips instead of 22.4 MB at 2048. */
export const PHONE_SURFACE_MASK_SIDE = 1024
let surfaceMaskOn = true, surfaceMaskSide = MAX_SURFACE_MASK_SIDE
/**
 * Draws hero exteriors with (`true`, the default) or without their surface mask (`?surfaceMask=0`, the workbench's
 * `--no-surface-mask`), from the next frame. A skin loaded while it is off never fetches its mask.
 */
export function setHeroSurfaceMask(on: boolean): boolean {
  surfaceMaskOn = on
  return surfaceMaskOn
}
export const heroSurfaceMaskOn = (): boolean => surfaceMaskOn
/** A phone caps the uploaded mask at PHONE_SURFACE_MASK_SIDE; it applies to masks uploaded after the call. */
export function setHeroSurfaceMaskTier(phone: boolean): number {
  surfaceMaskSide = phone ? PHONE_SURFACE_MASK_SIDE : MAX_SURFACE_MASK_SIDE
  return surfaceMaskSide
}
export type HeroChart = readonly [layer: number, subrole: number, u: number, v: number, width: number, height: number]
export interface HeroGrid {
  readonly size: V3
  /** Authoritative x-fastest, then z, then y kinds (coarse 10 cm core on mesh cars, or 1:1 grid in tests). */
  readonly kinds: ArrayLike<number>
  /** HMS1 rest-space extent when `kinds` is at coarser resolution than HMS1 vertices (defaults to `size`). */
  readonly restSize?: V3
  /** Origin of HMS1 rest-space `(0,0,0)` in `kinds` grid units when coarse (e.g. `look.low`, defaults to `[0,0,0]`). */
  readonly origin?: V3
  /** Rest units per `kinds` grid cell (e.g. `4` for 10 cm coarse core under 2.5 cm HMS1; defaults to `restSize[0]/size[0]` or `1`). */
  readonly per?: number
}
export interface HeroCrop extends HeroGrid {
  readonly origin: V3
  /** Occupancy-grid cells per HMS1 rest unit (e.g. `0.25` for coarse 10 cm occupancy under 2.5 cm HMS1; defaults to `1`). */
  readonly scale?: number
  /** Replace all contents as one revision with the corresponding core and pose. */
  readonly revision: number
  /** Dirty local texture box from the preceding revision, when dimensions and crop origin match. */
  readonly dirty?: { readonly low: V3; readonly size: V3 }
  /**
   * Optional intact baseline reference for incremental dirty tracking.
   */
  readonly base?: ArrayLike<number>
}
export interface HeroAssetInput {
  readonly descriptor: HeroDescriptor
  readonly baseline: HeroGrid
  readonly charts?: readonly HeroChart[]
  /** The LOD0's per-pixel paint/trim mask; sub-meshes and the LOD1 have none and bind a zero texel. */
  readonly surfaceMask?: HeroSurfaceMaskDescriptor
}
interface DrawRange {
  readonly first: number
  readonly count: number
  readonly layer: number
  readonly subrole: number
  /** True when any triangle in the range carries double-sided faces (glass, cabin liner, or wheel-arch liners `flags & 4`). */
  readonly doubleSided?: boolean
  /** True when every triangle in the range is double-sided (uniform hardware `cullMode: 'none'` is exact). */
  readonly allDoubleSided?: boolean
  /** True when any triangle carries the explicit wheel-arch liner double-sided flag (`flags & 4`). */
  readonly hasLiner?: boolean
  /** True when any triangle in the range belongs to a front panel that crash deformation can open (`crashOpened`). */
  readonly hasCrashOpenable?: boolean
  /** True when every triangle in the range belongs to a crash-openable front panel. */
  readonly allCrashOpenable?: boolean
}
interface MeshData {
  readonly vertices: Uint8Array<ArrayBuffer>
  readonly indices: Uint8Array<ArrayBuffer>
  readonly atlas: Uint8Array<ArrayBuffer>
  /** Square atlas side: 128, or 256 for a large albedo-atlas sub-mesh (HMS1_ATLAS_SIDES). */
  readonly atlasSide: number
  readonly ranges: readonly DrawRange[]
  readonly hasEngineBay: boolean
  /**
   * Every vertex carries HERO_FLAG_ALBEDO_ATLAS: the atlas is sRGB albedo + roughness, not the detail look-up.
   * Bit 1 also marks crease vertices on an exterior, so one flagged vertex is not enough.
   */
  readonly hasAlbedoAtlas: boolean
}

export function decodeMesh(buffer: ArrayBuffer): MeshData {
  const words = new DataView(buffer)
  const word = (at: number) => words.getUint32(at, true)
  const fail = () => new Error('Invalid HMS1 payload')
  if (buffer.byteLength < 32 || buffer.byteLength > MAX_HMS_BYTES || word(0) !== 0x31534d48
      || word(4) !== buffer.byteLength || !HMS1_ATLAS_SIDES.includes(word(20)) || word(24) !== word(20) || word(28) !== 0) throw fail()
  const atlasSide = word(20), atlasBytes = atlasSide * atlasSide * 4
  const vertexCount = word(8), indexCount = word(12), rangeCount = word(16)
  const vertexOffset = 32 + rangeCount * 16
  const indexOffset = vertexOffset + vertexCount * VERTEX_BYTES
  const indexEnd = indexOffset + indexCount * 2
  const atlasOffset = align(indexEnd, 4)
  if (!vertexCount || vertexCount > 65_536 || !indexCount || indexCount % 3
      || indexCount / 3 > MAX_HMS_TRIANGLES || !rangeCount || rangeCount > indexCount / 3 || atlasOffset + atlasBytes !== buffer.byteLength) throw fail()
  const vertices = new Uint8Array(buffer, vertexOffset, indexOffset - vertexOffset)
  const indices = new Uint8Array(buffer, indexOffset, atlasOffset - indexOffset)
  const half = (at: number) => words.getUint16(at, true)
  if (new Uint8Array(buffer, indexEnd, atlasOffset - indexEnd).some(x => x !== 0)) throw fail()
  let hasEngineBay = false, hasAlbedoAtlas = true
  for (let p = vertexOffset; p < indexOffset; p += VERTEX_BYTES) {
    const part = words.getUint8(p + 19)
    if ([0, 2, 4].some(i => (half(p + i) & 0x7c00) === 0x7c00) || half(p + 6) !== 0x3c00
        || half(p + 8) === 0x8000 || half(p + 10) === 0x8000
        || words.getUint8(p + 16) > 6 || words.getUint8(p + 17) > 7
        || words.getUint8(p + 18) > MAX_HERO_SUBROLE || part > MAX_HERO_PART_ID) throw fail()
    if (part === HERO_PART_ID.ENGINE_BAY) hasEngineBay = true
    if ((words.getUint8(p + 17) & HERO_FLAG_ALBEDO_ATLAS) === 0) hasAlbedoAtlas = false
  }
  const ranges: DrawRange[] = []
  let next = 0
  for (let p = 32; p < vertexOffset; p += 16) {
    const [first, count, layer, subrole] = [word(p), word(p + 4), word(p + 8), word(p + 12)]
    if (first !== next || !count || count % 3 || count > indexCount - next || layer > 6 || subrole > MAX_HERO_SUBROLE) throw fail()
    const layerDouble = layer === 1 || layer === 5
    let doubleSided = layerDouble
    let allDoubleSided = true
    let hasLiner = false
    let hasCrashOpenable = false
    let allCrashOpenable = layer !== 1
    for (let i = first; i < first + count; i += 3) {
      const [a, b, c] = [0, 1, 2].map(k => half(indexOffset + (i + k) * 2))
      if (a === b || b === c || c === a || [a, b, c].some(id =>
        id >= vertexCount || vertices[id * VERTEX_BYTES + 16] !== layer
        || vertices[id * VERTEX_BYTES + 18] !== subrole)) throw fail()
      const triLiner = ((vertices[a * VERTEX_BYTES + 17] | vertices[b * VERTEX_BYTES + 17] | vertices[c * VERTEX_BYTES + 17]) & 4) !== 0
      if (triLiner) { hasLiner = true; doubleSided = true }
      if (!layerDouble && !triLiner) allDoubleSided = false
      if (layer !== 1) {
        const part = vertices[a * VERTEX_BYTES + 19]
        const triOpen = part === HERO_PART_ID.HOOD || part === HERO_PART_ID.FRONT_BUMPER
            || part === HERO_PART_ID.FENDER_FL || part === HERO_PART_ID.FENDER_FR
            || part === HERO_PART_ID.LAMPS_FRONT
        if (triOpen) hasCrashOpenable = true
        else allCrashOpenable = false
      }
      if (subrole) {
        const [ua, ub, uc] = [a, b, c].map(id => vertexOffset + id * VERTEX_BYTES + 12)
        if ((half(ub) - half(ua)) * (half(uc + 2) - half(ua + 2))
            === (half(uc) - half(ua)) * (half(ub + 2) - half(ua + 2))) throw fail()
      }
    }
    ranges.push({ first, count, layer, subrole, doubleSided, allDoubleSided, hasLiner, hasCrashOpenable, allCrashOpenable })
    next += count
  }
  if (next !== indexCount) throw fail()
  return { vertices, indices, atlas: new Uint8Array(buffer, atlasOffset, atlasBytes), atlasSide, ranges, hasEngineBay, hasAlbedoAtlas }
}

/** Four staggered double pulses per 800 ms cycle. Both the drawn lenses and their light
 * sources consume this frame's bits (side + 2 for blue). */


const PATROL_RED: V3 = [1, .02, .015]
const PATROL_BLUE: V3 = [.03, .12, 1]
const PATROL_AMBER: V3 = [1, .32, .02]

export interface HeroLamp {
  readonly colour: V3
  readonly position: V3
  readonly normal: V3
  readonly sub: number
  readonly part: number
  readonly phase: number
}

/** One source per running lamp corner and per contiguous, same-colour strobe lens on each
 * side. The grille, roof and sill can share a colour but occupy different parts of the car. */
export function heroLampSources(mesh: Pick<MeshData, 'vertices' | 'indices' | 'ranges'>, midZ: number): HeroLamp[] {
  const vertices = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  type Bounds = { lo: number[]; hi: number[]; normal: number[]; sub: number; part: number; phase: number }
  const boxes: Bounds[] = []
  for (const range of mesh.ranges) {
    const sub = range.subrole
    if (range.layer !== HERO_LAYER_ID.LAMP || sub < HERO_SUBROLES.LAMP.FL || sub > HERO_SUBROLES.LAMP.STROBE_AMBER) continue
    for (let i = range.first; i < range.first + range.count; i += 3) {
      const offsets = [0, 1, 2].map(k => indices.getUint16((i+k)*2, true) * VERTEX_BYTES)
      const points = offsets.map((o): V3 => [readHalf(vertices.getUint16(o,true)), readHalf(vertices.getUint16(o+2,true)), readHalf(vertices.getUint16(o+4,true))])
      const lo = [0, 1, 2].map(k => Math.min(...points.map(p => p[k])))
      const hi = [0, 1, 2].map(k => Math.max(...points.map(p => p[k])))
      const strobe = sub > HERO_SUBROLES.LAMP.RR
      const phase = strobe ? Number((lo[2]+hi[2])/2 < midZ) + 2*Number(sub === HERO_SUBROLES.LAMP.STROBE_BLUE) : 0
      const part = vertices.getUint8(offsets[0]+19)
      const [a,b,c] = points
      const normal = [...cross(add(b,a,-1), add(c,a,-1))]
      // Join every touching box, including when this triangle bridges two earlier faces.
      for (let j = boxes.length - 1; j >= 0; j--) {
        const b = boxes[j]
        if (b.part !== part || b.sub !== sub || b.phase !== phase) continue
        if (strobe && lo.some((v, k) => v > b.hi[k] || hi[k] < b.lo[k])) continue
        for (let k = 0; k < 3; k++) {
          lo[k] = Math.min(lo[k], b.lo[k])
          hi[k] = Math.max(hi[k], b.hi[k])
          normal[k] += b.normal[k]
        }
        boxes.splice(j, 1)
      }
      boxes.push({ lo, hi, normal, part, sub, phase })
    }
  }
  return boxes.map(({ lo, hi, normal, part, sub, phase }) => ({
    position: [(lo[0]+hi[0])/2, (lo[1]+hi[1])/2, (lo[2]+hi[2])/2],
    normal: mul([normal[0], normal[1], normal[2]], 1 / (Math.hypot(...normal) || 1)),
    colour: sub === HERO_SUBROLES.LAMP.STROBE_BLUE ? PATROL_BLUE : sub === HERO_SUBROLES.LAMP.STROBE_AMBER ? PATROL_AMBER
      : sub <= HERO_SUBROLES.LAMP.FR ? [1, .94, 1] : PATROL_RED,
    part, sub, phase,
  }))
}

/**
 * The crash rig's input (#584 stage 2, `crash-field.ts` `CRASH_RIG_IN_FLOATS`) in the mesh's own rest cells: the two
 * kidneys (the front bumper's chrome split at its lateral middle, low side first, deepened to the dark slats and
 * backing behind that chrome), the two headlamps (front lamp subroles 1 and 2) as box centre and half extent, then the
 * hood's cowl hinge and front lip along the forward axis (found from the front bumper to the rear one), its lateral
 * span, its top and the axis code (0 +x, 1 -x, 2 +z, 3 -z), then the front fenders' rear edge and the doors' rear edge
 * along that axis (NaN without fenders or doors).
 * Null when the mesh has neither bumper (a cockpit or engine bay sub-mesh). A part the mesh lacks stays zero: absent.
 */
export function heroCrashRig(mesh: Pick<MeshData, 'vertices'>): Float32Array<ArrayBuffer> | null {
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const count = mesh.vertices.byteLength / VERTEX_BYTES
  const at = (i: number): V3 => [readHalf(v.getUint16(i*VERTEX_BYTES,true)), readHalf(v.getUint16(i*VERTEX_BYTES+2,true)), readHalf(v.getUint16(i*VERTEX_BYTES+4,true))]
  const box = () => ({ lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity], n: 0 })
  type Box = ReturnType<typeof box>
  const grow = (b: Box, p: V3) => { for (let a = 0; a < 3; a++) { b.lo[a] = Math.min(b.lo[a], p[a]); b.hi[a] = Math.max(b.hi[a], p[a]) } b.n++ }
  const front = box(), rear = box(), chrome = box(), hood = box(), fender = box(), doors = box(), lamps = [box(), box()]
  for (let i = 0; i < count; i++) {
    const o = i*VERTEX_BYTES, layer = v.getUint8(o+16), sub = v.getUint8(o+18), part = v.getUint8(o+19)
    if (part === HERO_PART_ID.FRONT_BUMPER) { grow(front, at(i)); if (layer === HERO_LAYER_ID.CHROME_METAL) grow(chrome, at(i)) }
    else if (part === HERO_PART_ID.REAR_BUMPER) grow(rear, at(i))
    else if (part === HERO_PART_ID.HOOD) grow(hood, at(i))
    else if (part === HERO_PART_ID.FENDER_FL || part === HERO_PART_ID.FENDER_FR) grow(fender, at(i))
    else if (part >= HERO_PART_ID.DOOR_FL && part <= HERO_PART_ID.DOOR_RR) grow(doors, at(i))
    else if (part === HERO_PART_ID.LAMPS_FRONT && layer === HERO_LAYER_ID.LAMP && (sub === HERO_SUBROLES.LAMP.FL || sub === HERO_SUBROLES.LAMP.FR)) grow(lamps[sub-HERO_SUBROLES.LAMP.FL], at(i))
  }
  if (!front.n || !rear.n) return null
  const mid = (b: Box): V3 => [(b.lo[0]+b.hi[0])/2, (b.lo[1]+b.hi[1])/2, (b.lo[2]+b.hi[2])/2]
  const [f, r] = [mid(front), mid(rear)]
  const axis = Math.abs(f[0]-r[0]) >= Math.abs(f[2]-r[2]) ? 0 : 2, across = 2 - axis
  const sign = f[axis] >= r[axis] ? 1 : -1
  const out = new Float32Array(CRASH_RIG_IN_FLOATS)
  const rearEdge = (b: Box) => b.n >= 8 ? (sign > 0 ? b.lo[axis] : -b.hi[axis]) : NaN
  out[CRASH_RIG_IN_FLOATS-2] = rearEdge(fender)
  out[CRASH_RIG_IN_FLOATS-1] = rearEdge(doors)
  const group = (g: number, b: Box) => {
    if (b.n < 4) return
    const c = mid(b)
    out.set([...c, ...[0,1,2].map(a => (b.hi[a]-b.lo[a])/2)], g*CRASH_RIG_GROUP_IN)
  }
  if (chrome.n >= 8) {
    const split = (chrome.lo[across]+chrome.hi[across])/2, kidneys = [box(), box()]
    for (let i = 0; i < count; i++) {
      const o = i*VERTEX_BYTES
      if (v.getUint8(o+19) !== HERO_PART_ID.FRONT_BUMPER || v.getUint8(o+16) !== HERO_LAYER_ID.CHROME_METAL) continue
      const p = at(i)
      grow(kidneys[p[across] < split ? 0 : 1], p)
    }
    // Deepen each kidney to the dark slats and backing inside its chrome window (the bumper's matte trim no more than
    // KIDNEY_DEPTH rest cells behind the frame), so the shader's box holds the whole grille and not just its chrome.
    const deep = kidneys.map(k => ({ lo: k.lo[axis], hi: k.hi[axis] }))
    for (let i = 0; i < count; i++) {
      const o = i*VERTEX_BYTES
      if (v.getUint8(o+19) !== HERO_PART_ID.FRONT_BUMPER || v.getUint8(o+16) !== HERO_LAYER_ID.TRIM_MATTE) continue
      const p = at(i)
      kidneys.forEach((k, g) => {
        if (k.n < 4 || p[across] < k.lo[across] || p[across] > k.hi[across] || p[1] < k.lo[1] || p[1] > k.hi[1]) return
        if (p[axis] < k.lo[axis] - KIDNEY_DEPTH || p[axis] > k.hi[axis] + KIDNEY_DEPTH) return
        deep[g].lo = Math.min(deep[g].lo, p[axis]); deep[g].hi = Math.max(deep[g].hi, p[axis])
      })
    }
    kidneys.forEach((k, g) => { k.lo[axis] = deep[g].lo; k.hi[axis] = deep[g].hi })
    group(0, kidneys[0]); group(1, kidneys[1])
  }
  group(2, lamps[0]); group(3, lamps[1])
  if (hood.n >= 8) {
    const along = [sign > 0 ? hood.lo[axis] : -hood.hi[axis], sign > 0 ? hood.hi[axis] : -hood.lo[axis]]
    out.set([along[0], along[1], hood.lo[across], hood.hi[across], hood.hi[1], (axis === 0 ? 0 : 2) + (sign > 0 ? 0 : 1)], CRASH_RIG_GROUPS*CRASH_RIG_GROUP_IN)
  }
  return out
}
/** Each mesh's rig input (`heroCrashRig`), found on first use. */
const crashRigs = new WeakMap<MeshData, Float32Array<ArrayBuffer> | null>()
let crashRigsFound = 0
function crashRigOf(mesh: MeshData): Float32Array<ArrayBuffer> | null {
  let rig = crashRigs.get(mesh)
  if (rig === undefined) { rig = heroCrashRig(mesh); crashRigs.set(mesh, rig); crashRigsFound++ }
  return rig
}
/** How many meshes' crash rigs have been found (for checks: they are found as a mesh is prepared, never in a frame). */
export function heroCrashRigsFound(): number { return crashRigsFound }

export interface HeroWindscreenFrit {
  readonly yFoot: number
  readonly yHeader: number
  readonly halfWFoot: number
  readonly halfWHeader: number
  readonly alongMin: number
  readonly alongMax: number
  readonly rake: number
}

/**
 * Measure a hero mesh's own windscreen perimeter (in rest cells) from its forward-facing GLASS vertices so the
 * ceramic frit shader frames each car's actual windscreen instead of hardcoding one car's box (#1137).
 * Returns null for sub-meshes, panes without a windscreen, or tiny synthetic test meshes (< 32 windscreen vertices).
 */
export function heroWindscreenFrit(
  mesh: Pick<MeshData, 'vertices'>,
  size: V3,
  frontZ = false,
  frontNegative = false,
): HeroWindscreenFrit | null {
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const count = mesh.vertices.byteLength / VERTEX_BYTES
  const alongAxis = frontZ ? 2 : 0
  const acrossAxis = frontZ ? 0 : 2
  const alongSize = Math.max(1, size[alongAxis])
  const acrossSize = Math.max(1, size[acrossAxis])
  const midAcross = acrossSize * 0.5
  const frontSign = frontNegative ? -1 : 1
  const all: { along: number; y: number; lat: number }[] = []
  const center: { along: number; y: number }[] = []
  for (let i = 0; i < count; i++) {
    const o = i * VERTEX_BYTES
    if (v.getUint8(o + 16) !== HERO_LAYER_ID.GLASS) continue
    const n = readNormal(v, o)
    const forwardN = n[alongAxis] * frontSign
    if (forwardN <= 0.12 || n[1] <= 0.35 || Math.abs(n[acrossAxis]) >= 0.45) continue
    const p: V3 = [readHalf(v.getUint16(o, true)), readHalf(v.getUint16(o + 2, true)), readHalf(v.getUint16(o + 4, true))]
    const along = frontNegative ? alongSize - p[alongAxis] : p[alongAxis]
    if (1 - along / alongSize >= 0.58) continue
    const lat = Math.abs(p[acrossAxis] - midAcross)
    all.push({ along, y: p[1], lat })
    if (lat < acrossSize * 0.15) center.push({ along, y: p[1] })
  }
  if (center.length < 16 || all.length < 32) return null
  const ys = center.map(p => p.y).sort((a, b) => a - b)
  const xs = center.map(p => p.along).sort((a, b) => a - b)
  const yFoot = ys[Math.floor(ys.length * 0.01)]
  const yHeader = ys[Math.floor(ys.length * 0.99)]
  if (yHeader - yFoot < 4) return null
  const centerAlongMin = xs[Math.floor(xs.length * 0.01)]
  const alongMax = xs[Math.floor(xs.length * 0.99)]
  const lowBand: number[] = []
  const highBand: number[] = []
  const yLowCut = yFoot + (yHeader - yFoot) * 0.33
  const yHighCut = yFoot + (yHeader - yFoot) * 0.67
  for (let i = 0; i < all.length; i++) {
    const p = all[i]
    if (p.along < centerAlongMin - 3 || p.along > alongMax + 3 || p.y < yFoot - 2 || p.y > yHeader + 2) continue
    if (p.y <= yLowCut) lowBand.push(p.lat)
    if (p.y >= yHighCut) highBand.push(p.lat)
  }
  if (!lowBand.length || !highBand.length) return null
  lowBand.sort((a, b) => a - b)
  highBand.sort((a, b) => a - b)
  const halfWFoot = lowBand[Math.floor(lowBand.length * 0.98)]
  const halfWHeader = highBand[Math.floor(highBand.length * 0.98)]
  // Include gently bowed upper windscreen corners (up to 5 cells behind the centreline header) without pulling in side glass.
  let alongMin = centerAlongMin
  for (let i = 0; i < all.length; i++) {
    const p = all[i]
    if (p.y >= yHighCut && p.y <= yHeader + 2 && p.lat <= halfWHeader + 1 && p.along >= centerAlongMin - 5 && p.along < alongMin) {
      alongMin = p.along
    }
  }
  const rake = Math.hypot(alongMax - centerAlongMin, yHeader - yFoot) / (yHeader - yFoot)
  return { yFoot, yHeader, halfWFoot, halfWHeader, alongMin, alongMax, rake }
}
const windscreenFrits = new WeakMap<MeshData, (HeroWindscreenFrit | null | undefined)[]>()
function windscreenFritOf(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean): HeroWindscreenFrit | null {
  const key = (frontZ ? 2 : 0) | (frontNegative ? 1 : 0)
  let table = windscreenFrits.get(mesh)
  if (!table) { table = [undefined, undefined, undefined, undefined]; windscreenFrits.set(mesh, table) }
  let frit = table[key]
  if (frit === undefined) { frit = heroWindscreenFrit(mesh, size, frontZ, frontNegative); table[key] = frit }
  return frit
}

/**
 * Rest-space front hinge pivot `[x, y, z]` of the driver's front-left door (`HERO_PART_ID.DOOR_FL`, #1279),
 * computed once per mesh from its `DOOR_FL` vertex bounds along the vehicle's forward and outer lateral edges.
 * Returns `null` when the mesh carries no `DOOR_FL` vertices (e.g. sub-meshes or coarse LOD1 shells).
 */
export function heroDoorFLHinge(mesh: Pick<MeshData, 'vertices'>, size: V3, frontZ: boolean, frontNegative: boolean): V3 | null {
  return measureDoor(mesh, size, frontZ, frontNegative)?.hinge ?? null
}

function measureDoor(mesh: Pick<MeshData, 'vertices'>, size: V3, frontZ: boolean, frontNegative: boolean) {
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const count = mesh.vertices.byteLength / VERTEX_BYTES
  let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity
  let hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity
  let n = 0
  for (let i = 0; i < count; i++) {
    const o = i * VERTEX_BYTES
    if (v.getUint8(o + 19) !== HERO_PART_ID.DOOR_FL) continue
    const x = readHalf(v.getUint16(o, true))
    const y = readHalf(v.getUint16(o + 2, true))
    const z = readHalf(v.getUint16(o + 4, true))
    if (x < lo0) lo0 = x; if (x > hi0) hi0 = x
    if (y < lo1) lo1 = y; if (y > hi1) hi1 = y
    if (z < lo2) lo2 = z; if (z > hi2) hi2 = z
    n++
  }
  if (n < 8) return null
  const lo = [lo0, lo1, lo2], hi = [hi0, hi1, hi2]
  const axis = frontZ ? 2 : 0
  const across = 2 - axis
  const sign = frontNegative ? -1 : 1
  const span = Math.max(0, hi[axis] - lo[axis])
  const inset = Math.min(1.5, span * 0.06)
  const hingeAlong = sign > 0 ? hi[axis] - inset : lo[axis] + inset
  const doorMidAcross = 0.5 * (lo[across] + hi[across])
  const hingeAcross = doorMidAcross < size[across] * 0.5 ? lo[across] : hi[across]
  const out: [number, number, number] = [0, 0.5 * (lo1 + hi1), 0]
  out[axis] = hingeAlong
  out[across] = hingeAcross
  // Pick actual panel vertices. A point on the bounds can hang well
  // outside a curved door, especially at the raked rear of a window.
  const length = span - inset
  const surface = (fromHinge: number, inboard: number, drop: number): V3 => {
    const inside = doorMidAcross < size[across] * 0.5 ? 1 : -1
    let best = Infinity
    let point: V3 = out
    for (let i = 0; i < count; i++) {
      const o = i * VERTEX_BYTES
      if (v.getUint8(o + 19) !== HERO_PART_ID.DOOR_FL) continue
      const d = sign * (hingeAlong - readHalf(v.getUint16(o + axis * 2, true)))
      const z = inside * (readHalf(v.getUint16(o + across * 2, true)) - hingeAcross)
      const y = hi1 - readHalf(v.getUint16(o + 2, true))
      const error = (d - fromHinge) ** 2 + (z - inboard) ** 2 + (y - drop) ** 2
      if (error < best) { best = error; point = [d, z, y] }
    }
    return point
  }
  return { hinge: out, length, top: hi1, outer: surface(length * 0.93, length * 0.06, length * 0.025),
    inner: surface(length * 0.56, length * 0.2, length * 0.07) }
}
const doorFLPresence = new WeakMap<MeshData, boolean>()
function meshHasDoorFL(mesh: MeshData): boolean {
  let has = doorFLPresence.get(mesh)
  if (has === undefined) {
    has = false
    const count = mesh.vertices.byteLength / VERTEX_BYTES
    for (let i = 0; i < count && !has; i++) has = mesh.vertices[i * VERTEX_BYTES + 19] === HERO_PART_ID.DOOR_FL
    doorFLPresence.set(mesh, has)
  }
  return has
}
/**
 * The pivot a mesh's `DOOR_FL` vertices swing about: `exact` (the exterior's hinge handed to a cockpit sub-mesh) when
 * the mesh carries any `DOOR_FL` card at all, else the pivot read from its own door bounds, `null` with no card.
 */
export function heroDoorFLPivot(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean, exact?: V3): V3 | null {
  if (exact) return meshHasDoorFL(mesh) ? exact : null
  return doorFLHingeOf(mesh, size, frontZ, frontNegative)
}

/** The same rest-space pivot drives the hand, the painted panel and its shadow.
 * Keep the vertex scan off the frame loop, including when a sleeping car wakes. */
type DoorBounds = ReturnType<typeof measureDoor>
const doorFLHinges = new WeakMap<MeshData, (DoorBounds | undefined)[]>()
function doorBounds(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean) {
  const key = (frontZ ? 2 : 0) | (frontNegative ? 1 : 0)
  let table = doorFLHinges.get(mesh)
  if (!table) { table = []; doorFLHinges.set(mesh, table) }
  if (table[key] === undefined) table[key] = measureDoor(mesh, size, frontZ, frontNegative)
  return table[key]
}
function doorFLHingeOf(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean): V3 | null {
  return doorBounds(mesh, size, frontZ, frontNegative)?.hinge ?? null
}

export function driverDoorOf(mesh: MeshData, size: V3, front: number, low: V3, per: number): DriverDoor | undefined {
  const d = doorBounds(mesh, size, front >= 2, (front & 1) !== 0)
  if (!d || !(per > 0) || d.length < 4 * per) return undefined
  const hinge = d.hinge.map((v, k) => low[k] + v / per) as [number, number, number]
  const offset = (v: V3): V3 => [v[0] / per, v[1] / per, v[2] / per]
  return { hinge, length: d.length / per, top: low[1] + d.top / per, outer: offset(d.outer), inner: offset(d.inner) }
}
/** Older fleet shells label all panes GLASS_FIXED. Attach the pane over
 * the driver's panel on the GPU copy only. Weld coincident half-float
 * positions across UV seams and move whole panes so glass cannot tear or
 * pull a corner of the windshield out with the door. */
export function attachDriverGlass(mesh: MeshData, size: V3, vertices: Uint8Array): void {
  if (!mesh.ranges.some(r => r.layer === HERO_LAYER_ID.GLASS)) return
  const along = size[0] >= size[2] ? 0 : 2, across = 2 - along
  const panel = doorBounds(mesh, size, along === 2, false)
  if (!panel) return
  const side = size[across], left = panel.hinge[across] < side / 2
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new Uint16Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength / 2)
  const parent = new Map<number, number>()
  const root = (i: number): number => {
    // Halve chains as we go. A strip can arrive in reverse index order.
    for (let up = parent.get(i); up !== undefined; up = parent.get(i)) {
      const grand = parent.get(up)
      if (grand === undefined) return up
      parent.set(i, grand)
      i = grand
    }
    return i
  }
  const glass = new Map<number, number>()
  const weld = new Map<number, number>()
  for (const r of mesh.ranges) {
    if (r.layer !== HERO_LAYER_ID.GLASS) continue
    for (let j = r.first; j < r.first + r.count; j++) {
      const i = indices[j], o = i * VERTEX_BYTES
      if (mesh.vertices[o + 19] !== HERO_PART_ID.GLASS_FIXED) continue
      if (!glass.has(i)) {
        const key = v.getUint32(o, true) * 65536 + v.getUint16(o + 4, true)
        const first = weld.get(key) ?? i
        weld.set(key, first)
        glass.set(i, first)
      }
      if (j % 3 === 0) continue
      const a = glass.get(indices[j - j % 3])
      if (a === undefined) continue
      const u = root(a), w = root(glass.get(i)!)
      if (u !== w) parent.set(Math.max(u, w), Math.min(u, w))
    }
  }
  const panes = new Map<number, { min: number; max: number; side: boolean }>()
  for (const [i, id] of glass) {
    const k = root(id), o = i * VERTEX_BYTES
    const p = panes.get(k) ?? { min: Infinity, max: -Infinity, side: true }
    const x = readHalf(v.getUint16(o + along * 2, true)), z = readHalf(v.getUint16(o + across * 2, true))
    p.min = Math.min(p.min, x)
    p.max = Math.max(p.max, x)
    if ((left ? z : side - z) > side * 0.36 || readHalf(v.getUint16(o + 2, true)) < panel.hinge[1]) p.side = false
    panes.set(k, p)
  }
  const end = panel.hinge[along], start = end - panel.length
  for (const [i, id] of glass) {
    const p = panes.get(root(id))!
    const overlap = Math.min(p.max, end) - Math.max(p.min, start)
    if (p.side && overlap > 0.5 * (p.max - p.min)) vertices[i * VERTEX_BYTES + 19] = HERO_PART_ID.DOOR_FL
  }
}

/**
 * How each car's live occupancy texture was written (#958): `whole` (made and packed whole, or with no box), `box` (a
 * revision's box only) and `ahead` (a slab filled ahead by `warmLive`).
 */
const occupancyWrites = { whole: 0, box: 0, ahead: 0 }
/**
 * Why each whole write was whole (#958): `cold` (allocated on demand on first carve),
 * `layout` (its crop moved or resized), `skipped` (a revision's box missed); and the most cells one wrote.
 */
const wholeWhy = { cold: 0, unwarmed: 0, cut: 0, layout: 0, skipped: 0, mostCells: 0 }
export function heroOccupancyWrites(): { readonly whole: number; readonly box: number; readonly ahead: number; readonly why: Readonly<typeof wholeWhy> } { return { ...occupancyWrites, why: { ...wholeWhy } } }
/** The rig's input moved from a mesh's rest cells into the crash field's (rest = field * scale + origin). */
export function crashRigLocal(rig: Float32Array, origin: V3, scale: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(rig)
  for (let g = 0; g < CRASH_RIG_GROUPS; g++) {
    const o = g*CRASH_RIG_GROUP_IN
    if (!(rig[o+3] > 0 || rig[o+4] > 0 || rig[o+5] > 0)) continue
    for (let a = 0; a < 3; a++) { out[o+a] = (rig[o+a]-origin[a])/scale; out[o+3+a] = rig[o+3+a]/scale }
  }
  const h = CRASH_RIG_GROUPS*CRASH_RIG_GROUP_IN, code = rig[h+5], axis = code < 1.5 ? 0 : 2, across = 2 - axis, sign = code % 2 ? -1 : 1
  if (rig[h+1] > rig[h]) {
    out[h] = (rig[h]-sign*origin[axis])/scale
    out[h+1] = (rig[h+1]-sign*origin[axis])/scale
    out[h+2] = (rig[h+2]-origin[across])/scale
    out[h+3] = (rig[h+3]-origin[across])/scale
    out[h+4] = (rig[h+4]-origin[1])/scale
    out[h+6] = (rig[h+6]-sign*origin[axis])/scale
    out[h+7] = (rig[h+7]-sign*origin[axis])/scale
  }
  return out
}
/** The last local rig of each mesh and the frame it was made for: a car drawn every frame at one origin and scale
 * reuses it instead of allocating per instance per frame. */
const crashRigLocals = new WeakMap<MeshData, { origin: V3; scale: number; local: Float32Array<ArrayBuffer> }>()
export function crashRigLocalOf(mesh: MeshData, origin: V3, scale: number): Float32Array<ArrayBuffer> | null {
  const rig = crashRigOf(mesh)
  if (!rig) return null
  const last = crashRigLocals.get(mesh)
  if (last && last.scale === scale && last.origin[0] === origin[0] && last.origin[1] === origin[1] && last.origin[2] === origin[2]) return last.local
  const local = crashRigLocal(rig, origin, scale)
  crashRigLocals.set(mesh, { origin: [origin[0], origin[1], origin[2]], scale, local })
  return local
}
/** The rig input a crash grid builds with: the drawing skin's, else the one this state's grid last built with, so a
 * skin with no front parts (the engine bay) drawing first after a new impact never builds a rigless grid that the
 * exterior must then build again. */
export function crashRigInput(rig: Float32Array | null, last: Float32Array | null | undefined): Float32Array | null {
  return rig ?? last ?? null
}
/** Whether a state's cached crash grid must be built again: a new impact or settings revision, or a rigless grid now
 * offered a rig. */
export function crashGridStale(entry: { revision: number; settings: number; rigAsked: boolean } | undefined,
  revision: number, settings: number, rig: Float32Array | null): boolean {
  return !entry || entry.revision !== revision || entry.settings !== settings || (!entry.rigAsked && !!rig)
}

function uploadBuffer(device: GPUDevice, label: string, data: Float32Array<ArrayBuffer> | Uint8Array<ArrayBuffer>, usage: GPUBufferUsageFlags) {
  const buffer = device.createBuffer({ label, size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(buffer, 0, data)
  return buffer
}

function extent(device: GPUDevice, size: V3) {
  if (size.some(n => !Number.isSafeInteger(n) || n <= 0 || n > device.limits.maxTextureDimension3D)) {
    throw new RangeError('Hero fine grid extent exceeds the device limit')
  }
  return size[0] * size[1] * size[2]
}

function packVolumeBytes(
  size: V3,
  values: ArrayLike<number>,
  isMask: boolean,
  box: { readonly low: V3; readonly size: V3 } = { low: [0, 0, 0], size },
  alreadyBinary = false,
  scratch?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const [sx, , sz] = size
  const [ox, oy, oz] = box.low
  const [w, h, d] = box.size
  const bytes = scratch && scratch.length >= w * h * d ? scratch.subarray(0, w * h * d) : new Uint8Array(w * h * d)
  const sliceStride = sz * sx
  if ((!isMask || alreadyBinary) && values instanceof Uint8Array) {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        bytes.set(values.subarray(srcRow, srcRow + w), dstZ + y * w)
      }
    }
    return bytes
  }
  if (isMask) {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        const dstRow = dstZ + y * w
        for (let x = 0; x < w; x++) bytes[dstRow + x] = values[srcRow + x] !== 0 ? 1 : 0
      }
    }
  } else {
    for (let z = 0; z < d; z++) {
      const zOff = (z + oz) * sx + ox
      const dstZ = z * h * w
      for (let y = 0; y < h; y++) {
        const srcRow = (y + oy) * sliceStride + zOff
        const dstRow = dstZ + y * w
        for (let x = 0; x < w; x++) bytes[dstRow + x] = values[srcRow + x]
      }
    }
  }
  return bytes
}
function writeVolume(device: GPUDevice, texture: GPUTexture, size: V3, values: ArrayLike<number>,
  box: { readonly low: V3; readonly size: V3 } = { low: [0,0,0], size },
  alreadyBinary = false,
  scratch?: Uint8Array<ArrayBuffer>,
) {
  const [w, h] = box.size
  const bytes = packVolumeBytes(size, values, texture.format === 'r8uint', box, alreadyBinary, scratch)
  // writeTexture accepts tightly packed rows. Atlas and occupancy never go through a staging buffer.
  device.queue.writeTexture({ texture, origin: box.low }, bytes, { bytesPerRow: w, rowsPerImage: h }, box.size)
}
function volume(device: GPUDevice, size: V3, format: 'r8uint' | 'r8unorm', values: ArrayLike<number>, alreadyBinary = false) {
  if (values.length !== extent(device,size)) throw new RangeError('Hero fine grid length does not match extent')
  const texture = device.createTexture({ label: `hero-${format}`, size, dimension: '3d', format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  writeVolume(device, texture, size, values, undefined, alreadyBinary)
  return texture
}

/** Keep original boundary cells in fine storage order, including internal cavity walls. */
export function heroSurfaceOccupancy(grid: HeroGrid): Uint8Array<ArrayBuffer> {
  const [sx,sy,sz] = grid.size
  const cells = new Uint8Array(grid.kinds.length)
  const row = sx, slice = sx*sz
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const i = y*slice+z*row+x
        if (grid.kinds[i] && (x === 0 || x === sx-1 || z === 0 || z === sz-1 || y === 0 || y === sy-1
            || !grid.kinds[i-1] || !grid.kinds[i+1] || !grid.kinds[i-row] || !grid.kinds[i+row]
            || !grid.kinds[i-slice] || !grid.kinds[i+slice])) cells[i] = 1
      }
    }
  }
  return cells
}

function atlasMip(bytes: Uint8Array<ArrayBuffer>, side: number, isAlbedo = false) {
  const nextSide = side / 2
  const mip = new Uint8Array(nextSide * nextSide * 4)
  if (isAlbedo) {
    // Albedo + roughness texels average directly: there is no tangent normal to renormalise.
    for (let y = 0; y < nextSide; y++) for (let x = 0; x < nextSide; x++) for (let c = 0; c < 4; c++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += bytes[((y * 2 + (k >> 1)) * side + x * 2 + (k & 1)) * 4 + c]
      mip[(y * nextSide + x) * 4 + c] = Math.round(sum / 4)
    }
    return mip
  }
  for (let y = 0; y < nextSide; y++) {
    for (let x = 0; x < nextSide; x++) {
      let nx = 0, ny = 0, nz = 0, r = 0, a = 0
      for (let k = 0; k < 4; k++) {
        const p = ((y * 2 + (k >> 1)) * side + x * 2 + (k & 1)) * 4
        const vx = bytes[p] / 127.5 - 1, vy = bytes[p + 1] / 127.5 - 1
        nx += vx; ny += vy; nz += Math.sqrt(Math.max(0, 1 - vx * vx - vy * vy))
        r += bytes[p + 2]; a += bytes[p + 3]
      }
      const length = Math.hypot(nx, ny, nz) || 1, p = (y * nextSide + x) * 4
      mip.set([Math.round((nx / length + 1) * 127.5), Math.round((ny / length + 1) * 127.5),
        Math.round(r / 4), Math.round(a / 4)], p)
    }
  }
  return mip
}

export interface HeroArchetypeBytes {
  readonly vertices: number
  readonly indices: number
  readonly atlas: number
  readonly charts: number
  readonly baseline: number
  readonly surfaceMask: number
  readonly total: number
}
interface Asset {
  lampSources?: HeroLamp[]
  readonly mesh: MeshData
  readonly draws: readonly DrawRange[]
  /** HMS1 rest-space extent (e.g. `[195, 58, 80]`). */
  readonly size: V3
  /** Coarse (or 1:1) baseline occupancy grid dimensions (`backing`). */
  readonly gridSize: V3
  /** Rest units per baseline grid cell (`4` for 10 cm coarse core under 2.5 cm HMS1; `1` for 1:1 tests). */
  readonly gridPer: number
  /** Origin of HMS1 rest `(0,0,0)` in baseline grid coordinates (typically `look.low`, default `[0,0,0]`). */
  readonly gridOrigin: V3
  readonly vertex: GPUBuffer
  readonly index: GPUBuffer
  /** Exact 16-bit index count stored at upload time so merged/shadow `drawIndexed` never depends on CPU buffer state. */
  readonly indexCount: number
  readonly chart: GPUBuffer
  /** Each draw range's chart rectangle (u, v, w, h), as `chart` holds them. */
  readonly rects: Float32Array<ArrayBuffer>
  /**
   * The same rectangles a vertex, so a skin drawn whole (`opaqueGlass`) is one call a pass, not one a range (#957).
   * Made the first time it is drawn so; null when a vertex is shared by two charts and the skin keeps its range draws.
   */
  vertexCharts?: GPUBuffer | null
  readonly atlas: GPUTexture
  atlasView?: GPUTextureView
  readonly surfaceMask: GPUTexture | null
  surfaceMaskView?: GPUTextureView
  readonly backing: Uint8Array<ArrayBuffer>
  /** Full solid mask of the coarse/baseline grid (1 where solid, 0 where empty) for crater-rim detection (#1141). */
  readonly solidMask: Uint8Array<ArrayBuffer>
  readonly bytes: HeroArchetypeBytes
}
function resolveDrawCharts(mesh: MeshData, charts: readonly HeroChart[]) {
  for (const chart of charts) {
    if (!Array.isArray(chart) || chart.length !== 6 || !chart.every(Number.isFinite)) throw new Error('Invalid hero chart')
    const [, , u, v, w, h] = chart
    if (Math.min(u, v) < 0 || Math.min(w, h) <= 0 || u + w > 1 || v + h > 1) throw new Error('Invalid hero chart rectangle')
  }
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vertices = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const draws: DrawRange[] = []
  const rects: number[] = []
  const push = (range: DrawRange, first: number, end: number, chart?: HeroChart) => {
    draws.push({ ...range, first, count: end - first })
    rects.push(...(chart ? chart.slice(2) : [0, 0, 1, 1]))
  }
  for (const range of mesh.ranges) {
    const choices = charts.filter(c => c[0] === range.layer && c[1] === range.subrole)
    const end = range.first + range.count
    if (choices.length < 2) { push(range, range.first, end, choices[0]); continue }
    // One semantic subrole can own separate charts, e.g. the two roundels.
    // HMS1 stores atlas UVs, which identify the chart without changing its format.
    let first = range.first, previous: HeroChart | undefined
    for (let i = first; i < end; i += 3) {
      let u = 0, v = 0
      for (let j = 0; j < 3; j++) {
        const offset = indices.getUint16((i + j) * 2, true) * VERTEX_BYTES
        u += vertices.getUint16(offset + 12, true) / (3 * 65535)
        v += vertices.getUint16(offset + 14, true) / (3 * 65535)
      }
      const chart = choices.find(([, , x, y, w, h]) => u >= x - .00002 && v >= y - .00002 && u <= x + w + .00002 && v <= y + h + .00002)
      if (!chart) throw new Error('Hero triangle falls outside its detail charts')
      if (chart !== previous && i > first) { push(range, first, i, previous); first = i }
      previous = chart
    }
    push(range, first, end, previous)
  }
  return { draws, rects: Float32Array.from(rects) }
}
const OCC_TILT = 38 * Math.PI / 180
const OCC_COS_TILT = Math.cos(OCC_TILT)
const OCC_RIM_X = Float64Array.from({ length: 6 }, (_, i) => Math.sin(OCC_TILT) * Math.cos(i * Math.PI / 3))
const OCC_RIM_Y = Float64Array.from({ length: 6 }, (_, i) => Math.sin(OCC_TILT) * Math.sin(i * Math.PI / 3))

// Bake coarse hemisphere visibility from the intact shell at upload. The GPU
// copy uses position.w for AO; the validated HMS1 bytes stay intact.
// Zero per-vertex heap allocations so streaming a new hero vehicle archetype never triggers GC hitches.
export function vertexOcclusion(
  vertices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  size: V3,
  per = 1,
  gridOrigin: V3 = [0, 0, 0],
) {
  const result = vertices.slice()
  const v = new DataView(result.buffer)
  const w = size[0], h = size[1], d = size[2], slice = d * w
  const invPer = 1 / (per || 1)
  const gox = gridOrigin[0], goy = gridOrigin[1], goz = gridOrigin[2]
  for (let i = 0; i < result.length; i += VERTEX_BYTES) {
    const px = readHalf(v.getUint16(i, true))
    const py = readHalf(v.getUint16(i + 2, true))
    const pz = readHalf(v.getUint16(i + 4, true))
    let nx = v.getInt16(i + 8, true) / 32767
    let ny = v.getInt16(i + 10, true) / 32767
    let nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) {
      const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
      ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
      nx = ox0
    }
    const nInv = 1 / Math.hypot(nx, ny, nz)
    nx *= nInv; ny *= nInv; nz *= nInv
    // cross(Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0], n)
    let t0x = 0, t0y = 0, t0z = 0
    if (Math.abs(ny) < 0.9) { t0x = nz; t0z = -nx } else { t0y = -nz; t0z = ny }
    const tInv = 1 / Math.hypot(t0x, t0y, t0z)
    const tx = t0x * tInv, ty = t0y * tInv, tz = t0z * tInv
    const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx
    const ox = px + nx * 1.5, oy = py + ny * 1.5, oz = pz + nz * 1.5
    let blocked = 0
    // Center ray along normal (radii 2, 4, 7 rest cells, scaled into baseline grid)
    for (let r = 0; r < 3; r++) {
      const rad = r === 0 ? 2 : r === 1 ? 4 : 7
      const x = Math.floor((ox + nx * rad) * invPer + gox)
      const y = Math.floor((oy + ny * rad) * invPer + goy)
      const z = Math.floor((oz + nz * rad) * invPer + goz)
      if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && backing[y * slice + z * w + x]) {
        blocked++
        break
      }
    }
    // 6 tilted rim rays
    const cnx = nx * OCC_COS_TILT, cny = ny * OCC_COS_TILT, cnz = nz * OCC_COS_TILT
    for (let k = 0; k < 6; k++) {
      const rx = OCC_RIM_X[k], ry = OCC_RIM_Y[k]
      const dx = cnx + tx * rx + bx * ry
      const dy = cny + ty * rx + by * ry
      const dz = cnz + tz * rx + bz * ry
      for (let r = 0; r < 3; r++) {
        const rad = r === 0 ? 2 : r === 1 ? 4 : 7
        const x = Math.floor((ox + dx * rad) * invPer + gox)
        const y = Math.floor((oy + dy * rad) * invPer + goy)
        const z = Math.floor((oz + dz * rad) * invPer + goz)
        if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && backing[y * slice + z * w + x]) {
          blocked++
          break
        }
      }
    }
    const ao = 1 - 0.35 * blocked / 7
    // Half-floats on [.5,1] have a uniform step of 1/2048.
    v.setUint16(i + 6, 0x3800 + Math.round((ao - 0.5) * 2048), true)
  }
  return result
}

/**
 * Encodes each vertex's inward backing depth (`0..15`, in 0.25-baseline-cell steps along `-restNormal`) into
 * bits `4..7` of the GPU vertex copy's `flags` byte (wire HMS1 uses only bits `0..2`). Replaces the 27-297 tap
 * `supportedCell()` baseline-texture lookup with a 1-2 tap coarse occupancy check on carved cars (#1141).
 */
export function encodeBackingDepth(
  vertices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  gridSize: V3,
  per = 1,
  gridOrigin: V3 = [0, 0, 0],
): Uint8Array<ArrayBuffer> {
  const [sx, sy, sz] = gridSize
  const slice = sx * sz
  const vCount = vertices.byteLength / VERTEX_BYTES
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const invPer = 1 / (per || 1)
  const gox = gridOrigin[0], goy = gridOrigin[1], goz = gridOrigin[2]
  const solidAt = (gx: number, gy: number, gz: number) => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < sx && y >= 0 && y < sy && z >= 0 && z < sz && backing[y * slice + z * sx + x] !== 0
  }
  for (let i = 0; i < vCount; i++) {
    const off = i * VERTEX_BYTES
    if ((vertices[off + 17] & 0xf8) !== 0) {
      throw new RangeError('Wire HMS1 vertex uses reserved GPU flag bits')
    }
    const px = readHalf(v.getUint16(off, true))
    const py = readHalf(v.getUint16(off + 2, true))
    const pz = readHalf(v.getUint16(off + 4, true))
    let nx = v.getInt16(off + 8, true) / 32767
    let ny = v.getInt16(off + 10, true) / 32767
    let nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) {
      const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
      ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
      nx = ox0
    }
    const nInv = 1 / Math.hypot(nx, ny, nz)
    nx *= nInv; ny *= nInv; nz *= nInv
    const gx0 = px * invPer + gox, gy0 = py * invPer + goy, gz0 = pz * invPer + goz
    const bestK = Math.max(0, heroBackingStep(solidAt, gx0, gy0, gz0, nx, ny, nz))
    vertices[off + 17] = (vertices[off + 17] & 0x0f) | (bestK << 4)
  }
  return vertices
}

/**
 * The inward backing search every caller shares (#1148): how many 0.25-grid-cell steps along `-n` from grid point
 * `(gx0, gy0, gz0)` reach a backing cell, `0..15`, or `-1` when none within 3.75 cells. k=1 is tried first so
 * boundary-aligned faces avoid float-rounding jitter. `encodeBackingDepth` stores `max(0, k)`; the GPU and the pick
 * path then look for the support point `p - n * k * 0.25 * gridPer` in the live coarse grid (`heroSupportCovered`).
 */
export function heroBackingStep(
  solidAt: (gx: number, gy: number, gz: number) => boolean,
  gx0: number, gy0: number, gz0: number, nx: number, ny: number, nz: number,
): number {
  if (solidAt(gx0 - nx * 0.25, gy0 - ny * 0.25, gz0 - nz * 0.25)) return 1
  if (solidAt(gx0, gy0, gz0)) return 0
  for (let k = 2; k <= 15; k++) {
    const d = k * 0.25
    if (solidAt(gx0 - nx * d, gy0 - ny * d, gz0 - nz * d)) return k
  }
  return -1
}

/**
 * Whether a rest-space support point `sup` (with rest normal `n`) lands on a live coarse cell: the shader's
 * `occStatus` two taps (the cell, then one 0.25-cell inward nudge), mirrored on the CPU for picking and the bake gate.
 * `live.origin` is the live grid's offset in coarse cells and `scale` its cells per rest unit (`1 / gridPer`).
 */
export function heroSupportCovered(
  live: { readonly kinds: ArrayLike<number>; readonly size: readonly [number, number, number]; readonly origin: readonly [number, number, number] },
  scale: number, sx0: number, sy0: number, sz0: number, nx: number, ny: number, nz: number,
): boolean {
  const [sx, sy, sz] = live.size
  const qx = sx0 * scale - live.origin[0], qy = sy0 * scale - live.origin[1], qz = sz0 * scale - live.origin[2]
  const has = (cx: number, cy: number, cz: number) =>
    cx >= 0 && cx < sx && cy >= 0 && cy < sy && cz >= 0 && cz < sz && live.kinds[(cy * sz + cz) * sx + cx] !== 0
  const c0x = Math.floor(qx), c0y = Math.floor(qy), c0z = Math.floor(qz)
  if (has(c0x, c0y, c0z)) return true
  const c1x = Math.floor(qx - nx * 0.25), c1y = Math.floor(qy - ny * 0.25), c1z = Math.floor(qz - nz * 0.25)
  return (c1x !== c0x || c1y !== c0y || c1z !== c0z) && has(c1x, c1y, c1z)
}

/**
 * Skin the occupancy test never reads, kept or dropped by part and crop bounds alone (the shader's `occStatus`
 * exemption): the engine bay, the cockpit, modular sub-meshes, grille intakes (TRIM_MATTE sub 9) and wheel-arch liners.
 */
export function heroCropExempt(layer: number, subrole: number, part: number, flags: number): boolean {
  return part === HERO_PART_ID.ENGINE_BAY || part === HERO_PART_ID.COCKPIT || part >= MODULAR_PART_START
    || (layer === 2 && subrole === 9) || (flags & 4) !== 0
}

/** What `heroSkinBacking` measures. Areas are in square rest cells; `worstPatch` is the largest connected unbacked patch. */
export interface HeroSkinBacking {
  readonly triangles: number
  readonly unbacked: number
  readonly area: number
  readonly unbackedArea: number
  readonly worstPatch: { readonly area: number; readonly triangles: number; readonly centre: V3; readonly part: number; readonly layer: number } | null
}

/**
 * How much of an intact exterior skin has no coarse core behind it, judged by the rule a carved or cropped car draws
 * with (#1148): each vertex's backing depth from `encodeBackingDepth` against the core's surface cells, then
 * `heroSupportCovered` on the full core at each corner's and the centroid's support point. A triangle that misses
 * vanishes from a car the moment it is cut anywhere, so this is the bake-time count of future holes. Area weights a
 * triangle by its share of missing samples; `worstPatch` joins missing triangles that share a welded corner.
 */
export function heroSkinBacking(
  payload: ArrayBuffer,
  grid: { readonly size: V3; readonly kinds: ArrayLike<number>; readonly per: number; readonly origin: V3 },
): HeroSkinBacking {
  const mesh = decodeMesh(payload)
  const vertices = encodeBackingDepth(mesh.vertices.slice(), heroSurfaceOccupancy({ size: grid.size, kinds: grid.kinds }), grid.size, grid.per, grid.origin)
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const idx = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vCount = vertices.byteLength / VERTEX_BYTES
  const pos = new Float32Array(vCount * 3), sup = new Float32Array(vCount * 3), nrm = new Float32Array(vCount * 3)
  for (let i = 0; i < vCount; i++) {
    const off = i * VERTEX_BYTES
    let nx = v.getInt16(off + 8, true) / 32767, ny = v.getInt16(off + 10, true) / 32767
    const nz = 1 - Math.abs(nx) - Math.abs(ny)
    if (nz < 0) [nx, ny] = [(1 - Math.abs(ny)) * Math.sign(nx || 1), (1 - Math.abs(nx)) * Math.sign(ny || 1)]
    const l = Math.hypot(nx, ny, nz) || 1
    const depth = (vertices[off + 17] >> 4) * 0.25 * grid.per
    const n = [nx / l, ny / l, nz / l]
    for (let k = 0; k < 3; k++) {
      pos[i * 3 + k] = readHalf(v.getUint16(off + k * 2, true))
      nrm[i * 3 + k] = n[k]
      sup[i * 3 + k] = pos[i * 3 + k] - n[k] * depth
    }
  }
  const live = { kinds: grid.kinds, size: grid.size, origin: [-grid.origin[0], -grid.origin[1], -grid.origin[2]] as V3 }
  const scale = 1 / (grid.per || 1)
  const covered = (s: ArrayLike<number>, n: ArrayLike<number>) => heroSupportCovered(live, scale, s[0], s[1], s[2], n[0], n[1], n[2])
  const weld = new Map<string, number>(), root = new Int32Array(vCount)
  for (let i = 0; i < vCount; i++) {
    const key = `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`
    root[i] = weld.get(key) ?? (weld.set(key, i), i)
  }
  // Union-find over welded corners with path halving and union by size, so a long unbacked strip stays near-linear.
  const parent = new Int32Array(vCount).map((_, i) => i), rank = new Uint32Array(vCount).fill(1)
  const find = (a: number): number => {
    while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a] }
    return a
  }
  const union = (a: number, b: number) => {
    let ra = find(a), rb = find(b)
    if (ra === rb) return
    if (rank[ra] < rank[rb]) [ra, rb] = [rb, ra]
    parent[rb] = ra
    rank[ra] += rank[rb]
  }
  const missTris: { t: number; area: number; a: number }[] = []
  let triangles = 0, area = 0, unbackedArea = 0
  for (const range of mesh.ranges) {
    for (let t = range.first / 3; t < (range.first + range.count) / 3; t++) {
      const a = idx.getUint16(t * 6, true), b = idx.getUint16(t * 6 + 2, true), c = idx.getUint16(t * 6 + 4, true)
      if (heroCropExempt(range.layer, range.subrole, vertices[a * VERTEX_BYTES + 19], vertices[a * VERTEX_BYTES + 17])) continue
      const e1 = [0, 1, 2].map(k => pos[b * 3 + k] - pos[a * 3 + k]), e2 = [0, 1, 2].map(k => pos[c * 3 + k] - pos[a * 3 + k])
      const triArea = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2
      triangles++
      area += triArea
      let bad = 0
      for (const i of [a, b, c]) if (!covered(sup.subarray(i * 3, i * 3 + 3), nrm.subarray(i * 3, i * 3 + 3))) bad++
      const mid = (arr: Float32Array) => [0, 1, 2].map(k => (arr[a * 3 + k] + arr[b * 3 + k] + arr[c * 3 + k]) / 3)
      if (!covered(mid(sup), mid(nrm))) bad++
      if (!bad) continue
      unbackedArea += triArea * bad / 4
      missTris.push({ t, area: triArea * bad / 4, a })
      union(root[a], root[b]); union(root[a], root[c])
    }
  }
  const patches = new Map<number, { area: number; triangles: number; sum: number[]; a: number }>()
  for (const m of missTris) {
    const r = find(root[m.a])
    const p = patches.get(r) ?? { area: 0, triangles: 0, sum: [0, 0, 0], a: m.a }
    p.area += m.area; p.triangles++
    for (let k = 0; k < 3; k++) p.sum[k] += pos[m.a * 3 + k]
    patches.set(r, p)
  }
  let worst: HeroSkinBacking['worstPatch'] = null
  for (const p of patches.values()) {
    if (worst && p.area <= worst.area) continue
    worst = { area: p.area, triangles: p.triangles, centre: [p.sum[0] / p.triangles, p.sum[1] / p.triangles, p.sum[2] / p.triangles],
      part: vertices[p.a * VERTEX_BYTES + 19], layer: vertices[p.a * VERTEX_BYTES + 16] }
  }
  return { triangles, unbacked: missTris.length, area, unbackedArea, worstPatch: worst }
}

/** Shared baseline occupancy + 3x3x3 dilation keyed by the immutable baseline grid (`#929`). */
const baselineOccCache = new WeakMap<object, { readonly size: V3; readonly backing: Uint8Array<ArrayBuffer> }>()
const dilatedByBacking = new WeakMap<Uint8Array, { readonly size: V3; readonly dilated: Uint8Array }>()

export function heroBaselineOccupancy(grid: HeroGrid): Uint8Array<ArrayBuffer> {
  const key = typeof grid.kinds === 'object' && grid.kinds !== null ? grid.kinds : null
  if (key) {
    const cached = baselineOccCache.get(key)
    if (cached && cached.size[0] === grid.size[0] && cached.size[1] === grid.size[1] && cached.size[2] === grid.size[2]) {
      return cached.backing
    }
  }
  const backing = heroSurfaceOccupancy(grid)
  if (key) baselineOccCache.set(key, { size: [grid.size[0], grid.size[1], grid.size[2]], backing })
  return backing
}

/** Separable 3x3x3 OR dilation of fine occupancy in (y, z, x) order so interior `hasCell` checks are O(1). */
function dilateOccupancy3x3x3(backing: Uint8Array, sx: number, sy: number, sz: number): Uint8Array {
  const cached = dilatedByBacking.get(backing)
  if (cached && cached.size[0] === sx && cached.size[1] === sy && cached.size[2] === sz) {
    return cached.dilated
  }
  const n = sx * sy * sz
  const slice = sx * sz
  const a = new Uint8Array(n)
  const b = new Uint8Array(n)
  // Pass 1: X
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      if (sx === 1) { a[row] = backing[row] ? 1 : 0; continue }
      a[row] = (backing[row] | backing[row + 1]) ? 1 : 0
      for (let x = 1; x < sx - 1; x++) a[row + x] = (backing[row + x - 1] | backing[row + x] | backing[row + x + 1]) ? 1 : 0
      a[row + sx - 1] = (backing[row + sx - 2] | backing[row + sx - 1]) ? 1 : 0
    }
  }
  // Pass 2: Z
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      const prev = z > 0 ? row - sx : row
      const next = z + 1 < sz ? row + sx : row
      for (let x = 0; x < sx; x++) b[row + x] = a[prev + x] | a[row + x] | a[next + x]
    }
  }
  // Pass 3: Y (reuse `a`)
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    const prev = y > 0 ? yOff - slice : yOff
    const next = y + 1 < sy ? yOff + slice : yOff
    for (let i = 0; i < slice; i++) a[yOff + i] = b[prev + i] | b[yOff + i] | b[next + i]
  }
  releaseBuffer(b.buffer)
  if (DEVICE !== 'phone') dilatedByBacking.set(backing, { size: [sx, sy, sz], dilated: a })
  return a
}

/**
 * Mark vertices of intact triangles whose corners and centroid all find support in `backing` (+ `HERO_BACKING_OFFSETS`)
 * with `HERO_GPU_FLAG_BASELINE_SUPPORTED` on the GPU vertex copy (never mutating wire HMS1 bytes).
 */
export function markBaselineSupported(
  vertices: Uint8Array<ArrayBuffer>,
  indices: Uint8Array<ArrayBuffer>,
  backing: Uint8Array,
  size: V3,
): Uint8Array<ArrayBuffer> {
  const [sx, sy, sz] = size
  const slice = sx * sz
  const vCount = vertices.byteLength / VERTEX_BYTES
  // decodeMesh aligns the index buffer slice to 4 bytes, so odd triangle counts carry 2 trailing pad bytes.
  const triCount = Math.floor(indices.byteLength / 6)
  const v = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength)
  const idx = new DataView(indices.buffer, indices.byteOffset, indices.byteLength)
  const dilated = backing.length === sx * sy * sz && backing.length > 0 && vCount >= 64 ? dilateOccupancy3x3x3(backing, sx, sy, sz) : null
  const hasCell = (px: number, py: number, pz: number) => {
    const ox = Math.floor(px), oy = Math.floor(py), oz = Math.floor(pz)
    if (ox >= 0 && ox < sx && oy >= 0 && oy < sy && oz >= 0 && oz < sz) {
      if (dilated) return dilated[oy * slice + oz * sx + ox] !== 0
    } else if (ox < -1 || ox > sx || oy < -1 || oy > sy || oz < -1 || oz > sz) {
      return false
    }
    const y0 = oy > 0 ? oy - 1 : 0, y1 = oy + 1 < sy ? oy + 1 : sy - 1
    const z0 = oz > 0 ? oz - 1 : 0, z1 = oz + 1 < sz ? oz + 1 : sz - 1
    const x0 = ox > 0 ? ox - 1 : 0, x1 = ox + 1 < sx ? ox + 1 : sx - 1
    for (let y = y0; y <= y1; y++) {
      const yOff = y * slice
      for (let z = z0; z <= z1; z++) {
        const row = yOff + z * sx
        for (let x = x0; x <= x1; x++) {
          if (backing[row + x]) return true
        }
      }
    }
    return false
  }
  const hasSupport = (px: number, py: number, pz: number, nx: number, ny: number, nz: number, layer: number) => {
    if (hasCell(px, py, pz)) return true
    if (layer === HERO_LAYER_ID.BODY_PAINT || layer === HERO_LAYER_ID.TRIM_MATTE || layer === HERO_LAYER_ID.CHROME_METAL || layer === HERO_LAYER_ID.LAMP || layer === HERO_LAYER_ID.CABIN_SHELL) {
      for (let k = 0; k < HERO_BACKING_OFFSETS.length; k++) {
        const off = HERO_BACKING_OFFSETS[k]
        if (hasCell(px + nx * off, py + ny * off, pz + nz * off)) return true
      }
    }
    return false
  }
  const pos = new Float32Array(vCount * 3)
  const norm = new Float32Array(vCount * 3)
  const vOk = new Uint8Array(vCount)
  let sup: Uint8Array<ArrayBuffer> | null = null
  try {
    for (let i = 0; i < vCount; i++) {
      const off = i * VERTEX_BYTES
      if ((vertices[off + 17] & HERO_GPU_FLAG_BASELINE_SUPPORTED) !== 0) {
        throw new RangeError('Wire HMS1 vertex uses reserved GPU flag bit 3')
      }
      const px = readHalf(v.getUint16(off, true))
      const py = readHalf(v.getUint16(off + 2, true))
      const pz = readHalf(v.getUint16(off + 4, true))
      let nx = v.getInt16(off + 8, true) / 32767
      let ny = v.getInt16(off + 10, true) / 32767
      let nz = 1 - Math.abs(nx) - Math.abs(ny)
      if (nz < 0) {
        const ox0 = (1 - Math.abs(ny)) * Math.sign(nx || 1)
        ny = (1 - Math.abs(nx)) * Math.sign(ny || 1)
        nx = ox0
      }
      const nInv = 1 / Math.hypot(nx, ny, nz)
      nx *= nInv; ny *= nInv; nz *= nInv
      pos[i * 3] = px; pos[i * 3 + 1] = py; pos[i * 3 + 2] = pz
      norm[i * 3] = nx; norm[i * 3 + 1] = ny; norm[i * 3 + 2] = nz
      vOk[i] = hasSupport(px, py, pz, nx, ny, nz, v.getUint8(off + 16)) ? 1 : 0
    }
    sup = Uint8Array.from(vOk)
    for (let t = 0; t < triCount; t++) {
      const a = idx.getUint16(t * 6, true), b = idx.getUint16(t * 6 + 2, true), c = idx.getUint16(t * 6 + 4, true)
      if (!vOk[a] || !vOk[b] || !vOk[c]) {
        sup[a] = 0; sup[b] = 0; sup[c] = 0
        continue
      }
      const cx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3
      const cy = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3
      const cz = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) / 3
      const nxs = norm[a * 3] + norm[b * 3] + norm[c * 3]
      const nys = norm[a * 3 + 1] + norm[b * 3 + 1] + norm[c * 3 + 1]
      const nzs = norm[a * 3 + 2] + norm[b * 3 + 2] + norm[c * 3 + 2]
      const nl = Math.hypot(nxs, nys, nzs) || 1
      const layer = v.getUint8(a * VERTEX_BYTES + 16)
      if (!hasSupport(cx, cy, cz, nxs / nl, nys / nl, nzs / nl, layer)) {
        sup[a] = 0; sup[b] = 0; sup[c] = 0
      }
    }
    for (let i = 0; i < vCount; i++) {
      if (sup[i]) vertices[i * VERTEX_BYTES + 17] |= HERO_GPU_FLAG_BASELINE_SUPPORTED
    }
  } finally {
    releaseBuffer(pos.buffer)
    releaseBuffer(norm.buffer)
    releaseBuffer(vOk.buffer)
    releaseBuffer(sup?.buffer)
    if (DEVICE === 'phone' && dilated) releaseBuffer(dilated.buffer as ArrayBuffer)
  }
  return vertices
}
/** Box-filtered mip chain of a square RGBA8 mask, level 0 first. */
function maskMips(pixels: Uint8Array<ArrayBuffer>, side: number) {
  const levels = [pixels]
  for (let size = side; size > 1; size >>= 1) {
    const from = levels[levels.length - 1], half = size >> 1, to = new Uint8Array(half * half * 4)
    const rowStride = size * 4
    for (let y = 0; y < half; y++) {
      let p0 = (y * 2) * rowStride
      let p1 = p0 + rowStride
      let dst = y * half * 4
      for (let x = 0; x < half; x++, p0 += 8, p1 += 8, dst += 4) {
        to[dst]     = (from[p0]     + from[p0 + 4] + from[p1]     + from[p1 + 4] + 2) >> 2
        to[dst + 1] = (from[p0 + 1] + from[p0 + 5] + from[p1 + 1] + from[p1 + 5] + 2) >> 2
        to[dst + 2] = (from[p0 + 2] + from[p0 + 6] + from[p1 + 2] + from[p1 + 6] + 2) >> 2
        to[dst + 3] = (from[p0 + 3] + from[p0 + 7] + from[p1 + 3] + from[p1 + 7] + 2) >> 2
      }
    }
    levels.push(to)
  }
  return levels
}
/** The mask's mip chain from the first level no larger than `maxSide`: a 2048 mask on a phone starts at its 1024. */
export function surfaceMaskLevels(pixels: Uint8Array<ArrayBuffer>, side: number, maxSide: number) {
  const levels = maskMips(pixels, side)
  let first = 0
  while ((side >> first) > maxSide && first < levels.length - 1) first++
  for (let i = 0; i < first; i++) {
    if (levels[i] !== pixels) releaseBuffer(levels[i].buffer)
  }
  return { side: side >> first, levels: levels.slice(first) }
}
/**
 * Fetches, verifies and decodes a hero surface mask. Any failure but an abort warns once and returns null: the skin
 * then draws its coarse paint/trim layers, as an older bake without a mask does, instead of failing as a whole.
 */
/** How a hero's files are read: `fetch`, or stored.ts's `fetchStored` for a release's cars (#1113). */
export type HeroGet = (url: string, init?: RequestInit) => Promise<Response>
export async function loadSurfaceMask(get: HeroGet, mask: HeroSurfaceMaskDescriptor, signal: AbortSignal,
    decode: (payload: ArrayBuffer, side: number) => Promise<Uint8Array<ArrayBuffer>> = decodeSurfaceMask): Promise<Uint8Array<ArrayBuffer> | null> {
  let payload: ArrayBuffer | null = null
  try {
    payload = await fetchVerified(get, mask.url, mask.byteLength, mask.sha256, signal, 'Hero surface mask')
    return await decode(payload, mask.side)
  } catch (error) {
    if (!signal.aborted) console.warn(`Hero surface mask unavailable, drawing coarse paint and trim: ${error instanceof Error ? error.message : String(error)}`)
    return null
  } finally {
    if (payload) releaseBuffer(payload)
  }
}
/** Decode the PNG mask without premultiplying or colour-converting it; its alpha is 0 or 255 only. */
export async function decodeSurfaceMask(payload: ArrayBuffer, side: number, maxSide = surfaceMaskSide): Promise<Uint8Array<ArrayBuffer>> {
  const cap = DEVICE === 'phone' ? Math.min(maxSide, PHONE_SURFACE_MASK_SIDE) : maxSide
  const targetSide = Math.min(side, cap)
  const blob = new Blob([payload], { type: 'image/png' })
  let image: ImageBitmap
  if (targetSide < side) {
    try {
      image = await createImageBitmap(blob, {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
        resizeWidth: targetSide,
        resizeHeight: targetSide,
        resizeQuality: 'medium',
      })
    } catch {
      image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
    }
  } else {
    image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
  }
  try {
    const validNative = image.width === side && image.height === side
    const validResized = targetSide < side && image.width === targetSide && image.height === targetSide
    if (!validNative && !validResized) throw new Error('Hero surface mask size mismatch')
    return await scheduleHeroSlice(() => {
      const canvas = new OffscreenCanvas(targetSide, targetSide)
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('Hero surface mask cannot be decoded')
      context.drawImage(image, 0, 0, targetSide, targetSide)
      return new Uint8Array(context.getImageData(0, 0, targetSide, targetSide).data.buffer)
    })
  } finally {
    image.close()
  }
}
async function fetchVerified(get: HeroGet, url: string, byteLength: number, sha256: string, signal: AbortSignal, what: string) {
  const response = await get(url, { signal })
  if (!response.ok) throw new Error(`${what} fetch failed (${response.status})`)
  const payload = await response.arrayBuffer()
  if (payload.byteLength !== byteLength) throw new Error(`${what} byte length mismatch`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  if (Array.from(digest, v => v.toString(16).padStart(2, '0')).join('') !== sha256) throw new Error(`${what} SHA-256 mismatch`)
  return payload
}
interface PreparedAsset {
  readonly mesh: MeshData
  readonly draws: readonly DrawRange[]
  readonly rects: Float32Array<ArrayBuffer>
  readonly vertices: Uint8Array<ArrayBuffer>
  readonly atlasMips: Uint8Array<ArrayBuffer>[]
  readonly maskData: { side: number; levels: Uint8Array<ArrayBuffer>[] } | null
  readonly backing: Uint8Array<ArrayBuffer>
  readonly solidMask: Uint8Array<ArrayBuffer>
  readonly size: V3
  readonly gridSize: V3
  readonly gridPer: number
  readonly gridOrigin: V3
}

/** Number of active 3D baseline textures on `device` — always 0 under coarse-core architecture (#1141). */
export function heroBaselineTextureCount(_device: GPUDevice): number {
  return 0
}

/**
 * Paces hero archetype CPU prep/uploads across animation frames so encountering several mesh cars while driving
 * stays within a small main-thread slice budget (`HERO_SLICE_BUDGET_MS`). Tiny meshes (< 4 ms) finish in one frame.
 */
const HERO_SLICE_BUDGET_MS = 4
let heroUploadChain: Promise<void> = Promise.resolve()
let heroSliceSpentMs = 0
let heroSliceFrameAt = -1e9
function scheduleHeroSlice<T>(fn: () => T): Promise<T> {
  const next = heroUploadChain.then(async () => {
    const now = performance.now()
    if (now - heroSliceFrameAt >= 14) {
      heroSliceSpentMs = 0
      heroSliceFrameAt = now
    } else if (heroSliceSpentMs >= HERO_SLICE_BUDGET_MS) {
      await new Promise<void>((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0)))
      heroSliceSpentMs = 0
      heroSliceFrameAt = performance.now()
    }
    const t0 = performance.now()
    try {
      return fn()
    } finally {
      heroSliceSpentMs += Math.max(0, performance.now() - t0)
    }
  })
  heroUploadChain = next.then(() => undefined, () => undefined)
  return next
}

async function prepareAssetPaced(
  device: GPUDevice,
  payload: ArrayBuffer,
  input: HeroAssetInput,
  mask: Uint8Array<ArrayBuffer> | null,
  checkLive: () => void,
): Promise<PreparedAsset> {
  const { baseline, charts = [] } = input
  const gridSize: V3 = [baseline.size[0], baseline.size[1], baseline.size[2]]
  const restSize: V3 = baseline.restSize ? [baseline.restSize[0], baseline.restSize[1], baseline.restSize[2]] : [...gridSize]
  const gridPer = baseline.per ?? (baseline.restSize ? restSize[0] / Math.max(1, gridSize[0]) : 1)
  const gridOrigin: V3 = baseline.origin ? [baseline.origin[0], baseline.origin[1], baseline.origin[2]] : [0, 0, 0]
  const step1 = await scheduleHeroSlice(() => {
    checkLive()
    const rawMesh = decodeMesh(payload)
    if (extent(device, gridSize) !== baseline.kinds.length) throw new RangeError('Invalid hero baseline grid')
    const { draws, rects } = resolveDrawCharts(rawMesh, charts)
    const backing = heroBaselineOccupancy(baseline)
    // Mark only non-glass solid cells (`(kind & 15) !== 11`) for crater rim detection so shattering a window never paints soot around paint/trim (#1141).
    const solidMask = new Uint8Array(baseline.kinds.length)
    for (let i = 0; i < baseline.kinds.length; i++) {
      const k = baseline.kinds[i]
      if (k !== 0 && (k & 15) !== 11) solidMask[i] = 1
    }
    // Copy only compact vertices + indices out of the raw HMS1 payload so the raw HMS1 `ArrayBuffer` (including
    // `atlas` bytes) is NOT pinned in JS heap after GPU upload (every CPU consumer only reads vertices/indices/ranges, #544).
    const mesh: MeshData = {
      vertices: rawMesh.vertices.slice(),
      indices: rawMesh.indices.slice(),
      atlas: new Uint8Array(0),
      atlasSide: rawMesh.atlasSide,
      ranges: rawMesh.ranges,
      hasEngineBay: rawMesh.hasEngineBay,
      hasAlbedoAtlas: rawMesh.hasAlbedoAtlas,
    }
    return { mesh, rawAtlas: rawMesh.atlas, draws, rects, backing, solidMask }
  })
  let vertices: Uint8Array<ArrayBuffer> | null = null
  let maskData: { side: number; levels: Uint8Array<ArrayBuffer>[] } | null = null
  let atlasMips: Uint8Array<ArrayBuffer>[] | null = null
  try {
    // The crash rig and windscreen frit bounds are found here, a slice of their own, not in the first frame (#958, #1137).
    await scheduleHeroSlice(() => {
      checkLive()
      crashRigOf(step1.mesh)
      windscreenFritOf(step1.mesh, restSize, false, false)
    })
    const occluded = await scheduleHeroSlice(() => {
      checkLive()
      return vertexOcclusion(step1.mesh.vertices, step1.backing, gridSize, gridPer, gridOrigin)
    })
    vertices = occluded
    // `encodeBackingDepth` mutates `occluded` in place and returns the same `Uint8Array`; keep its buffer intact
    // until `releasePreparedStaging` runs right after `uploadPreparedAsset` (#544).
    vertices = await scheduleHeroSlice(() => {
      checkLive()
      attachDriverGlass(step1.mesh, restSize, occluded)
      return encodeBackingDepth(occluded, step1.backing, gridSize, gridPer, gridOrigin)
    })
    const maskSide = mask ? Math.round(Math.sqrt(mask.byteLength / 4)) : 0
    maskData = mask && input.surfaceMask && maskSide > 0
      ? await scheduleHeroSlice(() => {
        checkLive()
        const res = surfaceMaskLevels(mask, maskSide, surfaceMaskSide)
        if (!res.levels.includes(mask)) releaseBuffer(mask.buffer)
        return res
      })
      : null
    if (mask && !maskData) releaseBuffer(mask.buffer)
    atlasMips = await scheduleHeroSlice(() => {
      checkLive()
      const totalMips = Math.log2(step1.mesh.atlasSide) + 1
      const levels: Uint8Array<ArrayBuffer>[] = []
      let mip = step1.rawAtlas
      for (let level = 0; level < totalMips; level++) {
        const side = step1.mesh.atlasSide >> level
        levels.push(mip)
        if (side > 1) mip = atlasMip(mip, side, step1.mesh.hasAlbedoAtlas)
      }
      return levels
    })
    return {
      mesh: step1.mesh, draws: step1.draws, rects: step1.rects, vertices,
      atlasMips, maskData, backing: step1.backing, solidMask: step1.solidMask, size: restSize, gridSize, gridPer, gridOrigin,
    }
  } catch (err) {
    if (vertices) releaseBuffer(vertices.buffer)
    if (atlasMips) for (const level of atlasMips) releaseBuffer(level.buffer)
    if (maskData) for (const level of maskData.levels) releaseBuffer(level.buffer)
    releaseBuffer(step1.mesh.vertices.buffer)
    releaseBuffer(step1.mesh.indices.buffer)
    releaseBuffer(step1.rects.buffer)
    releaseBuffer(step1.solidMask.buffer)
    throw err
  }
}

function releasePreparedStaging(prep: PreparedAsset) {
  releaseBuffer(prep.vertices.buffer)
  for (const level of prep.atlasMips) releaseBuffer(level.buffer)
  if (prep.maskData) {
    for (const level of prep.maskData.levels) releaseBuffer(level.buffer)
  }
}

function uploadPreparedAsset(device: GPUDevice, prep: PreparedAsset): Asset {
  const { mesh, draws, rects, vertices, atlasMips, maskData, backing, solidMask, size, gridSize, gridPer, gridOrigin } = prep
  if (vertices.byteLength === 0 || vertices.byteLength !== mesh.vertices.byteLength) {
    throw new Error(`HMS1 vertex staging buffer invalid (${vertices.byteLength} vs ${mesh.vertices.byteLength} B)`)
  }
  if (mesh.indices.byteLength === 0 || (mesh.indices.byteLength & 1) !== 0) {
    throw new Error(`HMS1 index buffer invalid (${mesh.indices.byteLength} B)`)
  }
  const indexCount = draws.reduce((sum, r) => sum + r.count, 0)
  if (indexCount === 0 || indexCount * 2 > mesh.indices.byteLength) {
    throw new Error(`HMS1 index range count invalid (${indexCount} vs ${mesh.indices.byteLength} B)`)
  }
  const vertex = uploadBuffer(device, 'hero-vertices', vertices, GPUBufferUsage.VERTEX)
  const index = uploadBuffer(device, 'hero-indices', mesh.indices, GPUBufferUsage.INDEX)
  const chart = uploadBuffer(device, 'hero-charts', rects, GPUBufferUsage.VERTEX)
  const atlas = device.createTexture({ label: 'hero-atlas', size: [mesh.atlasSide, mesh.atlasSide], mipLevelCount: atlasMips.length,
    format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  let mipBytes = 0
  for (let level = 0; level < atlasMips.length; level++) {
    const side = mesh.atlasSide >> level
    const data = atlasMips[level]
    device.queue.writeTexture({ texture: atlas, mipLevel: level }, data, { bytesPerRow: side * 4 }, [side, side])
    mipBytes += data.byteLength
  }
  let surfaceMask: GPUTexture | null = null, maskBytes = 0
  if (maskData) {
    const { side, levels } = maskData
    surfaceMask = device.createTexture({ label: 'hero-surface-mask', size: [side, side], mipLevelCount: levels.length,
      format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    for (let i = 0; i < levels.length; i++) {
      const sz = side >> i
      device.queue.writeTexture({ texture: surfaceMask, mipLevel: i }, levels[i], { bytesPerRow: sz * 4 }, [sz, sz])
      maskBytes += levels[i].byteLength
    }
  }
  const bytes = { vertices: vertex.size, indices: index.size, atlas: mipBytes, charts: chart.size, baseline: 0, surfaceMask: maskBytes }
  return { mesh, draws, vertex, index, indexCount, chart, rects, atlas, surfaceMask, backing, solidMask, size, gridSize, gridPer, gridOrigin,
    bytes: { ...bytes, total: bytes.vertices + bytes.indices + bytes.atlas + bytes.charts + bytes.baseline + bytes.surfaceMask } }
}

function destroyAsset(asset: Asset) {
  asset.vertex.destroy()
  asset.index.destroy()
  asset.chart.destroy()
  asset.vertexCharts?.destroy()
  asset.atlas.destroy()
  asset.surfaceMask?.destroy()
  releaseBuffer(asset.mesh.vertices.buffer)
  releaseBuffer(asset.mesh.indices.buffer)
  releaseBuffer(asset.rects.buffer)
  releaseBuffer(asset.backing.buffer)
  releaseBuffer(asset.solidMask.buffer)
}

interface CacheEntry {
  readonly abort: AbortController
  readonly loaded: Promise<Asset>
  readonly hasSurfaceMask: boolean
  refs: number
  asset?: Asset
}
const deviceAssets = new WeakMap<GPUDevice, Map<string, CacheEntry>>()

/** Serializes phone HMS1 fetch + mask decode + GPU upload so concurrent car loads never stack 30-50 MB in `jsPageBacking` (#544). */
let phoneHeroLoadChain: Promise<void> = Promise.resolve()
function withPhoneHeroLoadSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (DEVICE !== 'phone') return fn()
  const prev = phoneHeroLoadChain
  let release!: () => void
  phoneHeroLoadChain = new Promise<void>((r) => { release = r })
  return prev.then(async () => {
    try {
      if (signal.aborted) throw new Error('HMS1 load superseded')
      return await fn()
    } finally {
      release()
    }
  })
}

function cacheFor(device: GPUDevice) {
  let cache = deviceAssets.get(device)
  if (cache) return cache
  const entries = new Map<string, CacheEntry>()
  deviceAssets.set(device, entries)
  void device.lost.then(() => {
    for (const entry of entries.values()) {
      entry.abort.abort()
      if (entry.asset) destroyAsset(entry.asset)
    }
    entries.clear()
  })
  return entries
}

function acquire(device: GPUDevice, input: HeroAssetInput, get: HeroGet) {
  const { descriptor } = input
  if (descriptor.version !== 1 || !/^[a-f0-9]{64}$/.test(descriptor.sha256)
      || !Number.isSafeInteger(descriptor.byteLength) || descriptor.byteLength < 32 || descriptor.byteLength > MAX_HMS_BYTES) {
    throw new Error('Invalid HMS1 descriptor')
  }
  const { surfaceMask } = input
  if (surfaceMask !== undefined && (!/^[a-f0-9]{64}$/.test(surfaceMask.sha256) || !Number.isSafeInteger(surfaceMask.byteLength)
      || surfaceMask.byteLength < 1 || surfaceMask.byteLength > MAX_SURFACE_MASK_BYTES
      || !Number.isSafeInteger(surfaceMask.side) || surfaceMask.side < 1 || surfaceMask.side > MAX_SURFACE_MASK_SIDE)) {
    throw new Error('Invalid hero surface mask descriptor')
  }
  // The same HMS1 with and without its mask are different GPU assets.
  const maskInput = surfaceMaskOn ? surfaceMask : undefined
  const cache = cacheFor(device), key = maskInput ? `${descriptor.sha256}:${maskInput.sha256}` : descriptor.sha256
  let entry = cache.get(key)
  if (!entry) {
    const abort = new AbortController()
    const created: CacheEntry = { abort, hasSurfaceMask: Boolean(maskInput), refs: 0, loaded: Promise.resolve().then(() => withPhoneHeroLoadSlot(abort.signal, async () => {
      // Entry identity is the generation tag. An abandoned fetch can never publish to a replacement.
      const checkLive = () => {
        if (cache.get(key) !== created || abort.signal.aborted) throw new Error('HMS1 load superseded')
      }
      checkLive()
      const [payload, mask] = await Promise.all([
        fetchVerified(get, descriptor.url, descriptor.byteLength, descriptor.sha256, abort.signal, 'HMS1'),
        maskInput ? loadSurfaceMask(get, maskInput, abort.signal) : null,
      ])
      checkLive()
      // Pace decode/prep/upload across frame-budgeted slices so newly encountered mesh cars never stall one frame.
      let prep: PreparedAsset | null = null
      try {
        prep = await prepareAssetPaced(device, payload, input, mask, checkLive)
        const readyPrep = prep
        const { asset, failure, scopePromises } = await scheduleHeroSlice(() => {
          checkLive()
          device.pushErrorScope('out-of-memory')
          device.pushErrorScope('validation')
          let uploaded: Asset | undefined
          let err: unknown
          try {
            uploaded = uploadPreparedAsset(device, readyPrep)
          } catch (error) {
            err = error
          } finally {
            // Release all CPU-only staging buffers (`vertices`, `atlasMips`, `maskData`, raw HMS1 `payload`) right after GPU upload (#544).
            releasePreparedStaging(readyPrep)
            releaseBuffer(payload)
          }
          // Pop both scopes synchronously before any await so concurrent uploads cannot nest them.
          return { asset: uploaded, failure: err, scopePromises: [device.popErrorScope(), device.popErrorScope()] as const }
        })
        const errors = (await Promise.all(scopePromises)).filter(e => e !== null)
        if (!asset) throw failure
        if (errors.length || cache.get(key) !== created || abort.signal.aborted) {
          destroyAsset(asset)
          throw new Error(errors.length ? errors.map(e => e.message).join(', ') : 'HMS1 upload superseded')
        }
        created.asset = asset
        return asset
      } catch (err) {
        if (prep) releasePreparedStaging(prep)
        releaseBuffer(payload)
        if (mask) releaseBuffer(mask.buffer)
        throw err
      }
    })) }
    cache.set(key, created)
    entry = created
  }
  entry.refs++
  const kept = entry
  let released = false
  return {
    loaded: kept.loaded,
    release() {
      if (released) return
      released = true
      if (--kept.refs === 0 && cache.get(key) === kept) {
        cache.delete(key)
        kept.abort.abort()
        if (kept.asset) destroyAsset(kept.asset)
      }
    },
  }
}

export function heroCacheStats(device: GPUDevice) {
  return [...(deviceAssets.get(device) ?? [])].map(([sha256, entry]) => ({ sha256, refs: entry.refs, bytes: entry.asset?.bytes }))
}

// EPFL RGL dual-lobe GGX automotive material catalog (tools/hms1/results/oem.wgsl, 48-byte packed stride).
export interface OemMaterialPacked {
  readonly baseColor: V3
  readonly roughness: number
  readonly opticalLength: number
  readonly coatRoughness: number
  readonly metalCoat: number
  readonly flopRG: number
  readonly flopBPower: number
  readonly tintRG: number
  readonly tintBIridescence: number
  readonly iorAnisotropy: number
}

export interface OemMaterial {
  readonly baseColor: V3
  readonly metallic: number
  readonly roughness: number
  readonly coatWeight: number
  readonly coatRoughness: number
  readonly flopColor: V3
  readonly flopPower: number
  readonly coatTint: V3
  readonly iridescence: number
  readonly iridescenceThicknessNm: number
  readonly iridescenceIor: number
  readonly anisotropy: number
  readonly gratingPeriodNm: number
}

export const OEM_MATERIALS_PACKED = [
  // [0] Fine flake (irid_flake_paint1_fine)
  { baseColor: [0.06937244, 0.07987791, 0.084306665], roughness: 0.5647695, opticalLength: -642.92896, coatRoughness: 0.12215141, metalCoat: 0x3bbb3c00, flopRG: 0x2d1d2c71, flopBPower: 0x3c002d65, tintRG: 0x3c003c00, tintBIridescence: 0x3c003c00, iorAnisotropy: 0x00003ce6 },
  // [1] Pearl flake (irid_flake_paint2)
  { baseColor: [0.29474327, 0.25271955, 0.22069892], roughness: 0.58362573, opticalLength: -631.6051, coatRoughness: 0.18090585, metalCoat: 0x3c003c00, flopRG: 0x340b34b7, flopBPower: 0x3c003310, tintRG: 0x3c003c00, tintBIridescence: 0x3c003c00, iorAnisotropy: 0x00004066 },
  // [2] Military green wrap (cm_military_green)
  { baseColor: [0.13772994, 0.1051301, 0.26482302], roughness: 0.8844984, opticalLength: 400.0, coatRoughness: 0.3312119, metalCoat: 0x3b100000, flopRG: 0x2eba3068, flopBPower: 0x3c00343d, tintRG: 0x38bb35d5, tintBIridescence: 0x0000339f, iorAnisotropy: 0x00003e00 },
  // [3] Brushed alloy (aniso_brushed_aluminium_1)
  { baseColor: [0.985822, 0.98200816, 0.939524], roughness: 0.17416704, opticalLength: 400.0, coatRoughness: 0.40363684, metalCoat: 0x398d3b6a, flopRG: 0x377f37af, flopBPower: 0x387e376e, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x3b6e3e00 },
  // [4] Solid gloss
  { baseColor: [0.28685722, 0.013863142, 0.009200673], roughness: 0.16204336, opticalLength: 400.0, coatRoughness: 0.1582081, metalCoat: 0x2cd70000, flopRG: 0x23193497, flopBPower: 0x3c0020b6, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [5] Bright brushed pearl chrome (kidney surrounds, badge rings, exhaust tips)
  { baseColor: [0.92, 0.93, 0.95], roughness: 0.16, opticalLength: 400.0, coatRoughness: 0.18, metalCoat: 0x00003c00, flopRG: 0x384a3844, flopBPower: 0x3c003853, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [6] Tire rubber
  { baseColor: [0.024, 0.022, 0.021], roughness: 0.82, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x25a22625, flopBPower: 0x3c002560, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [7] Black trim
  { baseColor: [0.032, 0.032, 0.032], roughness: 0.65, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x28192819, flopBPower: 0x3c002819, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [8] Cabin liner
  { baseColor: [0.016, 0.014, 0.012], roughness: 0.96, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x232b2419, flopBPower: 0x3c002225, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [9] Glass reflection
  { baseColor: [0.0, 0.0, 0.0], roughness: 0.07, opticalLength: 400.0, coatRoughness: 0.2, metalCoat: 0x00000000, flopRG: 0x00000000, flopBPower: 0x3c000000, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
  // [10] Matte wrap (#1359): no clearcoat, no metal, broad rough highlight. Flop equals base, so a tint carries through.
  { baseColor: [0.2, 0.2, 0.2], roughness: 0.78, opticalLength: 400.0, coatRoughness: 0.6, metalCoat: 0x00000000, flopRG: 0x32663266, flopBPower: 0x3c003266, tintRG: 0x3c003c00, tintBIridescence: 0x00003c00, iorAnisotropy: 0x00003e00 },
] as const satisfies readonly OemMaterialPacked[]

function unpackOemMaterial(m: OemMaterialPacked): OemMaterial {
  const u2 = (w: number): readonly [number, number] => [readHalf(w & 0xffff), readHalf((w >>> 16) & 0xffff)]
  const [metallic, coatWeight] = u2(m.metalCoat)
  const [flopR, flopG] = u2(m.flopRG)
  const [flopB, flopPower] = u2(m.flopBPower)
  const [tintR, tintG] = u2(m.tintRG)
  const [tintB, iridescence] = u2(m.tintBIridescence)
  const [iridescenceIor, anisotropy] = u2(m.iorAnisotropy)
  return {
    baseColor: m.baseColor,
    metallic,
    roughness: m.roughness,
    coatWeight,
    coatRoughness: m.coatRoughness,
    flopColor: [flopR, flopG, flopB],
    flopPower,
    coatTint: [tintR, tintG, tintB],
    iridescence,
    iridescenceThicknessNm: Math.max(m.opticalLength, 0),
    iridescenceIor,
    anisotropy,
    gratingPeriodNm: Math.max(-m.opticalLength, 0),
  }
}

export const OEM_MATERIALS: readonly OemMaterial[] = OEM_MATERIALS_PACKED.map(unpackOemMaterial)
export const OEM_LAYER_MATERIAL_ID = {
  BODY_PAINT: 4, GLASS: 9, TRIM_MATTE: 7, CHROME_METAL: 5, LAMP: 7, CABIN_SHELL: 8, BADGE_PLATE: 3,
} as const
/** The HMS1 layer byte of each layer, in `OEM_LAYER_MATERIAL_ID`'s order (the shader's `BODY_PAINT`, `GLASS`, …). */
const HERO_LAYER_ID = Object.fromEntries(Object.keys(OEM_LAYER_MATERIAL_ID).map((name, i) => [name, i])) as
  Record<keyof typeof OEM_LAYER_MATERIAL_ID, number>
const LAYER_REACTIVE = [.55,.85,.10,.80,.25,.10,.35] as const
const ALPINE_WHITE: V4 = [.80,.81,.82,1]
const HAS_PAINT_MATERIAL = 1 << 4
const PAINT_MATERIAL_SHIFT = 8
const HAS_PAINT_TINT = 1 << 5
/** Instance mode bit: the drawn mesh is a textured sub-mesh whose atlas holds albedo + roughness. */
const HAS_ALBEDO_ATLAS = 1 << 6
/** Instance mode bit: GLASS draws in the opaque pass as dark smoked privacy glass (`HeroInstance.opaqueGlass`). */
const OPAQUE_GLASS = 1 << 7
/** Instance mode bit (#584): a wreck (`HeroInstance.wrecked`), whose bolt-on strobes stay dark as its lamps do. */
const WRECKED = 1 << 16
/** Instance mode bit: patrol roof lightbar and bolt-on strobes are switched off (e.g. parked patrol car). */
const STROBES_OFF = 1 << 17
/** Instance mode bit: the drawn mesh is a coarse far skin (`HeroInstance.coarse`), which has one part and uses the livery door box. */
const COARSE_SKIN = 1 << 18

const hexU32 = (v: number) => `0x${(v >>> 0).toString(16).padStart(8, '0')}u`

const OEM_MATERIAL_WGSL = /* wgsl */ `
// Catalog storage stride 48 bytes. Unpack once before evaluating lights (tools/hms1/results/oem.wgsl).
struct OemMaterial {
  baseColor: vec3f, roughness: f32,
  opticalLength: f32, coatRoughness: f32, metalCoat: u32, flopRG: u32,
  flopBPower: u32, tintRG: u32, tintBIridescence: u32, iorAnisotropy: u32,
}
struct OemMaterialPreset {
  baseColor: vec3f, metallic: f32, roughness: f32,
  coatWeight: f32, coatRoughness: f32, flopColor: vec3f, flopPower: f32,
  coatTint: vec3f, iridescence: f32, iridescenceThicknessNm: f32,
  iridescenceIor: f32, anisotropy: f32, gratingPeriodNm: f32,
}
fn unpackOem(m: OemMaterial) -> OemMaterialPreset {
  let mc = unpack2x16float(m.metalCoat);
  let bp = unpack2x16float(m.flopBPower);
  let bi = unpack2x16float(m.tintBIridescence);
  let ia = unpack2x16float(m.iorAnisotropy);
  return OemMaterialPreset(m.baseColor, mc.x, m.roughness, mc.y, m.coatRoughness,
    vec3f(unpack2x16float(m.flopRG), bp.x), bp.y,
    vec3f(unpack2x16float(m.tintRG), bi.x), bi.y, max(m.opticalLength, 0.0),
    ia.x, ia.y, max(-m.opticalLength, 0.0));
}
fn oemF(c: f32, f0: vec3f) -> vec3f {
  return f0 + (1.0 - f0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0);
}
fn oemAxes(r: f32, a: f32) -> vec2f {
  let aspect = sqrt(1.0 - 0.995 * abs(a));
  let axes = r * r * vec2f(1.0 / aspect, aspect);
  return select(axes.yx, axes, a >= 0.0);
}
fn oemGgx(v: vec3f, l: vec3f, h: vec3f, axes: vec2f) -> f32 {
  let slope = vec3f(h.xy / axes, h.z);
  let s = dot(slope, slope);
  let sv = v.z + length(vec3f(v.xy * axes, v.z));
  let sl = l.z + length(vec3f(l.xy * axes, l.z));
  return l.z / (3.14159265 * axes.x * axes.y * s * s * sv * sl);
}
fn oemInterference(opd: f32, ior: f32, f0: vec3f) -> vec3f {
  let w = 0.00628318531 * opd;
  let s = cos(w * vec4f(1.6810, 1.7953, 2.2084, 2.2399))
        * exp(-w * w * vec4f(0.0043278, 0.0093046, 0.0066121, 0.0045282));
  let xyz = vec3f(dot(s.xw, vec2f(0.8463, 0.1537)), s.yz);
  let fringe = vec3f(dot(xyz, vec3f(3.24045, -1.53714, -0.49853)) / 1.20478,
                     dot(xyz, vec3f(-0.96927, 1.87601, 0.04156)) / 0.94830,
                     dot(xyz, vec3f(0.05564, -0.20403, 1.05723)) / 0.90884);
  let r = (ior - 1.0) / (ior + 1.0);
  let n = (1.0 + sqrt(f0)) / (1.0 - sqrt(min(f0, vec3f(0.9999))));
  let amp = (1.0 - r * r) * (n - ior) / (n + ior);
  return clamp(r * r + amp * amp + 2.0 * r * amp * fringe, vec3f(0), vec3f(1));
}
// Local +X follows the tangent of the material, +Z the surface normal.
// Returns BRDF * N.L. Multiply by linear incident radiance.
fn oemReflect(m: OemMaterialPreset, v: vec3f, l: vec3f) -> vec3f {
  if (min(v.z, l.z) <= 0.0) { return vec3f(0); }
  let h = normalize(v + l);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let color = mix(m.baseColor, m.flopColor, pow(1.0 - vh, m.flopPower));
  let f0 = mix(vec3f(0.04), color, m.metallic);
  var f = oemF(vh, f0);
  if (m.iridescence > 0.0) {
    var opd = 2.0 * m.iridescenceThicknessNm * sqrt(m.iridescenceIor * m.iridescenceIor - 1.0 + vh * vh);
    if (m.gratingPeriodNm > 0.0) { opd = 2.0 * m.gratingPeriodNm * vh * length(h.xy); }
    f = mix(f, oemF(vh, oemInterference(opd, m.iridescenceIor, f0)), m.iridescence);
  }
  let base = oemGgx(v, l, h, oemAxes(m.roughness, m.anisotropy)) * f
    + (1.0 - f) * (1.0 - m.metallic) * color * (l.z / 3.14159265);
  if (m.coatWeight == 0.0) { return base; }
  let dielectric = vec3f(0.04);
  var t = (1.0 - m.coatWeight * oemF(v.z, dielectric)) * (1.0 - m.coatWeight * oemF(l.z, dielectric));
  if (any(m.coatTint != vec3f(1))) {
    let path = 1.5 * inverseSqrt(1.25 + v.z * v.z) + 1.5 * inverseSqrt(1.25 + l.z * l.z);
    t *= pow(max(m.coatTint, vec3f(0.001)), vec3f(path * m.coatWeight));
  }
  return t * base + m.coatWeight * oemF(vh, dielectric) * oemGgx(v, l, h, vec2f(m.coatRoughness * m.coatRoughness));
}
${Object.keys(OEM_LAYER_MATERIAL_ID).map((name, layer) => `const ${name} = ${layer}u;`).join('\n')}
const OEM_LAYER_MATERIAL_ID = array<u32, 7>(${Object.values(OEM_LAYER_MATERIAL_ID).map(id => `${id}u`).join(',')});
const LAYER_REACTIVE = array<f32, 7>(${LAYER_REACTIVE.join(',')});
const OEM_MATERIALS = array<OemMaterial, ${OEM_MATERIALS_PACKED.length}>(
  ${OEM_MATERIALS_PACKED.map(({ baseColor, roughness, opticalLength, coatRoughness, metalCoat, flopRG, flopBPower, tintRG, tintBIridescence, iorAnisotropy }) =>
    `OemMaterial(vec3f(${baseColor.join(',')}), ${roughness}, ${opticalLength}, ${coatRoughness}, ${hexU32(metalCoat)}, ${hexU32(flopRG)}, ${hexU32(flopBPower)}, ${hexU32(tintRG)}, ${hexU32(tintBIridescence)}, ${hexU32(iorAnisotropy)})`).join(',\n  ')}
);
`

/**
 * Shared HMS1 crash-field & stage-2 rig vertex deformation WGSL (#584, #1141).
 * Included verbatim by both `HERO_SHADER` (`CRASH_POS_ONLY = false`) and `HERO_SHADOW_WGSL` (`CRASH_POS_ONLY = true`)
 * so beauty and dynamic shadow passes share one single owner for crumpled vertices, rigid kidneys/lamps, door seams,
 * bumper spring-back, and hood-hinge lift.
 */
export const HERO_CRASH_MOVE_WGSL = /* wgsl */ `
fn octNormal(o: vec2f) -> vec3f {
  var n = vec3f(o, 1.0 - abs(o.x) - abs(o.y));
  if (n.z < 0.0) { n = vec3f((1.0 - abs(o.yx)) * select(vec2f(-1.0), vec2f(1.0), o >= vec2f(0.0)), n.z); }
  return normalize(n);
}
// #584 crash field: an undamaged car binds a 1x1x1 dummy and keeps the analytic dents.
fn crashActive() -> bool {
  return obj.crashInfo.y > 0.5 && textureDimensions(crashGrid).x > 1u;
}
// (dx, dy, dz, strain) at a rest point, displacement in the struck mesh's own fine cells.
fn crashAt(p: vec3f) -> vec4f {
  let local = (p - obj.crash.xyz) / obj.crash.w;
  let uvw = local / (obj.crashInfo.x * vec3f(textureDimensions(crashGrid)));
  return textureSampleLevel(crashGrid, crashSampler, uvw, 0.0);
}
// Moves p by the grid and carries n through the local deformation gradient F = I + J (central differences half a
// texel apart): n' is the cofactor of F applied to n, so a fold turns the normal as sharply as the grid bends.
// Shadow passes set CRASH_POS_ONLY = true to skip the 6 finite-difference normal fetches while keeping exact position parity.
fn crashBend(p: vec3f, n: vec3f) -> DeformResult {
  let here = crashAt(p);
  if (CRASH_POS_ONLY) {
    return DeformResult(p + here.xyz * obj.crash.w, n, clamp(here.w, 0.0, 1.0), 0.0);
  }
  let h = 0.5 * obj.crashInfo.x * obj.crash.w;
  let k = obj.crash.w / (2.0 * h);
  let f0 = vec3f(1, 0, 0) + (crashAt(p + vec3f(h, 0, 0)).xyz - crashAt(p - vec3f(h, 0, 0)).xyz) * k;
  let f1 = vec3f(0, 1, 0) + (crashAt(p + vec3f(0, h, 0)).xyz - crashAt(p - vec3f(0, h, 0)).xyz) * k;
  let f2 = vec3f(0, 0, 1) + (crashAt(p + vec3f(0, 0, h)).xyz - crashAt(p - vec3f(0, 0, h)).xyz) * k;
  let c0 = cross(f1, f2);
  let turned = n.x * c0 + n.y * cross(f2, f0) + n.z * cross(f0, f1);
  let flip = select(1.0, -1.0, dot(f0, c0) < 0.0);
  let len2 = dot(turned, turned);
  let norm = select(n, normalize(turned) * flip, len2 > 1e-12);
  return DeformResult(p + here.xyz * obj.crash.w, norm, clamp(here.w, 0.0, 1.0), 0.0);
}
// #584 stage 2: which rigid group (crash_field.rs Field::rig) a vertex moves with and how wholly: (group or -1,
// weight). The kidneys are the front bumper's chrome, each to its nearer centre, its matte trim (the dark slats,
// the frame's inner ring, the backing) inside a kidney's box, and the bumper paint just outside the opening so no
// dark flank wedge opens beside the chrome surround. Both trim and bumper paint fade smoothly to the field over
// 1.5 texels past the box so adjacent bumper triangles stretch smoothly instead of tearing. The headlamps are the
// front lamp subroles 1 and 2.
fn rigGroup(q: vec3f, tags: vec4u) -> vec2f {
  if (tags.w == ${HERO_PART_ID.FRONT_BUMPER}u && (tags.x == CHROME_METAL || tags.x == TRIM_MATTE || tags.x == BODY_PAINT)) {
    var best = -1;
    var bestD = 1e9;
    var weight = 0.0;
    let texel = obj.crashInfo.x;
    for (var g = 0; g < 2; g++) {
      let b = u32(g) * 4u;
      if (obj.rig[b + 3u].w < 0.5) { continue; }
      let c = vec3f(obj.rig[b].w, obj.rig[b + 1u].w, obj.rig[b + 2u].w);
      let outside = abs(q - c) - obj.rig[20u + u32(g)].xyz;
      var w = 1.0;
      if (tags.x == TRIM_MATTE) {
        w = 1.0 - smoothstep(0.5 * texel, 1.5 * texel, max(max(outside.x, outside.y), outside.z));
      } else if (tags.x == BODY_PAINT) {
        w = 1.0 - smoothstep(0.0, 1.5 * texel, max(max(outside.x, outside.y), outside.z));
      }
      if (w <= 0.0) { continue; }
      let d = length(q - c);
      if (d < bestD) { bestD = d; best = g; weight = w; }
    }
    return vec2f(f32(best), weight);
  }
  if (tags.w == ${HERO_PART_ID.LAMPS_FRONT}u && tags.x == LAMP && (tags.z == SUB_LAMP_FL || tags.z == SUB_LAMP_FR)) {
    let g = i32(tags.z) + 1;
    if (obj.rig[u32(g) * 4u + 3u].w > 0.5) { return vec2f(f32(g), 1.0); }
  }
  return vec2f(-1.0, 0.0);
}
// Rigid group g's move of the rest point q (field cells) and normal n.
fn rigMove(g: u32, q: vec3f, n: vec3f) -> DeformResult {
  let b = g * 4u;
  let c = vec3f(obj.rig[b].w, obj.rig[b + 1u].w, obj.rig[b + 2u].w);
  let r = mat3x3f(obj.rig[b].xyz, obj.rig[b + 1u].xyz, obj.rig[b + 2u].xyz);
  let moved = c + obj.rig[b + 3u].xyz + r * (q - c);
  return DeformResult(obj.crash.xyz + moved * obj.crash.w, r * n, 0.0, 0.0);
}
// The crash field's move of one vertex, with stage 2's rigid parts, hood hinge and seams on top. Both the current
// and the previous position come from here, so a part held rigid never smears under TAA.
fn crashMove(p: vec3f, n: vec3f, tags: vec4u) -> DeformResult {
  let w = obj.crash.w;
  let q = (p - obj.crash.xyz) / w;
  let rigid = rigGroup(q, tags);
  var whole = DeformResult(p, n, 0.0, 0.0);
  if (rigid.x >= 0.0) {
    whole = rigMove(u32(rigid.x), q, n);
    if (rigid.x < 1.5 && obj.rig[3].w > 0.5 && obj.rig[7].w > 0.5) {
      // The two kidneys meet at the grille's bridge: within a texel of their bisector a vertex takes a blend of both
      // moves, so the bridge's chrome and backing stretch a little instead of tearing between two rigid parts.
      let c0 = vec3f(obj.rig[0].w, obj.rig[1].w, obj.rig[2].w);
      let c1 = vec3f(obj.rig[4].w, obj.rig[5].w, obj.rig[6].w);
      let side = dot(q - 0.5 * (c0 + c1), normalize(c1 - c0));
      let s = smoothstep(-obj.crashInfo.x, obj.crashInfo.x, side);
      if (s > 0.0 && s < 1.0) {
        let m0 = rigMove(0u, q, n);
        let m1 = rigMove(1u, q, n);
        whole = DeformResult(mix(m0.pos, m1.pos, s), select(normalize(mix(m0.norm, m1.norm, s)), n, CRASH_POS_ONLY), 0.0, 0.0);
      }
    }
    if (!CRASH_POS_ONLY) { whole.scuff = clamp(crashAt(p).w, 0.0, 1.0); }
    if (rigid.y >= 1.0) { return whole; }
  }
  var bent = crashBend(p, n);
  let seam = obj.rig[18];
  let moved = (bent.pos - p) / w;
  let len = length(moved);
  let isDoor = tags.w >= ${HERO_PART_ID.DOOR_FL}u && tags.w <= ${HERO_PART_ID.DOOR_RR}u;
  let isFender = tags.w == ${HERO_PART_ID.FENDER_FL}u || tags.w == ${HERO_PART_ID.FENDER_FR}u;
  let isFrontEnd = tags.w == ${HERO_PART_ID.FRONT_BUMPER}u || tags.w == ${HERO_PART_ID.HOOD}u
    || tags.w == ${HERO_PART_ID.LAMPS_FRONT}u || tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
  // The cabin between the fenders' and the doors' rear edges (sill, pillars, roof, glass, mirrors) follows the doors.
  let isCabin = !isDoor && !isFender && !isFrontEnd && obj.rig[19].w > 1.5;
  if ((isDoor || (isFender && obj.rig[19].w > 0.5) || isCabin) && seam.w > seam.z) {
    // An unstruck door ignores the fender's bleed, so its shut line holds; a struck one takes its whole dent. A
    // fender's rear strip and the cabin around the doors hand over to the same rule, so every edge beside a door that
    // holds still stays flush with it: no sill or pillar opens a notch at a shut line.
    var keep = smoothstep(seam.z, seam.w, len);
    if (!isDoor) {
      let code = u32(obj.rig[17].z + 0.5);
      let along = select(1.0, -1.0, (code & 1u) == 1u) * select(q.x, q.z, code >= 2u);
      let feather = max(obj.rig[19].y, 1.0);
      var free = smoothstep(0.0, 1.0, (along - obj.rig[19].x) / feather);
      if (isCabin) { free = max(free, smoothstep(0.0, 1.0, (obj.rig[19].z - along) / feather)); }
      keep = mix(keep, 1.0, free);
    }
    bent.pos = p + (bent.pos - p) * keep;
    if (!CRASH_POS_ONLY) {
      bent.norm = normalize(mix(n, bent.norm, keep));
      bent.scuff *= keep;
    }
  } else if (tags.w == ${HERO_PART_ID.FRONT_BUMPER}u) {
    // The cover springs back out of its clips against the crush: a step at the fender and the grille. Position only,
    // never along the vertex normal, so the split vertices of a crease (the intake surround) move as one.
    bent.pos -= (bent.pos - p) * min(seam.y, seam.x / max(len, 1e-4));
    // Trim just past a kidney's box: part rigid, part this sprung-back field move, so nothing jumps where it fades.
    if (rigid.x >= 0.0) {
      return DeformResult(mix(bent.pos, whole.pos, rigid.y), normalize(mix(bent.norm, whole.norm, rigid.y)), bent.scuff, bent.crease);
    }
  } else if (tags.w == ${HERO_PART_ID.HOOD}u && obj.rig[17].w > 0.5) {
    // The hood turns about its cowl hinge: nothing at the hinge, each front corner's lift at the lip.
    let hood = obj.rig[16];
    let code = u32(obj.rig[17].z + 0.5);
    let sgn = select(1.0, -1.0, (code & 1u) == 1u);
    let along = sgn * select(q.x, q.z, code >= 2u);
    let lat = select(q.z, q.x, code >= 2u);
    let span = max(hood.y - hood.x, 1.0);
    let wide = max(obj.rig[17].y - obj.rig[17].x, 1.0);
    let t = clamp((along - hood.x) / span, 0.0, 1.0);
    let s = clamp((lat - obj.rig[17].x) / wide, 0.0, 1.0);
    let lift = t * mix(hood.z, hood.w, s);
    bent.pos.y += lift * w;
    if (!CRASH_POS_ONLY) {
      // The lid tilts with it: its slope along (towards the lip) and across (towards the higher corner).
      let slopeAlong = mix(hood.z, hood.w, s) / span * sgn;
      let slopeLat = t * (hood.w - hood.z) / wide;
      let grad = select(vec3f(slopeAlong, 0.0, slopeLat), vec3f(slopeLat, 0.0, slopeAlong), code >= 2u);
      bent.norm = normalize(bent.norm - grad * bent.norm.y);
    }
  }
  return bent;
}
`
const smooth01 = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }
/**
 * `crashMove`'s position (`HERO_CRASH_MOVE_WGSL` with `CRASH_POS_ONLY`, which the shadow passes draw) on the CPU, for
 * picking (#1147): rest point `p` of a vertex tagged `layer`, `subrole` and `part`, moved by the grid on screen and its
 * rig, where `origin` and `scale` place the field's fine cells in rest space (`deformOrigin`, `deformScale`). Keep the
 * two in step: `test/crash-cpu.mjs` holds this against the grid's texels.
 */
export function heroCrashMovePos(g: CrashGridShown, p: V3, layer: number, subrole: number, part: number, origin: V3, scale: number): V3 {
  const R = g.rig ?? CRASH_RIG_NONE, w = scale, texel = g.texel
  const q: V3 = [(p[0] - origin[0]) / w, (p[1] - origin[1]) / w, (p[2] - origin[2]) / w]
  const centre = (b: number): V3 => [R[b * 4 + 3], R[b * 4 + 7], R[b * 4 + 11]]
  const rigMove = (group: number): V3 => {
    const b = group * 4, c = centre(b), d = [q[0] - c[0], q[1] - c[1], q[2] - c[2]]
    const at = (a: number) => origin[a] + (c[a] + R[(b + 3) * 4 + a] + R[b * 4 + a] * d[0] + R[(b + 1) * 4 + a] * d[1] + R[(b + 2) * 4 + a] * d[2]) * w
    return [at(0), at(1), at(2)]
  }
  // rigGroup: the front bumper's chrome, trim and paint by kidney; the front headlamps by subrole.
  let group = -1, weight = 0
  const L = HERO_LAYER_ID
  if (part === HERO_PART_ID.FRONT_BUMPER && (layer === L.CHROME_METAL || layer === L.TRIM_MATTE || layer === L.BODY_PAINT)) {
    let bestD = 1e9
    for (let k = 0; k < 2; k++) {
      const b = k * 4
      if (R[(b + 3) * 4 + 3] < 0.5) continue
      const c = centre(b), h = 20 + k
      const outside = Math.max(Math.abs(q[0] - c[0]) - R[h * 4], Math.abs(q[1] - c[1]) - R[h * 4 + 1], Math.abs(q[2] - c[2]) - R[h * 4 + 2])
      const wk = layer === L.TRIM_MATTE ? 1 - smooth01(0.5 * texel, 1.5 * texel, outside) : layer === L.BODY_PAINT ? 1 - smooth01(0, 1.5 * texel, outside) : 1
      if (wk <= 0) continue
      const d = Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2])
      if (d < bestD) { bestD = d; group = k; weight = wk }
    }
  } else if (part === HERO_PART_ID.LAMPS_FRONT && layer === L.LAMP && (subrole === HERO_SUBROLES.LAMP.FL || subrole === HERO_SUBROLES.LAMP.FR)) {
    const k = subrole + 1
    if (R[(k * 4 + 3) * 4 + 3] > 0.5) { group = k; weight = 1 }
  }
  let whole: V3 = p
  if (group >= 0) {
    whole = rigMove(group)
    if (group < 1.5 && R[3 * 4 + 3] > 0.5 && R[7 * 4 + 3] > 0.5) {
      const c0 = centre(0), c1 = centre(4), axis = [c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2]]
      const len = Math.hypot(axis[0], axis[1], axis[2]) || 1
      const side = ((q[0] - 0.5 * (c0[0] + c1[0])) * axis[0] + (q[1] - 0.5 * (c0[1] + c1[1])) * axis[1] + (q[2] - 0.5 * (c0[2] + c1[2])) * axis[2]) / len
      const s = smooth01(-texel, texel, side)
      if (s > 0 && s < 1) { const m0 = rigMove(0), m1 = rigMove(1); whole = [m0[0] + (m1[0] - m0[0]) * s, m0[1] + (m1[1] - m0[1]) * s, m0[2] + (m1[2] - m0[2]) * s] }
    }
    if (weight >= 1) return whole
  }
  const here = sampleCrashGrid(g, q)
  const bent: [number, number, number] = [p[0] + here[0] * w, p[1] + here[1] * w, p[2] + here[2] * w]
  const seamZ = R[18 * 4 + 2], seamW = R[18 * 4 + 3]
  const moved = Math.hypot(here[0], here[1], here[2])
  const P = HERO_PART_ID
  const isDoor = part >= P.DOOR_FL && part <= P.DOOR_RR, isFender = part === P.FENDER_FL || part === P.FENDER_FR
  const isFrontEnd = part === P.FRONT_BUMPER || part === P.HOOD || part === P.LAMPS_FRONT || part === P.ENGINE_BAY
  const isCabin = !isDoor && !isFender && !isFrontEnd && R[19 * 4 + 3] > 1.5
  const code = Math.trunc(R[17 * 4 + 2] + 0.5), sgn = code & 1 ? -1 : 1
  if ((isDoor || (isFender && R[19 * 4 + 3] > 0.5) || isCabin) && seamW > seamZ) {
    let keep = smooth01(seamZ, seamW, moved)
    if (!isDoor) {
      const along = sgn * (code >= 2 ? q[2] : q[0]), feather = Math.max(R[19 * 4 + 1], 1)
      let free = smooth01(0, 1, (along - R[19 * 4]) / feather)
      if (isCabin) free = Math.max(free, smooth01(0, 1, (R[19 * 4 + 2] - along) / feather))
      keep = keep + (1 - keep) * free
    }
    for (let a = 0; a < 3; a++) bent[a] = p[a] + (bent[a] - p[a]) * keep
  } else if (part === P.FRONT_BUMPER) {
    const back = Math.min(R[18 * 4 + 1], R[18 * 4] / Math.max(moved, 1e-4))
    for (let a = 0; a < 3; a++) bent[a] -= (bent[a] - p[a]) * back
    if (group >= 0) return [bent[0] + (whole[0] - bent[0]) * weight, bent[1] + (whole[1] - bent[1]) * weight, bent[2] + (whole[2] - bent[2]) * weight]
  } else if (part === P.HOOD && R[17 * 4 + 3] > 0.5) {
    const hood = 16 * 4, along = sgn * (code >= 2 ? q[2] : q[0]), lat = code >= 2 ? q[0] : q[2]
    const span = Math.max(R[hood + 1] - R[hood], 1), wide = Math.max(R[17 * 4 + 1] - R[17 * 4], 1)
    const t = Math.min(1, Math.max(0, (along - R[hood]) / span)), s = Math.min(1, Math.max(0, (lat - R[17 * 4]) / wide))
    bent[1] += t * (R[hood + 2] + (R[hood + 3] - R[hood + 2]) * s) * w
  }
  return bent
}
/** Where picking finds a vertex at rest point `p` (rest space), as the renderer draws it: `heroCrashMovePos` on the grid
 * on screen, else rest `p` unchanged (zero legacy 6-dent fallback, #1147). */
export function heroPickMove(deform: DeformState | undefined, p: V3, layer: number, subrole: number, part: number, origin: V3, scale: number): V3 {
  const g = crashGridShown(deform)
  if (g) { crashCpuCounts.field++; return heroCrashMovePos(g, p, layer, subrole, part, origin, scale) }
  return [p[0], p[1], p[2]]
}

// Driver glass swings with DOOR_FL but the wreck can lose its glass
// independently of that panel. Apply the same test in every render pass.
const HERO_PART_VISIBLE = /* wgsl */ `
fn partVisible(tags: vec4u, mask: u32) -> bool {
  let panel = 1u << min(tags.w, 31u);
  let pane = tags.x == ${HERO_LAYER_ID.GLASS}u && tags.w == ${HERO_PART_ID.DOOR_FL}u;
  let required = panel | select(0u, ${1 << HERO_PART_ID.GLASS_FIXED}u, pane);
  return (mask & required) == required;
}
`

export const HERO_SHADER = /* wgsl */ `
${CRASH_SHADING_WGSL}
${TUBE_LIGHTS_STRUCT}
${TUBE_LIGHTS_EVAL_WGSL}
${WORKBENCH_KNOBS_STRUCT}
${SHADER_PROBE_STRUCTS_WGSL}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
${OEM_MATERIAL_WGSL}
${HERO_SUBROLE_WGSL}

struct View {
  vp: mat4x4f, prevVP: mat4x4f, jitterSize: vec4f, eye: vec4f,
  sun: vec4f, sunColour: vec4f, ambient: vec4f, tubeAnchor: vec4f, skySunExposure: vec4f,
  envProbe: vec4f, localLampFrame: vec4f,${STYLE_C ? ' night: vec4f,' : ''}
}
struct Instance {
  worldMat: mat4x4f, prevWorldMat: mat4x4f, planes: array<vec4f,4>,
  paintTint: vec4f, lampMask: vec4f, state: vec4f,
  crop: vec4i, sizeMode: vec4u, crackCenter: vec4f, parts: vec4u,
  // #584 crash field: rest = local*crash.w + crash.xyz; crashInfo = (fine cells a texel, grid on, noise detail on, 0).
  crash: vec4f, crashInfo: vec4f,
  // #584 stage 2, crash_field.rs Field::rig in the field's cells: rigid groups 0..3 at [4g..4g+3] (rotation columns with
  // the centre in w, then translation and presence), the hood at [16..17], the seams at [18], the fender feather at
  // [19], half extents at [20..23].
  rig: array<vec4f, 24>,
  // #957: conservative carved-occupancy AABB in rest cells (+-6 cell pad for backing/cowl/3x3x3 offsets; w > 0.5 valid).
  liveDirtyLo: vec4f, liveDirtyHi: vec4f,
  // #1141: HMS1 rest-grid dimensions (xyz, w = 1/y), live occupancy origin (xyz, w = coarse flag), and scale (xyz = occ/rest, w = rest/occ).
  restSize: vec4f, occOrigin: vec4f, occScale: vec4f,
  // #1137: per-mesh measured windscreen frit perimeter: (yFoot, yHeader, halfWFoot, halfWHeader) and (alongMin, alongMax, rake, 0).
  windscreen0: vec4f, windscreen1: vec4f,
  // #1279: driver front-left door hinge pivot in rest cells (xyz) and swing-open angle in radians (w >= 0).
  doorFL: vec4f,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> tubeLights: TubeLights;
@group(0) @binding(2) var<uniform> knobs: WorkbenchKnobs;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;
@group(0) @binding(5) var<uniform> localLights: LocalLights;
@group(0) @binding(6) var skyViewTex: texture_2d<f32>;
@group(0) @binding(7) var skyViewSampler: sampler;
@group(0) @binding(8) var<uniform> skySh: array<vec4f,9>;
@group(0) @binding(9) var detailAtlas: texture_2d<f32>;
@group(0) @binding(10) var envProbeTex: texture_cube<f32>;
@group(0) @binding(11) var envProbeSampler: sampler;
${SKY_VIEW_SAMPLE_WGSL}
${SKY_IRRADIANCE_WGSL}
${SUNLIT}
${localLightsEval()}
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var atlasSampler: sampler;
@group(1) @binding(3) var surfaceMask: texture_2d<f32>;
@group(2) @binding(0) var<uniform> obj: Instance;
@group(2) @binding(1) var occupancy: texture_3d<u32>;
@group(2) @binding(2) var heatGrid: texture_3d<f32>;
@group(2) @binding(3) var crashGrid: texture_3d<f32>;
@group(2) @binding(4) var crashSampler: sampler;
@group(3) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(3) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(3) @binding(2) var finalDepth: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
override DEBUG: u32 = 0u;
override PREVIOUS: bool = false;
override CAP: bool = false;
override SCENE_LIGHTING: bool = false;
override PANE_SIDE: u32 = 0u;
// See-through glass composites with hardware blending, no copy of the scene behind it (#1155): stage 1 multiplies the
// target by the pane's per-channel transmittance, stage 2 adds its reflection and glint (src0 + src1 * dst in two draws).
override GLASS_STAGE: u32 = 0u;
override DETAIL_ATLAS: bool = false;
const CUT_CORE = ${HERO_CUT_CORE}u;
const PI = 3.14159265;

struct SurfaceVertex {
  @builtin(position) position: vec4f,
  @location(0) rest: vec3f,
  @location(1) world: vec3f,
  @location(2) normal: vec3f,
  @location(3) uv: vec2f,
  @location(4) current: vec4f,
  @location(5) previous: vec4f,
  @location(6) @interpolate(flat) tags: vec4u,
  @location(7) @interpolate(flat) rect: vec4f,
  @location(8) supportScuff: vec4f,
  @location(9) restNormal: vec3f,
  @location(10) bakedAO: f32,
}
const CRASH_POS_ONLY: bool = false;
${HERO_CRASH_MOVE_WGSL}
// The fragment's test for the same (the grid is bound to the vertex stage only): the page sets it only with a grid.
fn crashShaded() -> bool {
  return obj.crashInfo.y > 0.5;
}
// Wrinkle and scratch noise on compressed metal: always with the dents, never on a phone's field.
fn crashDetail() -> bool {
  return obj.crashInfo.y < 0.5 || obj.crashInfo.z > 0.5;
}
fn vertexAt(p: vec3f, n: vec3f, uv: vec2f, tags: vec4u, rect: vec4f, supportP: vec3f, bakedAO: f32) -> SurfaceVertex {
  var bent = DeformResult(p, n, 0.0, 0.0);
  if (crashActive()) { bent = crashMove(p, n, tags); }
  if (tags.w == ${HERO_PART_ID.DOOR_FL}u && obj.doorFL.w > 0.005) {
    let c = cos(-obj.doorFL.w);
    let s = sin(-obj.doorFL.w);
    let rel = bent.pos - obj.doorFL.xyz;
    bent.pos = obj.doorFL.xyz + vec3f(rel.x * c + rel.z * s, rel.y, -rel.x * s + rel.z * c);
    bent.norm = normalize(vec3f(bent.norm.x * c + bent.norm.z * s, bent.norm.y, -bent.norm.x * s + bent.norm.z * c));
  }
  let world = obj.worldMat * vec4f(bent.pos, 1);
  let cur = view.vp * world;
  var prev = vec4f(0);
  if (PREVIOUS && obj.state.x > 0.5 && tags.x != CUT_CORE) {
    // The crash grid has no previous frame: a crash frame's own bend reads as still, never as a dent-shaped jump.
    prev = view.prevVP * (obj.prevWorldMat * vec4f(bent.pos, 1));
  }
  let clip = vec4f(cur.xy - view.jitterSize.xy * cur.w, cur.zw);
  return SurfaceVertex(clip, p, world.xyz, (obj.worldMat * vec4f(bent.norm, 0)).xyz,
    uv, cur, prev, tags, rect, vec4f(supportP, bent.scuff), n, bakedAO);
}
${HERO_PART_VISIBLE}
@vertex fn meshVertex(@location(0) p: vec4f, @location(1) n: vec2f, @location(2) uv: vec2f,
                     @location(3) tags: vec4u, @location(4) rect: vec4f) -> SurfaceVertex {
  let rn = octNormal(n);
  // #1141: bits 4..7 of tags.y hold the precomputed inward backing depth (0..15 in 0.25-grid-cell steps).
  let depth = f32(tags.y >> 4u) * 0.25 * obj.occScale.w;
  var out = vertexAt(p.xyz, rn, uv, tags, rect, p.xyz - rn * depth, p.w);
  // Every corner of a triangle carries its part, so a hidden part leaves the
  // whole triangle outside the clip volume.
  if (!partVisible(tags, obj.parts.x)) { out.position = vec4f(2.0, 2.0, 2.0, 1.0); }
  return out;
}
@vertex fn capVertex(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) supportP: vec3f) -> SurfaceVertex {
  return vertexAt(p, n, vec2f(0), vec4u(CUT_CORE,0,0,0), vec4f(0,0,1,1), supportP, 1.0);
}

fn sampleOcc(cell: vec3i, dim: vec3i) -> u32 {
  if (any(cell < vec3i(0)) || any(cell >= dim)) { return 0u; }
  return textureLoad(occupancy, cell, 0).r;
}
// #584 stage 2: front panels a crash field opens (the lifted hood, the popped bumper, the fenders, the lamps). Their
// inner faces draw as dark primed steel wherever a gap shows them, instead of letting the eye through the car.
fn crashOpened(in: SurfaceVertex) -> bool {
  let part = in.tags.w;
  return crashShaded() && in.tags.x != 1u && in.tags.x != CUT_CORE && (part == ${HERO_PART_ID.HOOD}u
    || part == ${HERO_PART_ID.FRONT_BUMPER}u || part == ${HERO_PART_ID.FENDER_FL}u || part == ${HERO_PART_ID.FENDER_FR}u
    || part == ${HERO_PART_ID.LAMPS_FRONT}u);
}
// Coarse-core mesh cars (#1141, occOrigin.w > 0.5) have zero 2.5 cm voxel faces behind their exterior shell.
// Whenever a Cleave plane, coarse carve, or detached body panel opens the shell, retain interior backfaces
// and shade them as primed stamped steel so openings never show empty road through the hull.
fn shellOpened() -> bool {
  return obj.doorFL.w > 0.005 || (obj.occOrigin.w > 0.5 && (obj.crop.w > 0 || (obj.sizeMode.w & 1u) != 0u
    || (obj.parts.x & ${HERO_BODY_PANEL_MASK}u) != ${HERO_BODY_PANEL_MASK}u));
}
fn faceRimMask(v: u32) -> u32 {
  return select(0u, v >> 2u, (v & 3u) == 2u);
}
// #1146: continuous distance (w, in coarse 10 cm cells) and outward-into-hole direction (xyz, rest/grid space)
// from a rim fragment to the nearest non-planar carved-away coarse cell boundary.
// Encoding in alive occupancy bytes:
//   1                 = intact alive cell
//   2 | (faceMask<<2) = 6-face carved rim neighbor (faceMask bits 0..5 = -X,+X,-Y,+Y,-Z,+Z)
//   3 | (diagMask<<2) = diagonal-only 26-connected rim neighbor (diagMask bits 0..5 = axis signs toward carved diagonals)
// Convex 2- or 3-face staircase corners are rounded into a C1-tangent quarter-circle arc of radius 0.5 coarse cells,
// matching makeCarveCaps on the CPU so the 3D torn-metal collar seats flush with the carved silhouette.
fn carvedRimDist(q: vec3f, cell: vec3i, occVal: u32, dim: vec3i) -> vec4f {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let mask = faceRimMask(occVal);
  if (mask != 0u) {
    let dNX = select(2.0, f.x, (mask & 1u) != 0u);
    let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
    let dNY = select(2.0, f.y, (mask & 4u) != 0u);
    let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
    let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
    let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
    let dX = min(dNX, dPX);
    let dY = min(dNY, dPY);
    let dZ = min(dNZ, dPZ);
    var d = min(min(dX, dY), dZ);
    // Quarter-circle corner rounding (r = 0.5): exact d on single-face walls, C1-tangent arc across 2+/3-face teeth.
    let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
    let cLen = length(cVec);
    if (cLen > 0.0001) {
      d = 0.5 - cLen;
    }
    var hDir = vec3f(0.0);
    if ((mask & 1u) != 0u) { hDir.x -= 1.0 / (dNX + 0.08); }
    if ((mask & 2u) != 0u) { hDir.x += 1.0 / (dPX + 0.08); }
    if ((mask & 4u) != 0u) { hDir.y -= 1.0 / (dNY + 0.08); }
    if ((mask & 8u) != 0u) { hDir.y += 1.0 / (dPY + 0.08); }
    if ((mask & 16u) != 0u) { hDir.z -= 1.0 / (dNZ + 0.08); }
    if ((mask & 32u) != 0u) { hDir.z += 1.0 / (dPZ + 0.08); }
    let hLen = length(hDir);
    return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), d);
  }
  // Diagonal-only 26-connected rim cell ((occVal & 3u) == 3u): evaluate all 12 diagonal edges from the 6 face neighbors
  // (no midpoint f < 0.5 jump), then fall back to the packed diagMask for pure 3D corners and sparse 1-cell shells.
  let fx0 = f.x; let fx1 = 1.0 - f.x;
  let fy0 = f.y; let fy1 = 1.0 - f.y;
  let fz0 = f.z; let fz1 = 1.0 - f.z;
  let mNX = faceRimMask(sampleOcc(cell + vec3i(-1, 0, 0), dim));
  let mPX = faceRimMask(sampleOcc(cell + vec3i( 1, 0, 0), dim));
  let mNY = faceRimMask(sampleOcc(cell + vec3i( 0,-1, 0), dim));
  let mPY = faceRimMask(sampleOcc(cell + vec3i( 0, 1, 0), dim));
  let mNZ = faceRimMask(sampleOcc(cell + vec3i( 0, 0,-1), dim));
  let mPZ = faceRimMask(sampleOcc(cell + vec3i( 0, 0, 1), dim));
  var dBest = 2.0;
  var hDir = vec3f(0.0);
  if (((mNX & 4u) | (mNY & 1u)) != 0u) { let d = length(vec2f(fx0, fy0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, -fy0, 0.0); } }
  if (((mPX & 4u) | (mNY & 2u)) != 0u) { let d = length(vec2f(fx1, fy0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, -fy0, 0.0); } }
  if (((mNX & 8u) | (mPY & 1u)) != 0u) { let d = length(vec2f(fx0, fy1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0,  fy1, 0.0); } }
  if (((mPX & 8u) | (mPY & 2u)) != 0u) { let d = length(vec2f(fx1, fy1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1,  fy1, 0.0); } }
  if (((mNX & 16u) | (mNZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0, -fz0); } }
  if (((mPX & 16u) | (mNZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0, -fz0); } }
  if (((mNX & 32u) | (mPZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0,  fz1); } }
  if (((mPX & 32u) | (mPZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0,  fz1); } }
  if (((mNY & 16u) | (mNZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0, -fz0); } }
  if (((mPY & 16u) | (mNZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1, -fz0); } }
  if (((mNY & 32u) | (mPZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0,  fz1); } }
  if (((mPY & 32u) | (mPZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1,  fz1); } }
  if (dBest > 1.5 && (occVal & 3u) == 3u) {
    let diagMask = occVal >> 2u;
    if (diagMask != 0u) {
      let hasX = (diagMask & 3u) != 0u;
      let hasY = (diagMask & 12u) != 0u;
      let hasZ = (diagMask & 48u) != 0u;
      let dNX = select(2.0, fx0, (diagMask & 1u) != 0u);
      let dPX = select(2.0, fx1, (diagMask & 2u) != 0u);
      let dNY = select(2.0, fy0, (diagMask & 4u) != 0u);
      let dPY = select(2.0, fy1, (diagMask & 8u) != 0u);
      let dNZ = select(2.0, fz0, (diagMask & 16u) != 0u);
      let dPZ = select(2.0, fz1, (diagMask & 32u) != 0u);
      let vx = select(0.0, select(dPX, -dNX, dNX <= dPX), hasX);
      let vy = select(0.0, select(dPY, -dNY, dNY <= dPY), hasY);
      let vz = select(0.0, select(dPZ, -dNZ, dNZ <= dPZ), hasZ);
      let dv = vec3f(vx, vy, vz);
      let dl = length(dv);
      if (dl < dBest) { dBest = dl; hDir = dv; }
    }
  }
  let hLen = length(hDir);
  return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), dBest);
}
// #1141, #1146: carved/clipped coverage status (0 = discard, 1 = alive intact cell, (v & 2u) != 0u = alive non-planar carved crater rim with 6-face mask in bits 2..7).
// Uses at most 2 coarse occupancy loads + analytic cut planes (replaces the 27-297 tap fine baseline lookup).
fn occStatus(in: SurfaceVertex, front: bool) -> u32 {
  if (in.world.y < view.tubeAnchor.w) { return 0u; }
  let layer = in.tags.x;
  if (layer != CUT_CORE && !partVisible(in.tags, obj.parts.x)) { return 0u; }
  if (layer == 1u && ((PANE_SIDE == 1u && front) || (PANE_SIDE == 2u && !front))) { return 0u; }
  if (!front && layer != 1u && layer != 5u && layer != CUT_CORE && (obj.sizeMode.w & 4u) == 0u && (in.tags.y & 4u) == 0u
      && !shellOpened() && !crashOpened(in)) { return 0u; }
  for (var i = 0; i < obj.crop.w; i++) {
    if (dot(obj.planes[i], vec4f(in.rest, 1)) < -0.0001) { return 0u; }
  }
  // CUT_CORE sheared-steel cross-section caps are clipped strictly by planes and hull bounds,
  // never discarded on cropped occupancy misses on support.
  if (layer == CUT_CORE) {
    let dim = obj.restSize.xyz;
    if (any(in.rest < vec3f(-0.5)) || any(in.rest > dim + vec3f(0.5))) { return 0u; }
    if ((obj.sizeMode.w & 1u) != 0u) {
      let own = in.rest * obj.occScale.xyz - obj.occOrigin.xyz;
      let pad = select(2.0, 0.75, obj.occOrigin.w > 0.5);
      if (any(own < vec3f(-pad)) || any(own > vec3f(obj.sizeMode.xyz) + vec3f(pad))) { return 0u; }
    }
    return 1u;
  }
  // Ejected breakaway panels with an explicit subset partMask render as complete crisp automotive panels
  // without discarding triangles on coarse cropped occupancy misses.
  if ((obj.sizeMode.w & 4u) != 0u && obj.parts.x != 0xffffffffu) {
    return 1u;
  }
  if ((obj.sizeMode.w & 1u) == 0u) { return 1u; }
  // Recessed, interior and modular parts sit away from exterior shell voxels: the engine bay deep in
  // the hollow hood cavity, the cockpit, the recessed grille backing (TRIM_MATTE sub 9), wheel-arch
  // liners (flags & 4) and standalone modular sub-meshes (ids 16..=31). partVisible, clip planes and
  // the surviving chunk's coarse occupancy crop bounds decide whether they belong to this piece.
  if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || in.tags.w == ${HERO_PART_ID.COCKPIT}u || in.tags.w >= ${MODULAR_PART_START}u
      || (layer == TRIM_MATTE && in.tags.z == SUB_TRIM_MATTE_GRILLE_INTAKE) || (in.tags.y & 4u) != 0u) {
    let own = vec3i(floor(in.rest * obj.occScale.xyz - obj.occOrigin.xyz));
    return select(0u, 1u, all(own >= vec3i(0)) && all(own < vec3i(obj.sizeMode.xyz)));
  }
  if (obj.liveDirtyLo.w > 0.5 && (any(in.rest < obj.liveDirtyLo.xyz) || any(in.rest > obj.liveDirtyHi.xyz))) {
    return 1u;
  }
  let q = in.supportScuff.xyz * obj.occScale.xyz - obj.occOrigin.xyz;
  let occDim = vec3i(obj.sizeMode.xyz);
  let c0 = vec3i(floor(q));
  var hitV = sampleOcc(c0, occDim);
  var hitQ = q;
  var hitC = c0;
  if (hitV == 0u) {
    // One inward boundary nudge for fragments straddling an integer cell face.
    let q1 = q - in.restNormal * 0.25;
    let c1 = vec3i(floor(q1));
    if (any(c1 != c0)) {
      hitV = sampleOcc(c1, occDim);
      hitQ = q1;
      hitC = c1;
    }
  }
  if (hitV == 0u) { return 0u; }
  // #1146: round off sharp 90-degree voxel staircase teeth on non-planar carved boundaries into an organic torn edge
  // (backed by the 3D torn-metal collar generated in makeCarveCaps).
  if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u && layer != 1u) {
    let rim = carvedRimDist(hitQ, hitC, hitV, occDim);
    let rip = (deformNoise(in.rest * 1.15) - 0.5) * 0.06 + (deformNoise(in.rest * 2.8) - 0.5) * 0.03;
    if (rim.w + rip < 0.0) { return 0u; }
  }
  return hitV;
}
fn charAt(p: vec3f) -> f32 {
  if ((obj.sizeMode.w & 2u) == 0u) { return 0.0; }
  let dim = vec3i(textureDimensions(heatGrid));
  let q = clamp(p * obj.liveDirtyHi.w - vec3f(0.5), vec3f(0.0), vec3f(dim - vec3i(1)));
  let i0 = vec3i(floor(q));
  let i1 = min(i0 + vec3i(1), dim - vec3i(1));
  let f = q - vec3f(i0);
  let c000 = textureLoad(heatGrid, vec3i(i0.x, i0.y, i0.z), 0).r;
  let c100 = textureLoad(heatGrid, vec3i(i1.x, i0.y, i0.z), 0).r;
  let c010 = textureLoad(heatGrid, vec3i(i0.x, i1.y, i0.z), 0).r;
  let c110 = textureLoad(heatGrid, vec3i(i1.x, i1.y, i0.z), 0).r;
  let c001 = textureLoad(heatGrid, vec3i(i0.x, i0.y, i1.z), 0).r;
  let c101 = textureLoad(heatGrid, vec3i(i1.x, i0.y, i1.z), 0).r;
  let c011 = textureLoad(heatGrid, vec3i(i0.x, i1.y, i1.z), 0).r;
  let c111 = textureLoad(heatGrid, vec3i(i1.x, i1.y, i1.z), 0).r;
  let h = mix(mix(mix(c000, c100, f.x), mix(c010, c110, f.x), f.y),
              mix(mix(c001, c101, f.x), mix(c011, c111, f.x), f.y), f.z);
  return smoothstep(0.20, 0.85, h * obj.state.z * knobs.fx1.x);
}
fn motion(in: SurfaceVertex) -> vec2f {
  if (min(in.previous.w, in.current.w) <= 0.0001) { return vec2f(2); }
  return (in.previous.xy / in.previous.w - in.current.xy / in.current.w) * vec2f(0.5, -0.5);
}

fn aaEdge(d: f32, footprint: f32) -> f32 {
  let w = max(footprint*0.75, 0.0001);
  return 1.0 - smoothstep(-w, w, d);
}
fn boxDist(p: vec2f, s: vec2f) -> f32 {
  let d = abs(p) - s;
  return length(max(d, vec2f(0))) + min(max(d.x,d.y),0.0);
}
fn lineDist(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let d = b-a;
  return length(p-a-d*clamp(dot(p-a,d)/max(dot(d,d),1e-7),0,1));
}
const FRONT_ASPECT = vec2f(2.15, 1.0);
fn frontSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  return lineDist(p, a * FRONT_ASPECT, b * FRONT_ASPECT);
}
struct FrontOptics {
  visor: f32,
  visorRib: f32,
  brow: f32,
  browCore: f32,
  drl: f32,
  drlCore: f32,
  drlGlow: f32,
  shelf: f32,
  projDome: f32,
  blueAccent: f32,
  gasket: f32,
}
// BMW G01 LCI Adaptive LED optics: dual asymmetric angular L/U DRL blades,
// continuous smooth amber upper eyebrow beneath a finely ribbed matte-black visor,
// and tangent-space parallax recessed bi-LED projectors with chrome shelves.
fn frontOptics(uv: vec2f, outward: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let x = outward;
  let y = uv.y;
  let frontAA = max(footprint.x * FRONT_ASPECT.x, footprint.y);
  let p = vec2f(x, y) * FRONT_ASPECT;

  // Continuous smooth amber upper eyebrow following the upper eyelid slope (no dashes).
  let browY = 0.63 + 0.27 * x - 0.04 * x * x;
  let browSpan = smoothstep(0.055, 0.105, x) * (1.0 - smoothstep(0.895, 0.945, x));
  let browDy = abs(y - browY);
  let brow = aaEdge(browDy - 0.023, footprint.y) * browSpan;
  let browCore = aaEdge(browDy - 0.010, footprint.y) * browSpan;

  // Finely ribbed matte-black louvered upper visor tucked above the amber eyebrow.
  let visor = smoothstep(browY + 0.020, browY + 0.042, y) * smoothstep(0.04, 0.12, x);
  let visorRib = 0.5 + 0.5 * sin(x * 112.0 - y * 34.0);

  // Inner angular L/J DRL blade kicking cleanly inward toward the kidney grille,
  // stopping at outward=0.455 so a crisp dark vertical divider separates it from the outer blade.
  let dIn0 = frontSegment(p, vec2f(0.09, 0.24), vec2f(0.19, 0.17));
  let dIn1 = frontSegment(p, vec2f(0.19, 0.17), vec2f(0.40, 0.20));
  let dIn2 = frontSegment(p, vec2f(0.40, 0.20), vec2f(0.455, 0.35));
  let dIn3 = frontSegment(p, vec2f(0.455, 0.35), vec2f(0.42, 0.51));
  let dInner = min(min(dIn0, dIn1), min(dIn2, dIn3));

  // Outer angular U/L DRL cradle wrapping the outer projector and sweeping high toward the fender,
  // starting at outward=0.555 (0.10 outward / 0.215 aspect gap from inner blade — zero X-crossing).
  let dOut0 = frontSegment(p, vec2f(0.585, 0.54), vec2f(0.555, 0.38));
  let dOut1 = frontSegment(p, vec2f(0.555, 0.38), vec2f(0.60, 0.23));
  let dOut2 = frontSegment(p, vec2f(0.60, 0.23), vec2f(0.80, 0.27));
  let dOut3 = frontSegment(p, vec2f(0.80, 0.27), vec2f(0.90, 0.46));
  let dOut4 = frontSegment(p, vec2f(0.90, 0.46), vec2f(0.85, 0.68));
  let dOuter = min(min(min(dOut0, dOut1), min(dOut2, dOut3)), dOut4);

  let dDrl = min(dInner, dOuter);
  // Crisp light-guide blades: narrow body, hot core, short halo (the two L shapes stay separate).
  let drl = aaEdge(dDrl - 0.022, frontAA);
  let drlCore = aaEdge(dDrl - 0.010, frontAA);
  let drlGlow = exp(-max(dDrl - 0.022, 0.0) * 42.0) * (1.0 - visor);

  // View-dependent interior parallax planes recessed behind the outer polycarbonate coat.
  let shelfUV = vec2f(x, y) - parallax * 0.050;
  let deepUV = vec2f(x, y) - parallax * 0.068;
  let pShelf = shelfUV * FRONT_ASPECT;
  let pDeep = deepUV * FRONT_ASPECT;

  // Dual recessed dark bi-LED projector domes tucked strictly inside each DRL cradle.
  let rIn = length((pDeep - vec2f(0.29, 0.37) * FRONT_ASPECT) * vec2f(1.02, 1.24));
  let rOut = length((pDeep - vec2f(0.72, 0.44) * FRONT_ASPECT) * vec2f(0.98, 1.18));
  let projDome = max(aaEdge(rIn - 0.115, frontAA), aaEdge(rOut - 0.125, frontAA)) * (1.0 - visor) * (1.0 - drl);

  // Dark brushed-gunmetal internal reflector shelves & projector shrouds tucked strictly inside each cradle.
  let shelfIn = aaEdge(boxDist(pShelf - vec2f(0.29, 0.30) * FRONT_ASPECT, vec2f(0.15, 0.020)), frontAA);
  let shelfOut = aaEdge(boxDist(pShelf - vec2f(0.72, 0.37) * FRONT_ASPECT, vec2f(0.16, 0.022)), frontAA);
  let shroudIn = aaEdge(abs(rIn - 0.125) - 0.012, frontAA) * step(0.30, deepUV.y);
  let shroudOut = aaEdge(abs(rOut - 0.135) - 0.012, frontAA) * step(0.37, deepUV.y);
  let midTab = aaEdge(boxDist(pShelf - vec2f(0.505, 0.36) * FRONT_ASPECT, vec2f(0.016, 0.095)), frontAA);
  let shelf = max(max(max(shelfIn, shelfOut), max(shroudIn, shroudOut)), midTab) * (1.0 - visor) * (1.0 - drl);

  // Subtle BMW Adaptive LED / Laserlight cobalt-blue horizontal accent strips tucked beside the shelves.
  let blueIn = aaEdge(boxDist(pShelf - vec2f(0.29, 0.335) * FRONT_ASPECT, vec2f(0.11, 0.010)), frontAA);
  let blueOut = aaEdge(boxDist(pShelf - vec2f(0.72, 0.410) * FRONT_ASPECT, vec2f(0.12, 0.011)), frontAA);
  let blueAccent = max(blueIn, blueOut) * (1.0 - visor) * (1.0 - drl);

  // Clean dark perimeter rubber gasket framing the lens bezel.
  let edgeD = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  let gasket = aaEdge(edgeD - 0.032, max(footprint.x, footprint.y));

  return FrontOptics(visor, visorRib, brow, browCore, drl, drlCore, drlGlow, shelf, projDome, blueAccent, gasket);
}
// A round lamp (the registry's ring head, #584): four light-guide points round one rectangular projector, inside a
// bright reflector ring under a dark rim. q is lens space, one unit per lens height, centred; aspect the lens's own.
fn ringOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let aa = max(footprint.x * aspect, footprint.y);
  let q = (vec2f(outward, uv.y) - vec2f(0.5)) * vec2f(aspect, 1.0);
  let deep = q - parallax * 0.05 * vec2f(aspect, 1.0);
  let rim = 0.5 * min(aspect, 1.0);
  let r = length(q);
  let gasket = 1.0 - aaEdge(r - rim * 0.95, aa);
  let ring = aaEdge(abs(r - rim * 0.86) - 0.022, aa);
  let projDome = aaEdge(boxDist(deep - vec2f(0.0, -0.02) * rim * 2.0, vec2f(0.13, 0.09) * rim * 2.0) - 0.03 * rim * 2.0, aa);
  let slot = aaEdge(boxDist(deep - vec2f(0.0, 0.33) * rim * 2.0, vec2f(0.07, 0.022) * rim * 2.0), aa);
  var petal = 1e3;
  for (var k = 0; k < 4; k++) {
    let a = 0.785398 + 1.570796 * f32(k);
    let dir = vec2f(cos(a), sin(a));
    let local = deep - dir * rim * 0.56;
    // Each point is a short lozenge across the ring's radius, as the reference's four petals sit.
    let along = vec2f(dot(local, vec2f(-dir.y, dir.x)), dot(local, dir));
    petal = min(petal, boxDist(along, vec2f(0.085, 0.030) * rim * 2.0) - 0.022 * rim * 2.0);
  }
  let outline = aaEdge(abs(petal) - 0.012, aa);
  let fill = aaEdge(petal, aa);
  // A lit outline over a faint body: a solid bright fill blooms across the small lens and reads milky, where the
  // reference's interior stays smoked between the points.
  let drl = max(outline, fill * 0.22);
  let drlCore = aaEdge(abs(petal) - 0.005, aa);
  let drlGlow = exp(-max(petal, 0.0) * 90.0) * 0.4;
  let shelf = max(ring, slot) * (1.0 - drl) * (1.0 - projDome);
  return FrontOptics(0.0, 0.0, 0.0, 0.0, drl, drlCore, drlGlow, shelf, projDome * (1.0 - drl), 0.0, gasket);
}
// A slim lamp (the registry's strip head): one projector bowl in a reflector shroud over a light-guide strip along
// the lens's lower edge that turns up at its outer end. Lens space as ringOptics.
fn stripOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let aa = max(footprint.x * aspect, footprint.y);
  let p = vec2f(outward * aspect, uv.y);
  let d = min(lineDist(p, vec2f(0.03 * aspect, 0.27), vec2f(0.80 * aspect, 0.20)),
    lineDist(p, vec2f(0.80 * aspect, 0.20), vec2f(0.95 * aspect, 0.64)));
  let drl = aaEdge(d - 0.05, aa);
  let drlCore = aaEdge(d - 0.022, aa);
  let drlGlow = exp(-max(d - 0.05, 0.0) * 30.0);
  let deep = p - parallax * 0.06 * vec2f(aspect, 1.0);
  let c = vec2f(clamp(0.64 * aspect, 0.3, max(aspect - 0.3, 0.3)), 0.6);
  let rP = length(deep - c);
  let projDome = aaEdge(rP - 0.17, aa) * (1.0 - drl);
  let shroud = aaEdge(abs(rP - 0.21) - 0.025, aa);
  let shelf = max(shroud, aaEdge(boxDist(deep - vec2f(c.x * 0.45, 0.58), vec2f(c.x * 0.3, 0.025)), aa)) * (1.0 - drl) * (1.0 - projDome);
  let edgeD = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  let gasket = aaEdge(edgeD - 0.032, max(footprint.x, footprint.y));
  return FrontOptics(0.0, 0.0, 0.0, 0.0, drl, drlCore, drlGlow, shelf, projDome, 0.0, gasket);
}
// The car's own headlamp signature (instance parts.y, page/hero-livery.ts packLamps): blade (0, the look every
// hero drew before cars carried one), ring or strip, with or without the amber brow.
fn headOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let style = (obj.parts.y >> ${LAMP_HEAD_SHIFT}u) & 3u;
  if (style == ${LAMP_HEAD.ring}u) { return ringOptics(uv, outward, aspect, parallax, footprint); }
  if (style == ${LAMP_HEAD.strip}u) { return stripOptics(uv, outward, aspect, parallax, footprint); }
  var o = frontOptics(uv, outward, parallax, footprint);
  if ((obj.parts.y & ${LAMP_NO_BROW}u) != 0u) { o.brow = 0.0; o.browCore = 0.0; }
  return o;
}
const REAR_ASPECT = vec2f(2.2,1);
fn rearSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  return lineDist(p,a*REAR_ASPECT,b*REAR_ASPECT);
}
// Separate tailgate blades feed the raised pincer and its outer return.
fn rearGuideDist(p: vec2f) -> f32 {
  // Dip the upper tip into the tapered end of the baked lens.
  let innerShoulder = vec2f(.16,.548);
  let innerUpper = min(rearSegment(p,vec2f(.07,.463),innerShoulder),
    rearSegment(p,innerShoulder,vec2f(.53,.65)));
  let innerLower = rearSegment(p,vec2f(.125,.35),vec2f(.53,.38));
  let upperPeak = vec2f(.74,.87);
  let upperCorner = vec2f(.84,.83);
  let lowerTrough = vec2f(.74,.17);
  let lowerCorner = vec2f(.85,.20);
  let outerTop = vec2f(.90,.66);
  let outerBottom = vec2f(.90,.34);
  let upper = min(rearSegment(p,vec2f(.58,.66),upperPeak),
    min(rearSegment(p,upperPeak,upperCorner),rearSegment(p,upperCorner,outerTop)));
  let lower = min(rearSegment(p,vec2f(.58,.37),lowerTrough),
    min(rearSegment(p,lowerTrough,lowerCorner),rearSegment(p,lowerCorner,outerBottom)));
  let outer = min(min(upper,lower),rearSegment(p,outerTop,outerBottom));
  return min(min(innerUpper,innerLower),outer);
}
// Stroke distances for the plate's DIN-style numerals and capitals in
// character space. The 8 and 5 have round bowls and the 1 has a flag.
fn ovalStroke(p: vec2f, radii: vec2f) -> f32 {
  return abs(length(p/radii)-1.0)*min(radii.x,radii.y);
}
fn plateGlyph(p: vec2f, letter: i32) -> f32 {
  switch letter {
    case 0: {
      return min(ovalStroke((p-vec2f(0,.202)),vec2f(.17,.165)),
        ovalStroke((p+vec2f(0,.181)),vec2f(.195,.199)));
    }
    case 1: {
      return lineDist(vec2f(abs(p.x),p.y),vec2f(0,-.37),vec2f(.22,.37));
    }
    case 2: {
      return lineDist(abs(p),vec2f(0),vec2f(.21,.37));
    }
    case 3: {
      return min(lineDist(p,vec2f(-.17,.37),vec2f(-.17,-.37)),
        lineDist(p,vec2f(-.17,-.37),vec2f(.21,-.37)));
    }
    case 4: {
      return min(lineDist(p,vec2f(.13,.37),vec2f(-.22,-.10)),
        min(lineDist(p,vec2f(-.22,-.10),vec2f(.24,-.10)),lineDist(p,vec2f(.13,.37),vec2f(.13,-.37))));
    }
    case 5: {
      return min(lineDist(p,vec2f(-.14,.24),vec2f(.02,.37)),
        lineDist(p,vec2f(.02,.37),vec2f(.02,-.37)));
    }
    default: {
      let stem = min(lineDist(p,vec2f(.19,.37),vec2f(-.16,.37)),
        min(lineDist(p,vec2f(-.16,.37),vec2f(-.19,.04)),lineDist(p,vec2f(-.19,.04),vec2f(.08,.04))));
      let bowlP = p-vec2f(.015,-.165);
      let bowl = max(ovalStroke(bowlP,vec2f(.183,.211)),-bowlP.x+bowlP.y*.7);
      return min(stem,min(bowl,lineDist(p,vec2f(.04,-.37),vec2f(-.18,-.32))));
    }
  }
}
fn liveryBox(packed: u32, p: vec2f) -> bool {
  let lo = vec2f(f32(packed & 255u), f32((packed >> 16u) & 255u));
  let hi = vec2f(f32((packed >> 8u) & 255u), f32(packed >> 24u));
  return hi.x > lo.x && all(p >= lo) && all(p <= hi);
}
/**
 * Whether a painted fragment takes the livery's second colour (#584): its part is listed (the full skin), it lies in
 * the door box facing sideways (the coarse skin, which has one part), or it lies in the roof box facing up.
 */
fn liverySecondary(in: SurfaceVertex, mode: u32) -> bool {
  let part = in.tags.w;
  let coarse = (mode & ${COARSE_SKIN}u) != 0u;
  if (!coarse && part < 16u && ((obj.parts.y >> part) & 1u) != 0u) { return true; }
  if (coarse && abs(in.restNormal.z) > .45 && liveryBox(obj.parts.w, in.rest.xy)) { return true; }
  return in.restNormal.y > .55 && liveryBox(obj.parts.z, in.rest.xy);
}
fn plateColour(uv: vec2f, footprint: vec2f, paper: vec3f) -> vec3f {
  let x = (uv.x - .095) * 7.0 / .81;
  let aa = max(footprint.x * 7.0 / .81, footprint.y * 1.85);
  let ink = aaEdge(plateGlyph(vec2f(fract(x) - .5, (uv.y - .46) * 1.85), i32(floor(x))) - .040, aa)
    * step(0.0, x) * step(x, 7.0);
  let border = aaEdge(abs(boxDist(uv - .5, vec2f(.48, .45))) - .012, max(footprint.x, footprint.y));
  return mix(paper, vec3f(.015, .024, .057), max(ink, border * .46));
}
struct Roundel { colour: vec3f, metal: f32, rough: f32, ring: f32, disc: f32 }
fn roundel(uv: vec2f, aa: f32) -> Roundel {
  let p = (uv - .5) * 2.5;
  let r = length(p);
  let outerRing = aaEdge(abs(r - .900) - .056, aa);
  let innerRing = aaEdge(abs(r - .755) - .026, aa);
  let ring = max(outerRing, innerRing);
  let bevelGroove = max(
    aaEdge(abs(r - .845) - .016, aa),
    max(aaEdge(abs(r - .718) - .014, aa), aaEdge(abs(r - .305) - .014, aa)),
  );
  // Both front hood and rear hatch badge charts have +u pointing screen-left; placing the cutout at +p.x
  // puts the thick cobalt crescent on screen-right and opens to screen-left (matching Ref-1).
  let crescent = aaEdge(r - .70, aa) * (1.0 - aaEdge(length(p + vec2f(-.20, .015)) - .65, aa));
  let hub = aaEdge(r - .29, aa);
  // Radial CNC machining sheen across the anodized enamel and concentric brushed chrome rings.
  let polar = p / max(r, .01);
  let spun = .76 + .24 * (polar.x * polar.x);
  let lathe = .90 + .10 * abs(polar.y * .75 + polar.x * .66);
  let darkAnod = vec3f(.024, .030, .038) * (1.0 - .45 * bevelGroove);
  let cobalt = vec3f(.038, .21, .78) * spun;
  let ruby = vec3f(.74, .028, .048) * spun;
  let chrome = vec3f(.97, .98, 1.0) * lathe;
  var colour = mix(darkAnod, cobalt, crescent);
  colour = mix(colour, ruby, hub);
  colour = mix(colour, chrome, ring);
  return Roundel(colour, mix(.14, .97, ring), mix(.26, .10, ring), ring, aaEdge(r - .955, aa));
}
fn crackMask(p: vec2f, scale: f32, seed: f32, aa: f32) -> f32 {
  let q = p * 0.72;
  let r = length(q);
  let a = atan2(q.y, q.x + 1e-6);
  let bullseye = aaEdge(r - 0.046, aa) * 0.96;
  let innerCore = aaEdge(r - 0.105, aa) * 0.44;
  let phase = a * 9.0 + 0.28 * sin(r * 38.0 + seed) + 0.14 * cos(r * 74.0 - seed * 1.7);
  let spoke = aaEdge(abs(sin(phase)) * max(r, 0.018) - 0.0056, aa);
  let phase2 = a * 15.0 + 0.35 * cos(r * 52.0 + seed * 2.1);
  let subSpoke = aaEdge(abs(sin(phase2)) * max(r, 0.022) - 0.0036, aa) * (1.0 - smoothstep(0.14, 0.40, r)) * 0.85;
  let stagger = deformHash(vec3f(floor((a + PI) * 2.86), seed, 1.0));
  let arc = aaEdge(abs(sin(r * 68.0 + stagger * 2.8 + 0.22 * sin(5.0 * a))) * 0.015 - 0.0032, aa);
  let web = max(max(spoke, subSpoke), arc * step(0.16, stagger) * 0.90) * (1.0 - smoothstep(0.16, 0.68, r));
  return clamp(max(max(bullseye, innerCore), web) * scale, 0.0, 1.0);
}

// #584 stage 2: a smashed headlamp lens in its own (outward, up) coordinates: (crack line 0..1, the shard's hash,
// 1 where the shard fell out, a second hash). Voronoi shards, smaller towards the blow at the outer lower corner,
// plus five radial cracks from it. LAMP_CELLS is the shard count across and up, before the blow's crowding.
const LAMP_CELLS = vec2f(11.0, 4.4);
fn lampShards(q: vec2f, aa: f32) -> vec4f {
  let blow = vec2f(0.94, 0.28);
  let rel = (q - blow) * vec2f(2.6, 1.0);
  let near = 1.0 - smoothstep(0.0, 0.9, length(rel));
  let p = vec2f(q.x * LAMP_CELLS.x, q.y * LAMP_CELLS.y) * (1.0 + 0.6 * near);
  let cell = floor(p);
  let f = p - cell;
  var d1 = 9.0;
  var nearest = vec2f(0.0);
  var nearCell = vec2f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let o = vec2f(f32(x), f32(y));
      let c = cell + o;
      let h = vec2f(deformHash(vec3f(c, 3.1)), deformHash(vec3f(c, 7.7)));
      let r = o + 0.15 + 0.7 * h - f;
      let d = dot(r, r);
      if (d < d1) { d1 = d; nearest = r; nearCell = c; }
    }
  }
  // Distance to the nearest border (the bisector with each neighbour), so the crack lines stay one width.
  var edge = 9.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let o = vec2f(f32(x), f32(y));
      let c = cell + o;
      if (all(c == nearCell)) { continue; }
      let h = vec2f(deformHash(vec3f(c, 3.1)), deformHash(vec3f(c, 7.7)));
      let r = o + 0.15 + 0.7 * h - f;
      let diff = r - nearest;
      if (dot(diff, diff) > 1e-6) { edge = min(edge, dot(0.5 * (nearest + r), normalize(diff))); }
    }
  }
  let scale = LAMP_CELLS.x * (1.0 + 0.6 * near);
  // Hairlines in polycarbonate, a little wider where the blow landed.
  let width = 0.0018 + 0.0015 * near;
  // Crazing is dense at the blow and fades across the lens, so its far side reads as one clear pane with a few lines.
  let veins = aaEdge(edge / scale - width, aa) * (0.55 + 0.45 * near);
  let angle = atan2(rel.y, rel.x);
  let spokes = aaEdge(abs(sin(angle * 2.5 + 0.7)) * length(rel) * 0.4 - 0.004, aa) * (1.0 - smoothstep(0.25, 0.95, length(rel)));
  let id = deformHash(vec3f(nearCell, 11.3));
  let id2 = deformHash(vec3f(nearCell, 17.9));
  // A shard falls out more often near the blow, never at the frame's lip.
  let lip = min(min(q.x, 1.0 - q.x), min(q.y, 1.0 - q.y));
  let gone = step(id2, 0.10 + 0.32 * near) * smoothstep(0.06, 0.12, lip);
  return vec4f(clamp(max(veins, spokes), 0.0, 1.0), id, gone, id2);
}
struct Material {
  albedo: vec3f, emission: vec3f, dispersion: vec3f, rough: f32, metal: f32,
  coat: f32, ao: f32, reactive: f32, optics: f32, normal: vec3f, tangent: vec3f, dielectric: f32, coatRough: f32, atlasSample: vec4f,
  flopColor: vec3f, flopPower: f32,
  coatTint: vec3f, iridescence: f32, iridescenceThicknessNm: f32, iridescenceIor: f32, anisotropy: f32, gratingPeriodNm: f32,
  charAmt: f32,
}
fn heroAtlas(uv: vec2f, x: vec2f, y: vec2f) -> vec4f {
  // Keep footprints within the two-texel base chart gutters, at this atlas's own side (128 or 256).
  let scale = min(1.0, (2.0/f32(textureDimensions(atlas).x)) / max(max(length(x),length(y)),1e-7));
  return textureSampleGrad(atlas,atlasSampler,uv,x*scale,y*scale);
}
fn material(in: SurfaceVertex, front: bool) -> Material {
  let layer = in.tags.x;
  let sub = in.tags.z;
  let uv = (in.uv - in.rect.xy) / max(in.rect.zw, vec2f(0.00001));
  let n = normalize(in.normal) * select(-1.0,1.0,front);
  let dpX = dpdx(in.world);
  let dpY = dpdy(in.world);
  let du = dpdx(uv);
  let dv = dpdy(uv);
  // Cotangent chart basis; a UV fold retains its chart handedness.
  let determinant = du.x*dv.y - dv.x*du.y;
  let t0 = (dpX*dv.y - dpY*du.y) * sign(determinant);
  let b0 = (dpY*du.x - dpX*dv.x) * sign(determinant);
  let t = t0 - n*dot(n,t0);
  let b = b0 - n*dot(n,b0);
  let atlasDx = dpdx(in.uv);
  let atlasDy = dpdy(in.uv);
  var texel = vec4f(0);
  if (DEBUG == 3u && !CAP && layer != CUT_CORE) { texel = heroAtlas(in.uv,atlasDx,atlasDy); }
  let localX = dpdx(in.rest);
  let localY = dpdy(in.rest);
  let aa = length(du)+length(dv);
  let mode = obj.sizeMode.w;
  // Exterior paint and plain trim read the per-pixel surface mask (#584): A says the pixel lies in a mask chart,
  // R how much of it is black trim, G a shut line, B piano-black trim. A masked face shades as paint and blends
  // to trim by R, so the border follows the 4K source instead of the coarse triangles. No mask keeps the layer.
  let maskFace = (layer == BODY_PAINT || layer == TRIM_MATTE) && sub == 0u && (in.tags.y & 4u) == 0u
    && in.tags.w != ${HERO_PART_ID.ENGINE_BAY}u && !CAP;
  var surfaceTexel = vec4f(0);
  if (maskFace) {
    // Drop 2x2 quad-seam UV discontinuities straight to mip 0 so a chart seam never pulls mip 2+ shut lines or
    // trim across 16 texels into clean paint, and cap smooth footprints at 1.5 texels (inside the 2 px phone gutter).
    let texelSize = 1.0 / f32(textureDimensions(surfaceMask).x);
    let gradMax = max(length(atlasDx), length(atlasDy));
    let footprint = select(min(1.0, (1.5 * texelSize) / max(gradMax, 1e-7)), 0.0, gradMax > 6.0 * texelSize);
    surfaceTexel = textureSampleGrad(surfaceMask, atlasSampler, in.uv, atlasDx * footprint, atlasDy * footprint);
  }
  let masked = surfaceTexel.a > .001;
  // Mip and bilinear footprints at a chart edge average in the empty gutter (all zero): undo that weight.
  let maskCoverage = surfaceTexel.a;
  let maskInv = 1.0 / max(maskCoverage, 1e-3);
  // Paint is near white and trim near black, so a tenth of either reads as grey: resolve R to a narrow edge.
  let trimAmt = select(0.0, mix(select(0.0,1.0,layer == TRIM_MATTE), smoothstep(.3, .7, surfaceTexel.r*maskInv), maskCoverage), masked);
  let shadeLayer = select(layer,BODY_PAINT,masked);
  let semantic = min(shadeLayer,BADGE_PLATE);
  let roundelPaint = layer == BADGE_PLATE && sub == SUB_BADGE_PLATE_ROUNDEL;
  let painted = shadeLayer == BODY_PAINT || roundelPaint;
  let materialLayer = select(semantic,BODY_PAINT,roundelPaint);
  let materialId = select(OEM_LAYER_MATERIAL_ID[materialLayer], (mode >> ${PAINT_MATERIAL_SHIFT}u) & 255u,
    painted && (mode & ${HAS_PAINT_MATERIAL}u) != 0u);
  let preset = unpackOem(OEM_MATERIALS[materialId]);
  var coatRough = preset.coatRoughness;
  if (layer == LAMP) { coatRough = OEM_MATERIALS[OEM_LAYER_MATERIAL_ID[GLASS]].roughness; }
  if (painted && knobs.paint0.w >= 0) { coatRough = clamp(knobs.paint0.w,.03,1); }
  let nx = dpdx(n);
  let ny = dpdy(n);
  let variance = max(dot(nx,nx),dot(ny,ny))*.25;
  let filteredCoat = sqrt(sqrt(coatRough*coatRough*coatRough*coatRough + variance));
  var m = Material(preset.baseColor,vec3f(0),vec3f(0),preset.roughness,preset.metallic,preset.coatWeight,
    1,LAYER_REACTIVE[semantic],0,n,t,.04,filteredCoat,texel,preset.flopColor,preset.flopPower,
    preset.coatTint,preset.iridescence,preset.iridescenceThicknessNm,preset.iridescenceIor,preset.anisotropy,preset.gratingPeriodNm,0.0);
  if (painted) {
    if ((mode & ${HAS_PAINT_TINT}u) != 0u) {
      let ratio = obj.paintTint.rgb / max(preset.baseColor, vec3f(0.0001));
      m.albedo = obj.paintTint.rgb;
      m.flopColor = clamp(preset.flopColor * ratio, vec3f(0.0), vec3f(1.0));
      // Custom-tinted metallic pearl keeps subtle pearlescence without overpowering the chosen OEM hue with rainbow shift.
      if (preset.iridescence > 0.0) {
        m.iridescence *= 0.18;
        m.flopColor = obj.paintTint.rgb * vec3f(0.30, 0.35, 0.52);
        m.flopPower = 2.4;
      }
    }
    // The legacy dents' scuff roughens the paint broadly. The crash field's strain does not: buckled lacquer stays
    // glossy so the folds catch highlights, and only its scrape streaks below lose the coat.
    if ((obj.parts.y & ${LIVERY_ON}u) != 0u && liverySecondary(in, mode)) {
      m.albedo = vec3f(${LIVERY_SECONDARY.slice(0, 3).join(',')});
      m.flopColor = m.albedo;
      m.iridescence = 0.0;
    }
    m.rough = preset.roughness*knobs.paint0.x + knobs.paint0.y + select(in.supportScuff.w*.4, 0.0, crashShaded());
    m.metal = clamp(m.metal * knobs.paint1.x,0,1);
    m.coat = clamp(m.coat * obj.paintTint.w * knobs.paint0.z,0,1);
  }
  switch shadeLayer {
    case BODY_PAINT: {
      if (sub == SUB_BODY_PAINT_SHUTLINE) {
        let seam = abs(uv.x-0.5);
        let width = abs(du.x) + abs(dv.x);
        let shut = aaEdge(seam-.018,width);
        let bevel = sign(uv.x-0.5)*(aaEdge(seam-.035,width)-shut);
        // A panel gap reads as a thin dark line; a strong bevel tilt lit it up as a pale stripe instead.
        let darkening = 1.0 - clamp(.62 * knobs.paint1.z,0,.9) * shut;
        m.albedo *= darkening;
        m.flopColor *= darkening;
        m.ao -= .22 * shut;
        m.coat *= 1.0 - .7 * shut;
        m.normal = normalize(n + .05*bevel*t*inverseSqrt(max(dot(t,t),1e-14)));
      }
      if (front && in.supportScuff.w > 0.12 && crashDetail()) {
        // The crash field's geometry carries its own folds and its strain sits on them, so its wrinkle is a fine
        // texture only where the sheet bent hard, with no grey crease shadow; the legacy dents keep the old look.
        let field = crashShaded();
        // Masked trim takes the trim material below, so it takes neither the paint's wrinkle nor its scrapes.
        let paintShare = 1.0 - trimAmt;
        let foldAmt = select(smoothstep(0.10, 0.52, in.supportScuff.w), 0.35 * smoothstep(0.30, 0.80, in.supportScuff.w), field) * paintShare;
        // Sharp creased sheet-metal buckling folds catching crisp specular highlights along crumple ridges.
        let crinkleA = deformNoise(in.rest * vec3f(0.16, 0.24, 0.18)) - 0.5;
        let crinkleB = deformNoise(in.rest * vec3f(0.32, 0.44, 0.34) + vec3f(4.7, 2.1, 8.3)) - 0.5;
        let ridge = abs(crinkleA * 2.0) - 0.5;
        let tLen = inverseSqrt(max(dot(t, t), 1e-12));
        let bLen = inverseSqrt(max(dot(b, b), 1e-12));
        m.normal = normalize(m.normal + (t * tLen * (crinkleA * 0.62 + ridge * 0.24 + crinkleB * 0.22) + b * bLen * (crinkleB * 0.42 - crinkleA * 0.34)) * foldAmt);
        // Directional horizontal scrape streaks + tight folded impact crease (zero polka-dot spots). On the field
        // they are tighter and only they lose the clearcoat; the folded lacquer round them stays glossy.
        // On the crash field, bend strain peaks on fold crests (0.36..0.58) and contact patches (0.65..0.85) while
        // flat faces stay under 0.12: draw thin horizontal ridge scratches (not wide blobs) in neutral primer/satin steel.
        let scrapeCore = select(smoothstep(0.54, 0.88, in.supportScuff.w), smoothstep(0.38, 0.82, in.supportScuff.w), field) * paintShare;
        if (scrapeCore > 0.001) {
          let streakCoord = in.rest * vec3f(0.085, 1.40, 0.72);
          let streakA = deformNoise(streakCoord + vec3f(1.3, 0.7, 2.9));
          let streakB = deformNoise(streakCoord * vec3f(1.6, 2.8, 1.9) + vec3f(7.1, 3.4, 5.2));
          let streakField = streakA * 0.62 + streakB * 0.38;
          // Thin horizontal ridge scratches wrapping from front bumper around the corner onto the fender.
          let scratchA = 1.0 - abs(deformNoise(in.rest * vec3f(0.11, 3.60, 0.14) + vec3f(1.3, 0.7, 2.9)) * 2.0 - 1.0);
          let scratchB = 1.0 - abs(deformNoise(in.rest * vec3f(0.17, 6.20, 0.22) + vec3f(7.1, 3.4, 5.2)) * 2.0 - 1.0);
          let patchGate = smoothstep(0.34, 0.66, deformNoise(in.rest * vec3f(0.22, 0.55, 0.24) + vec3f(3.1, 1.7, 5.4)));
          let scratchLine = max(scratchA * 0.72 + scratchB * 0.28, scratchB) * patchGate;
          let fieldPrimer = smoothstep(mix(0.86, 0.74, scrapeCore), mix(0.93, 0.83, scrapeCore), scratchLine) * scrapeCore * 0.78;
          let primerStreak = select(smoothstep(0.66, 0.74, streakField) * scrapeCore * 0.56, fieldPrimer, field);
          let steelStreak = select(smoothstep(0.75, 0.82, streakField) * smoothstep(0.62, 0.90, in.supportScuff.w) * 0.84, smoothstep(mix(0.91, 0.83, scrapeCore), mix(0.97, 0.90, scrapeCore), scratchLine) * smoothstep(0.56, 0.86, in.supportScuff.w) * 0.65, field) * paintShare;
          let creaseShadow = select(smoothstep(0.62, 0.88, abs(crinkleA * 2.0)) * scrapeCore * 0.36, 0.0, field);
          let primerCol = select(vec3f(0.16, 0.17, 0.19), vec3f(0.14, 0.14, 0.15), field);
          let bareSteel = select(mix(vec3f(0.50, 0.53, 0.58), vec3f(0.68, 0.71, 0.76), streakB), mix(vec3f(0.42, 0.43, 0.45), vec3f(0.56, 0.57, 0.59), scratchB), field);
          m.albedo = mix(m.albedo, primerCol, primerStreak);
          m.albedo = mix(m.albedo, bareSteel, steelStreak);
          m.albedo *= (1.0 - creaseShadow);
          m.flopColor = mix(m.flopColor, primerCol, primerStreak);
          m.flopColor = mix(m.flopColor, bareSteel, steelStreak);
          m.rough = mix(m.rough, select(0.64, 0.70, field), primerStreak);
          m.rough = mix(m.rough, select(0.28, 0.44, field), steelStreak);
          m.metal = mix(m.metal, select(0.14, 0.06, field), primerStreak);
          m.metal = mix(m.metal, select(0.84, 0.45, field), steelStreak);
          m.coat *= (1.0 - max(primerStreak * 0.85, steelStreak));
          m.iridescence *= (1.0 - max(primerStreak, steelStreak));
          m.coatTint = mix(m.coatTint, vec3f(1.0), max(primerStreak, steelStreak));
          m.ao *= (1.0 - creaseShadow * 0.45);
        }
      }
      if (!front) {
        m.albedo = vec3f(.16,.17,.18); m.flopColor = m.albedo; m.metal = .78; m.rough = .46;
        m.coat = 0; m.flopPower = 0; m.coatTint = vec3f(1.0); m.iridescence = 0; m.anisotropy = 0;
      }
    }
    case GLASS: {
      if ((mode & ${OPAQUE_GLASS}u) != 0u) {
        // A coarse far skin has no cabin behind its panes: dark smoked privacy glass that only reflects.
        m.optics = 0.0; m.albedo = vec3f(0.014, 0.017, 0.022); m.flopColor = m.albedo; m.flopPower = 0.0;
        m.rough = 0.04; m.metal = 0.0; m.coat = 1.0; m.coatRough = 0.03; m.dielectric = 0.06;
      } else {
        m.optics = 1;
        let size = obj.restSize.xyz;
        let longitudinal = select(in.rest.x/size.x,in.rest.z/size.z,obj.state.w > .5);
        let towardRear = select(longitudinal,1.0-longitudinal,(mode & 8u) == 0u);
        // OEM glazing: a light green-grey solar tint on the windscreen and front doors, and privacy glass that steps in
        // at the B-pillar (about 54% back from the nose) over the rear doors, quarter lights and hatch.
        let smoked = mix(vec3f(.60,.66,.64),vec3f(.17,.18,.20),smoothstep(.51,.56,towardRear));
        m.dispersion = select(vec3f(.96,.97,.98),smoked,front);
        // Raked windshield reads as laminated glass with a stronger sky sheen than the side panes.
        let axialN = select(in.restNormal.x,in.restNormal.z,obj.state.w > .5);
        let forwardN = select(axialN,-axialN,(mode & 8u) != 0u);
        m.dielectric = mix(.048,.072,smoothstep(.28,.5,forwardN));
        m.dispersion = mix(vec3f(1),m.dispersion,knobs.glass0.x);
        // OEM ceramic frit: an opaque gloss-black band round each car's own measured windscreen perimeter
        // (~10 cm along the glass at the cowl, 8 cm at the header, 6 cm down each A-pillar) fading smoothly
        // inward over a dot-matrix band, with no hard normal threshold that can clip raked roofs (#1137).
        if (obj.windscreen1.z > 0.0) {
          let wide = obj.state.w > .5;
          let alongAxis = select(in.rest.x, in.rest.z, wide);
          let along = select(alongAxis, select(size.x, size.z, wide) - alongAxis, (mode & 8u) != 0u);
          let sideN = abs(select(in.restNormal.z, in.restNormal.x, wide));
          let wsMask = smoothstep(.04, .14, forwardN) * smoothstep(.55, .35, sideN)
            * smoothstep(obj.windscreen1.x - 2.0, obj.windscreen1.x + 1.0, along);
          if (wsMask > 0.0) {
            let lateral = abs(select(in.rest.z - size.z*.5, in.rest.x - size.x*.5, wide));
            let yFoot = obj.windscreen0.x;
            let yHeader = obj.windscreen0.y;
            let tY = clamp((in.rest.y - yFoot) / max(yHeader - yFoot, 1.0), 0.0, 1.0);
            let halfW = mix(obj.windscreen0.z, obj.windscreen0.w, tY);
            let rake = obj.windscreen1.z;
            let edge = min(min((in.rest.y - yFoot) * rake / 4.0, (yHeader - in.rest.y) * rake / 3.2), (halfW - lateral) / 2.4);
            let frit = (1.0 - smoothstep(1.0, 1.6, edge)) * wsMask;
            m.dispersion = mix(m.dispersion, vec3f(.012), frit);
            m.albedo = mix(m.albedo, vec3f(.012), frit);
          }
        }
      }
      if (obj.state.y > 0.0) {
        let delta = in.rest-obj.crackCenter.xyz;
        let g00 = dot(localX,localX);
        let g11 = dot(localY,localY);
        let g01 = dot(localX,localY);
        let uvImpact = mat2x2f(du,dv) * (mat2x2f(vec2f(g11,-g01),vec2f(-g01,g00))
            * vec2f(dot(delta,localX),dot(delta,localY)) / max(g00*g11-g01*g01,1e-12));
        let crackP = select(delta.xy*0.065, uvImpact, g00*g11-g01*g01 > 1e-12 && abs(determinant) > 1e-9);
        let crack = crackMask(crackP,obj.state.y,obj.crackCenter.w,aa);
        m.albedo = mix(m.albedo,vec3f(.84,.88,.92),crack*.90);
        m.dispersion *= (1.0-0.84*crack);
        m.rough = clamp(m.rough + crack*.52, .04, .92);
        m.emission = vec3f(.44,.47,.51)*crack;
        m.reactive = .90;
      }
    }
    case TRIM_MATTE: {
      let size = obj.restSize.xyz;
      let halfW = size.z * 0.5;
      let nx = in.rest.x / max(size.x, 1.0);
      let ny = in.rest.y / max(size.y, 1.0);
      let ndz = abs(in.rest.z - halfW) / max(size.z, 1.0);
      if (sub == SUB_TRIM_MATTE_FRIT) {
        let edge = min(min(uv.x,1-uv.x),min(uv.y,1-uv.y));
        let dots = aaEdge(length(fract(uv*vec2f(19,23))-.5)-.20,aa*23.0);
        let frit = max(aaEdge(edge-0.32,aa),aaEdge(edge-0.45,aa)*dots);
        m.albedo = mix(m.albedo,vec3f(.009,.011,.013),frit);
        m.rough = mix(preset.roughness,.29,frit);
      } else if (sub == SUB_TRIM_MATTE_GRILLE_INTAKE && ((obj.parts.y >> ${LIVERY_GRILLE_SHIFT}u) & 15u) == ${LIVERY_GRILLE.honeycomb}u) {
        // #584 a wide honeycomb grille (style 1): a fine hex mesh on the forward faces, satin black around it.
        let facing = smoothstep(.35, .62, abs(in.restNormal.x));
        let hp = vec2f(in.rest.z * 0.62, in.rest.y * 0.95);
        let rowShift = floor(hp.y) * 0.5;
        let cell = abs(fract(vec2f(hp.x + rowShift, hp.y)) - vec2f(0.5));
        let hexD = max(cell.x * 1.15 + cell.y * 0.55, cell.y);
        // Filtered by the pixel's footprint in hex cells: where the bar turns away (or is far) a cell spans a few
        // pixels or less, and the unfiltered ribs alias into a row of bright glyphs. There it fades to satin.
        let hexFoot = length(vec2f(localX.z * 0.62, localX.y * 0.95)) + length(vec2f(localY.z * 0.62, localY.y * 0.95));
        let resolved = 1.0 - smoothstep(0.18, 0.42, hexFoot);
        let sharp = smoothstep(0.30 - hexFoot * 0.5, 0.40 + hexFoot * 0.5, hexD);
        let rib = mix(1.0, mix(0.55, sharp, resolved), facing);
        m.albedo = mix(vec3f(0.004, 0.005, 0.006), vec3f(0.020, 0.022, 0.026), rib);
        m.flopColor = m.albedo;
        m.rough = mix(0.86, 0.44, rib);
        m.metal = 0.03;
        m.coat = 0.2 * rib * facing * resolved;
        m.ao *= mix(0.40, 0.92, rib);
      } else if (sub == SUB_TRIM_MATTE_GRILLE_INTAKE) {
        // Crisp procedural dark recessed horizontal louver / honeycomb shading for front intakes & grille shutters.
        // Normalized ratios of baseline size so upper grille, lower intake, splitter bar, and side curtains scale to any car.
        let isUpperGrille = ny >= 0.354286 && ndz < 0.183333;
        let isCenterLower = ndz < 0.194444 && ny < 0.328571;
        let tLen = inverseSqrt(max(dot(t, t), 1e-12));
        let bLen = inverseSqrt(max(dot(b, b), 1e-12));
        if (isUpperGrille) {
          // Deep recessed dark horizontal radiator / active shutter slats behind 3D kidney bars.
          let slatPhase = fract(in.rest.y * 0.85);
          let slatFace = smoothstep(0.14, 0.30, slatPhase) * (1.0 - smoothstep(0.68, 0.84, slatPhase));
          // Matte black plastic, as on the real grille: no coat, so the studio tubes do not streak across the slats.
          m.albedo = mix(vec3f(0.005, 0.006, 0.008), vec3f(0.015, 0.017, 0.021), slatFace);
          m.rough = mix(0.88, 0.72, slatFace);
          m.metal = 0.02;
          m.coat = 0.0;
          m.ao *= mix(0.45, 0.85, slatFace);
        } else if (isCenterLower) {
          // Recessed lower center honeycomb mesh + crisp horizontal structural splitter bar.
          let hp = vec2f(in.rest.z * 0.72, in.rest.y * 1.15);
          let rowShift = floor(hp.y) * 0.5;
          let cell = abs(fract(vec2f(hp.x + rowShift, hp.y)) - vec2f(0.5));
          let hexD = max(cell.x * 1.15 + cell.y * 0.55, cell.y);
          let rib = smoothstep(0.32, 0.42, hexD);
          let hBar = 1.0 - smoothstep(0.35, 0.58, abs(ny - 0.26) * size.y);
          let solid = max(rib, hBar);
          m.albedo = mix(vec3f(0.005, 0.006, 0.008), vec3f(0.018, 0.020, 0.024), solid);
          m.rough = mix(0.82, 0.24, solid);
          m.metal = 0.04;
          m.coat = 0.35 * solid;
          m.ao *= mix(0.42, 0.90, solid);
          m.normal = normalize(n + b * bLen * (0.14 * hBar));
        } else {
          // Corner air-curtain intakes: gloss-black outer frame + crisp dark recessed horizontal louver fins.
          let louverP = fract(in.rest.y * 0.52);
          let finLip = smoothstep(0.16, 0.28, louverP) * (1.0 - smoothstep(0.54, 0.68, louverP));
          let finTilt = (louverP - 0.38) * finLip;
          m.albedo = mix(vec3f(0.007, 0.008, 0.011), vec3f(0.022, 0.024, 0.029), finLip);
          m.rough = mix(0.68, 0.20, finLip);
          m.metal = 0.04;
          m.coat = 0.45 * finLip;
          m.ao *= mix(0.55, 0.92, finLip);
          m.normal = normalize(n + (b * bLen * (0.18 * finTilt) + t * tLen * 0.04));
        }
      } else if ((in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || (in.tags.y & 4u) != 0u) && (obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) == 0u) {
        // Dark matte rubberized undercoating for inner wheel-arch aprons & engine bay cavities (zero blue sky gloss).
        m.albedo = vec3f(0.020, 0.022, 0.025);
        m.rough = 0.90;
        m.metal = 0.04;
        m.coat = 0.0;
        m.dielectric = 0.02;
        if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u && nx > 0.912234 && abs(n.x) > 0.62) {
          // Recessed dark anodized horizontal aluminum radiator cooling fins.
          let fin = smoothstep(0.22, 0.72, abs(fract(in.rest.y * 2.2) - 0.5) * 2.0);
          let rib = 1.0 - smoothstep(0.08, 0.16, abs(fract(in.rest.z * 0.18) - 0.5));
          let coreVal = max(fin * 0.85, rib);
          m.albedo = mix(vec3f(0.009, 0.010, 0.012), vec3f(0.030, 0.032, 0.036), coreVal);
          m.rough = mix(0.94, 0.64, coreVal);
          m.metal = mix(0.04, 0.22, coreVal);
        }
        if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u) {
          if (sub == SUB_TRIM_MATTE_BAY_COVER) {
            // Satin graphite engine cover and airbox with a faint cast grain.
            let grain = deformNoise(in.rest * 1.7);
            m.albedo = mix(vec3f(0.050, 0.052, 0.056), vec3f(0.072, 0.074, 0.079), grain);
            m.rough = 0.46;
            m.coat = 0.0;
            m.dielectric = 0.04;
          } else if (sub == SUB_TRIM_MATTE_BAY_CAP) {
            // Service caps: oil filler, dipstick, coolant and brake fluid in OEM yellow.
            m.albedo = vec3f(0.78, 0.55, 0.04);
            m.rough = 0.38;
            m.metal = 0.0;
            m.dielectric = 0.045;
          } else if (sub == SUB_TRIM_MATTE_BAY_FRAME) {
            // Firewall, cowl lip and frame rails in body-shell grey primer.
            m.albedo = vec3f(0.11, 0.112, 0.118);
            m.rough = 0.62;
            m.dielectric = 0.04;
          } else if (sub == SUB_TRIM_MATTE_BAY_TANK) {
            // Translucent off-white fluid reservoirs.
            m.albedo = vec3f(0.50, 0.49, 0.45);
            m.rough = 0.34;
            m.dielectric = 0.045;
          }
        }
      }
    }
    case CHROME_METAL: {
      // Smoked dark chrome (a patrol car's exhaust tips): a dim, still-mirror metal.
      if (sub == SUB_CHROME_METAL_DARK_CHROME) {
        m.albedo *= vec3f(0.28, 0.285, 0.30);
        m.flopColor = m.albedo;
        m.rough = max(m.rough, 0.18);
      }
    }
    case LAMP: {
      m.optics = 2;
      m.dielectric = .05054;
      m.coat = 1;
      let rear = sub >= SUB_LAMP_RL;
      let outward = select(uv.x,1.0-uv.x,sub == SUB_LAMP_FL || sub == SUB_LAMP_RR);
      let footprint = abs(du)+abs(dv);
      let lampAA = max(.56*footprint.y,footprint.x);
      // The lens's own width over height, from the chart's tangents (world length per unit of u and of v).
      let lensAspect = clamp(length(t) / max(length(b), 1e-6), 0.25, 8.0);
      if (sub == 0u) {
        let size = obj.restSize.xyz;
        let frontZ = obj.state.w > 0.5;
        let longitudinal = select(in.rest.x/size.x,in.rest.z/size.z,frontZ);
        let frontHalf = (longitudinal >= .5) != ((obj.sizeMode.w & 8u) != 0u);
        m.albedo = select(vec3f(.32,.009,.016),vec3f(.64,.20,.015),frontHalf);
        m.rough = .14;
        if (frontHalf && (obj.parts.y & ${LAMP_AUX_WHITE}u) != 0u) {
          // The car's other front lenses are running lights (registry lamps.aux white): a clear lens over a frosted
          // guide that lights white with the headlamps' running gain. Amber stays for a car whose are indicators.
          m.albedo = vec3f(.58,.60,.64);
          m.flopColor = m.albedo;
          m.rough = .22;
          let gain = max(max(obj.lampMask[0], obj.lampMask[1]), 0.0) * knobs.lamps0.x * select(1.0, 0.0, (obj.sizeMode.w & ${4 | WRECKED}u) != 0u);
          m.emission = vec3f(8.2, 8.7, 9.5) * 0.6 * gain * knobs.lamps0.y;
        }
      } else if (sub > SUB_LAMP_RR) {
        // #584 patrol strobes (sf/hero-equipment.mjs): red, blue and amber lenses glowing low and flashing in
        // double pulses, red and blue and each side out of phase.
        let lens = select(select(vec3f(${PATROL_AMBER}),vec3f(${PATROL_BLUE}),sub == SUB_LAMP_STROBE_BLUE),vec3f(${PATROL_RED}),sub == SUB_LAMP_STROBE_RED);
        m.albedo = lens*.22 + vec3f(.006);
        m.flopColor = m.albedo;
        m.rough = .12;
        let phase = u32(in.rest.z < obj.restSize.z * .5) + 2u*u32(sub == SUB_LAMP_STROBE_BLUE);
        let flash = f32((u32(view.localLampFrame.w) >> phase) & 1u);
        // An ejected panel (mode bit 4), a wreck (WRECKED), or switched-off strobes (STROBES_OFF) stay dark.
        let live = select(1.0, 0.0, (obj.sizeMode.w & ${4 | WRECKED | STROBES_OFF}u) != 0u);
        m.emission = lens*(.55 + 5.5*flash)*knobs.lamps0.x*live;
      } else if (sub <= SUB_LAMP_RR) {
        let rawLamp = select(obj.lampMask[sub-SUB_LAMP_FL],0.0,(obj.sizeMode.w&4u)!=0u);
        let shattered = rawLamp < -0.5;
        let gain = max(rawLamp, 0.0) * knobs.lamps0.x;
        if (shattered && !rear) {
          // #584 stage 2: a smashed headlamp. The lens stays in its frame as cracked smoked polycarbonate: shards that
          // each catch the sky at their own tilt, stress-whitened crack lines between them, radial cracks from the
          // blow at the outer lower corner, and a few shards gone, showing the dark housing. Behind it the reflector
          // shelves and projector shrouds are dull and broken and the DRL guide survives in pieces.
          m.optics = 0.0;
          m.emission = vec3f(0.0);
          let vDir = normalize(view.eye.xyz - in.world);
          let tUnit = t * inverseSqrt(max(dot(t, t), 1e-12));
          let bUnit = b * inverseSqrt(max(dot(b, b), 1e-12));
          let outDir = select(tUnit, -tUnit, sub == SUB_LAMP_FL);
          let vz = max(dot(vDir, n), 0.32);
          let parallax = clamp(vec2f(dot(vDir, outDir), dot(vDir, bUnit)) / vz, vec2f(-0.75), vec2f(0.75));
          let optics = headOptics(uv, outward, lensAspect, parallax, footprint);
          let shards = lampShards(vec2f(outward, uv.y), lampAA);
          let gone = shards.z;
          let crack = shards.x;
          // Behind the lens: dulled, broken reflector chrome and dark projector bowls in a sooty housing.
          let shelfKept = step(0.38, shards.y);
          var inner = vec3f(0.010, 0.011, 0.014);
          inner = mix(inner, vec3f(0.018, 0.020, 0.026), optics.projDome);
          inner = mix(inner, vec3f(0.30, 0.31, 0.33), optics.shelf * shelfKept);
          inner = mix(inner, vec3f(0.42, 0.44, 0.47), optics.drl * step(0.5, shards.y) * 0.8);
          inner = mix(inner, vec3f(0.006, 0.007, 0.009), optics.gasket);
          let innerMetal = optics.shelf * shelfKept * 0.85;
          // The lens over it: smoked where a shard holds, nothing where it fell out, white along each crack.
          let smoked = inner * 0.78 + vec3f(0.006, 0.007, 0.009);
          let hole = inner * 0.45;
          m.albedo = mix(smoked, hole, gone);
          m.albedo = mix(m.albedo, vec3f(0.58, 0.59, 0.61), crack * (1.0 - gone));
          m.flopColor = m.albedo;
          m.metal = mix(innerMetal * 0.6, innerMetal * 0.4, gone) * (1.0 - crack);
          m.rough = mix(mix(0.30, 0.55, gone), 0.34, crack);
          m.coat = 0.75 * (1.0 - gone) * (1.0 - crack) * (1.0 - optics.gasket * 0.65);
          let coatRough2 = 0.03 * 0.03;
          m.coatRough = sqrt(sqrt(coatRough2 * coatRough2 + variance));
          m.ao = mix(1.0, 0.45, gone);
          // Each shard sits at its own tilt, so the sky breaks into facets across the lens.
          let tilt = (shards.yw - vec2f(0.5)) * 0.18 * (1.0 - gone);
          m.normal = normalize(m.normal + tUnit * tilt.x + bUnit * tilt.y);
        } else if (shattered) {
          // Knocked-out smashed headlamp cavity: deep dark recessed housing, crooked broken dual-projector metal buckets,
          // and asymmetric cracked polycarbonate shards clinging only to two corners (zero cartoon starburst!).
          m.optics = 0.0;
          m.coat = 0.0;
          m.emission = vec3f(0.0);
          let cavityNoise = deformNoise(in.rest * 0.95);
          // Crooked recessed broken dual-projector rings inside the smashed housing
          let pA = vec2f((outward - 0.33) * 0.95 + (uv.y - 0.44) * 0.30, (uv.y - 0.44) * 0.95 - (outward - 0.33) * 0.30);
          let pB = vec2f((outward - 0.68) * 0.92 - (uv.y - 0.54) * 0.38, (uv.y - 0.54) * 0.92 + (outward - 0.68) * 0.38);
          let rA = length(pA * vec2f(1.35, 1.95));
          let rB = length(pB * vec2f(1.35, 1.95));
          let brokenRing = max(aaEdge(abs(rA - 0.17) - 0.024, lampAA), aaEdge(abs(rB - 0.16) - 0.022, lampAA) * step(0.0, pB.y + 0.04));
          let innerBowl = max(aaEdge(rA - 0.15, lampAA), aaEdge(rB - 0.14, lampAA)) * 0.45;
          // Asymmetric corner shards only (upper-inner corner & outer tip), bounded by sharp straight fracture planes
          let cornerA = aaEdge((outward * 0.92 + (1.0 - uv.y) * 1.15) - 0.42 - 0.04 * sin(outward * 18.0), lampAA);
          let cornerB = aaEdge(((1.0 - outward) * 1.05 + uv.y * 0.85) - 0.38 - 0.03 * cos(uv.y * 16.0), lampAA);
          let outerLip = aaEdge(min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)) - 0.045, lampAA);
          let shard = max(max(cornerA, cornerB), outerLip * 0.55);
          let crackLine = max(
            aaEdge(abs((outward - 0.18) * 1.3 + (uv.y - 0.82) * 0.7) - 0.012, lampAA) * cornerA,
            aaEdge(abs((outward - 0.84) * 0.8 - (uv.y - 0.22) * 1.2) - 0.012, lampAA) * cornerB,
          );
          let cavityCol = mix(vec3f(0.012, 0.014, 0.018), vec3f(0.034, 0.037, 0.043), cavityNoise * 0.6);
          let reflCol = vec3f(0.16, 0.18, 0.21);
          let shardCol = mix(vec3f(0.46, 0.50, 0.55), vec3f(0.84, 0.88, 0.92), crackLine);
          m.albedo = mix(cavityCol, vec3f(0.045, 0.052, 0.062), innerBowl);
          m.albedo = mix(m.albedo, reflCol, brokenRing * 0.82);
          m.albedo = mix(m.albedo, shardCol, shard * 0.84);
          m.metal = mix(mix(0.16, 0.65, brokenRing), 0.14, shard);
          m.rough = mix(mix(0.84, 0.38, brokenRing), 0.22, shard);
          m.coat = shard * 0.72;
          m.ao = mix(0.30, 0.92, max(shard, brokenRing * 0.65));
          let tLen = inverseSqrt(max(dot(t, t), 1e-12));
          let bLen = inverseSqrt(max(dot(b, b), 1e-12));
          m.normal = normalize(m.normal + (t * tLen * (cornerA - cornerB) * 0.24 + b * bLen * (brokenRing * 0.22 - crackLine * 0.28)));
        } else if (rear) {
          // The car's own tail signature (packLamps): the pincer (0, the look every hero drew before), two rounded
          // rings with ribbed reflectors inside, or one guide along the lens's middle.
          let tailStyle = (obj.parts.y >> ${LAMP_TAIL_SHIFT}u) & 3u;
          var p = vec2f(outward,uv.y)*REAR_ASPECT;
          var rearAA = max(footprint.x*REAR_ASPECT.x,footprint.y);
          var panel = 1.0-aaEdge(abs(outward-.555)-.013,footprint.x);
          var d = rearGuideDist(p)-.048;
          var reverseDist = min(rearSegment(p,vec2f(.14,.45),vec2f(.53,.51)),
            rearSegment(p,vec2f(.58,.52),vec2f(.77,.52)));
          var wrap = aaEdge(boxDist(p-vec2f(.97,.51)*REAR_ASPECT,vec2f(.022,.16)),rearAA);
          var reverseBar = 0.0;
          if (tailStyle == ${LAMP_TAIL.rings}u) {
            p = vec2f(outward*lensAspect,uv.y);
            rearAA = max(footprint.x*lensAspect,footprint.y);
            panel = 1.0;
            wrap = 0.0;
            let half = vec2f(max(.25*lensAspect-.06,.05), .30);
            let a = boxDist(p-vec2f(.25*lensAspect,.5),half-vec2f(.16))-.16;
            let c = boxDist(p-vec2f(.75*lensAspect,.5),half-vec2f(.16))-.16;
            d = min(abs(a),abs(c))-.045;
            // Ribbed reflectors fill each ring, inside the guide.
            let inner = aaEdge(min(a,c)+.11,rearAA);
            let rib = smoothstep(.35,.65,abs(fract(uv.y*7.0)-.5)*2.0);
            reverseBar = inner*mix(.45,.85,rib);
            reverseDist = 1e3;
          } else if (tailStyle == ${LAMP_TAIL.bar}u) {
            p = vec2f(outward*lensAspect,uv.y);
            rearAA = max(footprint.x*lensAspect,footprint.y);
            panel = 1.0;
            wrap = 0.0;
            d = lineDist(p,vec2f(.03*lensAspect,.5),vec2f(.97*lensAspect,.5))-.09;
            reverseDist = 1e3;
          }
          let ribbon = aaEdge(d,rearAA);
          let core = aaEdge(d+.023,rearAA);
          reverseBar = max(reverseBar, aaEdge(reverseDist-.024,rearAA)*panel);
          let ruby = max(ribbon*panel,wrap*.40);
          m.albedo = mix(vec3f(.010,.012,.016),vec3f(.26,.008,.014),ruby);
          m.albedo = mix(m.albedo,vec3f(.20,.22,.24),reverseBar);
          m.metal = .25*reverseBar;
          m.rough = mix(.14,.22,reverseBar);
          let coatRough2 = .04*.04;
          m.coatRough = sqrt(sqrt(coatRough2*coatRough2+variance));
          let scatter = .14*exp(-max(d,0.0)*18.0)*(1.0-reverseBar);
          let guide = mix(vec3f(3.8,.035,.025)*ribbon,vec3f(6.5,.78,.10),core);
          m.emission = ((guide+vec3f(scatter,.01*scatter,.01*scatter))*panel
            + vec3f(.16,.005,.004)*wrap)*gain;
        } else {
          // Deep gloss-black smoked polycarbonate headlight housing matching rear LCI depth.
          let vDir = normalize(view.eye.xyz - in.world);
          let tUnit = t * inverseSqrt(max(dot(t, t), 1e-12));
          let bUnit = b * inverseSqrt(max(dot(b, b), 1e-12));
          let outDir = select(tUnit, -tUnit, sub == SUB_LAMP_FL);
          let vz = max(dot(vDir, n), 0.32);
          let parallax = clamp(vec2f(dot(vDir, outDir), dot(vDir, bUnit)) / vz, vec2f(-0.75), vec2f(0.75));
          let optics = headOptics(uv, outward, lensAspect, parallax, footprint);
          var housingCol = vec3f(0.008, 0.010, 0.014);
          var housingRough = 0.14;
          var housingMetal = 0.0;
          // Recessed dark bi-LED projector domes.
          housingCol = mix(housingCol, vec3f(0.012, 0.016, 0.028), optics.projDome);
          housingRough = mix(housingRough, 0.08, optics.projDome);
          // Bright vacuum-metallised silver reflector shelves & projector shrouds behind the smoked lens.
          housingCol = mix(housingCol, vec3f(0.62, 0.65, 0.70), optics.shelf);
          housingMetal = mix(housingMetal, 0.94, optics.shelf);
          housingRough = mix(housingRough, 0.16, optics.shelf);
          // Subtle Adaptive LED cobalt-blue accent strips.
          housingCol = mix(housingCol, vec3f(0.05, 0.26, 0.85), optics.blueAccent);
          housingMetal = mix(housingMetal, 0.65, optics.blueAccent);
          // Finely ribbed matte-black louvered upper visor above the amber bar.
          let visorCol = mix(vec3f(0.012, 0.014, 0.018), vec3f(0.036, 0.040, 0.046), optics.visorRib);
          housingCol = mix(housingCol, visorCol, optics.visor);
          housingRough = mix(housingRough, 0.56, optics.visor);
          housingMetal *= (1.0 - optics.visor);
          // Frosted acrylic white DRL light-guide body (visible even when unpowered).
          housingCol = mix(housingCol, vec3f(0.76, 0.80, 0.86), optics.drl * 0.82);
          housingRough = mix(housingRough, 0.24, optics.drl);
          // Clean dark perimeter rubber bezel gasket.
          housingCol = mix(housingCol, vec3f(0.004, 0.005, 0.007), optics.gasket);
          housingRough = mix(housingRough, 0.42, optics.gasket);
          housingMetal *= (1.0 - optics.gasket);
          m.albedo = housingCol;
          m.flopColor = housingCol;
          m.rough = housingRough;
          m.metal = housingMetal;
          m.coat = 1.0 - optics.gasket * 0.65;
          let coatRough2 = 0.032 * 0.032;
          m.coatRough = sqrt(sqrt(coatRough2 * coatRough2 + variance));
          let amber = mix(vec3f(3.8, 1.15, 0.09), vec3f(5.4, 2.05, 0.22), optics.browCore) * optics.brow;
          let drlEmit = (vec3f(9.2, 9.3, 9.5) * optics.drl
            + vec3f(3.8, 3.9, 4.0) * optics.drlCore
            + vec3f(0.45, 0.46, 0.48) * optics.drlGlow * (1.0 - optics.drl)) * knobs.lamps0.y;
          let projector = vec3f(1.65, 1.70, 1.82) * optics.projDome * smoothstep(0.65, 1.0, gain);
          m.emission = (amber + drlEmit) * gain + projector;
        }
      }
      if (dot(m.emission,m.emission)>1e-6) { m.reactive = .90; }
    }
    case CABIN_SHELL: {
      m.normal = n;
    }
    case BADGE_PLATE: {
      if (sub == SUB_BADGE_PLATE_ROUNDEL) {
        let mark = roundel(uv,aa);
        m.albedo = mix(m.albedo,mark.colour,mark.disc);
        m.flopColor = mix(m.flopColor,mark.colour,mark.disc);
        m.metal = mix(m.metal,mark.metal,mark.disc);
        m.rough = mix(m.rough,mark.rough,mark.disc);
        m.coat = mix(m.coat,mix(.82,.25,mark.ring),mark.disc);
        m.coatTint = mix(m.coatTint,vec3f(1.0),mark.disc);
        m.iridescence *= 1.0-mark.disc;
        m.anisotropy *= 1.0-mark.disc;
        m.flopPower *= 1.0-mark.disc;
      } else if (sub == SUB_BADGE_PLATE_PLATE_FRONT || sub == SUB_BADGE_PLATE_PLATE_REAR) {
        // An exempt car's blank white plates (the livery's blankPlates) carry no characters. Both plates' charts run u
        // against the reading direction seen from outside (the front plate, first drawn on the pious, read mirrored).
        let blankPlate = (obj.parts.y & ${LIVERY_BLANK_PLATES}u) != 0u;
        let bare = (obj.parts.y & ${LIVERY_BARE_MOUNTS}u) != 0u;
        let plate = select(plateColour(vec2f(1.0-uv.x,uv.y),abs(du)+abs(dv),vec3f(.76,.78,.75)),vec3f(.80,.81,.80),blankPlate);
        // Two pairs of recessed mounting holes in the exposed bumper trim.
        let hole = length((abs(uv-.5)-vec2f(.32,.29))*vec2f(2.0,1.0));
        let aa = max(.005,length(abs(du)+abs(dv)));
        let trim = vec3f(.031,.034,.039)*mix(.24,1.0,smoothstep(.045-aa,.045+aa,hole));
        m.albedo = select(plate,trim,bare);
        m.flopColor = m.albedo;
        m.metal = 0;
        m.rough = select(.38,.68,bare);
        m.coat = 0;
        m.coatTint = vec3f(1.0);
        m.iridescence = 0;
        m.anisotropy = 0;
      }
    }
    default: {
      // CUT_CORE is generated geometry. Its material never takes an atlas or exterior projection.
      let recessed = smoothstep(2.0, 3.2, length(in.rest - in.supportScuff.xyz));
      let shear = 0.07 * (deformNoise(in.rest * vec3f(4.0, 22.0, 4.0)) - 0.5);
      let brightSteel = clamp(vec3f(0.56, 0.59, 0.63) + vec3f(shear), vec3f(0.46), vec3f(0.70));
      let darkSteel = clamp(vec3f(0.055, 0.060, 0.068) + vec3f(shear * 0.25), vec3f(0.038), vec3f(0.092));
      let steelCol = mix(brightSteel, darkSteel, recessed);
      m = Material(steelCol,vec3f(0),vec3f(0),mix(.48,.84,recessed),mix(.64,.24,recessed),0,mix(1.0,0.45,recessed),.90,0,n,t,.04,1,vec4f(steelCol,1),steelCol,0,
        vec3f(1.0),0,400.0,1.5,0,0,0.0);
    }
  }
  if (masked) {
    let gloss = clamp(surfaceTexel.b*maskInv, 0.0, 1.0);
    let shut = clamp(surfaceTexel.g*maskInv, 0.0, 1.0) * maskCoverage * (1.0 - trimAmt);
    let trimPreset = unpackOem(OEM_MATERIALS[OEM_LAYER_MATERIAL_ID[TRIM_MATTE]]);
    // Satin-gloss Shadowline window surround, pillar trim and breather; satin arch, sill and bumper trim. A mirror
    // coat drew the studio's strips as ragged white glare along the roof rail and window arch.
    let trimAlbedo = mix(trimPreset.baseColor, vec3f(.010,.011,.013), gloss);
    let trimCoat = pow(mix(trimPreset.coatRoughness, .14, gloss), 4.0);
    m.albedo = mix(m.albedo, trimAlbedo, trimAmt);
    m.flopColor = mix(m.flopColor, trimAlbedo, trimAmt);
    m.flopPower *= 1.0 - trimAmt;
    m.rough = mix(m.rough, mix(trimPreset.roughness, .28, gloss), trimAmt);
    m.metal = mix(m.metal, trimPreset.metallic, trimAmt);
    m.coat = mix(m.coat, mix(trimPreset.coatWeight, .35, gloss), trimAmt);
    m.coatRough = mix(m.coatRough, sqrt(sqrt(trimCoat + variance)), trimAmt);
    m.coatTint = mix(m.coatTint, trimPreset.coatTint, trimAmt);
    m.iridescence = mix(m.iridescence, trimPreset.iridescence, trimAmt);
    m.anisotropy = mix(m.anisotropy, trimPreset.anisotropy, trimAmt);
    m.reactive = mix(m.reactive, LAYER_REACTIVE[TRIM_MATTE], trimAmt);
    // The panel gap along the source's own shut line, darkened as the traced seam strip was.
    let darkening = 1.0 - clamp(.62 * knobs.paint1.z,0,.9) * shut;
    m.albedo *= darkening;
    m.flopColor *= darkening;
    m.ao -= .22 * shut;
    m.coat *= 1.0 - .7 * shut;
  }
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && !CAP && layer != CUT_CORE) {
    // Textured modular sub-mesh: the atlas holds its own sRGB albedo + roughness in 2x2 per-triangle-pair
    // blocks whose corner UVs sit on texel centres. Sample mip 0 with zero gradients (textureSampleGrad is
    // valid in non-uniform control flow) so the bilinear blend stays inside one block.
    let subTex = textureSampleGrad(atlas, atlasSampler, in.uv, vec2f(0.0), vec2f(0.0));
    let subAlbedo = pow(max(subTex.rgb, vec3f(0.0)), vec3f(2.2));
    m.albedo = subAlbedo;
    m.flopColor = subAlbedo;
    m.flopPower = 0.0;
    m.rough = clamp(subTex.a, 0.08, 0.96);
    m.metal = select(0.04, 0.84, layer == CHROME_METAL);
    m.coat = select(0.0, 0.25, layer == BODY_PAINT);
    m.dielectric = 0.04;
    m.optics = 0.0;
    m.emission = vec3f(0.0);
    m.iridescence = 0.0;
    m.anisotropy = 0.0;
    m.atlasSample = subTex;
  }
  if (DETAIL_ATLAS && !CAP && layer != CUT_CORE) {
    // Procedural LAMP optics (sub 1..4) and procedural front intakes (TRIM_MATTE sub 9)
    // NEVER sample detailAtlas so blurry AI-GLB textures cannot ghost underneath them.
    var zone = vec2f(0);
    var tile = vec2f(0);
    var scale = vec2f(.5);
    var focal = false;
    if (layer == CABIN_SHELL && sub == SUB_CABIN_SHELL_COCKPIT_DISPLAY) {
      zone = vec2f(.5,0);
      focal = true;
    } else if (layer == BADGE_PLATE && (sub == SUB_BADGE_PLATE_PLATE_FRONT || sub == SUB_BADGE_PLATE_PLATE_REAR) && (obj.parts.y & ${LIVERY_BLANK_PLATES}u) == 0u) {
      zone = vec2f(.5,.5);
      tile = vec2f(f32(sub-SUB_BADGE_PLATE_PLATE_FRONT)*.25,0);
      scale = vec2f(.25,.5);
      focal = true;
    }
    if (focal) {
      let inset = .5/vec2f(textureDimensions(detailAtlas));
      let span = scale - 2.0*inset;
      let detailSample = textureSampleGrad(detailAtlas,atlasSampler,zone+tile+inset+clamp(uv,vec2f(0),vec2f(1))*span,du*span,dv*span);
      if (detailSample.a > .001) { m.albedo = mix(m.albedo,detailSample.rgb,detailSample.a); }
    }
  }
  let char = charAt(in.rest);
  m.charAmt = char;
  if (char > 0.001) {
    let macroN = deformNoise(in.rest * 0.08);
    let midN = deformNoise(in.rest * 0.24 + vec3f(4.3, 1.7, 6.2));
    let fineN = deformNoise(in.rest * 0.65 + vec3f(11.1, 7.4, 3.9));
    let tone = macroN * 0.50 + midN * 0.35 + fineN * 0.15;
    let bluePatch = smoothstep(0.48, 0.78, midN);
    let ashPatch = smoothstep(0.58, 0.82, macroN * 0.65 + midN * 0.35) * smoothstep(0.15, 0.65, max(m.normal.y, 0.0));
    let darkPart = layer == TRIM_MATTE || layer == CABIN_SHELL || in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
    var charCol = mix(vec3f(0.064, 0.066, 0.072), vec3f(0.132, 0.136, 0.144), tone);
    charCol = mix(charCol, vec3f(0.082, 0.090, 0.106), bluePatch * 0.14);
    charCol = mix(charCol, vec3f(0.158, 0.154, 0.150), ashPatch * 0.54);
    var charMetal = mix(mix(0.20, 0.34, fineN), 0.05, ashPatch);
    var charRough = mix(mix(0.66, 0.84, 1.0 - midN), 0.90, ashPatch);
    if (darkPart) {
      // Dark trim, cabin liner, wheel arches, and recessed engine bay char to deep blackened soot
      // (never brightened to pale grey/beige under firelight).
      let isBay = in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
      charCol = select(
        mix(vec3f(0.020, 0.021, 0.024), vec3f(0.048, 0.047, 0.046), tone),
        mix(vec3f(0.014, 0.015, 0.017), vec3f(0.036, 0.035, 0.034), tone),
        isBay,
      );
      charMetal = select(mix(0.06, 0.14, fineN), mix(0.04, 0.09, fineN), isBay);
      charRough = select(mix(0.84, 0.94, 1.0 - midN), mix(0.90, 0.96, 1.0 - midN), isBay);
    }
    m.albedo = mix(m.albedo, charCol, char);
    m.flopColor = mix(m.flopColor, charCol, char);
    m.flopPower *= 1.0 - char;
    m.rough = clamp(mix(m.rough, charRough, char), 0.04, 1.0);
    m.metal = mix(m.metal, charMetal, char);
    m.coat *= 1.0 - char;
    m.coatTint = mix(m.coatTint, vec3f(1.0), char);
    m.iridescence *= 1.0 - char;
    m.anisotropy *= 1.0 - char;
    m.emission *= 1.0 - char;
    m.dispersion *= 1.0 - char;
  }
  m.ao = mix(1,m.ao,knobs.paint1.w);
  if (obj.state.x < .5 || obj.state.x > 1.5 || char > 0.0) { m.reactive = .90; }
  return m;
}

fn schlick(f0: vec3f, c: f32) -> vec3f {
  let x = 1.0-clamp(c,0,1);
  let x2 = x*x;
  return f0+(1.0-f0)*(x2*x2*x);
}
fn specularOcclusion(nv: f32, aoEff: f32, rough: f32) -> f32 {
  return clamp(pow(nv + aoEff, exp2(-16.0*rough - 1.0)) - 1.0 + aoEff, 0.0, 1.0);
}
fn specular(rough: f32, nv: f32, nl: f32, nh: f32) -> f32 {
  let a = rough*rough;
  let a2 = a*a;
  let nh2 = nh*nh;
  let d = (1.0-nh2)+a2*nh2;
  let gV = nl*sqrt(nv*nv*(1.0-a2)+a2);
  let gL = nv*sqrt(nl*nl*(1.0-a2)+a2);
  return a2/(PI*d*d)*0.5/max(gV+gL,1e-5);
}
struct LightTerms { hdr: vec3f, diffuse: vec3f, coat: vec3f, env: vec3f, trans: vec3f, opacity: f32 }
fn shade(in: SurfaceVertex, mIn: Material, front: bool) -> LightTerms {
  var m = mIn;
  // Inner backfaces of ejected breakaway panels and heavily charred surfaces shade as dark matte
  // stamped charred/primed steel with zero clearcoat and zero sky-blue mirror reflection.
  let openedBack = !front && in.tags.x != 1u && in.tags.x != 5u && in.tags.x != CUT_CORE
    && (crashOpened(in) || shellOpened());
  let matteBack = !front && ((obj.sizeMode.w & 4u) != 0u || m.charAmt > 0.5 || openedBack);
  if (matteBack) {
    let grain = deformNoise(in.rest * 0.45);
    let backCol = mix(vec3f(0.035, 0.037, 0.040), vec3f(0.050, 0.052, 0.056), grain);
    m.albedo = backCol;
    m.flopColor = backCol;
    m.flopPower = 0.0;
    m.rough = 0.85;
    m.metal = 0.14;
    m.coat = 0.0;
    m.iridescence = 0.0;
    m.anisotropy = 0.0;
    m.coatTint = vec3f(1.0);
    // A gap into the crushed nose: the panel's primed grey steel edge, in its own soft shadow but still catching the
    // grazing light, never a flat black slot.
    if (openedBack) {
      let primer = mix(vec3f(0.085, 0.088, 0.094), vec3f(0.11, 0.113, 0.12), grain);
      m.albedo = primer;
      m.flopColor = primer;
      m.metal = 0.35;
      m.rough = 0.6;
      m.ao *= 0.7;
    }
  }
  let n = m.normal;
  let v = normalize(view.eye.xyz-in.world);
  let l = view.sun.xyz;
  let h0 = v+l;
  let h = h0*inverseSqrt(max(dot(h0,h0),1e-12));
  let nl = max(dot(n,l),0.0);
  let nv = max(dot(n,v),.001);
  let nh = clamp(dot(n,h),0,1);
  let vh = max(dot(v,h),0.0);

  // Orthonormal material tangent frame (+X tangent, +Z normal) for EPFL RGL dual-lobe GGX evaluator.
  let tRaw = m.tangent - n * dot(n, m.tangent);
  let tLen2 = dot(tRaw, tRaw);
  let fallbackRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.92);
  let T = select(normalize(cross(fallbackRef, n)), tRaw * inverseSqrt(tLen2), tLen2 > 1e-8);
  let B = cross(n, T);
  let vTan = vec3f(dot(v, T), dot(v, B), nv);
  let lTan = vec3f(dot(l, T), dot(l, B), dot(l, n));

  let coatR = max(m.coatRough, 0.03);
  let oemP = OemMaterialPreset(
    m.albedo, m.metal, max(m.rough, 0.03), m.coat, coatR,
    m.flopColor, m.flopPower, m.coatTint, m.iridescence,
    m.iridescenceThicknessNm, m.iridescenceIor, m.anisotropy, m.gratingPeriodNm,
  );
  let flop = select(0.0, pow(clamp(1.0 - nv, 0.0, 1.0), m.flopPower), m.flopPower > 0.0);
  let baseCol = mix(m.albedo, m.flopColor, flop);
  let f0 = mix(vec3f(m.dielectric), baseCol, m.metal);
  let reflectGain = knobs.paint1.y;
  let studio = 1.0 - min(tubeLights.header.w,1.0)*.90;
  let anchorP = in.world-view.tubeAnchor.xyz;
  var visibility = 1.0;
  if (SCENE_LIGHTING && nl > 0.0 && studio > .11 && view.sun.w > 0.0) {
    let shadow = sunlit(anchorP,n,0u);
    visibility = select(shadow,1.0,shadow < 0.0);
  }
  // The scene supplies the overlay sun in diffuse-light units. GGX and
  // Lambert here use incident irradiance, so undo the diffuse 1/pi.
  let solar = view.sunColour.rgb * view.sun.w * knobs.lighting0.y * PI;
  let sunIrrad = solar * studio * visibility;
  let reflectionDir = reflect(-v,n);
  let rough2 = m.rough*m.rough;
  var fill = view.ambient.xyz;
  var reflectedSky = fill;
  var reflectedCoat = fill;
  var specAO = 1.0;
  var coatAO = 1.0;
  if (SCENE_LIGHTING && studio > .11) {
    // Asphalt is a dark Lambertian reflector under the same incident light.
    let groundAlbedo = .058;
    let blend = view.eye.w;
    // The backdrop's exposure is set for direct viewing. Match its IBL
    // intensity to the scene's directional light before applying the BRDF.
    let skyExposure = view.skySunExposure.w * .45;
    let up = vec3f(0,1,0);
    let hemi = n.y*.5+.5;
    var skyUp = fill;
    var skyDiffuse = fill*hemi;
    if (blend > 0.0) {
      skyUp = mix(fill,evalSkyIrradianceSH(up)*(skyExposure/PI),blend);
      skyDiffuse = mix(skyDiffuse,evalSkyIrradianceSH(n)*(skyExposure/PI),blend);
    }
    let height = in.rest.y * obj.restSize.w;
    let hasProbe = view.envProbe.x > 0.01;
    let chassisVisibility = select(
      mix(select(.40, .62, hasProbe), 1.0, smoothstep(select(.12, .04, hasProbe), select(.68, .32, hasProbe), height)),
      0.92,
      in.tags.x == CUT_CORE,
    );
    let aoEff = clamp(in.bakedAO*m.ao*chassisVisibility,0.0,1.0);
    let rawSpecAO = specularOcclusion(nv,aoEff,m.rough);
    let rawCoatAO = specularOcclusion(nv,aoEff,coatR);
    specAO = select(rawSpecAO, mix(.50, 1.0, rawSpecAO), hasProbe);
    coatAO = select(rawCoatAO, mix(.68, 1.0, rawCoatAO), hasProbe);
    let ground = groundAlbedo*(skyUp + solar*max(l.y,0.0)/PI);
    let building = .18*(skyUp*.50 + solar*(.35+.20*length(l.xz))/PI);
    fill = skyDiffuse + ground*(1.0-hemi) + building*(1.0-abs(n.y))*.40;
    reflectedSky = select(ground, max(ground, skyUp * 0.42 + building * 0.35), in.tags.x == CUT_CORE);
    reflectedCoat = ground;
    if (hasProbe) {
      let probeWeight = clamp(view.envProbe.x, 0.0, 1.0);
      let maxMip = view.envProbe.y;
      let probeExpo = view.envProbe.z;
      let baseMip = clamp(m.rough * maxMip, 0.0, maxMip);
      let coatMip = clamp(coatR * maxMip, 0.0, maxMip);
      let probeBase = textureSampleLevel(envProbeTex, envProbeSampler, reflectionDir, baseMip).rgb * probeExpo;
      let probeCoat = textureSampleLevel(envProbeTex, envProbeSampler, reflectionDir, coatMip).rgb * probeExpo;
      let probeDiff = textureSampleLevel(envProbeTex, envProbeSampler, n, maxMip).rgb * probeExpo;
      reflectedSky = mix(reflectedSky, probeBase, probeWeight);
      reflectedCoat = mix(reflectedCoat, probeCoat, probeWeight);
      fill = mix(fill, probeDiff * 0.65 + fill * 0.35, probeWeight * 0.45);
    } else if (reflectionDir.y >= 0.0) {
      var radiance = view.ambient.xyz;
      if (blend > 0.0) {
        radiance = mix(radiance,sampleSkyView(reflectionDir,view.skySunExposure.xyz)*skyExposure,blend);
      }
      // Near the street horizon, nearby façades replace the distant sky.
      let horizonBounce = mix(ground,building,smoothstep(0.0,.12,reflectionDir.y));
      let skyVisibility = smoothstep(.18,.85,reflectionDir.y) * chassisVisibility;
      let hemispherical = mix(horizonBounce,skyUp,chassisVisibility);
      reflectedSky = mix(horizonBounce,mix(radiance,hemispherical,clamp(m.rough*1.35,0.0,1.0)),skyVisibility);
      reflectedCoat = mix(horizonBounce,mix(radiance,hemispherical,clamp(coatR*1.35,0.0,1.0)),skyVisibility);
    }
  }
  var amb = fill * knobs.lighting0.z * studio;${STYLE_C ? `
  if (SCENE_LIGHTING) {
    // Style C night fill (#1117 round 4, style.ts HERO_NIGHT_LIFT): a share of the march's cobalt night lift and the street glow.
    let nightA = dot(max(baseCol, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    let nightK = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
    let nightSide = 1.0 - clamp(n.y, 0.0, 1.0);
    let nightAmb = vec3f(${NIGHT_LIFT.map((v) => (v * HERO_NIGHT_LIFT).toFixed(4)).join(', ')}) + vec3f(${NIGHT_GLOW.map((v) => (v * HERO_NIGHT_GLOW).toFixed(4)).join(', ')}) * (nightSide * (1.0 - smoothstep(${NIGHT_GLOW_PALE.map((v) => v.toFixed(2)).join(', ')}, nightA)));
    // Round 5: HERO_NIGHT_NO_GI lifts warm/neutral flank fill where the frame draws no voxel GI (view.night.x 0, Medium and below),
    // while keeping blue gain subdued (especially on upward hood/roof faces) so blue paint stays natural cobalt instead of electric blue.
    let nightNoGi = select(${HERO_NIGHT_NO_GI.toFixed(2)}, 1.0, view.night.x > 0.5);
    let nightGain = vec3f(nightNoGi, nightNoGi, mix(1.0, nightNoGi, 0.25 + 0.20 * nightSide));
    amb += nightAmb * nightGain * (nightK * nightK * studio * select(${HERO_NIGHT_NO_PROBE.toFixed(2)}, 1.0, view.envProbe.x > 0.01) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * nightA * nightA));
  }` : ''}
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && in.tags.x != CUT_CORE) {
    // Indoor fill for textured cockpit / bay assemblies: neutral, a little dimmer than the open sky.
    amb = mix(vec3f(dot(amb, vec3f(0.2126, 0.7152, 0.0722))), amb, 0.35) * 0.9;
  }
  let environmentGain = knobs.lamps0.w;
  var sky = reflectedSky*specAO*studio*environmentGain;
  var skyCoat = reflectedCoat*coatAO*studio*environmentGain;
  if (matteBack) {
    let skyLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    sky = vec3f(skyLum) * 0.18;
    skyCoat = vec3f(0.0);
  } else if (m.charAmt > 0.5) {
    let skyLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    sky = mix(sky, vec3f(skyLum), 0.72 * smoothstep(0.5, 0.9, m.charAmt));
  }
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && in.tags.x != CUT_CORE) {
    // Textured modular sub-meshes sit inside the body: the engine bay deep in a shadowed cavity (keep its
    // painted contrast, mute the sky to a grey sheen), the cockpit under the roof (no outdoor blue sky in the
    // leather, a soft neutral sheen on brushed trim).
    let subLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    let inBay = in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
    let subMetal = select(select(0.30, 0.22, inBay), select(0.70, 0.55, inBay), m.metal > 0.5);
    sky = mix(sky, vec3f(subLum), 0.85) * subMetal;
    skyCoat *= 0.15;
  } else if ((in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || (in.tags.y & 4u) != 0u) && in.tags.x != CUT_CORE) {
    // Engine bay components and rubberized inner wheel-arch aprons sit deep inside shadowed cavities,
    // occluded from open blue sky IBL so cleaved fenders never show bright sky-blue reflections.
    let bayLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    // Chrome/metal bay parts (caps, brace, pipes) keep a soft bright highlight instead of turning to soot.
    let bayMetal = select(select(0.18, 0.42, in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u && in.tags.z != 0u), 0.62, m.metal > 0.5);
    sky = mix(sky, vec3f(bayLum), 0.78) * bayMetal;
    skyCoat *= 0.12;
  }
  if (tubeLights.header.w > 1.2) {
    sky = evalZebraDome(reflectionDir,rough2)*environmentGain;
    skyCoat = evalZebraDome(reflectionDir,coatR*coatR)*environmentGain;
  } else if (tubeLights.header.y > 0.15) {
    let sbGain = view.envProbe.w * environmentGain * knobs.lighting0.w;
    let sbBase = evalStudioSoftboxes(anchorP, reflectionDir, m.rough) * sbGain;
    let sbCoat = evalStudioSoftboxes(anchorP, reflectionDir, coatR) * sbGain;
    sky += sbBase * mix(0.65, 1.0, specAO);
    skyCoat += sbCoat * mix(0.75, 1.0, coatAO);
  }
  let exposure = view.ambient.w * knobs.lighting0.x;

  // Dual-lobe RGL environment IBL Fresnel, iridescence, and Beer clearcoat transmittance.
  var baseF = oemF(nv, f0);
  if (oemP.iridescence > 0.0) {
    var opdIbl = 2.0 * oemP.iridescenceThicknessNm * sqrt(oemP.iridescenceIor * oemP.iridescenceIor - 1.0 + nv * nv);
    if (oemP.gratingPeriodNm > 0.0) {
      opdIbl = 2.0 * oemP.gratingPeriodNm * nv * sqrt(max(0.0, 1.0 - nv * nv));
    }
    baseF = mix(baseF, oemF(nv, oemInterference(opdIbl, oemP.iridescenceIor, f0)), oemP.iridescence);
  }
  let dielectricCoat = vec3f(0.04);
  let coatV = oemF(nv, dielectricCoat).r * m.coat;
  var coatTransSpec = vec3f(1.0);
  var coatTransDiff = vec3f(1.0);
  if (m.coat > 0.0) {
    let exitT = 1.0 - coatV;
    let entryTDiff = 1.0 - m.coat * oemF(0.7, dielectricCoat).r;
    coatTransSpec = vec3f(exitT * exitT);
    coatTransDiff = vec3f(exitT * entryTDiff);
    if (any(oemP.coatTint != vec3f(1.0))) {
      let pathSpec = 3.0 * inverseSqrt(1.25 + nv * nv);
      let pathDiff = 1.5 * inverseSqrt(1.25 + nv * nv) + 1.5 * inverseSqrt(1.25 + 0.49);
      let safeTint = max(oemP.coatTint, vec3f(0.001));
      coatTransSpec *= pow(safeTint, vec3f(pathSpec * m.coat));
      coatTransDiff *= pow(safeTint, vec3f(pathDiff * m.coat));
    }
  }

  // Direct sunlight via exact EPFL RGL dual-lobe GGX oemReflect(), cleanly split for shader probe inspection.
  var directDiff = vec3f(0.0);
  var directBaseSpec = vec3f(0.0);
  var directCoat = vec3f(0.0);
  if (lTan.z > 0.0 && any(sunIrrad > vec3f(0.0))) {
    let oemTotal = oemReflect(oemP, vTan, lTan);
    let hTan = normalize(vTan + lTan);
    let vhTan = clamp(dot(vTan, hTan), 0.0, 1.0);
    if (oemP.coatWeight > 0.0) {
      directCoat = oemP.coatWeight * oemF(vhTan, dielectricCoat) * oemGgx(vTan, lTan, hTan, vec2f(coatR * coatR));
    }
    let directBase = max(oemTotal - directCoat, vec3f(0.0));
    let sunCol = mix(oemP.baseColor, oemP.flopColor, pow(1.0 - vhTan, oemP.flopPower));
    let sunF0 = mix(dielectricCoat, sunCol, oemP.metallic);
    var sunF = oemF(vhTan, sunF0);
    if (oemP.iridescence > 0.0) {
      var opdD = 2.0 * oemP.iridescenceThicknessNm * sqrt(oemP.iridescenceIor * oemP.iridescenceIor - 1.0 + vhTan * vhTan);
      if (oemP.gratingPeriodNm > 0.0) { opdD = 2.0 * oemP.gratingPeriodNm * vhTan * length(hTan.xy); }
      sunF = mix(sunF, oemF(vhTan, oemInterference(opdD, oemP.iridescenceIor, sunF0)), oemP.iridescence);
    }
    var tDir = vec3f(1.0);
    if (oemP.coatWeight > 0.0) {
      tDir = vec3f((1.0 - oemP.coatWeight * oemF(vTan.z, dielectricCoat).r) * (1.0 - oemP.coatWeight * oemF(lTan.z, dielectricCoat).r));
      if (any(oemP.coatTint != vec3f(1.0))) {
        let pathD = 1.5 * inverseSqrt(1.25 + vTan.z * vTan.z) + 1.5 * inverseSqrt(1.25 + lTan.z * lTan.z);
        tDir *= pow(max(oemP.coatTint, vec3f(0.001)), vec3f(pathD * oemP.coatWeight));
      }
    }
    let rawDiff = tDir * (1.0 - sunF) * (1.0 - oemP.metallic) * sunCol * (lTan.z / PI);
    directDiff = min(rawDiff, directBase) * sunIrrad;
    directBaseSpec = (directBase - min(rawDiff, directBase)) * sunIrrad;
    directCoat *= sunIrrad;
  }

  var diffuse = (directDiff + baseCol * (1.0 - m.metal) * amb * m.ao * (1.0 - baseF) * coatTransDiff) * exposure;
  var env = (directBaseSpec + sky * baseF * coatTransSpec) * reflectGain * exposure;
  env += evalTubeLights(anchorP, n, -v, baseCol, m.rough, m.metal, 0.0, 0.0)
    * coatTransDiff * knobs.lighting0.w * select(1.0, .32, SCENE_LIGHTING) * exposure;
  var coat = vec3f(0.0);
  // Coated paints (m.coat > 0) and glossy dielectric lacquers (Solid gloss) catch crisp studio tube ribbons,
  // with gentle highlight taming on bright white paint so studio contours never clip.
  let albedoLum = dot(baseCol, vec3f(0.2126, 0.7152, 0.0722));
  let glossLacquerRibbon = oemF(nv, dielectricCoat).r * (1.0 - m.coat) * (1.0 - m.metal)
    * (1.0 - smoothstep(0.14, 0.26, m.rough)) * mix(0.85, 0.42, smoothstep(0.35, 0.85, albedoLum));
  if (m.coat > 0.0 || glossLacquerRibbon > 0.001) {
    let studioCoat = evalTubeGlass(anchorP, n, -v, coatV + glossLacquerRibbon) * knobs.lighting0.w;
    coat = (directCoat + skyCoat * (coatV + glossLacquerRibbon * 0.45) + studioCoat) * reflectGain * exposure;
  }
  if (SCENE_LIGHTING && localLights.info.x > 0u) {
    // Glossy solid paints (m.coat == 0, low rough) also catch clearcoat streetlamp ribbons at night,
    // and clearcoated surfaces keep full grazing specular instead of dimming through coatTransDiff.
    let localCoat = max(m.coat, select(0.0, 0.65, m.metal < 0.5 && m.rough < 0.25));
    let coatKeep = mix(coatTransDiff, vec3f(1.0), clamp(localCoat + glossLacquerRibbon, 0.0, 1.0));
    diffuse += evalLocalLights(in.world + view.localLampFrame.xyz, n, -v, baseCol, m.rough, localCoat, 0.0) * coatKeep * knobs.lighting1.x * exposure;
  }
  var trans = vec3f(0);
  var opacity = 1.0;
  if (m.optics > 0.5) {
    let lens = schlick(vec3f(m.dielectric),nv).r;
    if (m.optics == 1.0) {
      let reflected = clamp(lens*knobs.glass0.z,0,1);
      opacity = clamp(select(reflected,knobs.glass0.y,knobs.glass0.y>=0),0,1);
      // The pane's per-channel transmittance (the solar tint): the blend multiplies what is behind by it (#1155).
      trans = (1.0-opacity) * m.dispersion * knobs.glass0.w;
      // Front glass reflects crisp city cubemap or broad studio softboxes; inside face reflects cabin.
      let glassSky = select(vec3f(dot(amb,vec3f(.2126,.7152,.0722)))*.08,skyCoat,front);
      let sunGlint = sunIrrad*nl*specular(m.rough,nv,nl,nh)*schlick(f0,vh)*knobs.glass0.z;
      env = (sunGlint + glassSky*reflected + evalTubeGlass(anchorP,n,-v,reflected)*knobs.lighting0.w)*exposure;
      diffuse = m.albedo*amb*(1.0-max(max(m.dispersion.r,m.dispersion.g),m.dispersion.b))*exposure;
    } else {
      env = env*(1.0-lens) + (skyCoat+evalTubeGlass(anchorP,n,-v,1.0)*knobs.lighting0.w)*lens*knobs.lamps0.z*exposure;
    }
  }
  // A see-through pane's trans is a transmittance, not light: it never adds into what the pane emits.
  let emitted = diffuse+coat+env+m.emission*exposure+select(trans,vec3f(0),m.optics == 1.0);
  return LightTerms(emitted,diffuse,coat,env,trans,opacity);
}
fn display(in: SurfaceVertex,m: Material,front: bool) -> vec4f {
  // Stage 1 clears whatever is not a see-through pane (dst * 0), so stage 2's add lays it down opaque.
  if (GLASS_STAGE == 1u && DEBUG != 0u) { return vec4f(0); }
  switch DEBUG {
    case 1u: {
      let col = array<vec3f,8>(vec3f(.85,.21,.24),vec3f(.08,.65,.76),vec3f(.23,.37,.71),vec3f(.54,.57,.65),
        vec3f(1,.67,.13),vec3f(.38,.24,.16),vec3f(.84,.18,.50),vec3f(.34,.32,.30));
      return vec4f(col[in.tags.x],1);
    }
    case 2u: { return vec4f(m.albedo,1); }
    case 3u: { return m.atlasSample; }
    case 4u: { return vec4f(m.normal*.5+.5,1); }
    case 5u: { return vec4f(in.supportScuff.w,clamp(length(in.world-(obj.worldMat*vec4f(in.rest,1)).xyz),0,1),0,1); }
    default: {
      let terms = shade(in,m,front);
      if (m.optics == 1.0) {
        // Alpha keeps coverage over what is behind (coverage + dst.a * (1 - coverage)) through the same two blends.
        let coverage = max(.06,terms.opacity);
        if (GLASS_STAGE == 1u) { return vec4f(terms.trans,1.0-coverage); }
        return vec4f(terms.hdr,coverage);
      }
      if (GLASS_STAGE == 1u) { return vec4f(0); }
      return vec4f(terms.hdr,1);
    }
  }
}
// #1141, #1146: distance-driven torn-metal lip, normal curl, and charred scorch collar on non-planar carved rims.
fn applyCarvedRim(in: SurfaceVertex, mIn: Material, status: u32) -> Material {
  var m = mIn;
  if (in.tags.x == CUT_CORE || in.tags.x == GLASS) { return m; }
  let occDim = vec3i(obj.sizeMode.xyz);
  var q = in.supportScuff.xyz * obj.occScale.xyz - obj.occOrigin.xyz;
  var cell = vec3i(floor(q));
  if (sampleOcc(cell, occDim) == 0u) {
    q = q - in.restNormal * 0.25;
    cell = vec3i(floor(q));
  }
  let rim = carvedRimDist(q, cell, status, occDim);
  let dRaw = rim.w;
  if (dRaw >= 0.995) { return m; }
  let nCoarse = deformNoise(in.rest * 0.72);
  let nFine = deformNoise(in.rest * 2.15 + vec3f(7.3, 3.1, 11.7));
  let ripNoise = ((nCoarse - 0.5) * 0.16 + (nFine - 0.5) * 0.08) * smoothstep(0.96, 0.15, dRaw);
  let d = max(dRaw + ripNoise, 0.0);
  // Zone 1 (0..1.8 cm): bright raw sheared/torn sheet-steel lip with bent-metal normal curl toward the carved hole.
  let lipW = 1.0 - smoothstep(0.05, 0.20, d);
  // Zone 2 (1.5..6.8 cm): blistered oxidized charcoal-steel & scorched primer.
  let charW = (1.0 - smoothstep(0.24, 0.74, d)) * (0.84 + 0.16 * nCoarse);
  // Zone 3 (5.0..9.8 cm): feathered heat-scorch halo fading smoothly to 0 before the outer coarse cell boundary.
  let haloW = (1.0 - smoothstep(0.45, 0.98, d)) * (0.55 + 0.45 * nCoarse);
  let coatKill = clamp(max(max(lipW, charW), haloW * 0.75), 0.0, 1.0);
  let sootCol = mix(vec3f(0.032, 0.034, 0.038), vec3f(0.115, 0.120, 0.130), nCoarse * 0.65 + nFine * 0.35);
  let lipCol = mix(vec3f(0.30, 0.32, 0.35), vec3f(0.50, 0.53, 0.57), nFine);
  var col = mix(m.albedo, sootCol, clamp(charW + haloW * 0.32, 0.0, 1.0));
  col = mix(col, lipCol, lipW);
  m.albedo = col;
  m.flopColor = col;
  m.flopPower *= (1.0 - coatKill);
  let charredRough = mix(m.rough, mix(0.76, 0.90, 1.0 - nCoarse), clamp(charW + haloW * 0.40, 0.0, 1.0));
  m.rough = mix(charredRough, mix(0.36, 0.50, nCoarse), lipW);
  let charredMetal = mix(m.metal, mix(0.18, 0.44, nFine), charW);
  m.metal = mix(charredMetal, 0.82, lipW);
  m.coat *= (1.0 - coatKill);
  m.iridescence *= (1.0 - coatKill);
  m.charAmt = max(m.charAmt, charW * 0.90);
  m.ao *= (1.0 - 0.36 * charW - 0.10 * haloW);
  if (lipW > 0.01) {
    let holeWorldRaw = (obj.worldMat * vec4f(rim.xyz, 0.0)).xyz;
    let holeTan = holeWorldRaw - m.normal * dot(holeWorldRaw, m.normal);
    let hLen = length(holeTan);
    if (hLen > 1e-4) {
      let curlDir = holeTan / hLen;
      let curled = m.normal + curlDir * (lipW * 0.68 * (0.75 + 0.5 * nFine));
      m.normal = normalize(curled);
    }
  }
  return m;
}
struct WithVelocity { @location(0) colour: vec4f, @location(1) velocity: vec2f }
// #1141: Early-Z-preserving entry points for intact and crumpled-only mesh cars (zero discard, zero occupancy fetch).
@fragment fn colourSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in, front);
  return display(in, m, front);
}
@fragment fn colourVelSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> WithVelocity {
  let m = material(in, front);
  return WithVelocity(display(in, m, front), motion(in));
}
@fragment fn auxSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in, front);
  let optic = in.tags.x==1u || m.metal>=.6 || in.tags.x==CUT_CORE || dot(m.emission,m.emission)>1e-6;
  return vec4f(select(clamp(m.albedo,vec3f(.25),vec3f(1)),vec3f(1),optic),m.reactive);
}
// Carved/cleaved/reflected entry points with analytic cut planes and coarse 10 cm occupancy culling.
@fragment fn colour(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  return display(in,m,front);
}
@fragment fn colourVel(in: SurfaceVertex,@builtin(front_facing) front: bool) -> WithVelocity {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  return WithVelocity(display(in,m,front),motion(in));
}
@fragment fn aux(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  let optic = in.tags.x==1u || m.metal>=.6 || in.tags.x==CUT_CORE || dot(m.emission,m.emission)>1e-6;
  return vec4f(select(clamp(m.albedo,vec3f(.25),vec3f(1)),vec3f(1),optic),m.reactive);
}
@fragment fn probe(in: SurfaceVertex,@builtin(front_facing) front: bool) {
  let status = occStatus(in,front);
  var m = material(in,front);
  let slot = findProbeSlot(in.position.xy);
  if (slot < 0 || status == 0u) { return; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  let depth = textureLoad(finalDepth,vec2i(in.position.xy),0);
  if (abs(depth-in.position.z)>0.00000018) { return; }
  let terms = shade(in,m,front);
  let source = select(5.0,6.0,in.tags.x==1u);
  probeOut[slot] = ProbeSample(vec4f(m.albedo,m.rough),vec4f(terms.diffuse,source),
    vec4f(terms.coat,m.coat),vec4f(terms.env,1),vec4f(terms.trans,terms.opacity),vec4f(terms.hdr,0),
    vec4f(1,0,f32(in.tags.x),f32(in.tags.z)),vec4f(motion(in),in.position.z,0));
}
`

const dot = (a: V3, b: V3) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
const add = (a: V3, b: V3, bScale = 1): V3 => [a[0]+b[0]*bScale,a[1]+b[1]*bScale,a[2]+b[2]*bScale]
const mul = (a: V3, k: number): V3 => [a[0]*k,a[1]*k,a[2]*k]
const cross = (a: V3, b: V3): V3 => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
const length = (a: V3) => Math.hypot(...a)
const planeNormal = (plane: HeroPlane): V3 => [plane[0],plane[1],plane[2]]
const distance = (plane: HeroPlane, p: V3) => dot(planeNormal(plane),p)+plane[3]

function readHalf(bits: number) {
  const exponent = (bits >> 10) & 31
  const fraction = (bits & 1023) / 1024
  return (bits & 0x8000 ? -1 : 1) * (exponent ? (1 + fraction) * 2 ** (exponent - 15) : fraction * 2 ** -14)
}

function readNormal(v: DataView, i: number): V3 {
  let x = v.getInt16(i+8,true)/32767, y = v.getInt16(i+10,true)/32767
  const z = 1-Math.abs(x)-Math.abs(y)
  if (z < 0) [x,y] = [(1-Math.abs(y))*Math.sign(x || 1),(1-Math.abs(x))*Math.sign(y || 1)]
  return mul([x,y,z],1/Math.hypot(x,y,z))
}

interface CapCorner { readonly rest: V3; readonly support: V3 }
function interpolate(a: CapCorner, b: CapCorner, t: number): CapCorner {
  return { rest: add(a.rest, add(b.rest,a.rest,-1),t), support: add(a.support,add(b.support,a.support,-1),t) }
}
function clipPolygon(poly: CapCorner[], plane: HeroPlane) {
  const out: CapCorner[] = []
  for (const [i,a] of poly.entries()) {
    const b = poly[(i+1)%poly.length], da = distance(plane,a.rest), db = distance(plane,b.rest)
    if (da >= 0) out.push(a)
    if ((da < 0) !== (db < 0)) out.push(interpolate(a,b,da/(da-db)))
  }
  return out
}

const capThickness = (thickness = 1.2) => Math.max(0,Math.min(1.5,thickness))

function makeCaps(mesh: MeshData, planes: readonly HeroPlane[], thickness: number, backWall = false, partMask = HERO_ALL_PARTS): Float32Array<ArrayBuffer> {
  if (!planes.length || thickness <= 0) return new Float32Array()
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const positions: V3[] = []
  const normals: V3[] = []
  for (let i = 0; i < v.byteLength; i += VERTEX_BYTES) {
    positions.push([readHalf(v.getUint16(i,true)),readHalf(v.getUint16(i+2,true)),readHalf(v.getUint16(i+4,true))])
    normals.push(readNormal(v,i))
  }

  const out: number[] = []
  for (const plane of planes) {
    const n = planeNormal(plane), faceNormal = mul(n,-1)
    interface Junction { readonly point: V3; normal: V3 }
    const joints = new Map<string,Junction>()
    const segments = new Map<string,readonly [Junction,Junction]>()
    const keyFor = (p: V3) => p.map(x => Math.round(x*10000)).join(',')
    // Charts and smooth fans duplicate vertices. Weld the intersections in rest space.
    // Only cap exterior body shells along the cleave plane (skip thin interior ENGINE_BAY boxes & wheel liners).
    for (const range of mesh.ranges) {
      // Include exterior glass (`layer === 1`) when sealing a coarse-core `backWall` so a cut through the
      // windshield closes the full perimeter and never leaves road showing through the thrown roof half (#1141).
      if ((!backWall && range.layer === 1) || range.layer === 5 || range.layer === 6) continue
      for (let i = range.first; i < range.first+range.count; i += 3) {
        const ids = [0,1,2].map(k => indices.getUint16((i+k)*2,true))
        const v0Off = ids[0] * VERTEX_BYTES
        const part0 = v.getUint8(v0Off + 19)
        const flags0 = v.getUint8(v0Off + 17)
        if (part0 === HERO_PART_ID.ENGINE_BAY || (flags0 & 4) !== 0 || !((partMask >>> part0) & 1)) continue
        const ds = ids.map(id => distance(plane,positions[id]))
        if (ds.every(d => d >= 0) || ds.every(d => d < 0)) continue
        const edge: { key: string; joint: Junction }[] = []
        for (let j = 0; j < 3; j++) {
          const k = (j+1)%3
          if ((ds[j] < 0) === (ds[k] < 0)) continue
          const a = ids[j], b = ids[k], t = ds[j]/(ds[j]-ds[k])
          const p = add(positions[a],add(positions[b],positions[a],-1),t)
          const normal = add(mul(normals[a],1-t),normals[b],t)
          const key = keyFor(p)
          let joint = joints.get(key)
          if (joint) joint.normal = add(joint.normal,normal)
          else { joint = { point: p, normal }; joints.set(key,joint) }
          edge.push({ key, joint })
        }
        if (edge.length !== 2 || edge[0].key === edge[1].key) continue
        const key = [edge[0].key,edge[1].key].sort().join(':')
        segments.set(key, [edge[0].joint,edge[1].joint])
      }
    }
    const corners = (joint: Junction): readonly [CapCorner, CapCorner] => {
      const inward = add(joint.normal,n,-dot(joint.normal,n))
      const len = length(inward)
      const support = add(joint.point,n,0.55)
      const inset = len > 1e-5 ? add(joint.point,inward,-thickness/len) : joint.point
      return [{ rest: joint.point, support }, { rest: inset, support }]
    }
    let cSum: V3 = [0, 0, 0]
    let cCount = 0
    if (backWall && segments.size > 0) {
      for (const j of joints.values()) { cSum = add(cSum, j.point); cCount++ }
    }
    const recessDepth = 1.4
    const centerRest: V3 = cCount > 0 ? add(mul(cSum, 1 / cCount), n, recessDepth + 0.2) : [0, 0, 0]
    const centerSupport: V3 = cCount > 0 ? add(mul(cSum, 1 / cCount), n, -3.0) : [0, 0, 0]
    const centerCorner: CapCorner = { rest: centerRest, support: centerSupport }
    for (const [a,b] of segments.values()) {
      const [aOuter,aInner] = corners(a), [bOuter,bInner] = corners(b)
      const edge = add(b.point,a.point,-1)
      const strip = add(aInner.rest,a.point,-1)
      const crossV: V3 = [edge[1]*strip[2]-edge[2]*strip[1],edge[2]*strip[0]-edge[0]*strip[2],edge[0]*strip[1]-edge[1]*strip[0]]
      const forward = dot(crossV,faceNormal) >= 0
      let poly = forward
        ? [aOuter,bOuter,bInner,aInner] : [bOuter,aOuter,aInner,bInner]
      for (const other of planes) if (other !== plane) poly = clipPolygon(poly,other)
      for (let i = 1; i + 1 < poly.length; i++) {
        for (const c of [poly[0],poly[i],poly[i+1]]) out.push(...c.rest,...faceNormal,...c.support)
      }
      if (backWall && cCount > 0) {
        // Dark recessed sheared-steel interior backing wall inside the detached front nose cone's cut section
        // (encoded via support offset >= 3.0 so CUT_CORE shades it as dark recessed steel with zero atlas).
        const aBack: CapCorner = { rest: add(aInner.rest, n, recessDepth), support: add(a.point, n, -3.0) }
        const bBack: CapCorner = { rest: add(bInner.rest, n, recessDepth), support: add(b.point, n, -3.0) }
        const aFlange: CapCorner = { rest: aInner.rest, support: add(a.point, n, -3.0) }
        const bFlange: CapCorner = { rest: bInner.rest, support: add(b.point, n, -3.0) }
        const fEdge = add(bBack.rest, aBack.rest, -1)
        const fDepth = add(aBack.rest, aFlange.rest, -1)
        const fNormRaw = cross(fEdge, fDepth)
        const fNormLen = length(fNormRaw)
        const fNorm = fNormLen > 1e-5 ? mul(fNormRaw, (forward ? -1 : 1) / fNormLen) : faceNormal
        let flange = forward ? [aFlange, bFlange, bBack, aBack] : [bFlange, aFlange, aBack, bBack]
        for (const other of planes) if (other !== plane) flange = clipPolygon(flange, other)
        for (let i = 1; i + 1 < flange.length; i++) {
          for (const c of [flange[0], flange[i], flange[i+1]]) out.push(...c.rest, ...fNorm, ...c.support)
        }
        const fanCross = cross(add(bBack.rest, aBack.rest, -1), add(centerRest, aBack.rest, -1))
        let fan = dot(fanCross, faceNormal) >= 0 ? [aBack, bBack, centerCorner] : [bBack, aBack, centerCorner]
        for (const other of planes) if (other !== plane) fan = clipPolygon(fan, other)
        for (let i = 1; i + 1 < fan.length; i++) {
          for (const c of [fan[0], fan[i], fan[i+1]]) out.push(...c.rest, ...faceNormal, ...c.support)
        }
      }
    }
  }
  return Float32Array.from(out)
}

/**
 * Generates 3D torn-metal rim collars and (for coarse-core mesh cars) hull-clamped recessed structural chassis
 * backing walls for non-planar carves (`carve_sphere` blasts, `carve_capsule` lasers/beams, bullet carving, #1146).
 * Uses the same `CUT_CORE` vertex layout (`rest`, `normal`, `support`) as planar `makeCaps`, clipped against any
 * active `planes` so planar Cleave cuts and non-planar craters compose cleanly.
 */
function makeCarveCaps(
  asset: Asset,
  carveMask: Uint8Array,
  carvedBytes: Uint8Array,
  carveBox: readonly [number, number, number, number, number, number],
  live: HeroCrop,
  occScale: number,
  planes: readonly HeroPlane[],
  thickness: number,
  backWall = false,
  partMask = HERO_ALL_PARTS,
): Float32Array<ArrayBuffer> {
  if (thickness <= 0) return new Float32Array()
  const { mesh, backing, solidMask, gridSize: [gw, gh, gd], gridPer, gridOrigin } = asset
  const [sx, sy, sz] = live.size
  const [ox, oy, oz] = live.origin
  const slice = sx * sz, gSlice = gw * gd
  const invOcc = 1 / (occScale || 1)
  const invPer = 1 / (gridPer || 1)
  const gridFactor = invOcc * invPer
  const [gox, goy, goz] = gridOrigin
  const baseSolid = (lx: number, ly: number, lz: number): boolean => {
    const gx = Math.floor((lx + ox + 0.5) * gridFactor + gox)
    const gy = Math.floor((ly + oy + 0.5) * gridFactor + goy)
    const gz = Math.floor((lz + oz + 0.5) * gridFactor + goz)
    return gx >= 0 && gx < gw && gy >= 0 && gy < gh && gz >= 0 && gz < gd && solidMask[gy * gSlice + gz * gw + gx] !== 0
  }
  const backingSolid = (gx: number, gy: number, gz: number): boolean => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < gw && y >= 0 && y < gh && z >= 0 && z < gd && backing[y * gSlice + z * gw + x] !== 0
  }
  const planeClippedCell = (lx: number, ly: number, lz: number): boolean => {
    if (!planes.length) return false
    const rx = (lx + ox + 0.5) * invOcc, ry = (ly + oy + 0.5) * invOcc, rz = (lz + oz + 0.5) * invOcc
    for (let k = 0; k < planes.length; k++) {
      const p = planes[k]
      if (p[0] * rx + p[1] * ry + p[2] * rz + p[3] < 0.25 * invOcc) return true
    }
    return false
  }
  const isCarved = (lx: number, ly: number, lz: number): boolean => {
    if (lx >= 0 && lx < sx && ly >= 0 && ly < sy && lz >= 0 && lz < sz) {
      return carveMask[ly * slice + lz * sx + lx] !== 0
    }
    return baseSolid(lx, ly, lz) && !planeClippedCell(lx, ly, lz)
  }
  // Exact CPU mirror of the fragment shader's `occStatus` + `carvedRimDist` quarter-circle signed distance field,
  // so the 3D torn-metal collar seats flush against the carved silhouette with zero mismatched arcs or wedges.
  const occAt = (lx: number, ly: number, lz: number): number => {
    if (lx < 0 || lx >= sx || ly < 0 || ly >= sy || lz < 0 || lz >= sz) return 0
    return carvedBytes[ly * slice + lz * sx + lx]
  }
  const deformHashJs = (x: number, y: number, z: number): number => {
    const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const deformNoiseJs = (x: number, y: number, z: number): number => {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const fx = x - cx, fy = y - cy, fz = z - cz
    const ex = fx * fx * (3 - 2 * fx), ey = fy * fy * (3 - 2 * fy), ez = fz * fz * (3 - 2 * fz)
    const n000 = deformHashJs(cx, cy, cz), n100 = deformHashJs(cx + 1, cy, cz)
    const n010 = deformHashJs(cx, cy + 1, cz), n110 = deformHashJs(cx + 1, cy + 1, cz)
    const n001 = deformHashJs(cx, cy, cz + 1), n101 = deformHashJs(cx + 1, cy, cz + 1)
    const n011 = deformHashJs(cx, cy + 1, cz + 1), n111 = deformHashJs(cx + 1, cy + 1, cz + 1)
    const nx00 = n000 + (n100 - n000) * ex, nx10 = n010 + (n110 - n010) * ex
    const nx01 = n001 + (n101 - n001) * ex, nx11 = n011 + (n111 - n011) * ex
    const nxy0 = nx00 + (nx10 - nx00) * ey, nxy1 = nx01 + (nx11 - nx01) * ey
    return nxy0 + (nxy1 - nxy0) * ez
  }
  const carveRipJs = (px: number, py: number, pz: number): number =>
    (deformNoiseJs(px * 1.15, py * 1.15, pz * 1.15) - 0.5) * 0.06
    + (deformNoiseJs(px * 2.8, py * 2.8, pz * 2.8) - 0.5) * 0.03
  const signedDistAndGrad = (
    qx: number, qy: number, qz: number, nx: number, ny: number, nz: number,
    px: number, py: number, pz: number,
  ): readonly [number, V3] => {
    let hx = qx, hy = qy, hz = qz
    let cx = Math.floor(hx), cy = Math.floor(hy), cz = Math.floor(hz)
    let v = occAt(cx, cy, cz)
    if (v === 0) {
      const q1x = qx - nx * 0.25, q1y = qy - ny * 0.25, q1z = qz - nz * 0.25
      const c1x = Math.floor(q1x), c1y = Math.floor(q1y), c1z = Math.floor(q1z)
      if (c1x !== cx || c1y !== cy || c1z !== cz) {
        const v1 = occAt(c1x, c1y, c1z)
        if (v1 !== 0) { v = v1; hx = q1x; hy = q1y; hz = q1z; cx = c1x; cy = c1y; cz = c1z }
      }
    }
    if (v === 0) {
      // Inside carved cavity: compute negative distance to nearest alive rim cell for smooth edge interpolation.
      // Outside air (not carved baseline solid) returns NaN so collars are never emitted between outside air and carved holes.
      if (!isCarved(cx, cy, cz)) return [Number.NaN, [0, 1, 0]]
      const fx = Math.max(0, Math.min(1, qx - cx))
      const fy = Math.max(0, Math.min(1, qy - cy))
      const fz = Math.max(0, Math.min(1, qz - cz))
      let dMin = 0.5
      let gx = 0, gy = 0, gz = 0
      if (occAt(cx - 1, cy, cz) !== 0) { const d = fx; if (d < dMin) dMin = d; gx += 1 / (d + 0.08) }
      if (occAt(cx + 1, cy, cz) !== 0) { const d = 1 - fx; if (d < dMin) dMin = d; gx -= 1 / (d + 0.08) }
      if (occAt(cx, cy - 1, cz) !== 0) { const d = fy; if (d < dMin) dMin = d; gy += 1 / (d + 0.08) }
      if (occAt(cx, cy + 1, cz) !== 0) { const d = 1 - fy; if (d < dMin) dMin = d; gy -= 1 / (d + 0.08) }
      if (occAt(cx, cy, cz - 1) !== 0) { const d = fz; if (d < dMin) dMin = d; gz += 1 / (d + 0.08) }
      if (occAt(cx, cy, cz + 1) !== 0) { const d = 1 - fz; if (d < dMin) dMin = d; gz -= 1 / (d + 0.08) }
      return [-Math.max(0.01, dMin), [gx, gy, gz]]
    }
    const mask = (v & 3) === 2 ? (v >> 2) : 0
    if (mask === 0) return [1.0, [0, 1, 0]]
    const fx = Math.max(0, Math.min(1, hx - cx))
    const fy = Math.max(0, Math.min(1, hy - cy))
    const fz = Math.max(0, Math.min(1, hz - cz))
    const dNX = (mask & 1) ? fx : 2, dPX = (mask & 2) ? 1 - fx : 2
    const dNY = (mask & 4) ? fy : 2, dPY = (mask & 8) ? 1 - fy : 2
    const dNZ = (mask & 16) ? fz : 2, dPZ = (mask & 32) ? 1 - fz : 2
    const dX = Math.min(dNX, dPX), dY = Math.min(dNY, dPY), dZ = Math.min(dNZ, dPZ)
    let d = Math.min(dX, dY, dZ)
    const cx0 = Math.max(0.5 - dX, 0), cy0 = Math.max(0.5 - dY, 0), cz0 = Math.max(0.5 - dZ, 0)
    const cLen = Math.hypot(cx0, cy0, cz0)
    if (cLen > 1e-4) d = 0.5 - cLen
    let gx = 0, gy = 0, gz = 0
    if (mask & 1) gx -= 1 / (dNX + 0.08)
    if (mask & 2) gx += 1 / (dPX + 0.08)
    if (mask & 4) gy -= 1 / (dNY + 0.08)
    if (mask & 8) gy += 1 / (dPY + 0.08)
    if (mask & 16) gz -= 1 / (dNZ + 0.08)
    if (mask & 32) gz += 1 / (dPZ + 0.08)
    return [d + carveRipJs(px, py, pz), [gx, gy, gz]]
  }
  interface SubV { readonly p: V3; readonly n: V3; readonly s: V3 }
  const scalarAt = (v0: SubV): number =>
    signedDistAndGrad(
      v0.s[0] * occScale - ox, v0.s[1] * occScale - oy, v0.s[2] * occScale - oz,
      v0.n[0], v0.n[1], v0.n[2],
      v0.p[0], v0.p[1], v0.p[2],
    )[0]

  const out: number[] = []
  const emitClippedQuad = (corners: CapCorner[], normal: V3) => {
    let poly = corners
    for (const pl of planes) {
      poly = clipPolygon(poly, pl)
      if (poly.length < 3) return
    }
    for (let i = 1; i + 1 < poly.length; i++) {
      for (const c of [poly[0], poly[i], poly[i + 1]]) out.push(...c.rest, ...normal, ...c.support)
    }
  }

  // Part A: 3D extruded torn-metal sheet-thickness collar along the smooth non-planar carved contour on the exterior shell.
  const padRest = 1.6 * invOcc
  const rMinX = (carveBox[0] + ox) * invOcc - padRest
  const rMinY = (carveBox[1] + oy) * invOcc - padRest
  const rMinZ = (carveBox[2] + oz) * invOcc - padRest
  const rMaxX = (carveBox[3] + 1 + ox) * invOcc + padRest
  const rMaxY = (carveBox[4] + 1 + oy) * invOcc + padRest
  const rMaxZ = (carveBox[5] + 1 + oz) * invOcc + padRest
  const maxSubEdge = Math.max(0.55 * invOcc, 0.55)
  const collarDepth = Math.max(thickness, 1.35)
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vCount = v.byteLength / VERTEX_BYTES
  const posCache = new Float32Array(vCount * 3)
  const nrmCache = new Float32Array(vCount * 3)
  const depthCache = new Float32Array(vCount).fill(-1)
  const maxCarveOutFloats = DEVICE === 'phone' ? 36_000 * (CAP_VERTEX_BYTES / 4) : Infinity
  const carveSubDepth = DEVICE === 'phone' ? 2 : 5
  try {
  for (let i = 0; i < vCount; i++) {
    const o = i * VERTEX_BYTES
    posCache[i * 3] = readHalf(v.getUint16(o, true))
    posCache[i * 3 + 1] = readHalf(v.getUint16(o + 2, true))
    posCache[i * 3 + 2] = readHalf(v.getUint16(o + 4, true))
    const n = readNormal(v, o)
    nrmCache[i * 3] = n[0]; nrmCache[i * 3 + 1] = n[1]; nrmCache[i * 3 + 2] = n[2]
  }
  const depthOfVertex = (id: number): number => {
    let d = depthCache[id]
    if (d >= 0) return d
    const px = posCache[id * 3], py = posCache[id * 3 + 1], pz = posCache[id * 3 + 2]
    const nx = nrmCache[id * 3], ny = nrmCache[id * 3 + 1], nz = nrmCache[id * 3 + 2]
    d = Math.max(0, heroBackingStep(backingSolid, px * invPer + gox, py * invPer + goy, pz * invPer + goz, nx, ny, nz)) * 0.25 * gridPer
    depthCache[id] = d
    return d
  }

  const lerpSubV = (u: SubV, w: SubV, t: number): SubV => {
    const rawN = add(mul(u.n, 1 - t), w.n, t)
    const nl = length(rawN)
    return {
      p: [u.p[0] + (w.p[0] - u.p[0]) * t, u.p[1] + (w.p[1] - u.p[1]) * t, u.p[2] + (w.p[2] - u.p[2]) * t],
      n: nl > 1e-5 ? mul(rawN, 1 / nl) : u.n,
      s: [u.s[0] + (w.s[0] - u.s[0]) * t, u.s[1] + (w.s[1] - u.s[1]) * t, u.s[2] + (w.s[2] - u.s[2]) * t],
    }
  }
  const processTri = (a: SubV, b: SubV, c: SubV, depthLeft: number) => {
    if (out.length >= maxCarveOutFloats) return
    const minX = Math.min(a.p[0], b.p[0], c.p[0]), maxX = Math.max(a.p[0], b.p[0], c.p[0])
    if (maxX < rMinX || minX > rMaxX) return
    const minY = Math.min(a.p[1], b.p[1], c.p[1]), maxY = Math.max(a.p[1], b.p[1], c.p[1])
    if (maxY < rMinY || minY > rMaxY) return
    const minZ = Math.min(a.p[2], b.p[2], c.p[2]), maxZ = Math.max(a.p[2], b.p[2], c.p[2])
    if (maxZ < rMinZ || minZ > rMaxZ) return
    if (depthLeft > 0) {
      const eAB = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2])
      const eBC = Math.hypot(c.p[0] - b.p[0], c.p[1] - b.p[1], c.p[2] - b.p[2])
      const eCA = Math.hypot(a.p[0] - c.p[0], a.p[1] - c.p[1], a.p[2] - c.p[2])
      const maxE = Math.max(eAB, eBC, eCA)
      if (maxE > maxSubEdge) {
        if (eAB >= eBC && eAB >= eCA) {
          const m = lerpSubV(a, b, 0.5)
          processTri(a, m, c, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
        } else if (eBC >= eCA) {
          const m = lerpSubV(b, c, 0.5)
          processTri(a, b, m, depthLeft - 1); processTri(a, m, c, depthLeft - 1)
        } else {
          const m = lerpSubV(c, a, 0.5)
          processTri(a, b, m, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
        }
        return
      }
    }
    const verts = [a, b, c] as const
    const ds = [scalarAt(a), scalarAt(b), scalarAt(c)]
    const fin = [Number.isFinite(ds[0]), Number.isFinite(ds[1]), Number.isFinite(ds[2])] as const
    const finCount = (fin[0] ? 1 : 0) + (fin[1] ? 1 : 0) + (fin[2] ? 1 : 0)
    if (finCount < 2) return
    const pts: SubV[] = []
    if (finCount === 3) {
      if (ds[0] < 0 && ds[1] < 0 && ds[2] < 0) return
      if (ds[0] >= 0 && ds[1] >= 0 && ds[2] >= 0) {
        // A small triangle below maxSubEdge can still clip a corner of a removed cell between two covered vertices.
        // Check midpoints of cross-cell edges before rejecting an all-covered leaf.
        if (depthLeft > 0) {
          const sameCell = (u: SubV, w: SubV) =>
            Math.floor(u.s[0] * occScale - ox) === Math.floor(w.s[0] * occScale - ox)
            && Math.floor(u.s[1] * occScale - oy) === Math.floor(w.s[1] * occScale - oy)
            && Math.floor(u.s[2] * occScale - oz) === Math.floor(w.s[2] * occScale - oz)
          if (!sameCell(a, b)) {
            const m = lerpSubV(a, b, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, m, c, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
              return
            }
          }
          if (!sameCell(b, c)) {
            const m = lerpSubV(b, c, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, b, m, depthLeft - 1); processTri(a, m, c, depthLeft - 1)
              return
            }
          }
          if (!sameCell(c, a)) {
            const m = lerpSubV(c, a, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, b, m, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
              return
            }
          }
        }
        return
      }
      for (let j = 0; j < 3; j++) {
        const k = (j + 1) % 3
        if ((ds[j] < 0) === (ds[k] < 0)) continue
        const t = ds[j] / (ds[j] - ds[k])
        pts.push(lerpSubV(verts[j], verts[k], t))
      }
    } else {
      // One vertex lies in outside air (NaN): preserve the valid carve crossing if the other two straddle alive/carved,
      // terminating the collar cleanly where the alive shell ends along the (alive, outside-air) edge.
      const airIdx = !fin[0] ? 0 : !fin[1] ? 1 : 2
      const i0 = (airIdx + 1) % 3, i1 = (airIdx + 2) % 3
      if ((ds[i0] < 0) === (ds[i1] < 0)) return
      const aliveIdx = ds[i0] >= 0 ? i0 : i1
      const carvedIdx = ds[i0] < 0 ? i0 : i1
      const tCross = ds[aliveIdx] / (ds[aliveIdx] - ds[carvedIdx])
      pts.push(lerpSubV(verts[aliveIdx], verts[carvedIdx], tCross))
      let lo = 0, hi = 1
      for (let step = 0; step < 4; step++) {
        const mid = (lo + hi) * 0.5
        const sv = scalarAt(lerpSubV(verts[aliveIdx], verts[airIdx], mid))
        if (Number.isFinite(sv) && sv >= 0) lo = mid; else hi = mid
      }
      pts.push(lerpSubV(verts[aliveIdx], verts[airIdx], (lo + hi) * 0.5))
    }
    if (pts.length !== 2) return
    const p0 = pts[0], p1 = pts[1]
    const seg = add(p1.p, p0.p, -1)
    if (length(seg) < 1e-4) return
    const avgNRaw = add(p0.n, p1.n)
    const avgNLen = length(avgNRaw)
    const avgN = avgNLen > 1e-5 ? mul(avgNRaw, 1 / avgNLen) : p0.n
    const midP: V3 = [(p0.p[0] + p1.p[0]) * 0.5, (p0.p[1] + p1.p[1]) * 0.5, (p0.p[2] + p1.p[2]) * 0.5]
    const midS: V3 = [(p0.s[0] + p1.s[0]) * 0.5, (p0.s[1] + p1.s[1]) * 0.5, (p0.s[2] + p1.s[2]) * 0.5]
    const [, grad] = signedDistAndGrad(
      midS[0] * occScale - ox, midS[1] * occScale - oy, midS[2] * occScale - oz,
      avgN[0], avgN[1], avgN[2],
      midP[0], midP[1], midP[2],
    )
    const holeTanRaw = add(grad, avgN, -dot(grad, avgN))
    const holeTanLen = length(holeTanRaw)
    const holeDir = holeTanLen > 1e-4 ? mul(holeTanRaw, 1 / holeTanLen) : [0, 1, 0] as V3
    // Tuck outer edge slightly beneath the surviving exterior rim so organic noise ripples leave zero pinholes,
    // then curl the inner edge subtly into the cavity like blast-torn sheet steel.
    const lipOut0 = add(add(p0.p, p0.n, -0.04), holeDir, -0.14)
    const lipOut1 = add(add(p1.p, p1.n, -0.04), holeDir, -0.14)
    const lipIn0 = add(add(p0.p, p0.n, -collarDepth), holeDir, collarDepth * 0.14)
    const lipIn1 = add(add(p1.p, p1.n, -collarDepth), holeDir, collarDepth * 0.14)
    const edgeA = add(lipOut1, lipOut0, -1)
    const edgeB = add(lipIn0, lipOut0, -1)
    const rawWallN = cross(edgeA, edgeB)
    const wallNLen = length(rawWallN)
    const flip = wallNLen > 1e-5 && dot(rawWallN, holeDir) < 0
    const wallN = wallNLen > 1e-5 ? mul(rawWallN, (flip ? -1 : 1) / wallNLen) : holeDir
    // Keep both support offsets on the same inward side so length(rest - support) increases monotonically from
    // outer torn steel lip (~2.15 -> bright sheared steel) to inner recessed edge (~3.6 -> dark charred steel).
    const c0Out: CapCorner = { rest: lipOut0, support: add(lipOut0, p0.n, -2.15) }
    const c1Out: CapCorner = { rest: lipOut1, support: add(lipOut1, p1.n, -2.15) }
    const c0In: CapCorner = { rest: lipIn0, support: add(lipIn0, p0.n, -3.6) }
    const c1In: CapCorner = { rest: lipIn1, support: add(lipIn1, p1.n, -3.6) }
    emitClippedQuad(flip ? [c1Out, c0Out, c0In, c1In] : [c0Out, c1Out, c1In, c0In], wallN)
  }

  for (const range of mesh.ranges) {
    if (range.layer === 1 || range.layer === 5 || range.layer === 6) continue
    for (let i = range.first; i < range.first + range.count; i += 3) {
      const i0 = indices.getUint16(i * 2, true)
      const o0 = i0 * VERTEX_BYTES
      const part0 = v.getUint8(o0 + 19)
      const flags0 = v.getUint8(o0 + 17)
      if (part0 === HERO_PART_ID.ENGINE_BAY || (flags0 & 4) !== 0 || !((partMask >>> part0) & 1)) continue
      const i1 = indices.getUint16((i + 1) * 2, true)
      const i2 = indices.getUint16((i + 2) * 2, true)
      const x0 = posCache[i0 * 3], y0 = posCache[i0 * 3 + 1], z0 = posCache[i0 * 3 + 2]
      const x1 = posCache[i1 * 3], y1 = posCache[i1 * 3 + 1], z1 = posCache[i1 * 3 + 2]
      const x2 = posCache[i2 * 3], y2 = posCache[i2 * 3 + 1], z2 = posCache[i2 * 3 + 2]
      if (Math.max(x0, x1, x2) < rMinX || Math.min(x0, x1, x2) > rMaxX
        || Math.max(y0, y1, y2) < rMinY || Math.min(y0, y1, y2) > rMaxY
        || Math.max(z0, z1, z2) < rMinZ || Math.min(z0, z1, z2) > rMaxZ) continue
      const n0: V3 = [nrmCache[i0 * 3], nrmCache[i0 * 3 + 1], nrmCache[i0 * 3 + 2]]
      const n1: V3 = [nrmCache[i1 * 3], nrmCache[i1 * 3 + 1], nrmCache[i1 * 3 + 2]]
      const n2: V3 = [nrmCache[i2 * 3], nrmCache[i2 * 3 + 1], nrmCache[i2 * 3 + 2]]
      const d0 = depthOfVertex(i0), d1 = depthOfVertex(i1), d2 = depthOfVertex(i2)
      processTri(
        { p: [x0, y0, z0], n: n0, s: [x0 - n0[0] * d0, y0 - n0[1] * d0, z0 - n0[2] * d0] },
        { p: [x1, y1, z1], n: n1, s: [x1 - n1[0] * d1, y1 - n1[1] * d1, z1 - n1[2] * d1] },
        { p: [x2, y2, z2], n: n2, s: [x2 - n2[0] * d2, y2 - n2[1] * d2, z2 - n2[2] * d2] },
        carveSubDepth,
      )
    }
  }

  // Part B (coarse-core mesh cars): watertight recessed dark structural chassis backing walls on surviving coarse
  // cells directly behind the non-planar carved cavity, clamped inside the hull so they never poke through paint.
  if (backWall) {
    // Compute exterior mesh rest AABB so chassis backing never pokes beyond the outer shell bounds.
    let mMinX = Infinity, mMinY = Infinity, mMinZ = Infinity
    let mMaxX = -Infinity, mMaxY = -Infinity, mMaxZ = -Infinity
    for (let i = 0; i < vCount; i++) {
      const px = posCache[i * 3], py = posCache[i * 3 + 1], pz = posCache[i * 3 + 2]
      if (px < mMinX) mMinX = px; if (px > mMaxX) mMaxX = px
      if (py < mMinY) mMinY = py; if (py > mMaxY) mMaxY = py
      if (pz < mMinZ) mMinZ = pz; if (pz > mMaxZ) mMaxZ = pz
    }
    const hullPad = 0.6
    const clampAxis = (val: number, lo: number, hi: number): number =>
      hi - lo > hullPad * 2 ? Math.max(lo + hullPad, Math.min(hi - hullPad, val)) : val
    const clampHull = (v3: V3): V3 => [
      clampAxis(v3[0], mMinX, mMaxX),
      clampAxis(v3[1], mMinY, mMaxY),
      clampAxis(v3[2], mMinZ, mMaxZ),
    ]
    const FACES: readonly { readonly dir: V3; readonly u: V3; readonly v: V3 }[] = [
      { dir: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
      { dir: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
      { dir: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
      { dir: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
      { dir: [0, 0, -1], u: [0, 1, 0], v: [1, 0, 0] },
      { dir: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    ]
    const x0 = Math.max(0, carveBox[0] - 1), x1 = Math.min(sx - 1, carveBox[3] + 1)
    const y0 = Math.max(0, carveBox[1] - 1), y1 = Math.min(sy - 1, carveBox[4] + 1)
    const z0 = Math.max(0, carveBox[2] - 1), z1 = Math.min(sz - 1, carveBox[5] + 1)
    const cornerSigns: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]]
    for (let y = y0; y <= y1; y++) {
      const yOff = y * slice
      for (let z = z0; z <= z1; z++) {
        const row = yOff + z * sx
        for (let x = x0; x <= x1; x++) {
          const val = carvedBytes[row + x]
          if ((val & 3) !== 2) continue
          const faceMask = val >> 2
          if (faceMask === 0) continue
          for (let f = 0; f < 6; f++) {
            if (((faceMask >>> f) & 1) === 0) continue
            const { dir, u, v: vAxis } = FACES[f]
            // Sit flush on the exact coarse cell face (0.5) so adjacent and perpendicular backing quads join watertight with zero pinholes.
            const cx = x + 0.5 + dir[0] * 0.50
            const cy = y + 0.5 + dir[1] * 0.50
            const cz = z + 0.5 + dir[2] * 0.50
            const quad: CapCorner[] = []
            for (const [su, sv] of cornerSigns) {
              const uAir = !baseSolid(x + u[0] * su, y + u[1] * su, z + u[2] * su)
                || !baseSolid(x + dir[0] + u[0] * su, y + dir[1] + u[1] * su, z + dir[2] + u[2] * su)
              const vAir = !baseSolid(x + vAxis[0] * sv, y + vAxis[1] * sv, z + vAxis[2] * sv)
                || !baseSolid(x + dir[0] + vAxis[0] * sv, y + dir[1] + vAxis[1] * sv, z + dir[2] + vAxis[2] * sv)
              // Full 0.51 overlap on interior corners for watertight backing; tuck corners bordering outside air safely inside the hull.
              const uSpan = uAir ? 0.28 : 0.51
              const vSpan = vAir ? 0.28 : 0.51
              const dInset = (uAir || vAir) ? 0.14 : 0.0
              const rx = (cx + u[0] * su * uSpan + vAxis[0] * sv * vSpan - dir[0] * dInset + ox) * invOcc
              const ry = (cy + u[1] * su * uSpan + vAxis[1] * sv * vSpan - dir[1] * dInset + oy) * invOcc
              const rz = (cz + u[2] * su * uSpan + vAxis[2] * sv * vSpan - dir[2] * dInset + oz) * invOcc
              const rest = clampHull([rx, ry, rz])
              // Support offset >= 4.0 shades as recessed dark charred structural chassis steel in CUT_CORE.
              quad.push({ rest, support: [rest[0] - dir[0] * 4.5, rest[1] - dir[1] * 4.5, rest[2] - dir[2] * 4.5] })
            }
            const e1 = add(quad[1].rest, quad[0].rest, -1)
            const e2 = add(quad[2].rest, quad[0].rest, -1)
            const nCross = cross(e1, e2)
            if (length(nCross) < 1e-4) continue
            emitClippedQuad(dot(nCross, dir) >= 0 ? quad : [quad[0], quad[3], quad[2], quad[1]], dir)
          }
        }
      }
    }
  }
  return Float32Array.from(out)
  } finally {
    releaseBuffer(posCache.buffer)
    releaseBuffer(nrmCache.buffer)
    releaseBuffer(depthCache.buffer)
  }
}

/** Per-lineage fine-cell thermal dose. Positions and sigma are in original primary fine cells. */
export interface HeroHit {
  triangle: number | null
  rest: [number, number, number]
  uv: [number, number]
  layer: number
  subrole: number
  instanceId: HeroSkin['id']
  distanceCells: number
}

function pickAsset(
  asset: Asset,
  instance: HeroInstance,
  eye: V3,
  direction: V3,
  maxDistance: number,
  cachedLive?: SkinState['live'],
): HeroHit | undefined {
  const { mesh, backing, size: [w, h, d], gridSize: [gw, gh, gd], gridPer, gridOrigin } = asset
  const planes = normalizePlanes(instance.planes ?? [])
  const restOrigin = instance.deformOrigin ?? [0, 0, 0], scale = instance.deformScale ?? 1
  const m = instance.worldMat
  const transform = (p: V3, layer: number, subrole: number, part: number): V3 => {
    const [x, y, z] = heroPickMove(instance.deform, p, layer, subrole, part, restOrigin, scale)
    return [m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14]]
  }
  const live = instance.live
  const liveScale = live?.scale ?? 1
  const planesKey = planes.length ? planes.map(p => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';') : ''
  const liveCarved = live
    ? (cachedLive && cachedLive.grid === live && cachedLive.revision === live.revision
        && Math.abs(cachedLive.scale - liveScale) < 1e-6 && cachedLive.planesKey === planesKey && cachedLive.carvedBytes
        ? { bytes: cachedLive.carvedBytes, hasNonPlanarCarve: cachedLive.hasNonPlanarCarve, carveMask: cachedLive.carveMask, carveBox: cachedLive.carveBox }
        : buildCarvedOccupancy(live, asset, liveScale, planes))
    : null
  const deformHashPick = (x: number, y: number, z: number): number => {
    const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const deformNoisePick = (x: number, y: number, z: number): number => {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const fx = x - cx, fy = y - cy, fz = z - cz
    const ex = fx * fx * (3 - 2 * fx), ey = fy * fy * (3 - 2 * fy), ez = fz * fz * (3 - 2 * fz)
    const n000 = deformHashPick(cx, cy, cz), n100 = deformHashPick(cx + 1, cy, cz)
    const n010 = deformHashPick(cx, cy + 1, cz), n110 = deformHashPick(cx + 1, cy + 1, cz)
    const n001 = deformHashPick(cx, cy, cz + 1), n101 = deformHashPick(cx + 1, cy, cz + 1)
    const n011 = deformHashPick(cx, cy + 1, cz + 1), n111 = deformHashPick(cx + 1, cy + 1, cz + 1)
    const nx00 = n000 + (n100 - n000) * ex, nx10 = n010 + (n110 - n010) * ex
    const nx01 = n001 + (n101 - n001) * ex, nx11 = n011 + (n111 - n011) * ex
    const nxy0 = nx00 + (nx10 - nx00) * ey, nxy1 = nx01 + (nx11 - nx01) * ey
    return nxy0 + (nxy1 - nxy0) * ez
  }
  const liveCarvedCovered = (sup: V3, norm: V3, pt: V3, layer: number): boolean => {
    if (!live || !liveCarved) return true
    const [sx, sy, sz] = live.size
    const [ox, oy, oz] = live.origin
    const slice = sx * sz
    const at = (cx: number, cy: number, cz: number): number =>
      cx >= 0 && cx < sx && cy >= 0 && cy < sy && cz >= 0 && cz < sz ? liveCarved.bytes[cy * slice + cz * sx + cx] : 0
    const qx = sup[0] * liveScale - ox, qy = sup[1] * liveScale - oy, qz = sup[2] * liveScale - oz
    let hx = qx, hy = qy, hz = qz
    let cx = Math.floor(hx), cy = Math.floor(hy), cz = Math.floor(hz)
    let hitV = at(cx, cy, cz)
    if (hitV === 0) {
      const q1x = qx - norm[0] * 0.25, q1y = qy - norm[1] * 0.25, q1z = qz - norm[2] * 0.25
      const c1x = Math.floor(q1x), c1y = Math.floor(q1y), c1z = Math.floor(q1z)
      if (c1x !== cx || c1y !== cy || c1z !== cz) {
        hitV = at(c1x, c1y, c1z)
        hx = q1x; hy = q1y; hz = q1z; cx = c1x; cy = c1y; cz = c1z
      }
    }
    if (hitV === 0) return false
    if ((hitV & 3) === 2 && (hitV >> 2) !== 0 && layer !== 1) {
      const mask = hitV >> 2
      const fx = Math.max(0, Math.min(1, hx - cx))
      const fy = Math.max(0, Math.min(1, hy - cy))
      const fz = Math.max(0, Math.min(1, hz - cz))
      const dNX = (mask & 1) ? fx : 2, dPX = (mask & 2) ? 1 - fx : 2
      const dNY = (mask & 4) ? fy : 2, dPY = (mask & 8) ? 1 - fy : 2
      const dNZ = (mask & 16) ? fz : 2, dPZ = (mask & 32) ? 1 - fz : 2
      const dX = Math.min(dNX, dPX), dY = Math.min(dNY, dPY), dZ = Math.min(dNZ, dPZ)
      let dRim = Math.min(dX, dY, dZ)
      const cx0 = Math.max(0.5 - dX, 0), cy0 = Math.max(0.5 - dY, 0), cz0 = Math.max(0.5 - dZ, 0)
      const cLen = Math.hypot(cx0, cy0, cz0)
      if (cLen > 1e-4) dRim = 0.5 - cLen
      const rip = (deformNoisePick(pt[0] * 1.15, pt[1] * 1.15, pt[2] * 1.15) - 0.5) * 0.06
        + (deformNoisePick(pt[0] * 2.8, pt[1] * 2.8, pt[2] * 2.8) - 0.5) * 0.03
      if (dRim + rip < 0) return false
    }
    return true
  }
  const invPer = 1 / (gridPer || 1)
  const backingSolid = (gx: number, gy: number, gz: number) => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < gw && y >= 0 && y < gh && z >= 0 && z < gd && backing[(y * gd + z) * gw + x] !== 0
  }
  const backingDepthOf = (p: V3, n: V3): number => Math.max(0, heroBackingStep(backingSolid,
    p[0] * invPer + gridOrigin[0], p[1] * invPer + gridOrigin[1], p[2] * invPer + gridOrigin[2], n[0], n[1], n[2])) * 0.25 * gridPer
  const partMask = (instance.partMask ?? HERO_ALL_PARTS) >>> 0
  const shellOpened = gridPer > 1 && (planes.length > 0 || Boolean(live) || ((partMask & HERO_BODY_PANEL_MASK) !== HERO_BODY_PANEL_MASK))
  const ray = mul(direction, 1 / (Math.hypot(...direction) || 1))
  type Vertex = { p: V3; q: V3; n: V3; uv: readonly [number, number]; support: V3; flags: number; part: number }
  let hit: HeroHit | undefined
  let best = maxDistance
  const test = (a: Vertex, b: Vertex, c: Vertex, layer: number, subrole: number, triangle: number | null) => {
    const e = add(b.q, a.q, -1), f = add(c.q, a.q, -1)
    const perpendicular = cross(ray, f)
    const det = dot(e, perpendicular)
    if (Math.abs(det) < 1e-9 || (det < 0 && layer !== 1 && layer !== 5 && layer !== HERO_CUT_CORE && !instance.ejected && !shellOpened && !(a.flags & 4))) return
    const rel = add(eye, a.q, -1), q = cross(rel, e)
    const u = dot(rel, perpendicular) / det, v = dot(ray, q) / det
    if (u < 0 || v < 0 || u + v > 1) return
    const distance = dot(f, q) / det
    if (distance <= 0 || distance >= best) return
    const interp = (p: V3, r: V3, s: V3) => add(add(mul(p, 1-u-v), r, u), s, v)
    const point = interp(a.p, b.p, c.p)
    if (planes.slice(-4).some(plane => dot(planeNormal(plane), point) + plane[3] < -.0001)) return
    const cropExempt = layer !== HERO_CUT_CORE && heroCropExempt(layer, subrole, a.part, a.flags)
    const skipOccupancy = (layer === HERO_CUT_CORE)
      || (!!instance.ejected && partMask !== HERO_ALL_PARTS && layer !== HERO_CUT_CORE)
      || cropExempt
    if (skipOccupancy) {
      if (layer === HERO_CUT_CORE) {
        if (point[0] < -0.5 || point[1] < -0.5 || point[2] < -0.5 || point[0] > w + 0.5 || point[1] > h + 0.5 || point[2] > d + 0.5) return
        if (live) {
          const [sx, sy, sz] = live.size
          const pad = liveScale < 0.99 ? 0.75 : 2
          const ox = point[0] * liveScale - live.origin[0], oy = point[1] * liveScale - live.origin[1], oz = point[2] * liveScale - live.origin[2]
          if (ox < -pad || oy < -pad || oz < -pad || ox > sx + pad || oy > sy + pad || oz > sz + pad) return
        }
      } else if (cropExempt && live) {
        const [sx, sy, sz] = live.size
        const ox = Math.floor(point[0] * liveScale - live.origin[0]), oy = Math.floor(point[1] * liveScale - live.origin[1]), oz = Math.floor(point[2] * liveScale - live.origin[2])
        if (ox < 0 || ox >= sx || oy < 0 || oy >= sy || oz < 0 || oz >= sz) return
      }
    } else if (live) {
      const sup = interp(a.support, b.support, c.support)
      const norm = interp(a.n, b.n, c.n)
      if (!liveCarvedCovered(sup, norm, point, layer)) return
    }
    best = distance
    hit = { triangle, rest: [...point], uv: [a.uv[0]*(1-u-v)+b.uv[0]*u+c.uv[0]*v, a.uv[1]*(1-u-v)+b.uv[1]*u+c.uv[1]*v],
      layer, subrole, instanceId: instance.skin.id, distanceCells: distance }
  }
  const bytes = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vertices: Vertex[] = []
  for (let i = 0; i < bytes.byteLength; i += VERTEX_BYTES) {
    const p: V3 = [readHalf(bytes.getUint16(i, true)), readHalf(bytes.getUint16(i+2, true)), readHalf(bytes.getUint16(i+4, true))]
    let x = Math.max(-1, bytes.getInt16(i+8, true)/32767), y = Math.max(-1, bytes.getInt16(i+10, true)/32767)
    const z = 1-Math.abs(x)-Math.abs(y)
    if (z < 0) [x,y] = [(1-Math.abs(y))*Math.sign(x || 1), (1-Math.abs(x))*Math.sign(y || 1)]
    const n = mul([x,y,z], 1/Math.hypot(x,y,z))
    const depth = backingDepthOf(p, n)
    vertices.push({ p, q: transform(p, bytes.getUint8(i+16), bytes.getUint8(i+18), bytes.getUint8(i+19)), support: add(p, n, -depth), n,
      uv: [bytes.getUint16(i+12, true)/65535, bytes.getUint16(i+14, true)/65535], flags: bytes.getUint8(i+17), part: bytes.getUint8(i+19) })
  }
  for (const range of mesh.ranges) for (let i = range.first; i < range.first + range.count; i += 3) {
    const a = vertices[indices.getUint16(i*2, true)]!
    if (!((partMask >>> a.part) & 1)) continue
    test(a, vertices[indices.getUint16(i*2+2, true)]!, vertices[indices.getUint16(i*2+4, true)]!,
      range.layer, range.subrole, i/3)
  }
  const backWall = asset.gridPer > 1 || (!!instance.ejected && (instance.hasEngineBay ?? mesh.hasEngineBay))
  const thick = capThickness(instance.sheetThickness)
  const testCapStream = (caps: Float32Array) => {
    const cap = (i: number): Vertex => {
      const p: V3 = [caps[i], caps[i+1], caps[i+2]]
      return { p, q: transform(p, HERO_CUT_CORE, 0, 0), support: [caps[i+6], caps[i+7], caps[i+8]], n: [caps[i+3], caps[i+4], caps[i+5]], uv: [0, 0], flags: 0, part: 0 }
    }
    for (let i = 0; i < caps.length; i += 27) test(cap(i), cap(i+9), cap(i+18), HERO_CUT_CORE, 0, null)
  }
  if (planes.length) {
    testCapStream(makeCaps(mesh, planes, thick, backWall, partMask))
  }
  if (live && liveCarved?.hasNonPlanarCarve && liveCarved.carveMask && liveCarved.carveBox) {
    testCapStream(makeCarveCaps(asset, liveCarved.carveMask, liveCarved.bytes, liveCarved.carveBox, live, liveScale, planes, thick, backWall, partMask))
  }
  return hit
}

export class HeroHeat {
  /** Backing 3D grid resolution (coarse 10 cm for hero vehicles, or 1:1 when `scale === 1`). */
  readonly size: V3
  /** Rest-space dimensions in HMS1 coordinates. */
  readonly restSize: V3
  /** Rest units per heat-grid texel (`4` on coarse 10 cm hero cars; `1` by default). */
  readonly scale: number
  private bytes?: Uint8Array<ArrayBuffer>
  private exposure?: Float32Array<ArrayBuffer>
  private blastSeeded = false
  /** The source that burns on (`burn`): where it is, the seconds each slab is owed, the strength that last filled each, and the slab laid next. */
  private burning?: { readonly at: readonly [number, number, number, number]; readonly owed: Float32Array; readonly full: Float32Array; next: number }
  /** Blows' deposits owed (`owe`), oldest first: each row of each laid in that order, a third of its rows a frame (`settle`). */
  private owed: Owed[] = []
  /** The rows changed since `takeDirty`. */
  private dirtyFrom = Infinity
  private dirtyTo = -Infinity
  revision = 0

  constructor(restSize: V3, scale = 1) {
    this.restSize = [...restSize]
    this.scale = scale > 0 ? scale : 1
    this.size = [
      Math.max(1, Math.ceil(restSize[0] / this.scale)),
      Math.max(1, Math.ceil(restSize[1] / this.scale)),
      Math.max(1, Math.ceil(restSize[2] / this.scale)),
    ]
  }

  private toGrid(rest: V3): V3 {
    const s = this.scale
    return s === 1 ? rest : [rest[0] / s, rest[1] / s, rest[2] / s]
  }

  /** Absent until the first deposit. Healthy lineages only need the shared dummy texture. */
  get values() { return this.bytes }

  /** Detaches backing buffers when a hero lineage is retired so phone ArrayBuffer backing drops immediately (#544). */
  release(): void {
    releaseBuffer(this.bytes?.buffer)
    releaseBuffer(this.exposure?.buffer)
    this.bytes = undefined
    this.exposure = undefined
    this.burning = undefined
    this.owed.length = 0
  }

  at(rest: V3): number {
    this.payOwed(0,this.size[1])
    const g = this.toGrid(rest)
    const [x,y,z] = g.map(Math.floor), [sx,sy,sz] = this.size
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return 0
    return (this.bytes?.[(y*sz+z)*sx+x] ?? 0)/255
  }

  /** The hulk and its ejected panels inherit one uniform charred wreck floor plus localized hotter blast zones in the original rest grid. */
  seedBlast(front: number): void {
    if (this.blastSeeded) return
    this.blastSeeded = true
    const [sx,sy,sz] = this.size
    const n = sx * sy * sz
    const values = this.bytes ??= new Uint8Array(n)
    const dose = this.exposure ??= new Float32Array(n)
    // Continuous >= 0.88 base char floor across the entire grid so zero uncharred paint islands or boundary specks remain.
    const floorDose = 0.88
    const floorByte = Math.round(floorDose * 255)
    for (let i = 0; i < n; i++) {
      if (dose[i] < floorDose) dose[i] = floorDose
      if (values[i] < floorByte) values[i] = floorByte
    }
    this.revision++
    const axis = front >= 2 ? 2 : 0
    const across = 2-axis
    const span = this.restSize[axis]
    const deposit = (long: number, height: number, side: number, radius: number, gain: number) => {
      const center: [number,number,number] = [0,this.restSize[1]*height,0]
      center[axis] = span*((front & 1) ? 1-long : long)
      center[across] = this.restSize[across]*side
      this.deposit(center,span*radius,1,gain)
    }
    deposit(.79,.48,.5,.34,1.25)
    deposit(.52,.82,.30,.32,1.08)
    deposit(.28,.57,.69,.38,1.14)
    deposit(.12,.32,.38,.32,1.06)
  }

  /**
   * Integrate simulated exposure, keeping the strongest local Gaussian contribution: each cell rises by its share of
   * the Gaussian for each second, up to that share (or 1). The whole of it at once: a blow, a blast's seed.
   */
  deposit(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    this.payOwed(0,this.size[1])
    this.lay(gc,gs,seconds,gain,0,this.size[1])
  }

  /**
   * `deposit`, owed (#958): a blow's scorch on a burning car reaches most of its volume, and laid whole on each of a car's
   * fields (its exterior, each sub-mesh, its far skin) it held the blow's frame 11 ms on a ROG Ally. Each `settle`
   * (`settleHeroHeat`, once a drawn frame) lays a third of its rows, so it is whole on the third frame drawn after the
   * blow. Every row of the field gets the deposits and burns in the order they were asked for: `burn`, `deposit` and
   * `at` first lay the owed rows they reach. The field counts as changed (`revision`) from the blow.
   */
  owe(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    const from = Math.max(0,Math.floor(gc[1]-gs*3.5)), to = Math.min(this.size[1],Math.ceil(gc[1]+gs*3.5))
    if (to <= from) return
    this.owed.push({ center: [gc[0],gc[1],gc[2]], sigma: gs, seconds, gain, from, laid: new Uint8Array(to-from), next: from, each: Math.ceil((to-from)/HEAT_OWED_FRAMES) })
    owingHeat.add(this)
    this.revision++
  }

  /** Lays the next third of each owed deposit's rows, oldest first; whether any is still owed. */
  settle(): boolean {
    for (const o of this.owed) {
      let n = o.each
      while (n > 0 && o.next < o.from+o.laid.length) {
        const y = o.next++
        if (o.laid[y-o.from]) continue
        this.payOwed(y,y+1)
        n--
      }
    }
    while (this.owed.length && this.owed[0].next >= this.owed[0].from+this.owed[0].laid.length) this.owed.shift()
    return this.owed.length > 0
  }

  /** Lays every owed deposit's rows `y0` to `y1` not yet laid, oldest deposit first. */
  private payOwed(y0: number, y1: number): void {
    for (const o of this.owed) {
      const end = o.from+o.laid.length
      for (let y = Math.max(y0,o.from), last = Math.min(y1,end); y < last; y++) {
        if (o.laid[y-o.from]) continue
        o.laid[y-o.from] = 1
        this.lay(o.center,o.sigma,o.seconds,o.gain,y,y+1)
      }
    }
  }

  /**
   * A source that burns on (an engine fire): `deposit`'s exposure, laid a slab of the volume a call. A burning engine
   * reaches nearly the whole car (3.5 sigma of 0.18 body lengths each way) for as long as it burns, and laying all of
   * it every frame was 24 ms a call in a chase, twice a frame (#942). Here each call adds its seconds to what every
   * slab is owed and lays one slab with what that slab is owed, so every cell is given the same seconds, a few frames
   * apart, and a frame pays for a twelfth of the volume. A slab that a strength has already filled is skipped until
   * the strength rises.
   */
  burn(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    let b = this.burning
    if (!b || b.at[0] !== gc[0] || b.at[1] !== gc[1] || b.at[2] !== gc[2] || b.at[3] !== gs) {
      b = this.burning = { at: [gc[0],gc[1],gc[2],gs], owed: new Float32Array(BURN_SLABS), full: new Float32Array(BURN_SLABS), next: 0 }
    }
    for (let j = 0; j < BURN_SLABS; j++) b.owed[j] += seconds
    const j = b.next
    b.next = (j+1)%BURN_SLABS
    const owed = b.owed[j]
    b.owed[j] = 0
    if (gain <= b.full[j]) return
    const from = Math.max(0,Math.floor(gc[1]-gs*3.5)), to = Math.min(this.size[1],Math.ceil(gc[1]+gs*3.5))
    const y0 = from+Math.floor((to-from)*j/BURN_SLABS), y1 = from+Math.floor((to-from)*(j+1)/BURN_SLABS)
    if (y1 <= y0) return
    this.payOwed(y0,y1)
    b.full[j] = this.lay(gc,gs,owed,gain,y0,y1) ? 0 : gain
  }

  /** The rows changed since they were last taken (for an upload of only those), or null; taking them clears them. */
  takeDirty(): { readonly low: V3; readonly size: V3 } | null {
    if (this.dirtyTo <= this.dirtyFrom) return null
    const box = { low: [0,this.dirtyFrom,0] as V3, size: [this.size[0],this.dirtyTo-this.dirtyFrom,this.size[2]] as V3 }
    this.dirtyFrom = Infinity; this.dirtyTo = -Infinity
    return box
  }

  /**
   * Lays `seconds` of the Gaussian on rows `yFrom` to `yTo` of its box; whether any cell rose. The Gaussian is
   * separable, so each axis's part is made once a call and a cell is two multiplies (it was `Math.exp` a cell), and
   * a row whose best cell would not reach half a byte is not walked.
   */
  private lay(center: V3, sigma: number, seconds: number, gain: number, yFrom: number, yTo: number): boolean {
    const [sx,sy,sz] = this.size
    const from = center.map(p => Math.max(0,Math.floor(p-sigma*3.5)))
    const to = center.map((p,i) => Math.min(this.size[i],Math.ceil(p+sigma*3.5)))
    if (from.some((n,i) => n >= to[i])) return false
    const values = this.bytes ??= new Uint8Array(sx*sy*sz)
    const dose = this.exposure ??= new Float32Array(values.length)
    const inv = 0.5/(sigma*sigma)
    // Each axis's part of the Gaussian over the box, x then y then z in one scratch array.
    const nx = to[0]-from[0], ny = to[1]-from[1], nz = to[2]-from[2]
    if (heatWeights.length < nx+ny+nz) heatWeights = new Float64Array(nx+ny+nz)
    const w = heatWeights
    for (let a = 0, at = 0; a < 3; a++) for (let p = from[a]; p < to[a]; p++) w[at++] = Math.exp(-((p+.5-center[a])**2)*inv)
    let changedFrom = Infinity, changedTo = -Infinity, grew = false
    for (let y = Math.max(from[1],yFrom), yEnd = Math.min(to[1],yTo); y < yEnd; y++) {
      const gy = gain*w[nx+y-from[1]]
      let changed = false
      for (let z = from[2]; z < to[2]; z++) {
        const gyz = gy*w[nx+ny+z-from[2]]
        // (No cell of this row reaches half a byte: its doses stay under what a byte can show.)
        if (gyz < HEAT_UNSEEN) continue
        let i = (y*sz+z)*sx+from[0]
        for (let x = 0; x < nx; x++, i++) {
          if (values[i] === 255) continue
          const peak = gyz*w[x], cap = peak < 1 ? peak : 1, was = dose[i]
          // (The dose is kept in 32 bits: a cell at its cap holds the cap rounded to them.)
          if (was >= Math.fround(cap)) continue
          const risen = was+peak*seconds, next = risen < cap ? risen : cap
          dose[i] = next
          grew = true
          const byte = Math.round(next*255)
          if (values[i] === byte) continue
          values[i] = byte
          changed = true
        }
      }
      if (changed) { if (y < changedFrom) changedFrom = y; changedTo = y+1 }
    }
    if (changedTo > changedFrom) {
      if (changedFrom < this.dirtyFrom) this.dirtyFrom = changedFrom
      if (changedTo > this.dirtyTo) this.dirtyTo = changedTo
      this.revision++
    }
    return grew
  }
}
/** A blow's deposit owed (`HeroHeat.owe`): its rows `from` on, which are laid, and the row its settling reaches next. */
interface Owed { readonly center: V3; readonly sigma: number; readonly seconds: number; readonly gain: number; readonly from: number; readonly laid: Uint8Array; next: number; readonly each: number }
/** Drawn frames a blow's deposit is laid over (`HeroHeat.settle`): whole on the third. */
export const HEAT_OWED_FRAMES = 3
/** Fields with deposits owed, drawn or not. */
const owingHeat = new Set<HeroHeat>()
/** A third of every owed deposit's rows (`HeroHeat.owe`), once a drawn frame (the hero renderer's main `prepare`). */
export function settleHeroHeat(): void {
  for (const heat of owingHeat) if (!heat.settle()) owingHeat.delete(heat)
}
/** A burning source's volume is laid in this many slabs, one a call (`HeroHeat.burn`). */
const BURN_SLABS = 12
/** A dose under this never shows: it rounds to no byte of heat. */
const HEAT_UNSEEN = 0.5/255
/** `HeroHeat.lay`'s scratch: each axis's part of a Gaussian, grown to the longest box asked for. */
let heatWeights = new Float64Array(0)

export const HERO_SHADOW_WGSL = /* wgsl */ `
${DYN_SHADOW_STRUCTS_WGSL}
${CRASH_SHADING_WGSL}
${HERO_SUBROLE_WGSL}
${Object.entries(HERO_LAYER_ID).map(([k, v]) => `const ${k} = ${v}u;`).join('\n')}
const CUT_CORE = ${HERO_CUT_CORE}u;

struct HeroShadowCascade {
  offset: vec3f,
  index: u32,
}

struct HeroShadowObj {
  worldMat: mat4x4f,
  planes: array<vec4f, 4>,
  // x: planeCount, y: mode (bit 0 = hasLiveOcc), z: partMask, w: frontZ (0/1)
  planeMode: vec4u,
  // xyz: deformOrigin, w: deformScale
  crash: vec4f,
  // x: texel, y: hasCrashGrid (0/1), zw: pad
  crashInfo: vec4f,
  rig: array<vec4f, 24>,
  liveDirtyLo: vec4f,
  liveDirtyHi: vec4f,
  occOrigin: vec4f,
  occScale: vec4f,
  doorFL: vec4f,
}

@group(0) @binding(0) var<uniform> dynShadow: DynShadowUniforms;
@group(0) @binding(1) var<uniform> cascadeSel: HeroShadowCascade;

@group(1) @binding(0) var<uniform> obj: HeroShadowObj;
@group(1) @binding(1) var crashGrid: texture_3d<f32>;
@group(1) @binding(2) var crashSampler: sampler;
@group(1) @binding(3) var liveOcc: texture_3d<u32>;

const CRASH_POS_ONLY: bool = true;
${HERO_CRASH_MOVE_WGSL}

fn shadowMovePos(p: vec3f, tags: vec4u) -> vec3f {
  var moved = p;
  if (crashActive()) {
    moved = crashMove(p, vec3f(0.0, 1.0, 0.0), tags).pos;
  }
  if (tags.w == ${HERO_PART_ID.DOOR_FL}u && obj.doorFL.w > 0.005) {
    let c = cos(-obj.doorFL.w);
    let s = sin(-obj.doorFL.w);
    let rel = moved - obj.doorFL.xyz;
    moved = obj.doorFL.xyz + vec3f(rel.x * c + rel.z * s, rel.y, -rel.x * s + rel.z * c);
  }
  return moved;
}

fn shadowProjectClip(localWorldPos: vec3f) -> vec4f {
  let c = dynShadow.cascades[cascadeSel.index];
  let rel = localWorldPos + cascadeSel.offset;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = max((c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w, 0.0);
  return vec4f(ndcX, ndcY, depth, 1.0);
}

${HERO_PART_VISIBLE}

// Early-Z depth-only vertex shader for intact, crumpled, and panel-detached HMS1 cars (no fragment stage, #1141).
@vertex fn vs_shadow_solid(
  @location(0) p: vec4f,
  @location(3) tags: vec4u,
) -> @builtin(position) vec4f {
  if (!partVisible(tags, obj.planeMode.z)) { return vec4f(2.0, 2.0, 2.0, 1.0); }
  let moved = shadowMovePos(p.xyz, tags);
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return shadowProjectClip(worldPos);
}

@vertex fn vs_shadow_cap(
  @location(0) p: vec3f,
) -> @builtin(position) vec4f {
  let moved = shadowMovePos(p, vec4u(CUT_CORE, 0u, 0u, 0u));
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return shadowProjectClip(worldPos);
}

struct ShadowCarvedV {
  @builtin(position) position: vec4f,
  @location(0) rest: vec3f,
  @location(1) support: vec3f,
  @location(2) restNormal: vec3f,
  @location(3) @interpolate(flat) layer: u32,
}

@vertex fn vs_shadow_carved(
  @location(0) p: vec4f,
  @location(1) n: vec2f,
  @location(3) tags: vec4u,
) -> ShadowCarvedV {
  let rn = octNormal(n);
  let depth = f32(tags.y >> 4u) * 0.25 * obj.occScale.w;
  let support = p.xyz - rn * depth;
  if (!partVisible(tags, obj.planeMode.z)) {
    return ShadowCarvedV(vec4f(2.0, 2.0, 2.0, 1.0), p.xyz, support, rn, tags.x);
  }
  let moved = shadowMovePos(p.xyz, tags);
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return ShadowCarvedV(shadowProjectClip(worldPos), p.xyz, support, rn, tags.x);
}

fn shadowCarvedRimD(q: vec3f, cell: vec3i, mask: u32) -> f32 {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let dNX = select(2.0, f.x, (mask & 1u) != 0u);
  let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
  let dNY = select(2.0, f.y, (mask & 4u) != 0u);
  let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
  let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
  let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
  let dX = min(dNX, dPX);
  let dY = min(dNY, dPY);
  let dZ = min(dNZ, dPZ);
  var d = min(min(dX, dY), dZ);
  let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
  let cLen = length(cVec);
  if (cLen > 0.0001) { d = 0.5 - cLen; }
  return d;
}

@fragment fn fs_shadow_carved(in: ShadowCarvedV) {
  let pc = obj.planeMode.x;
  for (var i = 0u; i < pc; i++) {
    if (dot(obj.planes[i], vec4f(in.rest, 1.0)) < -0.0001) { discard; }
  }
  if ((obj.planeMode.y & 1u) != 0u && !((obj.planeMode.y & 2u) != 0u && obj.planeMode.z != 0xffffffffu)) {
    var checkOcc = true;
    if (obj.liveDirtyLo.w > 0.5) {
      if (any(in.rest < obj.liveDirtyLo.xyz) || any(in.rest > obj.liveDirtyHi.xyz)) {
        checkOcc = false;
      }
    }
    if (checkOcc) {
      let dim = vec3i(textureDimensions(liveOcc));
      let q = in.support * obj.occScale.xyz - obj.occOrigin.xyz;
      let c0 = vec3i(floor(q));
      var hitV = 0u;
      var hitQ = q;
      var hitC = c0;
      if (all(c0 >= vec3i(0)) && all(c0 < dim)) {
        hitV = textureLoad(liveOcc, c0, 0).r;
      }
      if (hitV == 0u) {
        let q1 = q - in.restNormal * 0.25;
        let c1 = vec3i(floor(q1));
        if (any(c1 != c0) && all(c1 >= vec3i(0)) && all(c1 < dim)) {
          hitV = textureLoad(liveOcc, c1, 0).r;
          hitQ = q1;
          hitC = c1;
        }
      }
      if (hitV == 0u) { discard; }
      if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u && in.layer != 1u) {
        let dRim = shadowCarvedRimD(hitQ, hitC, hitV >> 2u);
        let rip = (deformNoise(in.rest * 1.15) - 0.5) * 0.06 + (deformNoise(in.rest * 2.8) - 0.5) * 0.03;
        if (dRim + rip < 0.0) { discard; }
      }
    }
  }
}
`

export interface HeroSkin {
  driverDoor?(front: number, low: V3, per: number): DriverDoor | undefined
  readonly id: number | string
  readonly generation: number
  readonly lampSources: readonly HeroLamp[]
  readonly skinParent: number | string
  readonly heat: HeroHeat
  readonly bytes: HeroArchetypeBytes
  readonly hasEngineBay: boolean
  /** True when the skin has at least one glass (`layer === 1`) draw range (#957). */
  readonly hasGlass: boolean
  pick(instance: HeroInstance, eye: V3, dir: V3, maxDistance: number): HeroHit | undefined
  /** This skin's driver-door hinge pivot in its own rest cells (`heroDoorFLHinge`); `null` without `DOOR_FL` vertices. */
  doorFLHinge?(frontZ: boolean, frontNegative: boolean): V3 | null
  release(): void
}
export interface HeroInstance {
  readonly skin: HeroSkin
  /** Column-major, original primary fine coordinates to world cells relative to the current view origin. */
  readonly worldMat: ArrayLike<number>
  readonly deform?: DeformState
  readonly deformScale?: number
  readonly deformOrigin?: V3
  readonly live?: HeroCrop
  /** All retained half-spaces, in chronological order. Live kinds carry every cut. */
  readonly planes?: readonly HeroPlane[]
  readonly sheetThickness?: number
  readonly ejected?: boolean
  /** The worn vehicle has an engine bay (exterior or modular sub-mesh); defaults to the mesh's own ENGINE_BAY part. */
  readonly hasEngineBay?: boolean
  readonly frontZ?: boolean
  readonly frontNegative?: boolean
  /** Custom linear RGB paint colour and coat multiplier. Unit RGB preserves the selected paint. */
  readonly paintTint?: V4
  readonly paintMaterialId?: number
  /** Per-corner emission after running, brake, indicator, and damage state. */
  readonly lampMask?: V4
  readonly glassCrack?: number
  readonly crackCenter?: V4
  readonly heatGain?: number
  /** Bit `p` shows triangles whose vertex byte 19 is part `p`. Defaults to every part. */
  readonly partMask?: number
  /** Draw GLASS in the opaque pass as dark smoked glass, never in `recordGlass` (coarse far skin, capped glass, or empty cabin). */
  readonly opaqueGlass?: boolean
  /** Coarse far skin (`hero.lod1`), which merges exterior parts and uses the livery door box instead of per-part masks. */
  readonly coarse?: boolean
  /** A cabin sub-mesh (`visibility: 'cabin'`), seen only through its parent's see-through glass (#1214). */
  readonly cabin?: boolean
  /** A burned hulk or charred car: its bolt-on strobes are dark, as its running lamps are. */
  readonly wrecked?: boolean
  /** Patrol roof lightbar and bolt-on strobes: false turns them off (e.g. parked patrol car); omitted leaves them active. */
  readonly strobes?: boolean
  /** The hero's livery; its grille and plates always apply, its second colour only while `liveryOn`. */
  readonly livery?: HeroLivery
  readonly liveryOn?: boolean
  /** The car's drawn lamp signature (`packLamps`); none draws the look every hero had before. */
  readonly lamps?: HeroLamps
  /** Front-left (driver) door swing-open angle in radians (`0` closed, #1279). */
  readonly doorFLOpen?: number
  /**
   * The exterior's driver-door hinge pivot in THIS skin's rest cells, for a cockpit sub-mesh whose `DOOR_FL` card must
   * swing on the exterior panel's own line. Used only when the skin carries `DOOR_FL` vertices; unset, the pivot comes
   * from the skin's own `DOOR_FL` bounds as it always has.
   */
  readonly doorFLHinge?: V3
}
export interface HeroView {
  /** Main camera light grid offset from this view (also used by the mirrored podium camera). */
  readonly localLightOffset?: V3
  readonly lampPhases?: number
  readonly vp: ArrayLike<number>
  /** Eye, tube anchor and current instance matrices use this same origin. */
  readonly origin?: V3
  readonly eye: V3
  readonly sun: V4
  readonly sunColour: V4
  readonly ambient: V4
  readonly tubeAnchor: V3
  readonly clipBelowY?: number
  readonly tubeLights: GPUBuffer
  readonly knobs: GPUBuffer
  /** Optional shared v0 detail atlas. The caller owns the view and its texture. */
  readonly detailAtlas?: GPUTextureView
  readonly mirrored?: boolean
  readonly sky?: {
    readonly lut: Pick<SkyLut, 'skyView' | 'skyViewSampler' | 'shBuffer'>
    readonly sun: V3
    readonly exposure: number
    readonly blend: number
  }
  readonly envProbe?: {
    readonly texture: GPUTextureView
    readonly sampler: GPUSampler
    readonly weight: number
    readonly maxMip: number
    readonly exposureScale?: number
    readonly softboxGain?: number
  }
  readonly lighting?: { readonly globals: GPUBuffer; readonly sunMap: GPUTextureView; readonly localLights: GPUBuffer; readonly reflected?: boolean }
  /** False where the frame draws no voxel GI (Style C's night fill, #1117 round 5); unset is on, as on the workbench. */
  readonly giActive?: boolean
}
export interface HeroTarget {
  readonly width: number
  readonly height: number
  readonly format: GPUTextureFormat
}
export interface HeroTemporal {
  readonly ndcJitter: readonly [number,number]
  readonly prevVP?: ArrayLike<number>
  /** Origin used by prevVP. Pose history is rebased from the previous submitted view's origin. */
  readonly previousOrigin?: V3
  readonly writeVelocity: boolean
  readonly cameraCut?: boolean
  /** Reflection and probe views cannot advance pose history. */
  readonly main: boolean
}

interface Pose {
  readonly world: Float32Array<ArrayBuffer>
  readonly origin: V3
  readonly lamps: V4
}
interface Held<T> {
  readonly value: T
  readonly exclusive: boolean
  retain(): () => void
  release(): void
}
function hold<T>(value: T, destroy: (value: T) => void): Held<T> {
  let refs = 1
  const release = () => { if (--refs === 0) destroy(value) }
  return { value, release, get exclusive() { return refs === 1 }, retain() { refs++; return release } }
}
interface Lineage {
  readonly originId: HeroSkin['id']
  readonly asset: Asset
  readonly heat: HeroHeat
  heatTexture?: { revision: number; gpu: Held<GPUTexture>; view: GPUTextureView }
}
interface SkinState {
  readonly skin: HeroSkin
  readonly lineage: Held<Lineage>
  /** Keep just the old pose key. The parent may release its own GPU resources on split. */
  readonly parent?: HeroSkin
  live?: {
    readonly grid: HeroCrop
    readonly revision: number
    readonly scale: number
    readonly planesKey: string
    readonly gpu: Held<GPUTexture>
    readonly view: GPUTextureView
    /** Conservative rest-space AABB of cells changed from intact baseline (`null` when cropped or full-car diff). */
    readonly dirtyBounds: readonly [number, number, number, number, number, number] | null
    /** Non-planar carve metadata cached for `makeCarveCaps` (`false` / `null` when only planar Cleave or glass shatter occurred). */
    readonly hasNonPlanarCarve: boolean
    readonly carvedBytes: Uint8Array<ArrayBuffer> | null
    readonly carveMask: Uint8Array<ArrayBuffer> | null
    readonly carveBox: readonly [number, number, number, number, number, number] | null
  }
  cap?: { readonly key: string; readonly gpu: Held<GPUBuffer> | null }
  capPrefs?: { readonly thick: number; readonly backWall: boolean }
  /** Cached per-slot `objectGroup` keyed by `slot.instances` buffer + bound views to avoid per-frame `createBindGroup`. */
  objGroups?: WeakMap<GPUBuffer, { occ: GPUTextureView; heat: GPUTextureView; crash: GPUTextureView; group: GPUBindGroup }>
}
interface Draw {
  readonly asset: Asset
  readonly skin: HeroSkin
  readonly assetGroup: GPUBindGroup
  readonly objectGroup: GPUBindGroup
  readonly offset: number
  readonly cap: GPUBuffer | null
  readonly opaqueGlass: boolean
  /** True when this instance needs fragment discard (active live carve, analytic cut planes, or reflection clip plane). */
  readonly carved: boolean
  readonly ejected: boolean
  readonly crashActive: boolean
  /** True when a coarse-core mesh car has detached body panels (`cullMode: 'none'` keeps primed inner steel visible). */
  readonly shellOpened: boolean
}
interface Slot {
  readonly view: GPUBuffer
  readonly instances: GPUBuffer
  viewGroup?: {
    readonly tubeLights: GPUBuffer
    readonly knobs: GPUBuffer
    readonly globals: GPUBuffer
    readonly sunMap: GPUTextureView
    readonly localLights: GPUBuffer
    readonly skyView: GPUTextureView
    readonly skySampler: GPUSampler
    readonly skySh: GPUBuffer
    readonly detailAtlas: GPUTextureView
    readonly envTex: GPUTextureView
    readonly envSampler: GPUSampler
    readonly group: GPUBindGroup
  }
}

export interface HeroFrame {
  readonly count: number
  /** What this frame's record calls have drawn so far: draw calls, triangles, and Early-Z solid vs carved split (#957, #1141). */
  readonly drawn: { calls: number; triangles: number; solidCalls: number; carvedCalls: number }
  recordOpaque(pass: GPURenderPassEncoder): void
  /**
   * See-through panes, last in the pass that drew the scene behind them (#1155). Each range draws twice with hardware
   * blending, a multiply by its transmittance and an add of its reflection, so no copy of the scene and no pass of its
   * own. `side` 1 draws the far-side panes, 2 the near-side ones, 0 both.
   */
  recordGlass(pass: GPURenderPassEncoder, skins?: ReadonlySet<HeroSkin>, side?: 0 | 1 | 2): void
  /** Attach surfaceAux with load/store and the final depth attachment as read-only. */
  recordAux(pass: GPURenderPassEncoder): void
  /** Attach a scratch rgba16float colour target, with no depth attachment. */
  recordProbe(pass: GPURenderPassEncoder, query: ShaderProbeGpu, finalDepth: GPUTextureView,
    scissor: readonly [number,number,number,number]): void
  /** Call immediately after queue.submit. Only a main frame advances history. */
  submitted(): void
  /** Return this frame slot when an encoded frame is abandoned. */
  discard(): void
}

export interface HeroShadowCaster {
  readonly skin: HeroSkin
  /** Column-major, original primary fine coordinates to absolute world cells. */
  readonly worldMat: ArrayLike<number>
  readonly deform?: DeformState
  readonly deformScale?: number
  readonly deformOrigin?: V3
  readonly frontZ?: boolean
  readonly frontNegative?: boolean
  readonly doorFLOpen?: number
  /** As `HeroInstance.doorFLHinge`. */
  readonly doorFLHinge?: V3
  readonly partMask?: number
  readonly ejected?: boolean
  readonly planes?: readonly HeroPlane[]
  readonly live?: HeroCrop
  readonly sheetThickness?: number
  readonly hasEngineBay?: boolean
}

export interface HeroShadowStats {
  readonly casters: number
  readonly draws: number
  readonly solidDraws: number
  readonly carvedDraws: number
}

export interface HeroRenderer {
  loadSkin(id: HeroSkin['id'], generation: number, input: HeroAssetInput): Promise<HeroSkin>
  forkSkin(parent: HeroSkin, id: HeroSkin['id'], generation: number): HeroSkin
  releaseSkin(id: HeroSkin['id'], generation: number): void
  /** Retained as a no-op under coarse 10 cm occupancy (#1141: zero pre-warmed 3D textures on intact cars). */
  warmLive(skin: HeroSkin, kinds: ArrayLike<number>): void
  /** How cars' live occupancy textures were written, and why each whole one was (`heroOccupancyWrites`): read by the play gate. */
  occupancyWrites(): ReturnType<typeof heroOccupancyWrites>
  prepare(view: HeroView, target: HeroTarget, temporal: HeroTemporal, instances: readonly HeroInstance[],
    debug?: ShaderDebugView): HeroFrame
  /** Queues HMS1 poly-mesh directional shadow casters (LOD1 when intact, full skin when crumpled/damaged/carved, #1141). */
  castShadows(shadows: DynamicShadows, casters: readonly HeroShadowCaster[]): boolean
  /** Records depth-only mesh shadow draws into the active cascade pass. */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /** Active cache keys of live or loading hero assets carrying a `hero-surface-mask` texture on this device (#544). */
  surfaceMaskKeys(): ReadonlySet<string>
  /** Last frame's dynamic mesh shadow telemetry (casters and solid vs carved draws). */
  shadowStats(): HeroShadowStats
  destroy(): void
}

const vStage = () => GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
const fStage = () => GPUShaderStage.FRAGMENT
const uniform = (binding: number, minBindingSize: number, visibility: GPUShaderStageFlags, hasDynamicOffset = false): GPUBindGroupLayoutEntry =>
  ({ binding, visibility, buffer: { type: 'uniform', minBindingSize, hasDynamicOffset } })
const tex = (binding: number, sampleType: GPUTextureSampleType, viewDimension: GPUTextureViewDimension = '2d', visibility = fStage()): GPUBindGroupLayoutEntry =>
  ({ binding, visibility, texture: { sampleType, viewDimension } })
const meshLayout: GPUVertexBufferLayout[] = [
  { arrayStride: VERTEX_BYTES, attributes: [
    { shaderLocation: 0, offset: 0, format: 'float16x4' },
    { shaderLocation: 1, offset: 8, format: 'snorm16x2' },
    { shaderLocation: 2, offset: 12, format: 'unorm16x2' },
    { shaderLocation: 3, offset: 16, format: 'uint8x4' },
  ] },
  { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x4' }] },
]
/** A skin drawn whole reads its chart rectangle a vertex (`Asset.vertexCharts`) instead of a range (#957). */
const mergedLayout: GPUVertexBufferLayout[] = [meshLayout[0], { arrayStride: 16, stepMode: 'vertex', attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x4' }] }]
const capLayout: GPUVertexBufferLayout[] = [{ arrayStride: CAP_VERTEX_BYTES, attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
  { shaderLocation: 1, offset: 12, format: 'float32x3' },
  { shaderLocation: 2, offset: 24, format: 'float32x3' },
] }]
type PassKind = 'colour' | 'colourVel' | 'aux' | 'probe'
/** 0 unblended, 1 the pane's multiply by its transmittance, 2 the add of its reflection (#1155). */
type GlassStage = 0 | 1 | 2
/**
 * See-through glass as src0 + src1 * dst in two blended draws (#1155). Dual-source blending would do it in one, but
 * WebGPU allows it only with a single colour target, and the overlay pass carries TAA's velocity beside the colour.
 * Alpha keeps coverage over the target's: dst.a * (1 - coverage), then + coverage.
 */
export const GLASS_BLEND: Readonly<Record<1 | 2, GPUBlendState>> = {
  1: { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' } },
  2: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } },
}

function normalizePlanes(planes: readonly HeroPlane[]): HeroPlane[] {
  return planes.map(p => {
    const len = length(planeNormal(p))
    if (!Number.isFinite(len+p[3]) || len < 1e-8) throw new RangeError('Invalid hero cut plane')
    return [p[0]/len,p[1]/len,p[2]/len,p[3]/len]
  })
}

function checkCrop(crop: HeroCrop, original: V3) {
  if (!Number.isSafeInteger(crop.revision)) throw new RangeError('Invalid hero occupancy crop')
  if (crop.scale !== undefined) {
    if (!Number.isFinite(crop.scale) || crop.scale <= 0 || !crop.origin.every(Number.isFinite)
        || crop.size.some(n => !Number.isSafeInteger(n) || n <= 0)) {
      throw new RangeError('Invalid hero occupancy crop')
    }
    return
  }
  if (crop.origin.some((n,i) =>
    !Number.isSafeInteger(n) || n < 0 || n + crop.size[i] > original[i])) throw new RangeError('Invalid hero occupancy crop')
}

interface CarvedOccupancyResult {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly carveMask: Uint8Array<ArrayBuffer> | null
  readonly hasNonPlanarCarve: boolean
  readonly carveBox: readonly [number, number, number, number, number, number] | null
}

/**
 * Packs a carved live occupancy grid into r8uint bytes (#1141, #1146):
 * - `0` = empty (carved or outside air)
 * - `1` = intact live cell (no non-planar carved neighbor within 1 cell)
 * - `2` = live cell diagonally (26-connected) bordering a non-planar carved hole
 * - `2 | (faceMask << 2)` = live cell 6-face bordering one or more non-planar carved-away baseline solid cells
 *   (bits 2..7 encode `-X,+X,-Y,+Y,-Z,+Z` carved neighbors so the fragment shader computes continuous distance & edge curl
 *   with zero extra texture loads).
 */
function buildCarvedOccupancy(
  live: HeroCrop,
  asset: Asset,
  occScale: number,
  planes: readonly HeroPlane[],
): CarvedOccupancyResult {
  const [sx, sy, sz] = live.size
  const n = sx * sy * sz
  const out = new Uint8Array(n)
  const kinds = live.kinds
  for (let i = 0; i < n; i++) if (kinds[i] !== 0) out[i] = 1
  const [gw, gh, gd] = asset.gridSize
  const backing = asset.solidMask
  if (!backing.length || backing.length !== gw * gh * gd) {
    return { bytes: out, carveMask: null, hasNonPlanarCarve: false, carveBox: null }
  }
  const slice = sx * sz, gSlice = gw * gd
  const invScale = 1 / (occScale || 1)
  const gridFactor = invScale / (asset.gridPer || 1)
  const ox = live.origin[0], oy = live.origin[1], oz = live.origin[2]
  const gox = asset.gridOrigin[0], goy = asset.gridOrigin[1], goz = asset.gridOrigin[2]
  const baseSolid = (lx: number, ly: number, lz: number): boolean => {
    const gx = Math.floor((lx + ox + 0.5) * gridFactor + gox)
    const gy = Math.floor((ly + oy + 0.5) * gridFactor + goy)
    const gz = Math.floor((lz + oz + 0.5) * gridFactor + goz)
    return gx >= 0 && gx < gw && gy >= 0 && gy < gh && gz >= 0 && gz < gd && backing[gy * gSlice + gz * gw + gx] !== 0
  }
  const planeClipped = (lx: number, ly: number, lz: number): boolean => {
    if (!planes.length) return false
    const rx = (lx + ox + 0.5) * invScale, ry = (ly + oy + 0.5) * invScale, rz = (lz + oz + 0.5) * invScale
    for (let k = 0; k < planes.length; k++) {
      const p = planes[k]
      if (p[0] * rx + p[1] * ry + p[2] * rz + p[3] < 0.25 * invScale) return true
    }
    return false
  }
  const carveMask = new Uint8Array(n)
  let minX = sx, minY = sy, minZ = sz, maxX = -1, maxY = -1, maxZ = -1
  let hasNonPlanarCarve = false
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      for (let x = 0; x < sx; x++) {
        if (out[row + x] === 0 && baseSolid(x, y, z) && !planeClipped(x, y, z)) {
          carveMask[row + x] = 1
          hasNonPlanarCarve = true
          if (x < minX) minX = x; if (x > maxX) maxX = x
          if (y < minY) minY = y; if (y > maxY) maxY = y
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
        }
      }
    }
  }
  const isCarvedSolid = (nx: number, ny: number, nz: number): boolean => {
    if (nx >= 0 && nx < sx && ny >= 0 && ny < sy && nz >= 0 && nz < sz) {
      return carveMask[ny * slice + nz * sx + nx] !== 0
    }
    return baseSolid(nx, ny, nz) && !planeClipped(nx, ny, nz)
  }
  const DIRS = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]] as const
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      for (let x = 0; x < sx; x++) {
        if (out[row + x] === 0) continue
        let faceMask = 0
        for (let d = 0; d < 6; d++) {
          const nx = x + DIRS[d][0], ny = y + DIRS[d][1], nz = z + DIRS[d][2]
          if (isCarvedSolid(nx, ny, nz)) {
            faceMask |= 1 << d
            hasNonPlanarCarve = true
            if (nx < minX) minX = nx; if (nx > maxX) maxX = nx
            if (ny < minY) minY = ny; if (ny > maxY) maxY = ny
            if (nz < minZ) minZ = nz; if (nz > maxZ) maxZ = nz
          }
        }
        if (faceMask !== 0) out[row + x] = 2 | (faceMask << 2)
      }
    }
  }
  if (!hasNonPlanarCarve) {
    return { bytes: out, carveMask: null, hasNonPlanarCarve: false, carveBox: null }
  }
  // Tag 26-connected diagonal-only rim neighbors as `3 | (diagMask << 2)` so carved rim shading is
  // C0-continuous across cell corners and handles sparse 1-cell shells without midpoint jumps.
  const dx0 = Math.max(0, minX - 1), dx1 = Math.min(sx - 1, maxX + 1)
  const dy0 = Math.max(0, minY - 1), dy1 = Math.min(sy - 1, maxY + 1)
  const dz0 = Math.max(0, minZ - 1), dz1 = Math.min(sz - 1, maxZ + 1)
  for (let y = dy0; y <= dy1; y++) {
    const yOff = y * slice
    for (let z = dz0; z <= dz1; z++) {
      const row = yOff + z * sx
      for (let x = dx0; x <= dx1; x++) {
        if (out[row + x] !== 1) continue
        let diagMask = 0
        for (let oy2 = -1; oy2 <= 1; oy2++) {
          for (let oz2 = -1; oz2 <= 1; oz2++) {
            for (let ox2 = -1; ox2 <= 1; ox2++) {
              if ((ox2 === 0 ? 0 : 1) + (oy2 === 0 ? 0 : 1) + (oz2 === 0 ? 0 : 1) < 2) continue
              if (isCarvedSolid(x + ox2, y + oy2, z + oz2)) {
                if (ox2 < 0) diagMask |= 1; else if (ox2 > 0) diagMask |= 2
                if (oy2 < 0) diagMask |= 4; else if (oy2 > 0) diagMask |= 8
                if (oz2 < 0) diagMask |= 16; else if (oz2 > 0) diagMask |= 32
              }
            }
          }
        }
        if (diagMask !== 0) {
          // If removed diagonals sit on opposite sides of any axis, clear diagMask to 0 (tag 3) so the decoder never
          // combines opposite signs from different diagonal neighbors into a phantom uncarved corner.
          if ((diagMask & 3) === 3 || (diagMask & 12) === 12 || (diagMask & 48) === 48) diagMask = 0
          out[row + x] = 3 | (diagMask << 2)
        }
      }
    }
  }
  return {
    bytes: out,
    carveMask,
    hasNonPlanarCarve: true,
    carveBox: [minX, minY, minZ, maxX, maxY, maxZ],
  }
}

/** A new device gets a fresh renderer. Reuse validated descriptors and the authoritative coarse core grids. */
export async function createHeroRenderer(device: GPUDevice, get: HeroGet = fetch, warmFormat?: GPUTextureFormat): Promise<HeroRenderer> {
  const module = await shader(device,'hero-mesh',HERO_SHADER)
  const viewLayout = device.createBindGroupLayout({ label: 'hero-view', entries: [
    uniform(0,HERO_VIEW_BYTES,vStage()), uniform(1,TUBE_LIGHTS_BYTES,fStage()), uniform(2,WORKBENCH_KNOBS_BYTES,fStage()),
    uniform(3,GLOBALS_BYTES,fStage()), tex(4,'unfilterable-float','2d-array'), uniform(5,LIGHTS_BYTES,fStage()),
    tex(6,'float'), { binding: 7, visibility: fStage(), sampler: { type: 'filtering' } },
    uniform(8,SKY_LUT_DIMS.shBytes,fStage()), tex(9,'float'),
    tex(10,'float','cube'), { binding: 11, visibility: fStage(), sampler: { type: 'filtering' } },
  ] })
  const assetLayout = device.createBindGroupLayout({ label: 'hero-asset', entries: [
    tex(0,'float'), { binding: 1, visibility: fStage(), sampler: { type: 'filtering' } }, tex(3,'float'),
  ] })
  const objectLayout = device.createBindGroupLayout({ label: 'hero-object', entries: [
    uniform(0,HERO_INSTANCE_BYTES,vStage(),true), tex(1,'uint','3d'), tex(2,'unfilterable-float','3d'),
    tex(3,'float','3d',GPUShaderStage.VERTEX), { binding: 4, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
  ] })
  const probeLayout = device.createBindGroupLayout({ label: 'hero-probe', entries: [
    uniform(0,SHADER_PROBE_QUERY_BYTES,fStage()), { binding: 1, visibility: fStage(), buffer: { type: 'storage' } }, tex(2,'depth'),
  ] })
  const beautyLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout] })
  const probePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout,probeLayout] })
  const pipes = new Map<string,GPURenderPipeline>()
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' })
  const empty = [1,1,1] as const
  const dummyOcc = volume(device,empty,'r8uint',[0])
  const dummyHeat = volume(device,empty,'r8unorm',[0])
  const dummyScene = device.createTexture({ label: 'hero-no-sky', size: [1,1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  // WebGPU zero-initializes the fallback, including its alpha.
  const dummyDetail = device.createTexture({ label: 'hero-no-detail', size: [1,1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyDetailView = dummyDetail.createView()
  const dummyOccView = dummyOcc.createView(), dummyHeatView = dummyHeat.createView(), dummySceneView = dummyScene.createView()
  // Every undamaged vehicle shares one zero texel; a crashed one has its own grid, shared by its sub-meshes and LOD.
  const dummyCrash = device.createTexture({ label: 'hero-no-crash', size: [1,1,1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyCrashView = dummyCrash.createView()
  const crashSampler = device.createSampler({ label: 'hero-crash', minFilter: 'linear', magFilter: 'linear' })
  interface CrashEntry { readonly revision: number; readonly repairEpoch: number; readonly settings: number; readonly gpu: Held<GPUTexture> | null; readonly view: GPUTextureView | null; readonly dims: readonly [number, number, number] | null; readonly texel: number
    /** The rig read from the same grid (`CRASH_RIG_OUT_FLOATS`), in the field's cells, shared by every skin of the car. */
    readonly rig: Float32Array<ArrayBuffer> | null
    /** A rig input was given to this build (asked once: a refused field or a core with no rig is not asked again). */
    readonly rigAsked: boolean
    /** The rig input that build used, kept for the next build of this state when its skin brings none. */
    readonly rigIn: Float32Array | null; used: number
    /** The main frame it was built on (`CRASH_FIELD_GAP`). */
    readonly built: number
    /** The copy of this grid the CPU reads (`showCrashGrid`), so dropping it never hides another renderer's. */
    readonly cpu: CrashGridShown | null }
  const crashGrids = new Map<DeformState,CrashEntry>()
  let crashFrame = 0
  /** Main views prepared (`HeroTemporal.main`): the clock `CRASH_FIELD_GAP` and the slabs ahead (`pumpWarm`) go by. */
  let mainFrame = 0
  /** State rebuilt during `castShadows` this frame so beauty + shadow passes share one 1-car rebuild budget (#1147). */
  let shadowRebuiltState: DeformState | null = null
  /** Its blows changed since its build, which was under `CRASH_FIELD_GAP` main frames ago: its next build waits (#958).
   * A repair (`repairEpoch` changed) bypasses the delay so the first hit after repair stays synchronized on CPU and GPU. */
  const crashGridWaits = (entry: CrashEntry, state: DeformState, settings: number, rig: Float32Array | null) =>
    entry.revision !== state.revision && entry.repairEpoch === (state.repairEpoch ?? 0) && entry.settings === settings && (entry.rigAsked || !rig) && mainFrame - entry.built < CRASH_FIELD_GAP
  /** The state's grid, rebuilt in the core only when its impacts or the settings change. */
  // `rig` is the drawing skin's rig input in the field's cells: a grid first built for a skin with no front parts (the
  // engine bay) builds again for the first one that has them, so the exterior always gets its rigid kidneys and hood.
  function crashGridFor(state: DeformState | undefined, rig: Float32Array | null, allowRebuild = true): CrashEntry | undefined {
    if (!state || !state.impactCount) return undefined
    let entry = crashGrids.get(state)
    const settingsRevision = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    if ((!entry || (crashGridStale(entry, state.revision, settingsRevision, rig) && !crashGridWaits(entry, state, settingsRevision, rig))) && allowRebuild) {
      const rigIn = crashRigInput(rig, entry?.rigIn)
      const built = buildCrashField(state,crashSettings().halfRes,rigIn)
      let gpu: Held<GPUTexture> | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 0
      let rigOut: Float32Array<ArrayBuffer> | null = null
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.gpu && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          gpu = entry!.gpu
          view = entry!.view
        } else {
          const texture = device.createTexture({ label: 'hero-crash-field', size: built.dims, dimension: '3d', format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
          gpu = hold(texture,t => t.destroy())
          view = texture.createView()
          entry?.gpu?.release()
        }
        // `built.view` lives in the core's memory: upload (and keep the CPU's copy) before anything else calls the core.
        device.queue.writeTexture({ texture: gpu!.value }, built.view, { bytesPerRow: built.dims[0]*8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        rigOut = built.rig
        cpu = showCrashGrid(state, built)
      } else if (entry?.gpu && entry.repairEpoch === repEpoch) {
        // Preserve the last valid deformation when a subsequent rebuild is refused so accumulated damage never disappears.
        gpu = entry.gpu
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        rigOut = entry.rig
        cpu = entry.cpu
      } else {
        entry?.gpu?.release()
        hideCrashGrid(state, entry?.cpu ?? null)
      }
      entry = { revision: state.revision, repairEpoch: repEpoch, settings: settingsRevision, gpu, view, dims, texel, rig: rigOut,
        rigAsked: !!rigIn, rigIn, used: crashFrame, built: mainFrame, cpu }
      crashGrids.set(state,entry)
    }
    if (!entry) return undefined
    entry.used = crashFrame
    // A grid the core refused leaves the mesh in its rest pose (legacy 6-dent fallback retired in #1147). So does one
    // from before a repair or reframe whose rebuild waits for the budget: it no longer fits (#1296).
    return entry.gpu && entry.repairEpoch === repEpoch ? entry : undefined
  }
  function forgetCrashGrids(all: boolean) {
    const keepFrames = DEVICE === 'phone' ? 180 : 600
    for (const [state, entry] of crashGrids) {
      if (!all && crashFrame - entry.used < keepFrames) continue
      entry.gpu?.release()
      crashGrids.delete(state)
      hideCrashGrid(state, entry.cpu)
    }
  }
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummyLights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummySkySh = device.createBuffer({ size: SKY_LUT_DIMS.shBytes, usage: GPUBufferUsage.UNIFORM })
  const dummySunView = dummySun.createView({ dimension: '2d-array' })
  const dummyEnvProbe = device.createTexture({ label: 'hero-no-env-probe', size: [1,1,6], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyEnvProbeView = dummyEnvProbe.createView({ dimension: 'cube' })
  const stride = align(HERO_INSTANCE_BYTES,device.limits.minUniformBufferOffsetAlignment)
  const shadowStride = align(HERO_SHADOW_BYTES,device.limits.minUniformBufferOffsetAlignment)
  const shadowStrideFloats = shadowStride / 4
  const freeSlots: Slot[] = []
  const pending = new Map<HeroSkin['id'], { generation: number; release(): void }>()
  const skins = new Map<HeroSkin['id'],SkinState>()
  const activeFrames = new Set<() => void>()
  let history = new Map<HeroSkin,Pose>()
  let dead = false

  // Lazily created depth-only mesh shadow caster pipelines & buffers (#1141).
  interface HeroShadowGpu {
    readonly cascadeLayout: GPUBindGroupLayout
    readonly objLayout: GPUBindGroupLayout
    readonly selBufs: readonly [GPUBuffer, GPUBuffer]
    readonly solidPipe: GPURenderPipeline
    readonly carvedPipe: GPURenderPipeline
    readonly capPipe: GPURenderPipeline
  }
  interface HeroShadowDraw {
    readonly asset: Asset
    readonly objGroup: GPUBindGroup
    readonly offset: number
    readonly carved: boolean
    readonly cap: GPUBuffer | null
    readonly mask: number
  }
  let shadowGpu: HeroShadowGpu | null = null
  let shadowCascadeCache: { uniform: GPUBuffer; groups: readonly [GPUBindGroup, GPUBindGroup] } | null = null
  let shadowUniformBuf: GPUBuffer | null = null
  let shadowUniformCap = 0
  let shadowWordsBuf = new ArrayBuffer(Math.max(1, shadowStride))
  let shadowWordsF32 = new Float32Array(shadowWordsBuf)
  let shadowWordsU32 = new Uint32Array(shadowWordsBuf)
  const shadowSelData = new Float32Array(4)
  const shadowSelU32 = new Uint32Array(shadowSelData.buffer)
  const shadowDraws: HeroShadowDraw[] = []
  let shadowRetained: (() => void)[] = []
  const releaseShadowRetained = (batch: (() => void)[]) => {
    for (let i = 0; i < batch.length; i++) batch[i]()
  }
  const shadowObjGroups = new WeakMap<SkinState, { buf: GPUBuffer; occ: GPUTextureView; crash: GPUTextureView; group: GPUBindGroup }>()
  let shadowCasterCount = 0
  let shadowDrawCount = 0
  let shadowSolidDrawCount = 0
  let shadowCarvedDrawCount = 0

  function ensureShadowGpu(): HeroShadowGpu {
    if (shadowGpu) return shadowGpu
    const cascadeLayout = device.createBindGroupLayout({
      label: 'hero-shadow-cascade-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
      ],
    })
    const objLayout = device.createBindGroupLayout({
      label: 'hero-shadow-obj-bgl',
      entries: [
        uniform(0, HERO_SHADOW_BYTES, vStage(), true),
        tex(1, 'float', '3d', GPUShaderStage.VERTEX),
        { binding: 2, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
        tex(3, 'uint', '3d', fStage()),
      ],
    })
    const pipeLayout = device.createPipelineLayout({ label: 'hero-shadow-layout', bindGroupLayouts: [cascadeLayout, objLayout] })
    const shadowMod = device.createShaderModule({ label: 'hero-shadow', code: HERO_SHADOW_WGSL })
    const depthStencil: GPUDepthStencilState = {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'less',
      depthBias: 1,
      depthBiasSlopeScale: 1.5,
    }
    const shadowVertexBufs: GPUVertexBufferLayout[] = [meshLayout[0]]
    const solidPipe = device.createRenderPipeline({
      label: 'hero-shadow-solid',
      layout: pipeLayout,
      vertex: { module: shadowMod, entryPoint: 'vs_shadow_solid', buffers: shadowVertexBufs },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
      depthStencil,
    })
    const carvedPipe = device.createRenderPipeline({
      label: 'hero-shadow-carved',
      layout: pipeLayout,
      vertex: { module: shadowMod, entryPoint: 'vs_shadow_carved', buffers: shadowVertexBufs },
      fragment: { module: shadowMod, entryPoint: 'fs_shadow_carved', targets: [] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
      depthStencil,
    })
    const capPipe = device.createRenderPipeline({
      label: 'hero-shadow-cap',
      layout: pipeLayout,
      vertex: { module: shadowMod, entryPoint: 'vs_shadow_cap', buffers: capLayout },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
      depthStencil,
    })
    const selBufs: readonly [GPUBuffer, GPUBuffer] = [
      device.createBuffer({ label: 'hero-shadow-sel-0', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      device.createBuffer({ label: 'hero-shadow-sel-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    ]
    shadowGpu = { cascadeLayout, objLayout, selBufs, solidPipe, carvedPipe, capPipe }
    return shadowGpu
  }

  function shadowCascadeGroups(sg: HeroShadowGpu, shadows: DynamicShadows): readonly [GPUBindGroup, GPUBindGroup] {
    if (shadowCascadeCache && shadowCascadeCache.uniform === shadows.uniformBuffer) return shadowCascadeCache.groups
    const groups: readonly [GPUBindGroup, GPUBindGroup] = [0, 1].map((c) => device.createBindGroup({
      label: `hero-shadow-cascade-${c}`,
      layout: sg.cascadeLayout,
      entries: [
        { binding: 0, resource: { buffer: shadows.uniformBuffer } },
        { binding: 1, resource: { buffer: sg.selBufs[c] } },
      ],
    })) as unknown as readonly [GPUBindGroup, GPUBindGroup]
    shadowCascadeCache = { uniform: shadows.uniformBuffer, groups }
    return groups
  }

  function shadowObjectGroupFor(sg: HeroShadowGpu, state: SkinState, buf: GPUBuffer, occ: GPUTextureView, crash: GPUTextureView): GPUBindGroup {
    const cached = shadowObjGroups.get(state)
    if (cached && cached.buf === buf && cached.occ === occ && cached.crash === crash) return cached.group
    const group = device.createBindGroup({
      label: 'hero-shadow-obj-bg',
      layout: sg.objLayout,
      entries: [
        { binding: 0, resource: { buffer: buf, size: HERO_SHADOW_BYTES } },
        { binding: 1, resource: crash },
        { binding: 2, resource: crashSampler },
        { binding: 3, resource: occ },
      ],
    })
    shadowObjGroups.set(state, { buf, occ, crash, group })
    return group
  }

  function syncSkinLive(state: SkinState, asset: Asset, live: HeroCrop, allPlanes: readonly HeroPlane[], occScaleVal: number) {
    const priorLive = state.live
    checkCrop(live,asset.size)
    if (priorLive && priorLive.revision > live.revision) throw new Error('Stale hero occupancy revision')
    const sameLayout = priorLive && priorLive.grid.origin.every((n,i) => n === live.origin[i])
      && priorLive.grid.size.every((n,i) => n === live.size[i])
    const planesKey = allPlanes.length
      ? allPlanes.map(p => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';')
      : ''
    const sameScale = priorLive ? Math.abs(priorLive.scale - occScaleVal) < 1e-6 : false
    const samePlanes = priorLive ? priorLive.planesKey === planesKey : false
    if (!sameLayout || priorLive.revision !== live.revision || !sameScale || !samePlanes) {
      const validContents = live.kinds.length === extent(device,live.size)
      const dirty = live.dirty
      if (!validContents || (dirty && dirty.low.some((n,i) => !Number.isSafeInteger(n) || n < 0
        || !Number.isSafeInteger(dirty.size[i]) || dirty.size[i] <= 0 || n+dirty.size[i] > live.size[i]))) {
        throw new RangeError('Invalid hero occupancy update')
      }
      const fullUnchangedLayout = live.origin[0] === 0 && live.origin[1] === 0 && live.origin[2] === 0
        && live.size[0] === asset.gridSize[0] && live.size[1] === asset.gridSize[1] && live.size[2] === asset.gridSize[2]
        && Math.abs(occScaleVal - 1 / (asset.gridPer || 1)) < 1e-4
      const invOcc = 1 / (occScaleVal || 1)
      const boxBounds = (b: { readonly low: V3; readonly size: V3 }): readonly [number, number, number, number, number, number] => [
        (b.low[0] + live.origin[0]) * invOcc,
        (b.low[1] + live.origin[1]) * invOcc,
        (b.low[2] + live.origin[2]) * invOcc,
        (b.low[0] + b.size[0] + live.origin[0]) * invOcc,
        (b.low[1] + b.size[1] + live.origin[1]) * invOcc,
        (b.low[2] + b.size[2] + live.origin[2]) * invOcc,
      ]
      const carved = buildCarvedOccupancy(live, asset, occScaleVal, allPlanes)
      const carvedBytes = carved.bytes
      if (sameLayout) {
        const box = sameScale && samePlanes && priorLive.revision+1 === live.revision ? dirty : undefined
        // Expand dirty upload by 1 cell so crater-rim tags (`2u` + face mask) on neighboring intact cells upload too.
        const uploadBox = box
          ? {
            low: [Math.max(0, box.low[0] - 1), Math.max(0, box.low[1] - 1), Math.max(0, box.low[2] - 1)] as V3,
            size: [
              Math.min(live.size[0], box.low[0] + box.size[0] + 1) - Math.max(0, box.low[0] - 1),
              Math.min(live.size[1], box.low[1] + box.size[1] + 1) - Math.max(0, box.low[1] - 1),
              Math.min(live.size[2], box.low[2] + box.size[2] + 1) - Math.max(0, box.low[2] - 1),
            ] as V3,
          }
          : undefined
        writeVolume(device,priorLive.gpu.value,live.size,carvedBytes,uploadBox,true)
        occupancyWrites[uploadBox ? 'box' : 'whole']++
        if (!uploadBox) { wholeWhy.skipped++; wholeWhy.mostCells = Math.max(wholeWhy.mostCells,live.kinds.length) }
        const prevB = priorLive.dirtyBounds
        const nextB = uploadBox ? boxBounds(uploadBox) : null
        const dirtyBounds = prevB && nextB && fullUnchangedLayout
          ? [
            Math.min(prevB[0], nextB[0]), Math.min(prevB[1], nextB[1]), Math.min(prevB[2], nextB[2]),
            Math.max(prevB[3], nextB[3]), Math.max(prevB[4], nextB[4]), Math.max(prevB[5], nextB[5]),
          ] as const
          : null
        state.live = {
          grid: live, revision: live.revision, scale: occScaleVal, planesKey, gpu: priorLive.gpu, view: priorLive.view, dirtyBounds,
          hasNonPlanarCarve: carved.hasNonPlanarCarve,
          carvedBytes: carved.hasNonPlanarCarve ? carvedBytes : null,
          carveMask: carved.carveMask,
          carveBox: carved.carveBox,
        }
        releaseBuffer(priorLive.carvedBytes?.buffer)
        releaseBuffer(priorLive.carveMask?.buffer)
        if (!carved.hasNonPlanarCarve) releaseBuffer(carvedBytes.buffer)
      } else {
        const texture = volume(device,live.size,'r8uint',carvedBytes,true)
        occupancyWrites.whole++
        wholeWhy[priorLive ? 'layout' : 'cold']++
        wholeWhy.mostCells = Math.max(wholeWhy.mostCells,live.kinds.length)
        priorLive?.gpu.release()
        releaseBuffer(priorLive?.carvedBytes?.buffer)
        releaseBuffer(priorLive?.carveMask?.buffer)
        const initBox = dirty
          ? {
            low: [Math.max(0, dirty.low[0] - 1), Math.max(0, dirty.low[1] - 1), Math.max(0, dirty.low[2] - 1)] as V3,
            size: [
              Math.min(live.size[0], dirty.low[0] + dirty.size[0] + 1) - Math.max(0, dirty.low[0] - 1),
              Math.min(live.size[1], dirty.low[1] + dirty.size[1] + 1) - Math.max(0, dirty.low[1] - 1),
              Math.min(live.size[2], dirty.low[2] + dirty.size[2] + 1) - Math.max(0, dirty.low[2] - 1),
            ] as V3,
          }
          : undefined
        const dirtyBounds = !priorLive && fullUnchangedLayout && initBox && live.base !== undefined ? boxBounds(initBox) : null
        state.live = {
          grid: live, revision: live.revision, scale: occScaleVal, planesKey, gpu: hold(texture,t => t.destroy()), view: texture.createView(), dirtyBounds,
          hasNonPlanarCarve: carved.hasNonPlanarCarve,
          carvedBytes: carved.hasNonPlanarCarve ? carvedBytes : null,
          carveMask: carved.carveMask,
          carveBox: carved.carveBox,
        }
        if (!carved.hasNonPlanarCarve) releaseBuffer(carvedBytes.buffer)
      }
    }
  }

  function ensureSkinCap(
    state: SkinState,
    asset: Asset,
    allPlanes: readonly HeroPlane[],
    live: HeroCrop | undefined,
    occScaleVal: number,
    partMask: number,
    thick: number,
    backWall: boolean,
  ): Held<GPUBuffer> | null {
    const hasCarveCaps = Boolean(live && state.live?.hasNonPlanarCarve)
    if (allPlanes.length === 0 && !hasCarveCaps) {
      if (state.cap?.gpu) { state.cap.gpu.release(); state.cap = undefined }
      return null
    }
    const liveTag = hasCarveCaps ? `${state.live!.revision}:${live!.origin.join(',')}:${live!.size.join(',')}:${occScaleVal}` : ''
    const capKey = JSON.stringify([allPlanes, thick, backWall, partMask, liveTag])
    if (state.cap?.key !== capKey) {
      const planeData = allPlanes.length ? makeCaps(asset.mesh, allPlanes, thick, backWall, partMask) : null
      const carveData = hasCarveCaps && state.live?.carveMask && state.live.carvedBytes && state.live.carveBox
        ? makeCarveCaps(asset, state.live.carveMask, state.live.carvedBytes, state.live.carveBox, live!, occScaleVal, allPlanes, thick, backWall, partMask)
        : null
      let data: Float32Array<ArrayBuffer>
      if (planeData && planeData.length && carveData && carveData.length) {
        data = new Float32Array(planeData.length + carveData.length)
        data.set(planeData, 0)
        data.set(carveData, planeData.length)
      } else {
        data = (planeData && planeData.length ? planeData : carveData) ?? new Float32Array()
      }
      const cap = data.length ? hold(uploadBuffer(device, 'hero-cut-strip', data, GPUBufferUsage.VERTEX), b => b.destroy()) : null
      releaseBuffer(planeData?.buffer)
      releaseBuffer(carveData?.buffer)
      releaseBuffer(data.buffer)
      state.cap?.gpu?.release()
      state.cap = { key: capKey, gpu: cap }
    }
    return state.cap?.gpu ?? null
  }

  function requireAlive() {
    if (dead) throw new Error('Hero renderer is destroyed')
  }
  function pipeDescriptor(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    cap: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    side: number,
    detailAtlas: boolean,
    merged = false,
    solid = false,
    cullMode: GPUCullMode = 'none',
    glassStage: GlassStage = 0,
  ): { key: string; desc: GPURenderPipelineDescriptor } {
    const useSolid = solid && kind !== 'probe' && !cap
    const effSide = useSolid ? 0 : side
    const stage: GlassStage = kind === 'colour' || kind === 'colourVel' ? glassStage : 0
    const key = `${kind}/${format}/${mirrored}/${cap}/${debug}/${sceneLighting}/${effSide}/${detailAtlas}${merged ? '/merged' : ''}${useSolid ? `/solid/${cullMode}` : ''}${stage ? `/glass${stage}` : ''}`
    const targets: GPUColorTargetState[] = [{ format, writeMask: kind === 'probe' ? 0 : GPUColorWrite.ALL, ...(stage ? { blend: GLASS_BLEND[stage] } : {}) }]
    // The multiply leaves motion to the add, which writes the pane's own (#1155).
    if (kind === 'colourVel') targets.push({ format: VELOCITY_FORMAT, ...(stage === 1 ? { writeMask: 0 } : {}) })
    const entryPoint = useSolid
      ? (kind === 'colourVel' ? 'colourVelSolid' : kind === 'aux' ? 'auxSolid' : 'colourSolid')
      : kind
    const fragConstants: Record<string, number> = {
      CAP: Number(cap),
      DETAIL_ATLAS: Number(detailAtlas),
      ...(useSolid ? {} : { PANE_SIDE: side }),
      ...(kind !== 'aux' ? { SCENE_LIGHTING: Number(sceneLighting) } : {}),
      ...(kind === 'colour' || kind === 'colourVel' ? { DEBUG: heroDebugMode(debug) } : {}),
      ...(stage ? { GLASS_STAGE: stage } : {}),
    }
    return {
      key,
      desc: {
        label: `hero-${key}`, layout: kind === 'probe' ? probePipeLayout : beautyLayout,
        vertex: { module, entryPoint: cap ? 'capVertex' : 'meshVertex', buffers: cap ? capLayout : merged ? mergedLayout : meshLayout,
          constants: { PREVIOUS: Number(kind === 'colourVel' || kind === 'probe') } },
        fragment: { module, entryPoint, targets, constants: fragConstants },
        primitive: { topology: 'triangle-list', frontFace: mirrored ? 'cw' : 'ccw', cullMode: useSolid ? cullMode : 'none' },
        // The multiply only tests depth; the add passes exactly where it did (the depth is unchanged between them) and
        // lays the pane's. A pane at the depth already there fails both, never only the multiply (#1155).
        depthStencil: kind === 'probe' ? undefined : {
          format: DEPTH, depthWriteEnabled: kind !== 'aux' && stage !== 1,
          depthCompare: kind === 'aux' ? 'equal' : 'less',
        },
      },
    }
  }
  function pipe(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    cap: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    side: number,
    detailAtlas: boolean,
    solid = false,
    cullMode: GPUCullMode = 'none',
    glassStage: GlassStage = 0,
  ) {
    const { key, desc } = pipeDescriptor(kind, format, mirrored, cap, debug, sceneLighting, side, detailAtlas, false, solid, cullMode, glassStage)
    let pipeline = pipes.get(key)
    if (pipeline) return pipeline
    pipeline = device.createRenderPipeline(desc)
    pipes.set(key,pipeline)
    return pipeline
  }
  /** The whole-skin pipeline only once it is compiled (rule 11): until then a skin keeps its range draws. */
  function mergedPipe(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    detailAtlas: boolean,
    solid = false,
    cullMode: GPUCullMode = 'none',
  ) {
    return pipes.get(pipeDescriptor(kind, format, mirrored, false, debug, sceneLighting, 0, detailAtlas, true, solid, cullMode).key)
  }
  // Pre-compile scene-lighting pipeline variants sequentially (max 1 in-flight, paced across rAF + delay in browsers)
  // instead of dumping 24 `createRenderPipelineAsync` calls into `Promise.all`, which starved WebKit's serial Metal
  // work queue for 7-8 seconds on iPhone when the first hero car loaded (#903).
  // Core Early-Z solid beauty + glass + aux variants compile first; secondary carved/cap/detailAtlas/mirrored variants
  // finish pacing in the background.
  const inBrowser = typeof requestAnimationFrame === 'function'
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : ''
  const isWebKitBrowser = inBrowser && (/AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua))
  const warmDelayMs = isWebKitBrowser ? 50 : inBrowser ? 16 : 0
  const yieldWarm = (): Promise<void> => new Promise<void>((resolve) => {
    if (!inBrowser) { resolve(); return }
    requestAnimationFrame(() => {
      if (warmDelayMs > 0) setTimeout(resolve, warmDelayMs)
      else resolve()
    })
  })
  type Variant = readonly [PassKind, GPUTextureFormat, boolean, boolean, number, boolean, boolean?, boolean?, GPUCullMode?, GlassStage?]
  const compileVariant = async ([kind, format, mirrored, cap, side, detailAtlas, merged, solid, cullMode, glassStage]: Variant) => {
    if (dead) return
    const { key, desc } = pipeDescriptor(kind, format, mirrored, cap, 'beauty', true, side, detailAtlas, merged, solid, cullMode, glassStage)
    if (pipes.has(key)) return
    try {
      const compiled = await device.createRenderPipelineAsync(desc)
      if (!dead && !pipes.has(key)) pipes.set(key, compiled)
    } catch {
      // Ignore prewarm failures; synchronous fallback in `pipe()` handles unsupported/mocked variants.
    }
  }
  const coreVariants: readonly Variant[] = warmFormat
    ? [
        // Early-Z intact/crumpled pipelines (zero discard) compile first (#1141).
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'back'],
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'none'],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, false, false, true, 'back'],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, false, false, true, 'none'],
        ['colour', warmFormat, false, false, 0, false, false, true, 'back'],
        ['colour', warmFormat, false, false, 0, false, false, true, 'none'],
        // A street's far LOD1 cars drawn whole in one Early-Z call (#957, #1141).
        ['colourVel', warmFormat, false, false, 0, false, true, true, 'back'],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, false, true, true, 'back'],
        ['colour', warmFormat, false, false, 0, false, true, true, 'back'],
        // Side-0 carved/mixed-range variants needed immediately when an intact mesh mixes single-sided and liner triangles.
        ['colourVel', warmFormat, false, false, 0, false],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, false],
        // Blended see-through glass: far panes (front faces culled) then near ones, each a multiply and an add (#1155).
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'front', 1],
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'front', 2],
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'back', 1],
        ['colourVel', warmFormat, false, false, 0, false, false, true, 'back', 2],
      ]
    : []
  const secondaryVariants: readonly Variant[] = warmFormat
    ? [
        ['colourVel', warmFormat, false, false, 0, true, true, true, 'back'],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, true, true, true, 'back'],
        ['colour', warmFormat, false, false, 0, true, true, true, 'back'],
        // Carved merged variants for damaged far LOD1 skins (#957, #1141).
        ['colourVel', warmFormat, false, false, 0, false, true],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, false, true],
        ['colour', warmFormat, false, false, 0, false, true],
        ['colourVel', warmFormat, false, false, 0, true, true],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, true, true],
        ['colour', warmFormat, false, false, 0, true, true],
        ['colourVel', warmFormat, false, false, 1, false, false, false, 'none', 1],
        ['colourVel', warmFormat, false, false, 1, false, false, false, 'none', 2],
        ['colourVel', warmFormat, false, false, 2, false, false, false, 'none', 1],
        ['colourVel', warmFormat, false, false, 2, false, false, false, 'none', 2],
        ['colour', warmFormat, false, false, 0, false],
        ['colour', warmFormat, false, false, 1, false, false, false, 'none', 1],
        ['colour', warmFormat, false, false, 1, false, false, false, 'none', 2],
        ['colour', warmFormat, false, false, 2, false, false, false, 'none', 1],
        ['colour', warmFormat, false, false, 2, false, false, false, 'none', 2],
        ['colourVel', warmFormat, false, false, 0, true, false, true, 'back'],
        ['colourVel', warmFormat, false, false, 0, true, false, true, 'none'],
        ['colourVel', warmFormat, false, false, 0, true],
        ['colourVel', warmFormat, false, false, 1, true, false, false, 'none', 1],
        ['colourVel', warmFormat, false, false, 1, true, false, false, 'none', 2],
        ['colourVel', warmFormat, false, false, 2, true, false, false, 'none', 1],
        ['colourVel', warmFormat, false, false, 2, true, false, false, 'none', 2],
        ['aux', VIS_NORMAL_FORMAT, false, false, 0, true],
        ['colour', warmFormat, false, false, 0, true],
        ['colour', warmFormat, false, false, 1, true, false, false, 'none', 1],
        ['colour', warmFormat, false, false, 1, true, false, false, 'none', 2],
        ['colour', warmFormat, false, false, 2, true, false, false, 'none', 1],
        ['colour', warmFormat, false, false, 2, true, false, false, 'none', 2],
        ['colourVel', warmFormat, false, true, 0, false],
        ['colour', warmFormat, false, true, 0, false],
        ['aux', VIS_NORMAL_FORMAT, false, true, 0, false],
        ['colour', warmFormat, true, false, 0, false],
        ['colour', warmFormat, true, false, 1, false, false, false, 'none', 1],
        ['colour', warmFormat, true, false, 1, false, false, false, 'none', 2],
        ['colour', warmFormat, true, false, 2, false, false, false, 'none', 1],
        ['colour', warmFormat, true, false, 2, false, false, false, 'none', 2],
        ['colour', warmFormat, true, false, 0, true],
        ['colour', warmFormat, true, false, 1, true, false, false, 'none', 1],
        ['colour', warmFormat, true, false, 1, true, false, false, 'none', 2],
        ['colour', warmFormat, true, false, 2, true, false, false, 'none', 1],
        ['colour', warmFormat, true, false, 2, true, false, false, 'none', 2],
        ['colour', warmFormat, true, true, 0, false],
        ['colour', warmFormat, false, false, 0, false, false, true, 'front', 1],
        ['colour', warmFormat, false, false, 0, false, false, true, 'front', 2],
        ['colour', warmFormat, false, false, 0, false, false, true, 'back', 1],
        ['colour', warmFormat, false, false, 0, false, false, true, 'back', 2],
        // The podium reflection's mirrored glass.
        ['colour', warmFormat, true, false, 0, false, false, true, 'front', 1],
        ['colour', warmFormat, true, false, 0, false, false, true, 'front', 2],
        ['colour', warmFormat, true, false, 0, false, false, true, 'back', 1],
        ['colour', warmFormat, true, false, 0, false, false, true, 'back', 2],
      ]
    : []
  let warmCoreReady: Promise<void> = Promise.resolve()
  let warmReady: Promise<void> = Promise.resolve()
  if (warmFormat && typeof device.createRenderPipelineAsync === 'function') {
    let resolveCore!: () => void
    warmCoreReady = new Promise<void>((r) => { resolveCore = r })
    warmReady = (async () => {
      try {
        for (let i = 0; i < coreVariants.length; i++) {
          if (dead) return
          await compileVariant(coreVariants[i])
          if (inBrowser && i + 1 < coreVariants.length && !dead) await yieldWarm()
        }
      } finally {
        resolveCore()
      }
      for (let i = 0; i < secondaryVariants.length; i++) {
        if (dead) return
        if (inBrowser) await yieldWarm()
        if (dead) return
        await compileVariant(secondaryVariants[i])
      }
    })()
  }
  const warmGate = inBrowser ? warmCoreReady : warmReady
  // Persistent per-asset bind-group cache (keyed by the current `surfaceMaskOn` flag)
  // so steady-state hero draws avoid per-frame `createView()` + `createBindGroup()` churn.
  const cachedAssetGroups = new WeakMap<Asset, { maskOn: boolean; group: GPUBindGroup }>()
  /** `Asset.vertexCharts`, made once: each vertex takes its range's chart; a vertex two charts claim keeps range draws. */
  function vertexChartsOf(asset: Asset): GPUBuffer | null {
    if (asset.vertexCharts !== undefined) return asset.vertexCharts
    const { mesh, draws, rects } = asset
    const count = mesh.vertices.byteLength / VERTEX_BYTES
    const out = new Float32Array(count * 4), claimed = new Uint8Array(count)
    const index = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
    for (let k = 0; k < draws.length; k++) {
      const { first, count: n } = draws[k]
      const u = rects[k*4], v = rects[k*4+1], w = rects[k*4+2], h = rects[k*4+3]
      for (let i = first; i < first + n; i++) {
        const at = index.getUint16(i * 2, true) * 4
        if (claimed[at >> 2]) {
          if (out[at] !== u || out[at+1] !== v || out[at+2] !== w || out[at+3] !== h) return asset.vertexCharts = null
          continue
        }
        claimed[at >> 2] = 1
        out[at] = u; out[at+1] = v; out[at+2] = w; out[at+3] = h
      }
    }
    const buffer = device.createBuffer({ label: 'hero-vertex-charts', size: out.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(buffer, 0, out)
    return asset.vertexCharts = buffer
  }
  function assetGroup(asset: Asset) {
    const rec = cachedAssetGroups.get(asset)
    if (rec && rec.maskOn === surfaceMaskOn) return rec.group
    const atlasView = (asset.atlasView ??= asset.atlas.createView())
    const maskView = surfaceMaskOn && asset.surfaceMask ? (asset.surfaceMaskView ??= asset.surfaceMask.createView()) : dummyDetailView
    const group = device.createBindGroup({ layout: assetLayout, entries: [
      { binding: 0, resource: atlasView }, { binding: 1, resource: sampler },
      // No mask (sub-meshes, the LOD1, older bakes, a failed load, or switched off): the shared zero texel, whose
      // alpha keeps the coarse layers.
      { binding: 3, resource: maskView },
    ] })
    cachedAssetGroups.set(asset, { maskOn: surfaceMaskOn, group })
    return group
  }
  function objectGroupFor(state: SkinState, slotBuf: GPUBuffer, occ: GPUTextureView, heat: GPUTextureView, crash: GPUTextureView): GPUBindGroup {
    let map = state.objGroups
    if (!map) { map = new WeakMap(); state.objGroups = map }
    const cached = map.get(slotBuf)
    if (cached && cached.occ === occ && cached.heat === heat && cached.crash === crash) return cached.group
    const group = device.createBindGroup({ layout: objectLayout, entries: [
      { binding: 0, resource: { buffer: slotBuf, size: HERO_INSTANCE_BYTES } },
      { binding: 1, resource: occ },
      { binding: 2, resource: heat },
      { binding: 3, resource: crash },
      { binding: 4, resource: crashSampler },
    ] })
    map.set(slotBuf, { occ, heat, crash, group })
    return group
  }
  const viewWordsScratch = new Float32Array(HERO_VIEW_BYTES / 4)
  let instWordsBuf = new ArrayBuffer(Math.max(1, stride))
  let instWordsF32 = new Float32Array(instWordsBuf)
  let instWordsI32 = new Int32Array(instWordsBuf)
  let instWordsU32 = new Uint32Array(instWordsBuf)
  const EMPTY_PLANES: readonly HeroPlane[] = []
  const ZERO_V3_LOCAL: V3 = [0, 0, 0]
  const ZERO_V4_LOCAL: V4 = [0, 0, 0, 0]
  const ONE_V4_LOCAL: V4 = [1, 1, 1, 1]

  function dropSkin(state: SkinState) {
    if (skins.get(state.skin.id) !== state) return
    skins.delete(state.skin.id)
    state.live?.gpu.release()
    releaseBuffer(state.live?.carvedBytes?.buffer)
    releaseBuffer(state.live?.carveMask?.buffer)
    state.cap?.gpu?.release()
    state.lineage.release()
  }
  function register(id: HeroSkin['id'], generation: number, lineage: Held<Lineage>, parent?: HeroSkin): HeroSkin {
    const old = skins.get(id)
    if (old) dropSkin(old)
    const asset = lineage.value.asset
    const skin: HeroSkin = { id, generation, skinParent: lineage.value.originId, heat: lineage.value.heat,
      driverDoor: (front, low, per) => driverDoorOf(asset.mesh, asset.size, front, low, per),
      get lampSources() { return asset.lampSources ??= heroLampSources(asset.mesh, asset.size[2]/2) },
      doorFLHinge: (frontZ, frontNegative) => doorFLHingeOf(asset.mesh, asset.size, frontZ, frontNegative),
      bytes: lineage.value.asset.bytes, hasEngineBay: lineage.value.asset.mesh.hasEngineBay, hasGlass: asset.draws.some((r) => r.layer === 1), pick: (instance, eye, dir, max) => { const s = requireSkin(skin); return pickAsset(s.lineage.value.asset, instance, eye, dir, max, s.live) }, release: () => dropSkin(state) }
    const state: SkinState = { skin, lineage, parent }
    skins.set(id,state)
    return skin
  }
  function requireSkin(skin: HeroSkin): SkinState {
    const state = skins.get(skin.id)
    if (!state || state.skin !== skin) throw new Error('Hero skin generation is no longer active')
    return state
  }
  function destroySlot(slot: Slot) { slot.view.destroy(); slot.instances.destroy() }
  function destroy() {
    if (dead) return
    dead = true
    for (const entry of pending.values()) entry.release()
    pending.clear()
    for (const state of skins.values()) dropSkin(state)
    for (const release of activeFrames) release()
    for (const slot of freeSlots) destroySlot(slot)
    freeSlots.length = 0
    pipes.clear()
    history.clear()
    forgetCrashGrids(true)
    if (shadowGpu) {
      shadowGpu.selBufs[0].destroy()
      shadowGpu.selBufs[1].destroy()
      shadowGpu = null
    }
    shadowCascadeCache = null
    shadowUniformBuf?.destroy(); shadowUniformBuf = null; shadowUniformCap = 0
    shadowDraws.length = 0
    if (shadowRetained.length) { releaseShadowRetained(shadowRetained); shadowRetained = [] }
    dummyOcc.destroy(); dummyHeat.destroy(); dummyScene.destroy(); dummyDetail.destroy(); dummyCrash.destroy()
    dummyGlobals.destroy(); dummySun.destroy(); dummyLights.destroy(); dummySkySh.destroy(); dummyEnvProbe.destroy()
  }
  void device.lost.then(destroy)

  return {
    async loadSkin(id,generation,input) {
      requireAlive()
      // Acquire before releasing an older request so a same-hash update coalesces.
      const request = { ...acquire(device,input,get), generation }
      pending.get(id)?.release()
      pending.set(id,request)
      try {
        const [asset] = await Promise.all([request.loaded, warmGate])
        if (pending.get(id) !== request || dead) throw new Error('Hero skin generation superseded')
        const wantRest = input.baseline.restSize ?? input.baseline.size
        if (asset.size.some((n,i) => n !== wantRest[i])) throw new Error('Hero baseline extent differs for the same hash')
        // Shrink lineage heatGrid to coarse 10 cm resolution (61x smaller than 2.5 cm fine; small synthetic tests keep scale 1).
        const heatScale = Math.max(1, Math.round(asset.gridPer), asset.size[0] > 100 ? Math.max(1, Math.round(asset.size[0] / 50)) : 1)
        const lineage = hold<Lineage>({ originId: id, asset, heat: new HeroHeat(asset.size, heatScale) }, value => {
          value.heatTexture?.gpu.release()
          value.heat.release()
          request.release()
        })
        return register(id,generation,lineage)
      } catch (error) {
        request.release()
        throw new Error(`Hero ${id} generation ${generation} (${input.descriptor.sha256}): ${String(error)}`, { cause: error })
      } finally {
        if (pending.get(id) === request) pending.delete(id)
      }
    },
    forkSkin(parent,id,generation) {
      requireAlive()
      const { lineage } = requireSkin(parent)
      lineage.retain()
      pending.get(id)?.release()
      pending.delete(id)
      return register(id,generation,lineage,parent)
    },
    releaseSkin(id,generation) {
      const loading = pending.get(id)
      if (loading?.generation === generation) {
        pending.delete(id)
        loading.release()
      }
      const state = skins.get(id)
      if (state?.skin.generation === generation) dropSkin(state)
    },
    occupancyWrites: heroOccupancyWrites,
    warmLive() {
      // No-op (#1141): coarse 10 cm occupancy (~15 KiB) is uploaded on demand only when a car is carved.
    },
    prepare(view,target,temporal,instances,debug = 'beauty') {
      requireAlive()
      if (view.vp.length !== 16 || (temporal.prevVP && temporal.prevVP.length !== 16)) throw new RangeError('Hero view requires 4x4 projection matrices')
      const required = Math.max(1,instances.length)*stride
      const i = freeSlots.findIndex(s => s.instances.size >= required)
      const slot = i >= 0 ? freeSlots.splice(i,1)[0] : {
        view: device.createBuffer({ label: 'hero-view-uniforms', size: HERO_VIEW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        instances: device.createBuffer({ label: 'hero-instance-uniforms', size: required, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      }
      const releases: (() => void)[] = []
      const poses = new Map<HeroSkin,Pose>()
      const draws: Draw[] = []
      let ended = false
      const release = () => {
        activeFrames.delete(release)
        for (const drop of releases.splice(0)) drop()
        if (dead || (DEVICE === 'phone' && freeSlots.length >= 8)) destroySlot(slot)
        else freeSlots.push(slot)
      }
      activeFrames.add(release)
      const origin = view.origin ?? ZERO_V3_LOCAL
      const viewWords = viewWordsScratch
      viewWords.set(view.vp,0)
      viewWords.set(temporal.prevVP ?? view.vp,16)
      viewWords[32] = temporal.ndcJitter[0]; viewWords[33] = temporal.ndcJitter[1]; viewWords[34] = target.width; viewWords[35] = target.height
      viewWords[36] = view.eye[0]; viewWords[37] = view.eye[1]; viewWords[38] = view.eye[2]; viewWords[39] = view.sky?.blend ?? 0
      viewWords[40] = view.sun[0]; viewWords[41] = view.sun[1]; viewWords[42] = view.sun[2]; viewWords[43] = view.sun[3]
      viewWords[44] = view.sunColour[0]; viewWords[45] = view.sunColour[1]; viewWords[46] = view.sunColour[2]; viewWords[47] = view.sunColour[3]
      viewWords[48] = view.ambient[0]; viewWords[49] = view.ambient[1]; viewWords[50] = view.ambient[2]; viewWords[51] = view.ambient[3]
      viewWords[52] = view.tubeAnchor[0]; viewWords[53] = view.tubeAnchor[1]; viewWords[54] = view.tubeAnchor[2]; viewWords[55] = view.clipBelowY ?? -1e9
      if (view.sky) {
        viewWords[56] = view.sky.sun[0]; viewWords[57] = view.sky.sun[1]; viewWords[58] = view.sky.sun[2]; viewWords[59] = view.sky.exposure
      } else {
        viewWords[56] = 1; viewWords[57] = 0; viewWords[58] = 0; viewWords[59] = 0
      }
      if (view.envProbe) {
        viewWords[60] = view.envProbe.weight; viewWords[61] = view.envProbe.maxMip; viewWords[62] = view.envProbe.exposureScale ?? 1; viewWords[63] = view.envProbe.softboxGain ?? 1
      } else {
        viewWords[60] = 0; viewWords[61] = 4; viewWords[62] = 1; viewWords[63] = 1
      }
      const llo = view.localLightOffset ?? ZERO_V3_LOCAL
      viewWords[64] = llo[0]; viewWords[65] = llo[1]; viewWords[66] = llo[2]; viewWords[67] = view.lampPhases ?? patrolPulseMask(0)
      if (STYLE_C) { viewWords[68] = view.giActive === false ? 0 : 1; viewWords[69] = 0; viewWords[70] = 0; viewWords[71] = 0 }
      device.queue.writeBuffer(slot.view,0,viewWords)
      const vGlobals = view.lighting?.globals ?? dummyGlobals
      const vSunMap = view.lighting && !view.lighting.reflected ? view.lighting.sunMap : dummySunView
      const vLocalLights = view.lighting?.localLights ?? dummyLights
      const vSkyView = view.sky?.lut.skyView ?? dummySceneView
      const vSkySampler = view.sky?.lut.skyViewSampler ?? sampler
      const vSkySh = view.sky?.lut.shBuffer ?? dummySkySh
      const vDetailAtlas = view.detailAtlas ?? dummyDetailView
      const vEnvTex = view.envProbe?.texture ?? dummyEnvProbeView
      const vEnvSampler = view.envProbe?.sampler ?? sampler
      let vg = slot.viewGroup
      if (!vg || vg.tubeLights !== view.tubeLights || vg.knobs !== view.knobs || vg.globals !== vGlobals
          || vg.sunMap !== vSunMap || vg.localLights !== vLocalLights || vg.skyView !== vSkyView
          || vg.skySampler !== vSkySampler || vg.skySh !== vSkySh || vg.detailAtlas !== vDetailAtlas
          || vg.envTex !== vEnvTex || vg.envSampler !== vEnvSampler) {
        const group = device.createBindGroup({ layout: viewLayout, entries: [
          { binding: 0, resource: { buffer: slot.view } }, { binding: 1, resource: { buffer: view.tubeLights } },
          { binding: 2, resource: { buffer: view.knobs } },
          { binding: 3, resource: { buffer: vGlobals } },
          { binding: 4, resource: vSunMap },
          { binding: 5, resource: { buffer: vLocalLights } },
          { binding: 6, resource: vSkyView },
          { binding: 7, resource: vSkySampler },
          { binding: 8, resource: { buffer: vSkySh } },
          { binding: 9, resource: vDetailAtlas },
          { binding: 10, resource: vEnvTex },
          { binding: 11, resource: vEnvSampler },
        ] })
        vg = slot.viewGroup = {
          tubeLights: view.tubeLights, knobs: view.knobs, globals: vGlobals, sunMap: vSunMap,
          localLights: vLocalLights, skyView: vSkyView, skySampler: vSkySampler, skySh: vSkySh,
          detailAtlas: vDetailAtlas, envTex: vEnvTex, envSampler: vEnvSampler, group,
        }
      }
      const viewGroup = vg.group

      if (temporal.main) { mainFrame++; settleHeroHeat() }
      crashFrame++
      if ((crashFrame & 63) === 0) forgetCrashGrids(false)
      // Rate-limit crash-field rebuilds to at most 1 dirty vehicle per frame across both `castShadows` and `prepare`,
      // prioritizing the nearest car to the camera (#929), and one car's to one every `CRASH_FIELD_GAP` frames after its first (#958).
      const alreadyShadowBuilt = shadowRebuiltState
      if (temporal.main) shadowRebuiltState = null
      let priorityCrashState: DeformState | null = null
      let priorityCrashRig: Float32Array | null = null
      let priorityCrashDistSq = Infinity
      if (crashSettings().mode === 'field') {
        const settingsRevision = crashSettingsRevision()
        const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
        for (let k = 0; k < instances.length; k++) {
          const inst = instances[k]
          const st = inst.deform
          if (!st || !(st.impactCount ?? 0)) continue
          // If `castShadows` already spent this frame's 1-car rebuild budget, only allow upgrading that same state's rig.
          if (alreadyShadowBuilt && st !== alreadyShadowBuilt) continue
          const skinState = skins.get(inst.skin.id)
          if (!skinState || skinState.skin !== inst.skin) continue
          const rig = crashRigLocalOf(skinState.lineage.value.asset.mesh, inst.deformOrigin ?? ZERO_V3_LOCAL, inst.deformScale ?? 1)
          const entry = crashGrids.get(st)
          if (entry && (!crashGridStale(entry, st.revision, settingsRevision, rig) || crashGridWaits(entry, st, settingsRevision, rig))) continue
          const dx = inst.worldMat[12] - ex, dy = inst.worldMat[13] - ey, dz = inst.worldMat[14] - ez
          const distSq = dx * dx + dy * dy + dz * dz
          if (st === priorityCrashState) {
            if (distSq < priorityCrashDistSq) priorityCrashDistSq = distSq
            if (!priorityCrashRig && rig) priorityCrashRig = rig
          } else if (distSq < priorityCrashDistSq) {
            priorityCrashState = st
            priorityCrashDistSq = distSq
            priorityCrashRig = rig
          }
        }
        if (priorityCrashState && !priorityCrashRig) {
          for (let k = 0; k < instances.length; k++) {
            const inst = instances[k]
            if (inst.deform !== priorityCrashState) continue
            const skinState = skins.get(inst.skin.id)
            if (!skinState || skinState.skin !== inst.skin) continue
            const rig = crashRigLocalOf(skinState.lineage.value.asset.mesh, inst.deformOrigin ?? ZERO_V3_LOCAL, inst.deformScale ?? 1)
            if (rig) { priorityCrashRig = rig; break }
          }
        }
      }
      if (instWordsBuf.byteLength < required) {
        instWordsBuf = new ArrayBuffer(required)
        instWordsF32 = new Float32Array(instWordsBuf)
        instWordsI32 = new Int32Array(instWordsBuf)
        instWordsU32 = new Uint32Array(instWordsBuf)
      }
      const words = instWordsF32
      const ints = instWordsI32
      const uints = instWordsU32
      words.fill(0, 0, required / 4)
      try {
        for (let j = 0; j < instances.length; j++) {
          const instance = instances[j]
          const state = requireSkin(instance.skin)
          const lineage = state.lineage.value, { asset, heat } = lineage
          const { live } = instance
          const rawPlanes = instance.planes
          const allPlanes = rawPlanes && rawPlanes.length ? normalizePlanes(rawPlanes) : EMPTY_PLANES
          if (allPlanes.length > 4 && !live) throw new Error('More than four hero cuts require authoritative occupancy')
          const priorLive = state.live
          if (priorLive && !live) throw new Error('Repair a damaged hero with a fresh skin generation')
          const occScaleVal = live ? (live.scale ?? 1) : (1 / (asset.gridPer || 1))
          if (live) syncSkinLive(state, asset, live, allPlanes, occScaleVal)
          const field = heat.values
          if (field && heat.revision > 0 && lineage.heatTexture?.revision !== heat.revision) {
            // The field's size never changes, so its texture is made once and written again as the field changes: a
            // burning car's field changes for as long as it burns, and a new 3D texture each time was a texture made
            // and one destroyed on every one of those frames (#942).
            // Only the rows that changed are sent: a fire lays a slab of the field a frame (`HeroHeat.burn`).
            const dirty = heat.takeDirty()
            if (lineage.heatTexture) {
              if (dirty) writeVolume(device,lineage.heatTexture.gpu.value,heat.size,field,dirty)
              lineage.heatTexture.revision = heat.revision
            } else {
              const texture = volume(device,heat.size,'r8unorm',field)
              lineage.heatTexture = { revision: heat.revision, gpu: hold(texture,t => t.destroy()), view: texture.createView() }
            }
          }
          const partMask = instance.partMask ?? HERO_ALL_PARTS
          if (!Number.isInteger(partMask) || partMask < -0x80000000 || partMask > 0xffffffff) throw new RangeError('Hero part mask must be a 32-bit integer')
          const parts = packLivery(partMask, instance.livery, instance.liveryOn)
          const thick = capThickness(instance.sheetThickness)
          const backWall = asset.gridPer > 1 || (!!instance.ejected && (instance.hasEngineBay ?? asset.mesh.hasEngineBay))
          state.capPrefs = { thick, backWall }
          ensureSkinCap(state, asset, allPlanes, live, occScaleVal, parts[0], thick, backWall)

          const offset = j*stride
          const base = offset/4
          if (instance.worldMat.length !== 16 || poses.has(instance.skin)) throw new Error('Hero frame needs one matrix per unique skin')
          words.set(instance.worldMat,base)
          const previous = temporal.prevVP && !temporal.cameraCut
            ? history.get(instance.skin) ?? (state.parent ? history.get(state.parent) : undefined)
            : undefined
          const lamps = instance.lampMask ?? ZERO_V4_LOCAL
          if (previous) {
            words.set(previous.world,base+16)
            const oldOrigin = temporal.previousOrigin ?? previous.origin
            for (let a = 0; a < 3; a++) words[base+28+a] += previous.origin[a]-oldOrigin[a]
          }
          const planeCount = allPlanes.length > 4 ? 4 : allPlanes.length
          const planeStart = allPlanes.length - planeCount
          for (let k = 0; k < planeCount; k++) words.set(allPlanes[planeStart + k], base + 32 + k * 4)
          const materialId = instance.paintMaterialId
          if (materialId !== undefined && (!Number.isInteger(materialId) || materialId < 0 || materialId >= OEM_MATERIALS.length)) {
            throw new RangeError('Hero paint material ID is outside the OEM catalog')
          }
          const tint = instance.paintTint ?? ONE_V4_LOCAL
          const customColour = tint[0] !== 1 || tint[1] !== 1 || tint[2] !== 1
          const paintColour = materialId === undefined && !customColour ? ALPINE_WHITE : tint
          words[base+48] = paintColour[0]; words[base+49] = paintColour[1]; words[base+50] = paintColour[2]; words[base+51] = tint[3]
          words[base+52] = lamps[0]; words[base+53] = lamps[1]; words[base+54] = lamps[2]; words[base+55] = lamps[3]
          const status = previous
            ? (lamps[0] !== previous.lamps[0] || lamps[1] !== previous.lamps[1] || lamps[2] !== previous.lamps[2] || lamps[3] !== previous.lamps[3] ? 2 : 1)
            : 0
          words[base+56] = status; words[base+57] = instance.glassCrack ?? 0; words[base+58] = instance.heatGain ?? 1; words[base+59] = Number(instance.frontZ ?? ((instance.deform?.front ?? 0) >= 2))
          if (live) {
            ints[base+60] = live.origin[0]; ints[base+61] = live.origin[1]; ints[base+62] = live.origin[2]
          } else {
            ints[base+60] = 0; ints[base+61] = 0; ints[base+62] = 0
          }
          ints[base+63] = planeCount
          const mode = Number(!!live) | (Number(heat.revision > 0)<<1) | (Number(!!instance.ejected)<<2) | (Number(!!instance.frontNegative)<<3)
            | (materialId === undefined ? 0 : HAS_PAINT_MATERIAL | (materialId << PAINT_MATERIAL_SHIFT))
            | (customColour || materialId === undefined ? HAS_PAINT_TINT : 0)
            | (asset.mesh.hasAlbedoAtlas ? HAS_ALBEDO_ATLAS : 0)
            | (instance.opaqueGlass ? OPAQUE_GLASS : 0)
            | (instance.coarse ? COARSE_SKIN : 0)
            | (instance.wrecked ? WRECKED : 0)
            | (instance.strobes === false ? STROBES_OFF : 0)
          const lsz = live?.size ?? empty
          uints[base+64] = lsz[0]; uints[base+65] = lsz[1]; uints[base+66] = lsz[2]; uints[base+67] = mode
          const cc = instance.crackCenter ?? ZERO_V4_LOCAL
          words[base+68] = cc[0]; words[base+69] = cc[1]; words[base+70] = cc[2]; words[base+71] = cc[3]
          parts[1] = (parts[1] | packLamps(instance.lamps)) >>> 0
          uints[base+72] = parts[0]; uints[base+73] = parts[1]; uints[base+74] = parts[2]; uints[base+75] = parts[3]
          const deformOrigin = instance.deformOrigin ?? ZERO_V3_LOCAL, deformScale = instance.deformScale ?? 1
          const localRig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
          const allowCrashRebuild = instance.deform === priorityCrashState
          const crash = crashGridFor(instance.deform, allowCrashRebuild ? (priorityCrashRig ?? localRig) : localRig, allowCrashRebuild)
          words[base+76] = deformOrigin[0]; words[base+77] = deformOrigin[1]; words[base+78] = deformOrigin[2]; words[base+79] = deformScale
          words[base+80] = crash?.texel ?? 1; words[base+81] = Number(!!crash?.gpu); words[base+82] = Number(crashSettings().detail); words[base+83] = 0
          // Absent rig: every group, the hood and the seams read zero and the field bends every vertex as before.
          words.set(crash?.rig ?? CRASH_RIG_NONE,base+84)
          const db = live ? state.live?.dirtyBounds ?? null : null
          const heatInvScale = 1 / Math.max(1e-4, heat.scale)
          if (db) {
            // Pad by max encoded backing depth (3.75 baseline cells) + 1 occupancy cell margin.
            const pad = Math.max(6, Math.ceil(4 * Math.max(asset.gridPer || 1, 1 / Math.max(occScaleVal, 0.25))))
            words[base+180] = db[0] - pad; words[base+181] = db[1] - pad; words[base+182] = db[2] - pad; words[base+183] = 1
            words[base+184] = db[3] + pad; words[base+185] = db[4] + pad; words[base+186] = db[5] + pad; words[base+187] = heatInvScale
          } else {
            words[base+180] = 0; words[base+181] = 0; words[base+182] = 0; words[base+183] = 0
            words[base+184] = 0; words[base+185] = 0; words[base+186] = 0; words[base+187] = heatInvScale
          }
          // #1141: restSize (xyz, 1/y), occOrigin (xyz, coarseFlag), occScale (xyz = occ/rest, w = baseline cell size in rest cells).
          words[base+188] = asset.size[0]; words[base+189] = asset.size[1]; words[base+190] = asset.size[2]; words[base+191] = 1 / Math.max(1, asset.size[1])
          words[base+192] = live ? live.origin[0] : 0
          words[base+193] = live ? live.origin[1] : 0
          words[base+194] = live ? live.origin[2] : 0
          words[base+195] = occScaleVal < 0.99 ? 1 : 0
          words[base+196] = occScaleVal; words[base+197] = occScaleVal; words[base+198] = occScaleVal; words[base+199] = asset.gridPer || 1
          const frontZFlag = Boolean(instance.frontZ ?? ((instance.deform?.front ?? 0) >= 2))
          const frontNegFlag = Boolean(instance.frontNegative)
          const ws = windscreenFritOf(asset.mesh, asset.size, frontZFlag, frontNegFlag)
          if (ws) {
            words[base+200] = ws.yFoot; words[base+201] = ws.yHeader; words[base+202] = ws.halfWFoot; words[base+203] = ws.halfWHeader
            words[base+204] = ws.alongMin; words[base+205] = ws.alongMax; words[base+206] = ws.rake; words[base+207] = 0
          } else {
            words[base+200] = 0; words[base+201] = 0; words[base+202] = 0; words[base+203] = 0
            words[base+204] = 0; words[base+205] = 0; words[base+206] = 0; words[base+207] = 0
          }
          const doorOpen = instance.doorFLOpen ?? 0
          const doorHinge = doorOpen > 0.005 ? heroDoorFLPivot(asset.mesh, asset.size, frontZFlag, frontNegFlag, instance.doorFLHinge) : null
          if (doorHinge) {
            words[base+208] = doorHinge[0]; words[base+209] = doorHinge[1]; words[base+210] = doorHinge[2]; words[base+211] = doorOpen
          } else {
            words[base+208] = 0; words[base+209] = 0; words[base+210] = 0; words[base+211] = 0
          }
          poses.set(instance.skin,{ world: words.slice(base,base+16),
            origin: [origin[0], origin[1], origin[2]], lamps: [lamps[0], lamps[1], lamps[2], lamps[3]] })

          const occupancy = live ? state.live : undefined
          const heatEntry = lineage.heatTexture
          const cap = state.cap?.gpu
          releases.push(state.lineage.retain())
          if (occupancy) releases.push(occupancy.gpu.retain())
          if (heatEntry) releases.push(heatEntry.gpu.retain())
          if (crash?.gpu) releases.push(crash.gpu.retain())
          if (cap) releases.push(cap.retain())
          const objectGroup = objectGroupFor(
            state,
            slot.instances,
            occupancy?.view ?? dummyOccView,
            heatEntry?.view ?? dummyHeatView,
            crash?.view ?? dummyCrashView,
          )
          const hasClipPlane = (view.clipBelowY ?? -1e9) > -1e8
          const carved = Boolean(live || allPlanes.length > 0 || hasClipPlane)
          const shellOpened = (asset.gridPer > 1 && ((parts[0] & HERO_BODY_PANEL_MASK) !== HERO_BODY_PANEL_MASK)) || Boolean(doorHinge)
          draws.push({ asset, skin: instance.skin, assetGroup: assetGroup(asset),
            objectGroup, offset, cap: cap?.value ?? null, opaqueGlass: !!instance.opaqueGlass,
            carved, ejected: !!instance.ejected, crashActive: Boolean(crash?.gpu), shellOpened })
        }
        if (draws.length) device.queue.writeBuffer(slot.instances,0,words,0,required/4)
      } catch (error) {
        release()
        throw error
      }

      const mirrored = view.mirrored ?? false
      const beauty = temporal.writeVelocity ? 'colourVel' : 'colour'
      const requireFrame = () => {
        requireAlive()
        if (ended) throw new Error('Hero frame slot already released')
      }
      const drawn = { calls: 0, triangles: 0, solidCalls: 0, carvedCalls: 0 }
      function record(pass: GPURenderPassEncoder, kind: PassKind, glass: boolean, only?: ReadonlySet<HeroSkin>, side = 0) {
        requireFrame()
        if (!draws.length) return
        const format = kind === 'aux' || kind === 'probe' ? VIS_NORMAL_FORMAT : target.format
        const sceneLight = !!view.lighting, detailOn = !!view.detailAtlas
        // A skin whose panes draw opaque has every range in this pass: with each vertex's chart bound it is one call,
        // not one a range (#957). Intact/crumpled cars use Early-Z solid (`cullMode: 'back'`, zero discard, #1141).
        const wholeSolid = !glass && kind !== 'probe' ? mergedPipe(kind,format,mirrored,debug,sceneLight,detailOn,true,'back') : undefined
        const wholeCarved = !glass && kind !== 'probe' ? mergedPipe(kind,format,mirrored,debug,sceneLight,detailOn,false,'none') : undefined
        let boundPipe: GPURenderPipeline | null = null
        let viewBound = false
        const bindPipe = (p: GPURenderPipeline) => {
          if (boundPipe !== p) {
            pass.setPipeline(p)
            boundPipe = p
            if (!viewBound) { pass.setBindGroup(0,viewGroup); viewBound = true }
          }
        }
        const wholeSkipped = new Set<Draw>()
        if (wholeSolid || wholeCarved) {
          for (const draw of draws) {
            if (!draw.opaqueGlass || (only && !only.has(draw.skin))) continue
            // Solid merged draw uses hardware backface culling; fall back to per-range when ejected, crash-opened, panel-detached, or carrying exposed double-sided liners.
            if (!draw.carved && (draw.ejected || draw.crashActive || draw.shellOpened || draw.asset.draws.some(r => r.hasLiner))) continue
            const p = draw.carved ? wholeCarved : wholeSolid
            if (!p) continue
            const charts = vertexChartsOf(draw.asset)
            if (!charts) continue
            wholeSkipped.add(draw)
            bindPipe(p)
            pass.setBindGroup(1,draw.assetGroup)
            pass.setBindGroup(2,draw.objectGroup,[draw.offset])
            pass.setVertexBuffer(0,draw.asset.vertex)
            pass.setVertexBuffer(1,charts)
            pass.setIndexBuffer(draw.asset.index,'uint16')
            const n = draw.asset.indexCount
            pass.drawIndexed(n)
            drawn.calls++; drawn.triangles += n / 3
            if (draw.carved) drawn.carvedCalls++; else drawn.solidCalls++
          }
        }
        // See-through panes in the beauty pass draw each range twice: a multiply by the pane's transmittance, then an
        // add of its reflection (#1155). Aux and probe passes draw them once, unblended.
        const blended = glass && (kind === 'colour' || kind === 'colourVel')
        const firstStage: GlassStage = blended ? 1 : 0
        const solidPipes: Partial<Record<string, GPURenderPipeline>> = {}
        const carvedPipes: (GPURenderPipeline | undefined)[] = []
        const solidPipe = (cull: GPUCullMode, stage: GlassStage = 0) =>
          solidPipes[cull + stage] ??= pipe(kind,format,mirrored,false,debug,sceneLight,0,detailOn,true,cull,stage)
        const carvedPipe = (stage: GlassStage = 0) =>
          carvedPipes[stage] ??= pipe(kind,format,mirrored,false,debug,sceneLight,side,detailOn,false,'none',stage)
        // Far-side panes (side 1) are the back faces, so front faces are culled; near-side panes (side 2) the reverse.
        const paneCull: GPUCullMode = side === 1 ? 'front' : side === 2 ? 'back' : 'none'
        for (const draw of draws) {
          if (only && !only.has(draw.skin)) continue
          if (glass && draw.opaqueGlass) continue
          if (wholeSkipped.has(draw)) continue
          const useCarved = kind === 'probe' || draw.carved
          let groupBound = false
          for (const [k,range] of draw.asset.draws.entries()) {
            if ((range.layer === 1 && !draw.opaqueGlass) !== glass) continue
            let targetPipe: GPURenderPipeline
            let rangeCarved = useCarved
            if (useCarved) {
              targetPipe = carvedPipe(firstStage)
            } else if (glass) {
              targetPipe = solidPipe(paneCull,firstStage)
            } else {
              const allDouble = Boolean(range.allDoubleSided || draw.ejected || draw.shellOpened || (draw.crashActive && range.allCrashOpenable))
              const anyDouble = Boolean(range.doubleSided || draw.ejected || draw.shellOpened || (draw.crashActive && range.hasCrashOpenable))
              if (allDouble) {
                targetPipe = solidPipe('none')
              } else if (!anyDouble) {
                targetPipe = solidPipe('back')
              } else {
                // Mixed range (single-sided exterior + double-sided liner/crash-opened triangles): use per-fragment face test.
                targetPipe = carvedPipe()
                rangeCarved = true
              }
            }
            bindPipe(targetPipe)
            if (!groupBound) {
              pass.setBindGroup(1,draw.assetGroup)
              pass.setBindGroup(2,draw.objectGroup,[draw.offset])
              pass.setVertexBuffer(0,draw.asset.vertex)
              pass.setIndexBuffer(draw.asset.index,'uint16')
              groupBound = true
            }
            pass.setVertexBuffer(1,draw.asset.chart,k*16,16)
            pass.drawIndexed(range.count,1,range.first)
            drawn.calls++; drawn.triangles += range.count / 3
            if (rangeCarved) drawn.carvedCalls++; else drawn.solidCalls++
            if (blended) {
              // Bind groups and vertex buffers outlive a pipeline change: the add reuses them.
              bindPipe(useCarved ? carvedPipe(2) : solidPipe(paneCull,2))
              pass.drawIndexed(range.count,1,range.first)
              drawn.calls++; drawn.triangles += range.count / 3
              if (rangeCarved) drawn.carvedCalls++; else drawn.solidCalls++
            }
          }
        }
        if (!glass && draws.some(draw => draw.cap)) {
          bindPipe(pipe(kind,format,mirrored,true,debug,sceneLight,0,false,false,'none'))
          for (const draw of draws) {
            if (!draw.cap) continue
            pass.setBindGroup(1,draw.assetGroup)
            pass.setBindGroup(2,draw.objectGroup,[draw.offset])
            pass.setVertexBuffer(0,draw.cap)
            pass.draw(draw.cap.size/CAP_VERTEX_BYTES)
            drawn.calls++; drawn.triangles += draw.cap.size / CAP_VERTEX_BYTES / 3
            drawn.carvedCalls++
          }
        }
      }

      return {
        count: draws.length,
        drawn,
        recordOpaque(pass) { record(pass,beauty,false) },
        recordGlass(pass,only,side) { record(pass,beauty,true,only,side) },
        recordAux(pass) { record(pass,'aux',false); record(pass,'aux',true) },
        recordProbe(pass,query,finalDepth,scissor) {
          requireFrame()
          if (!draws.length) return
          pass.setScissorRect(...scissor)
          pass.setBindGroup(3,device.createBindGroup({ layout: probeLayout, entries: [
            { binding: 0, resource: { buffer: query.queryBuffer } }, { binding: 1, resource: { buffer: query.outBuffer } },
            { binding: 2, resource: finalDepth },
          ] }))
          record(pass,'probe',false)
          record(pass,'probe',true)
        },
        submitted() {
          requireFrame()
          ended = true
          if (temporal.main) history = poses
          void device.queue.onSubmittedWorkDone().then(
            () => { if (activeFrames.has(release)) release() },
            () => { if (activeFrames.has(release)) release() },
          )
        },
        discard() { requireFrame(); ended = true; release() },
      }
    },
    castShadows(shadows, casters) {
      if (shadowRetained.length) {
        const prevBatch = shadowRetained
        shadowRetained = []
        void device.queue.onSubmittedWorkDone().then(() => releaseShadowRetained(prevBatch), () => releaseShadowRetained(prevBatch))
      }
      shadowDraws.length = 0
      shadowCasterCount = 0
      shadowDrawCount = 0
      shadowSolidDrawCount = 0
      shadowCarvedDrawCount = 0
      shadowRebuiltState = null
      if (dead || !casters.length) return false
      const st = shadows.stats()
      const [sx, sy, sz] = st.sunDir
      const across = Math.hypot(sz, sx)
      const ux = across > 1e-4 ? sz / across : 1
      const uz = across > 1e-4 ? -sx / across : 0
      const vx = sy * uz, vy = sz * ux - sx * uz, vz = -sy * ux
      const o0 = st.snappedOrigins[0], o1 = st.snappedOrigins[1]
      const r0 = st.cascadeRadii[0], r1 = st.cascadeRadii[1], alone0 = st.cascade0Alone
      const ax = Math.floor(o0[0] / 64) * 64, ay = Math.floor(o0[1] / 64) * 64, az = Math.floor(o0[2] / 64) * 64

      // First pass: cull casters against Cascade 0 and Cascade 1 in light space.
      // Every HMS1 car casts its real poly mesh (LOD1 when intact/crumpled, full skin when damaged/carved) in both
      // cascades — zero OBB box fallback (#1141).
      const keep: { caster: HeroShadowCaster; state: SkinState; asset: Asset; mask: number }[] = []
      for (let i = 0; i < casters.length; i++) {
        const caster = casters[i]
        const state = skins.get(caster.skin.id)
        if (!state || state.skin !== caster.skin || caster.worldMat.length !== 16) continue
        const asset = state.lineage.value.asset
        const hx = asset.size[0] * 0.5, hy = asset.size[1] * 0.5, hz = asset.size[2] * 0.5
        const m = caster.worldMat
        const cx = m[0] * hx + m[4] * hy + m[8] * hz + m[12]
        const cy = m[1] * hx + m[5] * hy + m[9] * hz + m[13]
        const cz = m[2] * hx + m[6] * hy + m[10] * hz + m[14]
        const col0 = Math.hypot(m[0], m[1], m[2])
        const col1 = Math.hypot(m[4], m[5], m[6])
        const col2 = Math.hypot(m[8], m[9], m[10])
        const rad = Math.hypot(hx * col0, hy * col1, hz * col2)
        const d0x = cx - o0[0], d0y = cy - o0[1], d0z = cz - o0[2]
        const span0 = Math.max(Math.abs(d0x * ux + d0z * uz), Math.abs(d0x * vx + d0y * vy + d0z * vz))
        const d1x = cx - o1[0], d1y = cy - o1[1], d1z = cz - o1[2]
        const span1 = Math.max(Math.abs(d1x * ux + d1z * uz), Math.abs(d1x * vx + d1y * vy + d1z * vz))
        let mask = 0
        if (span0 - rad <= r0) mask |= 1
        if (span1 - rad <= r1 && !((mask & 1) && span0 + rad <= alone0)) mask |= 2
        if (!mask) continue
        keep.push({ caster, state, asset, mask })
      }
      if (!keep.length) return false

      const sg = ensureShadowGpu()
      shadowCascadeGroups(sg, shadows)
      for (let c = 0; c < 2; c++) {
        const o = st.snappedOrigins[c]
        shadowSelData[0] = ax - o[0]
        shadowSelData[1] = ay - o[1]
        shadowSelData[2] = az - o[2]
        shadowSelU32[3] = c
        device.queue.writeBuffer(sg.selBufs[c], 0, shadowSelData)
      }
      const needBytes = keep.length * shadowStride
      if (!shadowUniformBuf || keep.length > shadowUniformCap) {
        shadowUniformBuf?.destroy()
        shadowUniformCap = Math.max(16, 1 << Math.ceil(Math.log2(keep.length)))
        shadowUniformBuf = device.createBuffer({
          label: 'hero-shadow-instances',
          size: shadowUniformCap * shadowStride,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        })
      }
      if (shadowWordsBuf.byteLength < needBytes) {
        shadowWordsBuf = new ArrayBuffer(needBytes)
        shadowWordsF32 = new Float32Array(shadowWordsBuf)
        shadowWordsU32 = new Uint32Array(shadowWordsBuf)
      }
      shadowWordsF32.fill(0, 0, needBytes / 4)

      // Enforce the same 1-car-per-frame crash-grid rebuild budget in shadow casters as in `prepare()` (#1147):
      // pick at most the single nearest stale/unbuilt caster; others reuse their last valid grid until the next frame.
      let priorityShadowState: DeformState | null = null
      let priorityShadowRig: Float32Array | null = null
      let priorityShadowDistSq = Infinity
      const shadowSettingsRev = crashSettingsRevision()
      for (let j = 0; j < keep.length; j++) {
        const { caster, asset } = keep[j]
        const st = caster.deform
        if (!st || !st.impactCount) continue
        const deformOrigin = caster.deformOrigin ?? ZERO_V3_LOCAL
        const deformScale = caster.deformScale ?? 1
        const rig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
        const entry = crashGrids.get(st)
        if (entry && (!crashGridStale(entry, st.revision, shadowSettingsRev, rig) || crashGridWaits(entry, st, shadowSettingsRev, rig))) continue
        const m = caster.worldMat
        const dx = m[12] - o0[0], dy = m[13] - o0[1], dz = m[14] - o0[2]
        const distSq = dx * dx + dy * dy + dz * dz
        if (st === priorityShadowState) {
          if (distSq < priorityShadowDistSq) priorityShadowDistSq = distSq
          if (!priorityShadowRig && rig) priorityShadowRig = rig
        } else if (distSq < priorityShadowDistSq) {
          priorityShadowState = st
          priorityShadowDistSq = distSq
          priorityShadowRig = rig
        }
      }

      for (let j = 0; j < keep.length; j++) {
        const { caster, state, asset, mask } = keep[j]
        const base = j * shadowStrideFloats
        const offset = j * shadowStride
        const m = caster.worldMat
        for (let k = 0; k < 12; k++) shadowWordsF32[base + k] = m[k]
        shadowWordsF32[base + 12] = m[12] - ax
        shadowWordsF32[base + 13] = m[13] - ay
        shadowWordsF32[base + 14] = m[14] - az
        shadowWordsF32[base + 15] = 1

        const rawPlanes = caster.planes
        let allPlanes: readonly HeroPlane[] = EMPTY_PLANES
        const live = caster.live
        const occScaleVal = live ? (live.scale ?? 1) : (1 / (asset.gridPer || 1))
        try {
          allPlanes = rawPlanes && rawPlanes.length ? normalizePlanes(rawPlanes) : EMPTY_PLANES
          if (live) syncSkinLive(state, asset, live, allPlanes, occScaleVal)
        } catch {
          continue
        }
        const planeCount = allPlanes.length > 4 ? 4 : allPlanes.length
        const planeStart = allPlanes.length - planeCount
        for (let k = 0; k < planeCount; k++) shadowWordsF32.set(allPlanes[planeStart + k], base + 16 + k * 4)

        const occupancy = live ? state.live : undefined

        const partMask = (caster.partMask ?? HERO_ALL_PARTS) >>> 0
        shadowWordsU32[base + 32] = planeCount
        shadowWordsU32[base + 33] = (occupancy ? 1 : 0) | (caster.ejected ? 2 : 0)
        shadowWordsU32[base + 34] = partMask
        shadowWordsU32[base + 35] = Number(caster.frontZ ?? ((caster.deform?.front ?? 0) >= 2))

        const deformOrigin = caster.deformOrigin ?? ZERO_V3_LOCAL
        const deformScale = caster.deformScale ?? 1
        const localRig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
        const allowShadowRebuild = caster.deform === priorityShadowState
        const prevShadowEntry = allowShadowRebuild && caster.deform ? crashGrids.get(caster.deform) : undefined
        const crash = crashGridFor(caster.deform, allowShadowRebuild ? (priorityShadowRig ?? localRig) : localRig, allowShadowRebuild)
        if (allowShadowRebuild && caster.deform && crashGrids.get(caster.deform) !== prevShadowEntry) {
          shadowRebuiltState = caster.deform
        }
        shadowWordsF32[base + 36] = deformOrigin[0]
        shadowWordsF32[base + 37] = deformOrigin[1]
        shadowWordsF32[base + 38] = deformOrigin[2]
        shadowWordsF32[base + 39] = deformScale
        shadowWordsF32[base + 40] = crash?.texel ?? 1
        shadowWordsF32[base + 41] = Number(!!crash?.gpu)
        shadowWordsF32.set(crash?.rig ?? CRASH_RIG_NONE, base + 44)

        const db = occupancy?.dirtyBounds ?? null
        if (db) {
          const pad = Math.max(6, Math.ceil(4 * Math.max(asset.gridPer || 1, 1 / Math.max(occScaleVal, 0.25))))
          shadowWordsF32[base + 140] = db[0] - pad
          shadowWordsF32[base + 141] = db[1] - pad
          shadowWordsF32[base + 142] = db[2] - pad
          shadowWordsF32[base + 143] = 1
          shadowWordsF32[base + 144] = db[3] + pad
          shadowWordsF32[base + 145] = db[4] + pad
          shadowWordsF32[base + 146] = db[5] + pad
          shadowWordsF32[base + 147] = 0
        }
        shadowWordsF32[base + 148] = live ? live.origin[0] : 0
        shadowWordsF32[base + 149] = live ? live.origin[1] : 0
        shadowWordsF32[base + 150] = live ? live.origin[2] : 0
        shadowWordsF32[base + 151] = occScaleVal < 0.99 ? 1 : 0
        shadowWordsF32[base + 152] = occScaleVal
        shadowWordsF32[base + 153] = occScaleVal
        shadowWordsF32[base + 154] = occScaleVal
        shadowWordsF32[base + 155] = asset.gridPer || 1
        const shadowDoorOpen = caster.doorFLOpen ?? 0
        const shadowDoorHinge = shadowDoorOpen > 0.005
          ? heroDoorFLPivot(asset.mesh, asset.size, Boolean(caster.frontZ ?? ((caster.deform?.front ?? 0) >= 2)), Boolean(caster.frontNegative), caster.doorFLHinge)
          : null
        if (shadowDoorHinge) {
          shadowWordsF32[base + 156] = shadowDoorHinge[0]
          shadowWordsF32[base + 157] = shadowDoorHinge[1]
          shadowWordsF32[base + 158] = shadowDoorHinge[2]
          shadowWordsF32[base + 159] = shadowDoorOpen
        } else {
          shadowWordsF32[base + 156] = 0
          shadowWordsF32[base + 157] = 0
          shadowWordsF32[base + 158] = 0
          shadowWordsF32[base + 159] = 0
        }

        const objGroup = shadowObjectGroupFor(sg, state, shadowUniformBuf, occupancy?.view ?? dummyOccView, crash?.view ?? dummyCrashView)
        // Retain GPU resources bound into the shadow pass so a later `prepare()` rebuild in the same frame
        // cannot destroy an old crash/occupancy/cap buffer before `queue.submit()` completes (#1141, #1146).
        shadowRetained.push(state.lineage.retain())
        if (occupancy) shadowRetained.push(occupancy.gpu.retain())
        if (crash?.gpu) shadowRetained.push(crash.gpu.retain())
        const carved = Boolean(occupancy || planeCount > 0)
        const shadowThick = caster.sheetThickness !== undefined ? capThickness(caster.sheetThickness) : (state.capPrefs?.thick ?? capThickness(undefined))
        const shadowBackWall = caster.hasEngineBay !== undefined
          ? (asset.gridPer > 1 || (!!caster.ejected && caster.hasEngineBay))
          : (state.capPrefs?.backWall ?? (asset.gridPer > 1 || (!!caster.ejected && asset.mesh.hasEngineBay)))
        const shadowCapHeld = carved && shadowThick > 0
          ? ensureSkinCap(state, asset, allPlanes, live, occScaleVal, partMask, shadowThick, shadowBackWall)
          : null
        if (shadowCapHeld) shadowRetained.push(shadowCapHeld.retain())
        shadowDraws.push({ asset, objGroup, offset, carved, cap: shadowCapHeld?.value ?? null, mask })
      }
      device.queue.writeBuffer(shadowUniformBuf, 0, shadowWordsF32, 0, needBytes / 4)
      shadowCasterCount = shadowDraws.length
      return shadowCasterCount > 0
    },
    recordShadow(pass, cascade) {
      if (dead || !shadowGpu || !shadowCascadeCache || !shadowDraws.length) return
      const bit = cascade === 0 ? 1 : 2
      let boundPipe: GPURenderPipeline | null = null
      let cascadeBound = false
      for (let i = 0; i < shadowDraws.length; i++) {
        const d = shadowDraws[i]
        if (!(d.mask & bit)) continue
        const p = d.carved ? shadowGpu.carvedPipe : shadowGpu.solidPipe
        if (boundPipe !== p) {
          pass.setPipeline(p)
          boundPipe = p
          if (!cascadeBound) {
            pass.setBindGroup(0, shadowCascadeCache.groups[cascade])
            cascadeBound = true
          }
        }
        pass.setBindGroup(1, d.objGroup, [d.offset])
        pass.setVertexBuffer(0, d.asset.vertex)
        pass.setIndexBuffer(d.asset.index, 'uint16')
        pass.drawIndexed(d.asset.indexCount)
        shadowDrawCount++
        if (d.carved) shadowCarvedDrawCount++; else shadowSolidDrawCount++
        if (d.cap) {
          pass.setPipeline(shadowGpu.capPipe)
          boundPipe = shadowGpu.capPipe
          pass.setBindGroup(1, d.objGroup, [d.offset])
          pass.setVertexBuffer(0, d.cap)
          pass.draw(d.cap.size / CAP_VERTEX_BYTES)
          shadowDrawCount++
          shadowCarvedDrawCount++
        }
      }
    },
    surfaceMaskKeys() {
      const keys = new Set<string>()
      const cache = deviceAssets.get(device)
      if (cache) {
        for (const [k, entry] of cache) {
          if (entry.refs > 0 && entry.hasSurfaceMask) keys.add(k)
        }
      }
      return keys
    },
    shadowStats() {
      return {
        casters: shadowCasterCount,
        draws: shadowDrawCount,
        solidDraws: shadowSolidDrawCount,
        carvedDraws: shadowCarvedDrawCount,
      }
    },
    destroy,
  }
}

// HMS1 binary format, constants, descriptors, door/lamp/frit/crash-rig extraction (#1500).
import type { DriverDoor } from "../car-entry.ts"
import { HERO_ALL_PARTS, HERO_FLAG_ALBEDO_ATLAS, HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID, HERO_SUBROLES, MAX_HERO_SUBROLE, HMS1_ATLAS_SIDES, MAX_HERO_PART_ID, MAX_HMS_BYTES, MAX_HMS_TRIANGLES } from "../hero-limits.mjs"
import { STYLE_C } from "../style.ts"
import { CRASH_RIG_GROUP_IN, CRASH_RIG_GROUPS, CRASH_RIG_IN_FLOATS, CRASH_RIG_OUT_FLOATS } from "../crash-field.ts"
export { HERO_SOOT, patrolPulseMask } from "../hero-constants.ts"

import { HERO_LAYER_ID } from "./materials.ts"

export const dot = (a: V3, b: V3) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
export const add = (a: V3, b: V3, bScale = 1): V3 => [a[0]+b[0]*bScale,a[1]+b[1]*bScale,a[2]+b[2]*bScale]
export const mul = (a: V3, k: number): V3 => [a[0]*k,a[1]*k,a[2]*k]
export const cross = (a: V3, b: V3): V3 => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
export const vecLen = (a: V3) => Math.hypot(...a)
export const planeNormal = (plane: HeroPlane): V3 => [plane[0],plane[1],plane[2]]
export const planeDist = (plane: HeroPlane, p: V3) => dot(planeNormal(plane),p)+plane[3]
export function readHalf(bits: number) {
  const s = (bits >> 15) & 1, e = (bits >> 10) & 31, m = bits & 1023
  if (e === 0) return (s ? -1 : 1) * (m / 1024) * 2 ** -14
  if (e === 31) return m ? NaN : (s ? -Infinity : Infinity)
  return (s ? -1 : 1) * (1 + m / 1024) * 2 ** (e - 15)
}
export function readNormal(v: DataView, i: number): V3 {
  let x = v.getInt16(i + 8, true) / 32767, y = v.getInt16(i + 10, true) / 32767
  const z = 1 - Math.abs(x) - Math.abs(y)
  if (z < 0) [x, y] = [(1 - Math.abs(y)) * Math.sign(x || 1), (1 - Math.abs(x)) * Math.sign(y || 1)]
  return mul([x, y, z], 1 / Math.hypot(x, y, z))
}

export type HeroGet = (url: string, init?: RequestInit) => Promise<Response>

export const HERO_INSTANCE_BYTES = 864
export const HERO_SHADOW_BYTES = 640
// Style C adds one vec4f to the view (`night`, #1117 round 5: x is 1 where the frame draws voxel GI, 0 where it does not).
export const HERO_VIEW_BYTES = STYLE_C ? 288 : 272
export const HERO_CUT_CORE = 7
// The inward cowl is below and forward of its backing at the windshield foot.
export const HERO_COWL_BACKING = [-3, 2, 0] as const
/** Rest-normal offsets for exterior paint, trim, and fascia whose primary backing is recessed. */
export const HERO_BACKING_OFFSETS = [-.5,-1,-1.5,-2,1,-2.5,2,-3,3,-4] as const
/** GPU-only vertex copy flag marking intact triangles backed by `heroSurfaceOccupancy` (bit 3, outside HMS1). */
export const HERO_GPU_FLAG_BASELINE_SUPPORTED = 8
export const HERO_BODY_PANEL_MASK = (1 << HERO_PART_ID.FRONT_BUMPER) | (1 << HERO_PART_ID.REAR_BUMPER)
  | (1 << HERO_PART_ID.HOOD) | (1 << HERO_PART_ID.TAILGATE)
  | (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_FR)
  | (1 << HERO_PART_ID.DOOR_RL) | (1 << HERO_PART_ID.DOOR_RR)
  | (1 << HERO_PART_ID.FENDER_FL) | (1 << HERO_PART_ID.FENDER_FR)
export const VERTEX_BYTES = 20
/** How far behind a kidney's chrome (rest cells) its matte slats and backing still belong to it (#584). */
export const KIDNEY_DEPTH = 6
export const CRASH_RIG_NONE = new Float32Array(CRASH_RIG_OUT_FLOATS)
export const CAP_VERTEX_BYTES = 36
/**
 * Frames between two builds of one car's crash field (#958). A car's first blow builds its field on that frame; the blows
 * that follow it (a chase's crash lands a dozen in as many frames) are gathered into the next build, at most this many
 * frames on. On a ROG Ally each build was 2.3 to 7.5 ms, and one ran in seven of the crash's eleven slow frames.
 */
export const CRASH_FIELD_GAP = 4
export const align = (bytes: number, step: number) => Math.ceil(bytes / step) * step
export type V3 = readonly [number, number, number]
export type V4 = readonly [number, number, number, number]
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
export let surfaceMaskOn = true, surfaceMaskSide = MAX_SURFACE_MASK_SIDE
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
  /** Street exteriors share a smaller paint/trim texture. Player skins retain their own resolution. */
  readonly streetMask?: boolean
}
export interface DrawRange {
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
export interface MeshData {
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


export const PATROL_RED: V3 = [1, .02, .015]
export const PATROL_BLUE: V3 = [.03, .12, 1]
export const PATROL_AMBER: V3 = [1, .32, .02]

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
export function crashRigOf(mesh: MeshData): Float32Array<ArrayBuffer> | null {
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
export function windscreenFritOf(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean): HeroWindscreenFrit | null {
  const key = (frontZ ? 2 : 0) | (frontNegative ? 1 : 0)
  let table = windscreenFrits.get(mesh)
  if (!table) { table = [undefined, undefined, undefined, undefined]; windscreenFrits.set(mesh, table) }
  let frit = table[key]
  if (frit === undefined) { frit = heroWindscreenFrit(mesh, size, frontZ, frontNegative); table[key] = frit }
  return frit
}

// Some early shells group centre exhaust tips with the rear bumper. Look for
// opposing curved walls around a bore. Flat bumper inserts share the same bounds.
const centrePipes = new WeakMap<MeshData, boolean[]>()
export function hasCentrePipes(mesh: MeshData, size: V3, frontZ: boolean, negative: boolean): boolean {
  const key = (frontZ ? 2 : 0) | Number(negative)
  let cached = centrePipes.get(mesh)
  if (!cached) { cached = []; centrePipes.set(mesh, cached) }
  if (cached[key] !== undefined) return cached[key]
  const along = frontZ ? 2 : 0, across = 2 - along
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  let sectors = 0
  for (let o = 0; o < v.byteLength; o += VERTEX_BYTES) {
    if (v.getUint8(o+19) !== HERO_PART_ID.REAR_BUMPER || v.getUint8(o+16) !== HERO_LAYER_ID.TRIM_MATTE
        || v.getUint8(o+18) !== 0 || (v.getUint8(o+17) & HERO_FLAG_DOUBLE_SIDED)) continue
    const x = readHalf(v.getUint16(o+along*2,true)) / size[along]
    const y = readHalf(v.getUint16(o+2,true)) / size[1]
    const side = readHalf(v.getUint16(o+across*2,true)) / size[across] - .5
    if ((negative ? 1-x : x) >= .022 || Math.abs(side) >= .11 || y <= .20 || y >= .34) continue
    const n = readNormal(v,o)
    if (Math.abs(n[across]) > .55 && Math.abs(n[1]) > .2) {
      sectors |= 1 << ((n[across] > 0 ? 2 : 0) + (n[1] > 0 ? 1 : 0))
      if (sectors === 15) break
    }
  }
  cached[key] = sectors === 15
  return cached[key]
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
export function doorFLHingeOf(mesh: MeshData, size: V3, frontZ: boolean, frontNegative: boolean): V3 | null {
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
export const occupancyWrites = { whole: 0, box: 0, ahead: 0 }
/**
 * Why each whole write was whole (#958): `cold` (allocated on demand on first carve),
 * `layout` (its crop moved or resized), `skipped` (a revision's box missed); and the most cells one wrote.
 */
export const wholeWhy = { cold: 0, unwarmed: 0, cut: 0, layout: 0, skipped: 0, mostCells: 0 }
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


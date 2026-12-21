// Mount a reviewed surface on the same rest grid and pose as the fine voxel skin.
import { HERO_ALL_PARTS, NEAR_CAR_CELLS } from './hero-limits.mjs'
import type { HeroHeat } from './heat-field.ts'
import type { HeroLamps, HeroLivery } from './hero-livery.ts'
import { palette } from './march.ts'
import { coarsePlaneFromSkinClip, coarsePlaneToHeroPlane, detachedPanelsPartMask, PANEL_PART_MASKS, panelPartMask } from './vehicle-damage.ts'
import type { SkinClip } from './told.ts'
import type { Piece } from './pieces.ts'
import type { FootProfile, WheelProfile } from './wheel-carve.ts'

type V3 = readonly [number, number, number]
type V4 = readonly [number, number, number, number]
/** An inward half-space `[nx, ny, nz, d]` in a car's fine rest grid: one cut a blow leaves (#929). */
export type HeroPlane = V4
// The record shapes and the drawn skin the HMS1 hero renderer used. The renderer and its loader were retired in
// #2239: nothing makes a `WornHero` now, and these stay only as the types the living kit's damage code still names.
export interface HeroDescriptor {
  readonly version: 1
  readonly url: string
  readonly sha256: string
  readonly byteLength: number
}
export interface HeroSurfaceMaskDescriptor {
  readonly url: string
  readonly sha256: string
  readonly byteLength: number
  readonly side: number
}
export type HeroChart = readonly [layer: number, subrole: number, u: number, v: number, width: number, height: number]
export interface HeroCrop {
  readonly size: V3
  readonly kinds: ArrayLike<number>
  readonly restSize?: V3
  readonly origin: V3
  readonly per?: number
  readonly scale?: number
  readonly revision: number
  readonly dirty?: { readonly low: V3; readonly size: V3 }
  readonly base?: ArrayLike<number>
}
export interface HeroSkin {
  readonly id: number | string
  readonly generation: number
  readonly heat: HeroHeat
  readonly hasEngineBay: boolean
  readonly hasGlass: boolean
  release(): void
}
/**
 * A live screen placed by the bake over a modular cockpit GLB (`record.heroCockpit`, #584): its centre in body
 * cells of the record's rest frame, its half width and height in body cells, and its lean back from vertical.
 */
export interface CockpitQuadAnchor {
  readonly center: readonly [number, number, number]
  readonly halfW: number
  readonly halfH: number
  readonly leanDeg: number
}
export interface HeroCockpitAnchors {
  readonly screen?: CockpitQuadAnchor
  readonly cluster?: CockpitQuadAnchor
  /** `null`: the modular wheel has no hub roundel. Absent: the procedural one. */
  readonly hub?: CockpitQuadAnchor | null
}

export type HeroSubMeshSlot = 'cockpit' | 'engineBay' | 'rim' | 'boltOn'
export type HeroSubMeshVisibility = 'always' | 'cabin' | 'engineBay' | 'wheel'
/**
 * An independent HMS1 buffer mounted on a hero vehicle (#584): a big assembly (cockpit, engine bay, hero rim)
 * with its own 65,535-vertex u16 space instead of crowding the exterior buffer. Its vertices are baked in the
 * parent's fine rest grid, so the parent's cleave planes and dents (both evaluated in rest space) line up with
 * it. `transform` (16 floats, column-major, identity when omitted) maps sub rest space into parent rest space:
 * the instance draws with `parentWorld · transform`. Planes still test the untransformed sub rest position, so
 * keep it near identity for anything a cleave can cut.
 */
export interface HeroSubMeshDescriptor {
  readonly slot: HeroSubMeshSlot
  readonly id: string
  readonly descriptor: HeroDescriptor
  readonly transform?: readonly number[]
  readonly maxDistCells?: number
  readonly visibility?: HeroSubMeshVisibility
}
export interface VehicleHero {
  descriptor: HeroDescriptor
  charts?: readonly HeroChart[]
  mechanical: unknown
  wheels?: WheelProfile
  tint?: V4
  paintMaterialId?: number
  /** The car's own livery (`record.heroLivery`); `liveryOn` (`wearsLivery`) false paints it plain and hides its kit. */
  livery?: HeroLivery
  liveryOn?: boolean
  /** The car's drawn lamp signature (`record.heroLamps`); none draws the look every hero had before. */
  lamps?: HeroLamps
  subMeshes?: readonly HeroSubMeshDescriptor[]
  /** Live screen anchors over a modular cockpit GLB (`record.heroCockpit`). */
  cockpit?: HeroCockpitAnchors
  /** The coarse far exterior (`record.heroLod1`, <= 10K triangles, shell only) and its detail charts. */
  lod1?: HeroDescriptor
  lod1Charts?: readonly HeroChart[]
  /** The LOD0's per-pixel paint/trim, shut-line and gloss-trim mask (`record.heroSurfaceMask`). */
  surfaceMask?: HeroSurfaceMaskDescriptor
  /** HMS1 rest-grid dimensions (`size`, `per`, `low`) read from record metadata without decoding 2.5 cm fine voxel runs (#1141). */
  restBox?: { readonly size: [number, number, number]; readonly per: number; readonly low: [number, number, number] }
  /** Authored fine-rest subdivision per coarse cell (default 4), preserved across shared spawn fallback (#1151). */
  finePer?: number
  /** Authored fine-rest origin offset in coarse cells (default `[0, 0, 0]`), preserved across shared spawn fallback (#1151). */
  fineLow?: readonly [number, number, number]
}

/**
 * The paint a hero car is spawned in (#584): its record's own (`undefined`), one of `record.variants` by its name, or a
 * colour laid over its paint roles that is none of them (`{}`, as the Valet paints a car).
 */
export type HeroPaint = { readonly variant?: string } | undefined

/** Whether a car in `paint` wears `livery`: in its own paint or the livery's variant only; any other is plain, its kit hidden. */
export const wearsLivery = (livery: HeroLivery, paint: HeroPaint): boolean => paint === undefined || paint.variant === livery.variant

/** Kind bit 128 (kinds.rs POLISHED, page/spells.ts): a cell of a car's paint. */
const PAINT_BIT = 128
let paletteRgb: Float32Array | undefined
/**
 * The finish a hero takes in a plain paint (#584), the one rule every spawn path shares (the workbench, the street's
 * woken cars, kept and Valet cars): white keeps the hero's own pearl white; navy, green and black are their OEM
 * finishes (paint material and tint), steel the brushed alloy; any other paint is the colour most of the outside look's paint cells
 * (`outside`, kinds with the paint bit) are. A car wearing its livery takes the livery's tint instead (`vehicleHero`).
 */
export function heroPaintFinish(paint: HeroPaint, outside: ArrayLike<number> | undefined, frequencies?: ArrayLike<number>): { tint?: V4; paintMaterialId?: number } {
  if (paint === undefined || paint.variant === 'white') return {}
  // Pacific Blue Pearl metallic (EPFL RGL [1] Pearl flake tinted to Pacific Blue).
  if (paint.variant === 'navy') return { paintMaterialId: 1, tint: [0.05, 0.16, 0.42, 1] }
  // Military Olive Satin wrap (EPFL RGL [2] Military green wrap with native Beer coatTint).
  if (paint.variant === 'green') return { paintMaterialId: 2 }
  // Jet Black deep obsidian gloss (EPFL RGL [4] Solid gloss + obsidian tint).
  if (paint.variant === 'black') return { paintMaterialId: 4, tint: [0.014, 0.015, 0.018, 1] }
  // Bare stainless steel, a body with no paint at all (the Marconi Polygon's): the catalogue's brushed alloy, untinted.
  if (paint.variant === 'steel') return { paintMaterialId: 3 }
  if (!outside) return {}
  const counts = new Uint32Array(256)
  for (let i = 0; i < outside.length; i++) if (outside[i] & PAINT_BIT) counts[outside[i] >>> 8] += frequencies?.[i] ?? 1
  let most = 0
  for (let i = 1; i < counts.length; i++) if (counts[i] > counts[most]) most = i
  if (!counts[most]) return {}
  const rgb = paletteRgb ??= palette()
  return { tint: [rgb[most * 4], rgb[most * 4 + 1], rgb[most * 4 + 2], 1] }
}

/** A compact palette plus its cell counts gives the same finish as the expanded outside skin. */
export function heroAppearance(livery: HeroLivery | undefined, paint: HeroPaint, outside?: ArrayLike<number>, frequencies?: ArrayLike<number>) {
  const liveryOn = livery !== undefined && wearsLivery(livery, paint)
  return livery && liveryOn ? { liveryOn, tint: [...livery.primary, 1] as const }
    : { ...(livery ? { liveryOn } : {}), ...heroPaintFinish(paint, outside, frequencies) }
}

export function parseHeroWheels(feet: unknown, url: string): WheelProfile | undefined {
  if (feet === undefined) return undefined
  if (!Array.isArray(feet) || (feet.length !== 4 && feet.length !== 2) || feet.some(foot => !foot || typeof foot !== 'object'
      || ![foot.centerLat, foot.restHubY, foot.minY, foot.radius, foot.width, foot.maxBump].every(Number.isFinite)
      || foot.radius <= 0 || foot.width <= 0 || foot.maxBump < 0)) throw new Error(`Invalid hero wheel profile for ${url}`)
  return { feet: feet as FootProfile[] }
}

/**
 * Which of a hero's rest cells its bake authored as mechanical parts (`record.mechanical`). A record with none owns no
 * cell: the bake shapes combustion parts only (sf/chassis.mjs `buildMechanicalInterior`), so an electric hero (the
 * Polygon) has no `mechanical`, and refusing it left the car without its hero mesh (#584).
 */
export async function mechanicalOwnership(data: unknown, extent: V3): Promise<(x: number, y: number, z: number) => boolean> {
  if (data === undefined) return () => false
  if (!data || typeof data !== 'object') throw new Error('Invalid hero mechanical ownership')
  const { encoding, low, size, bits } = data as { encoding: unknown; low: unknown; size: unknown; bits: unknown }
  if (encoding !== 'deflate-z-bitset' || typeof bits !== 'string'
      || !Array.isArray(low) || low.length !== 3 || !Array.isArray(size) || size.length !== 3
      || low.some((n, i) => !Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(size[i]) || size[i] < 1 || n + size[i] > extent[i])) {
    throw new Error('Invalid hero mechanical ownership')
  }
  const stride = Math.ceil(size[2] / 8)
  const expected = size[0] * size[1] * stride
  const encoded = Uint8Array.from(atob(bits), c => c.charCodeAt(0))
  const reader = new Blob([encoded]).stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader()
  const decoded = new Uint8Array(expected)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > expected) {
        await reader.cancel().catch(() => {})
        throw new Error('Invalid hero mechanical bitset length')
      }
      decoded.set(value, offset)
      offset += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  if (offset !== expected) throw new Error('Invalid hero mechanical bitset length')
  return (x, y, z) => {
    x -= low[0]; y -= low[1]; z -= low[2]
    return x >= 0 && y >= 0 && z >= 0 && x < size[0] && y < size[1] && z < size[2]
      && (decoded[(x * size[1] + y) * stride + (z >>> 3)] & (1 << (z & 7))) !== 0
  }
}

export interface HeroOwnership {
  readonly size: V3
  readonly kinds: Uint16Array
  /** Origin of `kinds` in the same rest-box coarse/fine frame as `hero.live.origin` (defaults to `[0, 0, 0]`). */
  readonly origin?: V3
  readonly exteriorAir?: Uint8Array
  readonly cabinSill?: number
  readonly mechanical: (x: number, y: number, z: number) => boolean
}

export { detachedPanelsPartMask, PANEL_PART_MASKS, panelPartMask }

/** A sub-mesh skin forked for one piece, beside the piece's exterior skin. */
export interface WornHeroSub {
  readonly sub: HeroSubMeshDescriptor
  readonly skin: HeroSkin
}
export interface WornHero {
  /** Fixed inspection state on a stationary Workbench car. */
  surfacePreview?: { readonly speedKmh: number; readonly heat: number; readonly grime: number } & { rain?: number }
  readonly skin: HeroSkin
  /** Forked sub-mesh skins (#584). Release them with `releaseWornHero`, never one by one. */
  readonly subs?: readonly WornHeroSub[]
  /** The forked coarse far exterior (`selectHeroSkin`); released with the rest by `releaseWornHero`. */
  readonly lod1?: HeroSkin
  readonly original: HeroOwnership
  readonly front: number
  readonly tint?: V4
  readonly paintMaterialId?: number
  readonly livery?: HeroLivery
  readonly liveryOn?: boolean
  readonly lamps?: HeroLamps
  readonly ejected?: boolean
  readonly hulk?: boolean
  partMask?: number
  planes: HeroPlane[]
  live?: HeroCrop
}

/**
 * Whether a worn hero carries an engine bay anywhere: the exterior's procedural bay, or a modular `engineBay`
 * sub-mesh (or any sub-mesh skin with ENGINE_BAY triangles). Mechanical voxels and the sheared back wall follow it.
 */
export function hasHeroEngineBay(hero: Pick<WornHero, 'skin' | 'subs'> | undefined): boolean {
  if (!hero) return false
  return Boolean(hero.skin?.hasEngineBay || hero.subs?.some(s => s.sub.slot === 'engineBay' || s.skin.hasEngineBay))
}

/** Whether a modular cockpit GLB (a `cockpit` sub-mesh) sits in the cabin, replacing the voxel dash. */
export function hasHeroCockpit(hero: Pick<WornHero, 'subs'> | undefined): boolean {
  return Boolean(hero?.subs?.some(s => s.sub.slot === 'cockpit'))
}

/** Release a piece's exterior skin and every sub-mesh skin forked with it. */
export function releaseWornHero(hero: WornHero | undefined) {
  if (!hero) return
  hero.skin.release()
  hero.lod1?.release()
  for (const { skin } of hero.subs ?? []) skin.release()
}

/** First cell beyond the full-detail radius. */
export const HERO_LOD1_DIST = NEAR_CAR_CELLS + 1

/** Convert an island's coarse slit to an inward plane in the original fine rest grid. */
export function clipHeroPlane(clip: SkinClip, shift: V3, per: number): HeroPlane | undefined {
  const coarse = coarsePlaneFromSkinClip(clip)
  return coarse ? coarsePlaneToHeroPlane(coarse, shift, per) : undefined
}

export interface HeroFaceCoverer {
  /** True when every voxel face of this piece is covered by the hero mesh (O(1) fast path for `sortFaces`). */
  readonly allCovered: boolean
  covered(x: number, y: number, z: number, axis: number, side: number, kind: number): boolean
}

/**
 * Hoists per-piece hero coverage state (`texOffset`, `hasHeroEngineBay`, `hasHeroCockpit`, `exteriorAir`,
 * `planes`) once outside `sortFaces`'s 200k-450k face loop so per-face checks allocate zero arrays/closures.
 */
export function createHeroFaceCoverer(piece: Piece): HeroFaceCoverer {
  const hero = piece.hero
  if (!hero) return { allCovered: false, covered: () => false }
  if (hero.ejected && hero.partMask !== undefined && hero.partMask !== HERO_ALL_PARTS) {
    return { allCovered: true, covered: () => true }
  }
  const bay = hasHeroEngineBay(hero)
  if (hero.hulk && bay) {
    return { allCovered: true, covered: () => true }
  }
  const texOff = piece.texOffset
  const ox = texOff ? texOff[0] : 0
  const oy = texOff ? texOff[1] : 0
  const oz = texOff ? texOff[2] : 0
  const { size: [w, h, d], kinds, cabinSill, mechanical } = hero.original
  const sill = cabinSill ?? 0
  if (hero.hulk) {
    return {
      allCovered: false,
      covered(x, y, z) { return !mechanical(x + ox, y + oy, z + oz) },
    }
  }
  const exteriorAir = hero.original.exteriorAir
  const cockpit = hasHeroCockpit(hero)
  const planes = hero.planes
  const planeCount = planes.length
  const wDashX = w * 0.62
  const zMin = cockpit ? d * 0.14 : d * 0.30
  const zMax = cockpit ? d * 0.86 : d * 0.55
  const yMin = cockpit ? 12 : sill - 4
  return {
    allCovered: false,
    covered(x, y, z, axis, side, kind) {
      x += ox; y += oy; z += oz
      if (mechanical(x, y, z)) return bay
      if ((kind & 15) === 11) return true
      if (!kinds[(y * d + z) * w + x]) return false
      const step = side ? 1 : -1
      if (axis === 0) x += step
      else if (axis === 1) y += step
      else z += step
      for (let pi = 0; pi < planeCount; pi++) {
        const p = planes[pi]
        if (p[0] * (x + 0.5) + p[1] * (y + 0.5) + p[2] * (z + 0.5) + p[3] < 1.25) return true
      }
      if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return true
      const neighbor = (y * d + z) * w + x
      if (kinds[neighbor] && (kinds[neighbor] & 15) !== 11) return false
      if (axis === 0 && side === 0 && x >= wDashX && y >= yMin && z > zMin && z < zMax) return true
      return !exteriorAir || exteriorAir[neighbor] !== 0 || y >= sill
    },
  }
}

export function heroFaceCovered(piece: Piece, x: number, y: number, z: number, axis: number, side: number, kind: number): boolean {
  const hero = piece.hero
  if (!hero) return false
  // Hero-owned breakaway panels (cutKind === 5) render solely via HMS1 partMask:
  // suppress all voxel faces so zero hollow melted voxel troughs render on the asphalt.
  if (hero.ejected && hero.partMask !== undefined && hero.partMask !== HERO_ALL_PARTS) return true
  const texOff = piece.texOffset
  if (texOff) { x += texOff[0]; y += texOff[1]; z += texOff[2] }
  const { size: [w, h, d], kinds, exteriorAir, cabinSill, mechanical } = hero.original
  // Hero-owned burned wreck hulks (cutKind === 4) render cleanly via HMS1 body + COCKPIT + ENGINE_BAY:
  // suppress coarse/fine voxel exterior shell faces so zero hollow blocky grey voxel shells poke through.
  const bay = hasHeroEngineBay(hero)
  if (hero.hulk) return bay || !mechanical(x, y, z)
  if (mechanical(x, y, z)) return bay
  // Stock panes remain in collision and occupancy. The mesh owns the optical surface.
  if ((kind & 15) === 11) return true
  if (!kinds[(y * d + z) * w + x]) return false
  const step = side ? 1 : -1
  if (axis === 0) x += step
  else if (axis === 1) y += step
  else z += step
  // The exposed neighbor is one cell beyond the face. Let the sheared
  // ribbon own the cut wall and its adjacent stair steps.
  const planes = hero.planes
  for (let pi = 0; pi < planes.length; pi++) {
    const p = planes[pi]
    if (p[0] * (x + 0.5) + p[1] * (y + 0.5) + p[2] * (z + 0.5) + p[3] < 1.25) return true
  }
  // The intact rest grid owns this classification. A face newly exposed by wear stays voxel.
  if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return true
  const neighbor = (y * d + z) * w + x
  // Treat intact glass neighbors as open exterior space so shattering a side window
  // never exposes chunky coarse voxel blocks at the mirror/door/A-pillar junction.
  if (kinds[neighbor] && (kinds[neighbor] & 15) !== 11) return false
  // The modeled dash occupies the view of the hood's inner firewall. A modular cockpit spans the whole cabin
  // width, so the firewall's rear faces go from knee height across the footwells; the procedural dash covers
  // only its middle strip. Door (z) and floor (y) lining and fresh faces uncovered by damage stay.
  if (axis === 0 && side === 0 && x >= w*.62) {
    if (hasHeroCockpit(hero) ? y >= 12 && z > d*.14 && z < d*.86 : y >= (cabinSill ?? 0)-4 && z > d*.30 && z < d*.55) return true
  }
  // Keep the original opaque door and floor lining below the mesh's pane sockets.
  return !exteriorAir || exteriorAir[neighbor] !== 0 || y >= (cabinSill ?? 0)
}

/** Unpack a coarse 10 cm `SKIN_CLIP` bitmask into a byte occupancy array (`0` or `1`) in O(coarseCells) (#1141). */
export function unpackCoarseMask(maskBits: Uint32Array, size: V3): Uint8Array<ArrayBuffer> {
  const n = size[0] * size[1] * size[2]
  const out = new Uint8Array(n)
  for (let word = 0; word < maskBits.length; word++) {
    let bits = maskBits[word]
    const base = word * 32
    while (bits !== 0) {
      const bit = 31 - Math.clz32(bits & -bits)
      const i = base + bit
      if (i < n) out[i] = 1
      bits &= bits - 1
    }
  }
  return out
}

/** Cropped 10 cm coarse occupancy grid positioned in rest-box coarse units (`origin = clip.off - shift`, #1148). */
export interface CoarseOccupancyGrid {
  readonly kinds: Uint16Array
  readonly size: V3
  readonly origin: V3
}

/** Output of `remapCoarseClip`: cropped coarse material kinds aligned to the vehicle's uncropped rest frame. */
export interface RemapCoarseClipResult {
  readonly kinds: Uint16Array<ArrayBuffer>
  readonly size: [number, number, number]
  readonly origin: [number, number, number]
  readonly anySolid: boolean
}

/**
 * Remaps one coarse 10 cm `SKIN_CLIP` bitmask into a cropped `CoarseOccupancyGrid` anchored in the original rest frame
 * (`origin = clip.off - shift`), copying material kinds from `prev` (which lives in that same rest-box coarse frame)
 * so repeated intersecting cuts keep exact rest-space backing registration (`#1148`).
 * Cells inside `prev`'s bounds preserve `prev`'s material kind (including zeroed client-shattered glass); solid mask
 * bits outside `prev`'s bounds or when `prev` is absent take `fallbackKind` (default `12` / steel).
 */
export function remapCoarseClip(
  clip: Pick<SkinClip, 'mask' | 'off' | 'size'>,
  shift: V3,
  prev?: CoarseOccupancyGrid,
  fallbackKind = 12,
): RemapCoarseClipResult {
  const [mw, mh, md] = clip.size
  const origin: [number, number, number] = [clip.off[0] - shift[0], clip.off[1] - shift[1], clip.off[2] - shift[2]]
  if (mw <= 0 || mh <= 0 || md <= 0) {
    return { kinds: new Uint16Array(0), size: [Math.max(0, mw), Math.max(0, mh), Math.max(0, md)], origin, anySolid: false }
  }
  const coarseMask = unpackCoarseMask(clip.mask, clip.size)
  const kinds = new Uint16Array(mw * mh * md)
  const prevKinds = prev?.kinds
  const prevSize = prev?.size
  const prevOrigin = prev?.origin
  const hasPrev = Boolean(prevKinds && prevSize && prevOrigin && prevKinds.length === prevSize[0] * prevSize[1] * prevSize[2])
  const pw = hasPrev ? prevSize![0] : 0
  const ph = hasPrev ? prevSize![1] : 0
  const pd = hasPrev ? prevSize![2] : 0
  const dx = hasPrev ? Math.round(origin[0] - prevOrigin![0]) : 0
  const dy = hasPrev ? Math.round(origin[1] - prevOrigin![1]) : 0
  const dz = hasPrev ? Math.round(origin[2] - prevOrigin![2]) : 0
  let anySolid = false
  for (let y = 0; y < mh; y++) {
    const py = y + dy
    const yIn = hasPrev && py >= 0 && py < ph
    const srcY = py * pd
    for (let z = 0; z < md; z++) {
      const pz = z + dz
      const yzIn = yIn && pz >= 0 && pz < pd
      const dstRow = (y * md + z) * mw
      const srcRow = (srcY + pz) * pw
      for (let x = 0; x < mw; x++) {
        if (!coarseMask[dstRow + x]) continue
        if (yzIn) {
          const px = x + dx
          if (px >= 0 && px < pw) {
            const k = prevKinds![srcRow + px]
            if (!k) continue
            kinds[dstRow + x] = k
            anySolid = true
            continue
          }
        }
        if (fallbackKind !== 0) {
          kinds[dstRow + x] = fallbackKind
          anySolid = true
        }
      }
    }
  }
  return { kinds, size: [mw, mh, md], origin, anySolid }
}

/**
 * The piece's hero occupancy is now `kinds`. Supports both coarse 10 cm occupancy (`scale = 1 / per`,
 * `originOverride = clip.off - shift`, #1141) and legacy 1:1 occupancy grids.
 */
export function updateHeroOccupancy(
  piece: Piece,
  kinds: ArrayLike<number>,
  size: V3,
  knownDirty?: HeroCrop['dirty'],
  from?: ArrayLike<number>,
  scale?: number,
  originOverride?: V3,
) {
  const hero = piece.hero
  if (!hero || (!hero.live && kinds === hero.original.kinds)) return
  const origin: V3 = originOverride ?? piece.texOffset ?? [0, 0, 0]
  const prev = hero.live
  if (prev?.kinds === kinds && prev.origin.every((n, i) => n === origin[i]) && prev.scale === scale) return
  let dirty: HeroCrop['dirty']
  if (!prev && knownDirty && from === hero.original.kinds && origin.every(n => n === 0)
      && size.every((n, i) => n === hero.original.size[i])) {
    hero.live = { kinds, size, origin, ...(scale !== undefined ? { scale } : {}), revision: 1, dirty: knownDirty, base: from }
    return
  }
  const before = prev?.kinds
  if (before && prev.size.every((n, i) => n === size[i]) && prev.origin.every((n, i) => n === origin[i]) && prev.scale === scale) {
    if (knownDirty) {
      dirty = knownDirty
    } else {
      const [w, h, d] = size
      const low: [number, number, number] = [w, h, d], high: [number, number, number] = [-1, -1, -1]
      for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
        const i = (y * d + z) * w + x
        if (Boolean(kinds[i]) === Boolean(before[i])) continue
        low[0] = Math.min(low[0], x); low[1] = Math.min(low[1], y); low[2] = Math.min(low[2], z)
        high[0] = Math.max(high[0], x); high[1] = Math.max(high[1], y); high[2] = Math.max(high[2], z)
      }
      if (high[0] < 0) return
      dirty = { low, size: [high[0] - low[0] + 1, high[1] - low[1] + 1, high[2] - low[2] + 1] }
    }
  }
  hero.live = { kinds, size, origin, ...(scale !== undefined ? { scale } : {}), revision: (prev?.revision ?? 0) + 1, dirty }
}

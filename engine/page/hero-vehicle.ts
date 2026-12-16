// Mount a reviewed surface on the same rest grid and pose as the fine voxel skin.
import { HERO_ALL_PARTS, HERO_PART_ID, NEAR_CAR_CELLS } from './hero-limits.mjs'
import type { HeroChart, HeroCrop, HeroDescriptor, HeroInstance, HeroPlane, HeroSkin, HeroSurfaceMaskDescriptor } from './hero-mesh.ts'
import { parseHeroLamps, parseHeroLivery, type HeroLamps, type HeroLivery } from './hero-livery.ts'
import { palette } from './march.ts'
import { coarsePlaneFromSkinClip, coarsePlaneToHeroPlane, detachedPanelsPartMask, PANEL_PART_MASKS, panelPartMask } from './vehicle-damage.ts'
import type { SkinClip } from './told.ts'
import type { Piece } from './pieces.ts'
import type { FootProfile, WheelProfile } from './wheel-carve.ts'

type V3 = readonly [number, number, number]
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

const validAnchor = (a: unknown): a is CockpitQuadAnchor => {
  if (!a || typeof a !== 'object') return false
  const { center, halfW, halfH, leanDeg } = a as Record<string, unknown>
  return Array.isArray(center) && center.length === 3 && center.every(Number.isFinite)
    && typeof halfW === 'number' && halfW > 0 && typeof halfH === 'number' && halfH > 0 && Number.isFinite(leanDeg)
}

/** Validate `record.heroCockpit`; anything malformed throws rather than silently falling back. */
export function parseHeroCockpit(raw: unknown, url: string): HeroCockpitAnchors | undefined {
  if (raw === undefined) return undefined
  const fail = (why: string) => new Error(`Invalid heroCockpit for ${url}: ${why}`)
  if (!raw || typeof raw !== 'object') throw fail('not an object')
  const { screen, cluster, hub } = raw as Record<string, unknown>
  if (screen !== undefined && !validAnchor(screen)) throw fail('screen')
  if (cluster !== undefined && !validAnchor(cluster)) throw fail('cluster')
  if (hub !== undefined && hub !== null && !validAnchor(hub)) throw fail('hub')
  return { ...(screen ? { screen } : {}), ...(cluster ? { cluster } : {}), ...(hub !== undefined ? { hub } : {}) }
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
  tint?: HeroInstance['paintTint']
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

const SUB_SLOTS: readonly string[] = ['cockpit', 'engineBay', 'rim', 'boltOn'] satisfies readonly HeroSubMeshSlot[]
const SUB_VISIBILITY: readonly string[] = ['always', 'cabin', 'engineBay', 'wheel'] satisfies readonly HeroSubMeshVisibility[]

function validHeroDescriptor(d: unknown): d is HeroDescriptor {
  if (!d || typeof d !== 'object') return false
  const { version, url, sha256, byteLength } = d as Record<string, unknown>
  return version === 1 && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)
    && url === `${sha256}.hms` && Number.isSafeInteger(byteLength) && (byteLength as number) > 0
}

/** Validate `doc.heroSubMeshes` and resolve each sidecar beside the record at `base`. */
export function parseHeroSubMeshes(raw: unknown, base: URL, url: string): HeroSubMeshDescriptor[] | undefined {
  if (raw === undefined) return undefined
  const fail = (why: string) => new Error(`Invalid heroSubMeshes for ${url}: ${why}`)
  if (!Array.isArray(raw)) throw fail('not an array')
  const ids = new Set<string>()
  return raw.map((entry: unknown, i) => {
    if (!entry || typeof entry !== 'object') throw fail(`entry ${i} is not an object`)
    const { slot, id, descriptor, transform, maxDistCells, visibility } = entry as Record<string, unknown>
    if (typeof slot !== 'string' || !SUB_SLOTS.includes(slot)) throw fail(`entry ${i} slot`)
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id) || ids.has(id)) throw fail(`entry ${i} id`)
    ids.add(id)
    if (!validHeroDescriptor(descriptor)) throw fail(`entry ${i} descriptor`)
    if (transform !== undefined && (!Array.isArray(transform) || transform.length !== 16 || !transform.every(Number.isFinite))) throw fail(`entry ${i} transform`)
    if (maxDistCells !== undefined && !(typeof maxDistCells === 'number' && maxDistCells > 0)) throw fail(`entry ${i} maxDistCells`)
    if (visibility !== undefined && (typeof visibility !== 'string' || !SUB_VISIBILITY.includes(visibility))) throw fail(`entry ${i} visibility`)
    return {
      slot: slot as HeroSubMeshSlot, id,
      descriptor: { ...descriptor, url: new URL(descriptor.url, base).href },
      ...(transform ? { transform: [...transform as number[]] } : {}),
      ...(maxDistCells !== undefined ? { maxDistCells } : {}),
      ...(visibility ? { visibility: visibility as HeroSubMeshVisibility } : {}),
    }
  })
}

/** A content-addressed square PNG mask sidecar, at most 16 MiB and 4096 pixels a side. */
function validSurfaceMaskDescriptor(raw: unknown): raw is HeroSurfaceMaskDescriptor {
  if (!raw || typeof raw !== 'object') return false
  const { url, sha256, byteLength, side } = raw as Record<string, unknown>
  return typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) && url === `${sha256}.png`
    && typeof byteLength === 'number' && Number.isSafeInteger(byteLength) && byteLength > 0 && byteLength <= 16 << 20
    && typeof side === 'number' && Number.isSafeInteger(side) && side >= 1 && side <= 4096
}

const validCharts = (raw: unknown): raw is HeroChart[] => Array.isArray(raw)
  && raw.every(c => Array.isArray(c) && c.length === 6 && c.every(Number.isFinite))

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
export function heroPaintFinish(paint: HeroPaint, outside: ArrayLike<number> | undefined, frequencies?: ArrayLike<number>): { tint?: HeroInstance['paintTint']; paintMaterialId?: number } {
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

/** Validate `record.heroRestBox` (`{ size, per, low }`); anything malformed throws rather than silently falling back (#1213). */
export function parseHeroRestBox(raw: unknown, url: string): VehicleHero['restBox'] {
  if (raw === undefined) return undefined
  const fail = (why: string) => new Error(`Invalid heroRestBox for ${url}: ${why}`)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('not an object')
  const { size, per, low } = raw as Record<string, unknown>
  if (!Array.isArray(size) || size.length !== 3 || !size.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)) throw fail('size')
  if (typeof per !== 'number' || !Number.isFinite(per) || per <= 0) throw fail('per')
  if (!Array.isArray(low) || low.length !== 3 || !low.every(n => typeof n === 'number' && Number.isFinite(n))) throw fail('low')
  return { size: [size[0], size[1], size[2]], per, low: [low[0], low[1], low[2]] }
}

/**
 * The hero of a car record `url` holds, in `paint` (every caller names it, so no spawn path forgets the livery rule),
 * finished as `heroPaintFinish` says from `outside`, the cells of its outside look as spawned (undefined when the
 * caller has none: a plain paint then keeps the hero's own white unless it is a named OEM finish).
 */
export function vehicleHero(doc: { heroMesh?: HeroDescriptor; heroCharts?: readonly HeroChart[]; mechanical?: unknown; heroWheels?: unknown; heroSubMeshes?: unknown; heroCockpit?: unknown; heroLod1?: unknown; heroLod1Charts?: unknown; heroSurfaceMask?: unknown; heroLivery?: unknown; heroLamps?: unknown; heroRestBox?: unknown }, url: string, paint: HeroPaint, outside: ArrayLike<number> | undefined): VehicleHero | undefined {
  if (doc.heroMesh === undefined) return undefined
  const descriptor = doc.heroMesh
  if (!descriptor || typeof descriptor.url !== 'string' || descriptor.url !== `${descriptor.sha256}.hms`) {
    throw new Error(`Invalid heroMesh sidecar for ${url}`)
  }
  const wheels = parseHeroWheels(doc.heroWheels, url)
  const base = new URL(url, location.href)
  const subMeshes = parseHeroSubMeshes(doc.heroSubMeshes, base, url)
  const cockpit = parseHeroCockpit(doc.heroCockpit, url)
  let lod1: HeroDescriptor | undefined
  if (doc.heroLod1 !== undefined) {
    if (!validHeroDescriptor(doc.heroLod1) || !validCharts(doc.heroLod1Charts)) throw new Error(`Invalid heroLod1 sidecar for ${url}`)
    lod1 = { ...doc.heroLod1, url: new URL(doc.heroLod1.url, base).href }
  }
  let surfaceMask: HeroSurfaceMaskDescriptor | undefined
  if (doc.heroSurfaceMask !== undefined) {
    if (!validSurfaceMaskDescriptor(doc.heroSurfaceMask)) throw new Error(`Invalid heroSurfaceMask sidecar for ${url}`)
    surfaceMask = { ...doc.heroSurfaceMask, url: new URL(doc.heroSurfaceMask.url, base).href }
  }
  const livery = parseHeroLivery(doc.heroLivery, url)
  const lamps = parseHeroLamps(doc.heroLamps, url)
  const restBox = parseHeroRestBox(doc.heroRestBox, url)
  return { descriptor: { ...descriptor, url: new URL(descriptor.url, base).href }, ...(surfaceMask ? { surfaceMask } : {}),
    ...heroAppearance(livery, paint, outside), ...(livery ? { livery } : {}), ...(lamps ? { lamps } : {}),
    ...(restBox ? { restBox } : {}),
    charts: doc.heroCharts, mechanical: doc.mechanical, wheels, ...(subMeshes?.length ? { subMeshes } : {}), ...(cockpit ? { cockpit } : {}),
    ...(lod1 ? { lod1, lod1Charts: doc.heroLod1Charts as HeroChart[] } : {}) }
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
  surfacePreview?: HeroInstance['surface'] & { rain?: number }
  readonly skin: HeroSkin
  /** Forked sub-mesh skins (#584). Release them with `releaseWornHero`, never one by one. */
  readonly subs?: readonly WornHeroSub[]
  /** The forked coarse far exterior (`selectHeroSkin`); released with the rest by `releaseWornHero`. */
  readonly lod1?: HeroSkin
  readonly original: HeroOwnership
  readonly front: number
  readonly tint?: HeroInstance['paintTint']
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

/**
 * What a hero is posed from: an awake car's worn piece, or a sleeping street car's pose (street-mesh.ts). The same
 * fields either way, so one path draws a car whatever level it is simulated at (#584).
 */
export type HeroPosed = Pick<Piece, 'hero' | 'pos' | 'rot' | 'cell' | 'texOffset' | 'lamps' | 'lampMask' | 'parked' | 'strobes' | 'charred' | 'deform' | 'cracks' | 'doorFL'>
  & { readonly born: Pick<Piece['born'], 'com' | 'size'> }

/** First cell beyond the full-detail radius. */
export const HERO_LOD1_DIST = NEAR_CAR_CELLS + 1

export interface HeroLodOptions {
  readonly surface?: HeroInstance['surface']
  readonly rain?: number
  /** Eye to the centre of the vehicle's box (`heroEyeDist`), in world cells. */
  readonly cameraDistCells?: number
  readonly insideCabin?: boolean
  /** 0 always draws the full skin, 1 the coarse one when the piece has it (workbench and tests). */
  readonly forceLod?: 0 | 1
}

/**
 * Pure LOD rule for a worn hero's exterior: the coarse far skin only when the piece has one and it is intact (no
 * cleave plane, wreck, ejection or missing panel) and seen from outside at `HERO_LOD1_DIST` or more, since the
 * coarse skin has no cabin, bay or panel parts to show. `forceLod` overrides the distance and damage rule.
 */
export function selectHeroSkin(hero: Pick<WornHero, 'skin' | 'lod1' | 'hulk' | 'ejected' | 'planes' | 'partMask'>, opts: HeroLodOptions = {}): HeroSkin {
  const { lod1 } = hero
  if (!lod1 || opts.forceLod === 0) return hero.skin
  if (opts.forceLod === 1) return lod1
  const intact = !hero.hulk && !hero.ejected && hero.planes.length === 0
    && (hero.partMask === undefined || hero.partMask >>> 0 === HERO_ALL_PARTS >>> 0)
  return intact && !opts.insideCabin && (opts.cameraDistCells ?? 0) >= HERO_LOD1_DIST ? lod1 : hero.skin
}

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

/**
 * Eye to the centre of the piece's box, in world cells: the distance the hero LOD rules read. A worn look's `pos` is
 * its box's min corner (`born.com` is zero), so measuring to `pos` would move the switch by up to half the
 * car's diagonal with its heading.
 */
export function heroEyeDist(piece: HeroPosed, eye: V3): number {
  const [x, y, z, w] = piece.rot
  const s = piece.cell
  const [hx, hy, hz] = piece.born.size.map((n, i) => n / 2 - piece.born.com[i])
  const cx = ((1 - 2*(y*y + z*z))*hx + 2*(x*y - w*z)*hy + 2*(x*z + w*y)*hz) * s
  const cy = (2*(x*y + w*z)*hx + (1 - 2*(x*x + z*z))*hy + 2*(y*z - w*x)*hz) * s
  const cz = (2*(x*z - w*y)*hx + 2*(y*z + w*x)*hy + (1 - 2*(x*x + y*y))*hz) * s
  return Math.hypot(piece.pos[0] + cx - eye[0], piece.pos[1] + cy - eye[1], piece.pos[2] + cz - eye[2])
}

/** How much brighter a car's running tail lamps burn by day than with its headlamps on (#810). */
export const HERO_DAY_TAIL_LIFT = 0.65

/**
 * A rear lamp's level (`lampMask` z and w): the brightest of brake, reverse and the running tails, with a little of the
 * headlamps' light. With the headlamps off (day, golden hour) the running tails are lifted by `HERO_DAY_TAIL_LIFT`, to
 * about where they burn at night with the headlamps on, so they read warm against a sunlit street and reach the bloom's
 * soft knee; with the headlamps on (night) the level is what it was, and brakes stay well above both (#810).
 */
export function heroRearLamp(tail: number, reverse: number, running: number, head: number): number {
  return Math.max(tail, reverse, running * (1 + HERO_DAY_TAIL_LIFT * Math.max(0, 1 - head))) + 0.18 * head
}

/** The piece's hero pose; `lod` picks the skin (`selectHeroSkin`), the full one when omitted. */
export function heroInstance(piece: HeroPosed, origin: V3, lod?: HeroLodOptions): HeroInstance | undefined {
  const hero = piece.hero
  if (!hero || !(piece.cell > 0)) return undefined
  const [x, y, z, w] = piece.rot
  const s = piece.cell
  const a = [(1 - 2*(y*y + z*z))*s, 2*(x*y + w*z)*s, 2*(x*z - w*y)*s]
  const b = [2*(x*y - w*z)*s, (1 - 2*(x*x + z*z))*s, 2*(y*z + w*x)*s]
  const c = [2*(x*z + w*y)*s, 2*(y*z - w*x)*s, (1 - 2*(x*x + y*y))*s]
  const crop: V3 = piece.texOffset ?? [0, 0, 0]
  const [tx, ty, tz] = piece.born.com.map((n, i) => n + crop[i])
  const translate = piece.pos.map((n, i) => n - origin[i] - (a[i]*tx + b[i]*ty + c[i]*tz))
  const lamps = piece.lamps
  const mask = piece.lampMask ?? [1, 1, 1, 1]
  const head = lamps?.[2] ?? 0, tail = lamps?.[0] ?? 0, reverse = lamps?.[1] ?? 0
  const running = piece.charred || piece.parked ? 0 : 0.23
  const damaged = !piece.charred && (piece.deform?.impactCount ?? 0) > 0
  const lampOut = (idx: number, base: number) => (damaged && mask[idx] < 0.05 ? -1.0 : base * mask[idx])
  let zone = 0
  const crack = piece.deform?.glassCrack
  if (crack) for (let i = 1; i < crack.length; i++) if (crack[i] > crack[zone]) zone = i
  const center = piece.cracks?.[zone]
  const doorOpen = (piece.doorFL ?? 0) > 0.005
  const skin = lod && !doorOpen ? selectHeroSkin(hero, lod) : hero.skin
  const coarse = skin === hero.lod1
  const hasCockpit = hasHeroCockpit(hero)
  const openCabin = Boolean(lod?.insideCabin || doorOpen || hero.hulk || hero.ejected || piece.charred || hero.planes.length > 0
    || ((hero.partMask ?? DOOR_BITS) & DOOR_BITS) !== DOOR_BITS)
  return {
    // A coarse far skin or a closed intact hero with no cockpit sub-mesh has nothing behind its panes:
    // draw dark smoked privacy glass instead of a see-through void onto the road (#584, #1137).
    surface: hero.surfacePreview ?? lod?.surface, rain: hero.surfacePreview?.rain ?? lod?.rain,
    skin, coarse, opaqueGlass: coarse || (!hasCockpit && !openCabin), wrecked: !!hero.hulk || !!piece.charred, ...(piece.strobes !== undefined ? { strobes: piece.strobes } : {}), ...(doorOpen ? { doorFLOpen: piece.doorFL } : {}), worldMat: [...a, 0, ...b, 0, ...c, 0, ...translate, 1], deform: piece.deform,
    deformOrigin: crop, live: hero.live, planes: hero.planes, ejected: hero.ejected, hasEngineBay: hasHeroEngineBay(hero), partMask: hero.partMask, frontZ: hero.front >= 2, frontNegative: (hero.front & 1) !== 0,
    // A plain paint hides the livery's own kit (light bar, strobes); its grille and plates stay the car's.
    ...(hero.livery ? { livery: hero.livery, liveryOn: !!hero.liveryOn,
      ...(hero.liveryOn ? {} : { partMask: ((hero.partMask ?? HERO_ALL_PARTS) & ~hero.livery.equipmentParts) >>> 0 }) } : {}),
    ...(hero.lamps ? { lamps: hero.lamps } : {}),
    paintTint: hero.tint, paintMaterialId: hero.paintMaterialId, lampMask: [lampOut(0, head + 1.65 * running), lampOut(1, head + 1.65 * running), lampOut(2, heroRearLamp(tail, reverse, running, head)), lampOut(3, heroRearLamp(tail, reverse, running, head))],
    glassCrack: crack?.[zone],
    crackCenter: center ? [center[0] + crop[0], center[1] + crop[1], center[2] + crop[2], 1] : undefined,
  }
}

export interface HeroSubMeshLod {
  /** Eye to the centre of the vehicle's box (`heroEyeDist`), in world cells. */
  readonly cameraDistCells: number
  readonly insideCabin: boolean
  readonly hoodOpen: boolean
  readonly doorsOpen: boolean
  readonly slicedOrWreck: boolean
}

/**
 * Default distance (world cells) inside which a cabin assembly shows through closed windows: the whole near skin's
 * reach, since its glass is see-through until the coarse far skin takes over with opaque panes (#1214). At 9 m the
 * seats vanished while the car was still plainly see-through, leaving the driver floating in an empty shell.
 */
export const HERO_CABIN_SUB_DIST = HERO_LOD1_DIST

/** Pure LOD rule for one mounted sub-mesh. */
export function computeHeroSubMeshVisible(sub: Pick<HeroSubMeshDescriptor, 'visibility' | 'maxDistCells'>, lod: HeroSubMeshLod): boolean {
  switch (sub.visibility ?? 'always') {
    case 'engineBay': return lod.hoodOpen || lod.slicedOrWreck
    case 'cabin': return lod.insideCabin || lod.doorsOpen || lod.slicedOrWreck || lod.cameraDistCells <= (sub.maxDistCells ?? HERO_CABIN_SUB_DIST)
    case 'always':
    case 'wheel': return lod.cameraDistCells <= (sub.maxDistCells ?? Infinity)
  }
}

const HOOD_BIT = 1 << HERO_PART_ID.HOOD
/** The front door cards a modular cockpit carries (`HERO_PART_ID.DOOR_FL` / `DOOR_FR`): each follows its exterior panel. */
const COCKPIT_DOOR_CARD_BITS = (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_FR)
export const DOOR_BITS = (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_FR) | (1 << HERO_PART_ID.DOOR_RL) | (1 << HERO_PART_ID.DOOR_RR)

/** Inverse of a column-major rigid-or-scaled affine 4x4 (bottom row 0 0 0 1), or `null` when singular. */
export function invertAffine4(m: ArrayLike<number>): number[] | null {
  const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], i = m[10]
  const A = e*i - f*h, B = -(d*i - f*g), C = d*h - e*g
  const det = a*A + b*B + c*C
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null
  const r = 1 / det
  const i00 = A*r, i01 = -(b*i - c*h)*r, i02 = (b*f - c*e)*r
  const i10 = B*r, i11 = (a*i - c*g)*r, i12 = -(a*f - c*d)*r
  const i20 = C*r, i21 = -(a*h - b*g)*r, i22 = (a*e - b*d)*r
  const tx = m[12], ty = m[13], tz = m[14]
  return [i00, i10, i20, 0, i01, i11, i21, 0, i02, i12, i22, 0,
    -(i00*tx + i01*ty + i02*tz), -(i10*tx + i11*ty + i12*tz), -(i20*tx + i21*ty + i22*tz), 1]
}

/**
 * The parent exterior's driver-door hinge pivot expressed in a sub-mesh's rest space (`sub.transform` maps sub rest
 * into parent rest, so the pivot goes through its inverse). A cockpit's front door card then swings about the very
 * line its exterior panel turns on, not one derived from the card's own bounds. `undefined` when the skin has no
 * `DOOR_FL` to hinge on.
 */
function cockpitDoorHinge(hinge: V3, transform: readonly number[] | undefined): V3 | undefined {
  if (!transform) return [hinge[0], hinge[1], hinge[2]]
  const inv = invertAffine4(transform)
  if (!inv) return undefined
  const [x, y, z] = hinge
  return [inv[0]*x + inv[4]*y + inv[8]*z + inv[12], inv[1]*x + inv[5]*y + inv[9]*z + inv[13], inv[2]*x + inv[6]*y + inv[10]*z + inv[14]]
}

function mul4(a: ArrayLike<number>, b: readonly number[]): number[] {
  const out = new Array<number>(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c*4 + r] = a[r]*b[c*4] + a[4 + r]*b[c*4 + 1] + a[8 + r]*b[c*4 + 2] + a[12 + r]*b[c*4 + 3]
  }
  return out
}

/**
 * Instances for every visible sub-mesh mounted on `piece`: the parent pose times the sub's transform, with the
 * parent's cleave planes, dents and paint, and every part shown. A detached breakaway panel (a subset part mask)
 * and a blasted-off chunk with no cleave plane (sphere or capsule cut, cropped only by live occupancy, which
 * sub-meshes are exempt from) carry none, so a flying door or crumb never draws the whole cockpit. Unset LOD fields come from the piece: the eye distance
 * from `eye` (world cells), the hood and doors from the parent's hidden parts, and slicing from its planes. While the
 * exterior draws its coarse far skin (`selectHeroSkin` with the same distance, cabin and `forceLod`) it carries none.
 */
const structuralCarveCache = new WeakMap<HeroCrop, { readonly rev: number; readonly orig: Uint16Array | undefined; readonly carved: boolean }>()

/**
 * True when `hero.live` has removed at least one non-glass (`(kind & 15) !== 11`) structural body cell from
 * `hero.original`. Shattering glass alone (`breakWindow`) creates `hero.live` without opening the body shell, so
 * engine-bay sub-meshes stay hidden behind an intact closed hood (#1146).
 */
function heroHasStructuralCarve(hero: WornHero): boolean {
  const live = hero.live
  if (!live) return false
  const orig = hero.original
  const origKinds = orig?.kinds
  const cached = structuralCarveCache.get(live)
  if (cached && cached.rev === live.revision && cached.orig === origKinds) return cached.carved
  let carved = false
  if (!origKinds?.length || !orig?.size) {
    carved = true
  } else {
    const [ow, oh, od] = orig.size
    const [lw, lh, ld] = live.size
    const [oox, ooy, ooz] = orig.origin ?? [0, 0, 0]
    const ox = Math.round(live.origin[0] - oox), oy = Math.round(live.origin[1] - ooy), oz = Math.round(live.origin[2] - ooz)
    if (ow === lw && oh === lh && od === ld && ox === 0 && oy === 0 && oz === 0) {
      for (let i = 0; i < origKinds.length; i++) {
        const k = origKinds[i]
        if (k !== 0 && (k & 15) !== 11 && live.kinds[i] === 0) { carved = true; break }
      }
    } else {
      const oSlice = ow * od, lSlice = lw * ld
      outer: for (let y = 0; y < oh; y++) {
        const ly = y - oy
        const yIn = ly >= 0 && ly < lh
        for (let z = 0; z < od; z++) {
          const lz = z - oz
          const yzIn = yIn && lz >= 0 && lz < ld
          const oRow = y * oSlice + z * ow
          const lRow = yzIn ? ly * lSlice + lz * lw : 0
          for (let x = 0; x < ow; x++) {
            const k = origKinds[oRow + x]
            if (k === 0 || (k & 15) === 11) continue
            const lx = x - ox
            if (!yzIn || lx < 0 || lx >= lw || live.kinds[lRow + lx] === 0) { carved = true; break outer }
          }
        }
      }
    }
  }
  structuralCarveCache.set(live, { rev: live.revision, orig: origKinds, carved })
  return carved
}

export function heroSubMeshInstances(piece: HeroPosed, origin: V3,
  lodState: Partial<HeroSubMeshLod> & { readonly parent?: HeroInstance; readonly eye?: V3; readonly forceLod?: 0 | 1 } = {}): HeroInstance[] {
  const hero = piece.hero
  if (!hero?.subs?.length) return []
  const mask = (hero.partMask ?? HERO_ALL_PARTS) >>> 0
  if (hero.ejected && (mask !== HERO_ALL_PARTS >>> 0 || hero.planes.length === 0)) return []
  const eye = lodState.eye
  const cameraDistCells = lodState.cameraDistCells ?? (eye ? heroEyeDist(piece, eye) : 0)
  // An open door keeps the full exterior (`heroInstance`), so it keeps the cabin behind it too.
  const doorOpen = (piece.doorFL ?? 0) > 0.005
  if (!doorOpen && hero.lod1 && selectHeroSkin(hero, { cameraDistCells, insideCabin: lodState.insideCabin, forceLod: lodState.forceLod }) === hero.lod1) return []
  const parent = lodState.parent ?? heroInstance(piece, origin)
  if (!parent) return []
  const lod: HeroSubMeshLod = {
    cameraDistCells,
    insideCabin: lodState.insideCabin ?? false,
    hoodOpen: lodState.hoodOpen ?? (mask & HOOD_BIT) === 0,
    doorsOpen: lodState.doorsOpen ?? (doorOpen || (mask & DOOR_BITS) !== DOOR_BITS),
    slicedOrWreck: lodState.slicedOrWreck ?? (Boolean(hero.hulk) || hero.planes.length > 0 || heroHasStructuralCarve(hero) || (piece.charred ?? 0) > 0),
  }
  const out: HeroInstance[] = []
  // A cockpit's front door cards (`DOOR_FL` / `DOOR_FR`) leave with their exterior panels, and the driver's swing on the
  // exterior's own hinge. Other sub-meshes keep every part and their own door-less behaviour.
  const cardsGone = (~mask) & COCKPIT_DOOR_CARD_BITS
  const hinge = doorOpen ? parent.skin.doorFLHinge?.(Boolean(parent.frontZ), Boolean(parent.frontNegative)) : undefined
  for (const { sub, skin } of hero.subs) {
    if (!computeHeroSubMeshVisible(sub, lod)) continue
    const cockpit = sub.slot === 'cockpit'
    const doorHinge = cockpit && hinge ? cockpitDoorHinge(hinge, sub.transform) : undefined
    out.push({ ...parent, skin, coarse: false, opaqueGlass: false, live: undefined,
      partMask: cockpit && cardsGone ? (HERO_ALL_PARTS & ~cardsGone) >>> 0 : HERO_ALL_PARTS,
      worldMat: sub.transform ? mul4(parent.worldMat, sub.transform) : parent.worldMat,
      cabin: sub.visibility === 'cabin',
      ...(doorHinge ? { doorFLHinge: doorHinge } : {}) })
  }
  return out
}

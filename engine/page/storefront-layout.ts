import type { StorePlaceMeta } from './interior-blueprint.ts'
import type { RawShop, PlacesPayload } from './places-data.ts'
import type { WalkInPlacement } from './walkin-interiors.ts'

export const SHOP_WINDOWS = new URLSearchParams(globalThis.location?.search ?? '').get('shopWindows') === '1'
export const DOOR_HALF_WIDTH_CELLS = 9

/** A shopfront with no name in the directory, as shop-joinery.ts paints it on the core's list of street faces. World cells. */
export interface StreetFront {
  x: number
  z: number
  /** The pavement at the middle of the front, where every height in it is counted from. */
  ground: number
  width: number
  nx: number
  nz: number
  seed: number
  /** Whether a cloth awning is drawn over it, and which cloth. */
  canopy: boolean
  canvas: number
  /** The trade of the painted room (shop-joinery.ts `roomOf`). */
  room: number
}

/**
 * The painted fronts and the real ones (#1443) meet here: the joinery lists each front it may paint, the walk-in manager
 * makes some of them of cells, and the joinery leaves out the paint wherever those cells stand.
 */
export class StreetFronts {
  list: readonly StreetFront[] = []
  /** Moves with every new list, so a reader need not compare them. */
  revision = 0
  laid: (front: StreetFront) => boolean = () => false
  publish(list: readonly StreetFront[]) { this.list = list; this.revision++ }
}
export const STREET_FRONTS = new StreetFronts()
export const sameFront = (a: StreetFront, b: StreetFront) =>
  Math.abs(a.x - b.x) < 3 && Math.abs(a.z - b.z) < 3 && a.seed === b.seed && a.nx * b.nx + a.nz * b.nz > 0.99

// The ordinary unlit window code (248) is shared across the Bay. Only the
// polished version on a display gets clear transmission and a cut edge.
export const DISPLAY_PANE = (248 << 8) | 128 | 11
/** A bulb in a display, polished amber. Whoever lays it lights it, so it is not one of the lamps people place (edit-reactions.ts). */
export const DISPLAY_LAMP = (43 << 8) | 128 | 15

const FOOD_CATEGORIES = new Set([
  'pizza', 'burger', 'coffee', 'cafe', 'bakery', 'restaurant', 'deli', 'ice_cream', 'bar',
  'supermarket', 'grocery', 'corner_store', 'bodega', 'convenience_store', 'market',
])

export const hasStoreInterior = (category: string): boolean => FOOD_CATEGORIES.has(category)

export function storefrontId(shop: RawShop): string {
  return `shop:${shop.n}:${shop.x.toFixed(1)},${shop.z.toFixed(1)}`
}

/** Keep the directory identity for streaming. Measure signs and props
 * from the centre of a relocated opening, even with an offset door. */
export function fittedStorefront(shop: RawShop, fit?: WalkInPlacement): RawShop {
  if (!fit?.sharedFront && !fit?.streetFront) return shop
  const offset = fit.doorLocalX - fit.widthM / 2
  return { ...shop, x: fit.doorX + fit.nz * offset, z: fit.doorZ - fit.nx * offset,
    nx: fit.nx, nz: fit.nz, w: fit.widthM,
    fw: Math.min(shop.fw ?? Infinity, fit.widthM - 0.4) }
}

export interface Footprint {
  x: number
  z: number
  cos: number
  sin: number
  halfWidth: number
  halfDepth: number
}

/** True when two oriented rectangles touch or overlap. Coordinates and extents use metres. */
export function footprintsMeet(a: Footprint, b: Footprint): boolean {
  const dx = a.x - b.x, dz = a.z - b.z
  const cos = Math.abs(a.cos * b.cos + a.sin * b.sin)
  const sin = Math.abs(a.cos * b.sin - a.sin * b.cos)
  return Math.abs(dx * a.cos - dz * a.sin) <= a.halfWidth + b.halfWidth * cos + b.halfDepth * sin
    && Math.abs(dx * a.sin + dz * a.cos) <= a.halfDepth + b.halfWidth * sin + b.halfDepth * cos
    && Math.abs(dx * b.cos - dz * b.sin) <= b.halfWidth + a.halfWidth * cos + a.halfDepth * sin
    && Math.abs(dx * b.sin + dz * b.cos) <= b.halfDepth + a.halfWidth * sin + a.halfDepth * cos
}

export function entranceCorridor(x: number, z: number, nx: number, nz: number, reach: number, recess = 0): Footprint {
  const length = Math.hypot(nx, nz)
  const sin = nx / length, cos = nz / length
  // Include the avatar radius alongside the 1.8 m doorway and a step inside the entrance.
  const near = -0.4, far = Math.max(3.3, reach) + recess
  const center = (near + far) / 2
  return { x: x + center * sin, z: z + center * cos, cos, sin, halfWidth: DOOR_HALF_WIDTH_CELLS / 10 + 0.35, halfDepth: (far - near) / 2 }
}

export const rawShopToMeta = (s: RawShop, payload: PlacesPayload): StorePlaceMeta => {
  const st = payload.styles[s.s]
  return {
    id: storefrontId(s),
    name: s.fn || s.n,
    category: s.c,
    brandId: s.br ?? null,
    x: s.x,
    z: s.z,
    nx: s.nx,
    nz: s.nz,
    widthM: s.w,
    heightM: s.h,
    address: s.a,
    style: st ? { bg: st[0], ink: st[1], accent: st[2], trim: st[3], font: st[4], glow: !!st[5] } : undefined,
  }
}

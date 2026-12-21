import type { StorePlaceMeta } from './interior-blueprint.ts'
import type { RawShop, PlacesPayload } from './places-data.ts'
import type { WalkInPlacement } from './walkin-interiors.ts'

export const SHOP_WINDOWS = new URLSearchParams(globalThis.location?.search ?? '').get('shopWindows') === '1'
export const DOOR_HALF_WIDTH_CELLS = 9

// The ordinary unlit window code (248) is shared across the Bay. Only the
// polished version on a display gets clear transmission and a cut edge.
export const DISPLAY_PANE = (248 << 8) | 128 | 11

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

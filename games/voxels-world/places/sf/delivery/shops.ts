import type { StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import type { PlacesPayload, RawShop } from '../../../src/neighborhood.ts'
import { hasStoreInterior, rawShopToMeta } from '../../../../../engine/page/storefront-layout.ts'
import type { DeliveryEngineOptions } from './types.ts'
import type { DeliveryPlayer } from './session.ts'

const SHOP_GRID_CELL = 128
const shopGridKey = (gx: number, gz: number) => (gx + 32768) * 65536 + (gz + 32768)

export interface ShopGridEntry {
  readonly shop: RawShop
  readonly walkable: boolean
  meta: StorePlaceMeta | null
}

export interface ShopSpatialGrid {
  readonly payload: PlacesPayload
  readonly buckets: Map<number, ShopGridEntry[]>
  query(x: number, z: number, radiusM: number, includeNonWalkable: boolean, walkInOut: StorePlaceMeta[], frontageOut: StorePlaceMeta[] | null): void
}

/** Spatial index over PlacesPayload.shops (128 m buckets, lazy cached StorePlaceMeta) to avoid scanning all ~14k shops on every 4 m move. */
export function buildShopSpatialGrid(payload: PlacesPayload): ShopSpatialGrid {
  const buckets = new Map<number, ShopGridEntry[]>()
  for (const shop of payload.shops) {
    const k = shopGridKey(Math.floor(shop.x / SHOP_GRID_CELL), Math.floor(shop.z / SHOP_GRID_CELL))
    let bucket = buckets.get(k)
    if (!bucket) { bucket = []; buckets.set(k, bucket) }
    bucket.push({ shop, walkable: hasStoreInterior(shop.c), meta: null })
  }
  return {
    payload,
    buckets,
    query(x, z, radiusM, includeNonWalkable, walkInOut, frontageOut) {
      walkInOut.length = 0
      if (frontageOut) frontageOut.length = 0
      const minGx = Math.floor((x - radiusM) / SHOP_GRID_CELL)
      const maxGx = Math.floor((x + radiusM) / SHOP_GRID_CELL)
      const minGz = Math.floor((z - radiusM) / SHOP_GRID_CELL)
      const maxGz = Math.floor((z + radiusM) / SHOP_GRID_CELL)
      for (let gx = minGx; gx <= maxGx; gx++) {
        for (let gz = minGz; gz <= maxGz; gz++) {
          const bucket = buckets.get(shopGridKey(gx, gz))
          if (!bucket) continue
          for (let i = 0; i < bucket.length; i++) {
            const entry = bucket[i]
            if (!entry.walkable && !includeNonWalkable) continue
            const shop = entry.shop
            if (Math.abs(shop.x - x) > radiusM || Math.abs(shop.z - z) > radiusM) continue
            const place = entry.meta ?? (entry.meta = rawShopToMeta(shop, payload))
            if (entry.walkable) walkInOut.push(place)
            if (frontageOut) frontageOut.push(place)
          }
        }
      }
    },
  }
}

// A synthetic store sits where the player was when it was made, so its id carries its spot: two pickups from "the
// same" synthetic chain in different places are different doors (#583).
export const fallbackStoresNear = (opts: DeliveryEngineOptions, px: number, pz: number, browsing = false): StorePlaceMeta[] => [
  { id: 'syn-pizza', name: 'Tony\'s North Beach Slice', category: 'pizza', brandId: 'dominos', x: px + 65, z: pz - 55, widthM: 9.5, heightM: 9, address: '1540 Stockton St' },
  { id: 'syn-market', name: 'Whole Moods Market', category: 'supermarket', brandId: 'whole-foods', x: px - 85, z: pz - 40, widthM: 15, heightM: 12, address: '2001 Market St' },
  { id: 'syn-ramen', name: 'Fog City Ramen House', category: 'restaurant', brandId: null, x: px + 45, z: pz + 85, widthM: 8.5, heightM: 10, address: '712 Columbus Ave' },
  { id: 'syn-burger', name: 'In-N-About Burger', category: 'burger', brandId: 'in-n-out', x: px - 60, z: pz + 95, widthM: 10.5, heightM: 8, address: '333 Jefferson St' },
  { id: 'syn-coffee', name: 'Starbuxx Coffee', category: 'coffee', brandId: 'starbucks', x: px + 95, z: pz + 20, widthM: 7.5, heightM: 9, address: '555 California St' },
].map((s, shop) => {
  // In open country the nearest downtown branch is still a real address.
  const front = opts.townFront?.(browsing ? px : s.x, browsing ? pz : s.z, shop) ?? (browsing ? null : opts.townFront?.(0, 400, shop))
  const place = { ...s, ...front }
  place.id = `${s.id}:${place.x.toFixed(1)},${place.z.toFixed(1)}`
  return place
})

export function createShopScan(opts: DeliveryEngineOptions) {
  let scannedX = Infinity, scannedZ = Infinity
  let scannedPlaces: PlacesPayload | null = null
  let shopGrid: ShopSpatialGrid | null = null
  let walkInCandidates: StorePlaceMeta[] = []
  // Every shop with a name, for whoever makes real shopfronts of the walls that have none (#1443). Those nobody can
  // enter must never become delivery or entry targets.
  const frontages: StorePlaceMeta[] = []

  const scan = (p: DeliveryPlayer) => {
    // Include tenants around every room we may fit (52 m search radius + 52 m lot neighbours).
    // Door interaction and streaming share this list, including when browsing off shift.
    const payload = opts.places()
    if (payload !== scannedPlaces || Math.hypot(p.x - scannedX, p.z - scannedZ) >= 4) {
      scannedX = p.x
      scannedZ = p.z
      if (payload !== scannedPlaces) {
        scannedPlaces = payload
        shopGrid = payload?.shops.length ? buildShopSpatialGrid(payload) : null
      }
      if (shopGrid) {
        const wantAll = !!opts.walkIn?.shopWindows
        shopGrid.query(p.x, p.z, 110, wantAll, walkInCandidates, wantAll ? frontages : null)
        if (!wantAll) frontages.length = 0
      } else {
        walkInCandidates.length = 0
        frontages.length = 0
        if (opts.townFront) {
          walkInCandidates = fallbackStoresNear(opts, p.x, p.z, true).filter(place => place.lot)
        }
      }
    }
    return opts.walkIn?.shopWindows && payload?.shops.length ? frontages : walkInCandidates
  }

  return { scan, get candidates() { return walkInCandidates } }
}

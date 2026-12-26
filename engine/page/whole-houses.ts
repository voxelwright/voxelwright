// The buildings that are made whole from rules (#2580, core/src/houses): the core has them from the city's rules, and no
// list of the page's names them. What the page puts on the survey's walls has no wall there and is left out.
import type { LampStand } from './landmark-lamps.ts'

export interface HouseCore {
  whole_house(i: number, which: number): number
}

/** Their places, as landmarks'. */
export function houseStands(core: HouseCore): LampStand[] {
  const stands: LampStand[] = []
  for (let i = 0; !Number.isNaN(core.whole_house(i, 0)); i++) {
    const [sort, x, y, z, turn] = [0, 1, 2, 3, 4].map((k) => core.whole_house(i, k))
    stands.push({ sort, foot: [x, y, z], turn })
  }
  return stands
}

/** How far past its lot a building's old walls stood, and its signs hung, cells. */
const ROUND = 15

/** Whether a place (cells) is on one's lot, or on a wall of the building the survey had there. */
export function onHouseLot(core: HouseCore): (x: number, z: number) => boolean {
  const lots = houseStands(core).map(({ foot, turn }, i) => ({ x: foot[0], z: foot[2], cos: Math.cos(turn), sin: Math.sin(turn), wide: core.whole_house(i, 5), deep: core.whole_house(i, 6) }))
  return (x, z) => lots.some((l) => {
    const dx = x - l.x, dz = z - l.z, a = dx * l.cos + dz * l.sin, o = dz * l.cos - dx * l.sin
    return a > -ROUND && o > -ROUND && a < l.wide + ROUND && o < l.deep + ROUND
  })
}

/** Index just the lot metadata. Reading a room lamp constructs its entire house.
 *  Include long rotated lots whose corner may be well outside the light radius. */
export function nearbyHouses(core: HouseCore) {
  const bin = 320
  type Lot = { stand: LampStand; x: number; z: number; radius: number; halfX: number; halfZ: number; c: number; s: number }
  const bins = new Map<number, Map<number, Lot[]>>()
  let largest = 0
  for (const [i, stand] of houseStands(core).entries()) {
    const [x0, z0, x1, z1] = [7, 8, 9, 10].map(k => core.whole_house(i, k))
    const bounds = Number.isFinite(x0)
    const halfX = bounds ? (x1 - x0) / 2 : core.whole_house(i, 5) / 2 + 25
    const halfZ = bounds ? (z1 - z0) / 2 : core.whole_house(i, 6) / 2 + 25
    const a = bounds ? halfX + x0 : halfX - 25, o = bounds ? halfZ + z0 : halfZ - 25
    const c = Math.cos(stand.turn), s = Math.sin(stand.turn)
    const x = stand.foot[0] + a * c - o * s, z = stand.foot[2] + a * s + o * c
    const radius = Math.hypot(halfX, halfZ)
    largest = Math.max(largest, radius)
    const bx = Math.floor(x / bin), bz = Math.floor(z / bin)
    let row = bins.get(bx)
    if (!row) bins.set(bx, row = new Map())
    let lots = row.get(bz)
    if (!lots) row.set(bz, lots = [])
    lots.push({ stand, x, z, radius, halfX, halfZ, c, s })
  }
  return (x: number, z: number, reach: number) => {
    const found: { stand: LampStand; distance: number }[] = [], span = largest + reach
    for (let bx = Math.floor((x - span) / bin); bx <= Math.floor((x + span) / bin); bx++) {
      const row = bins.get(bx)
      if (!row) continue
      for (let bz = Math.floor((z - span) / bin); bz <= Math.floor((z + span) / bin); bz++) {
        const lots = row.get(bz)
        if (!lots) continue
        for (const lot of lots) {
          const dx = x - lot.x, dz = z - lot.z
          if (Math.hypot(dx, dz) > reach + lot.radius) continue
          const distance = Math.hypot(Math.max(0, Math.abs(dx * lot.c + dz * lot.s) - lot.halfX),
            Math.max(0, Math.abs(dz * lot.c - dx * lot.s) - lot.halfZ))
          if (distance <= reach) found.push({ stand: lot.stand, distance })
        }
      }
    }
    return found.sort((a, b) => a.distance - b.distance || a.stand.sort - b.stand.sort).map(lot => lot.stand)
  }
}

/** The floor holds the measured dense 67-wing district on an unusually large pool. */
export function houseCacheBudget(device: 'phone' | 'desktop', cores: number) {
  return Math.max(6 << 20, Math.floor(((device === 'phone' ? 144 : 192) << 20) / Math.max(1, cores)))
}

/** HouseStats in landmarks.rs. Read on demand, never retain a view across Wasm calls. */
export const HOUSE_STATS = {
  resident_bytes: 0, resident_houses: 4, builds: 8, evictions: 16, thrash_rebuilds: 24, coarse_hits: 32, recent_eviction_rebuilds: 40,
} as const
export function houseStats(core: { memory: WebAssembly.Memory; bay_house_stats?(): number }) {
  if (!core.bay_house_stats) return null
  const ptr = core.bay_house_stats()
  const view = new DataView(core.memory.buffer, ptr, 48)
  const read = (offset: number) => Number(view.getBigUint64(offset, true))
  return {
    residentBytes: view.getUint32(HOUSE_STATS.resident_bytes, true),
    residentHouses: view.getUint32(HOUSE_STATS.resident_houses, true),
    builds: read(HOUSE_STATS.builds), evictions: read(HOUSE_STATS.evictions),
    rebuilds: read(HOUSE_STATS.thrash_rebuilds), coarseHits: read(HOUSE_STATS.coarse_hits),
    recentEvictionRebuilds: read(HOUSE_STATS.recent_eviction_rebuilds),
  }
}

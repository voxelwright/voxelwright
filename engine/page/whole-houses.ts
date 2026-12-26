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
  type Lot = { stand: LampStand; x: number; z: number; radius: number }
  const bins = new Map<number, Map<number, Lot[]>>()
  let largest = 0
  for (const [i, stand] of houseStands(core).entries()) {
    const a = core.whole_house(i, 5) / 2, o = core.whole_house(i, 6) / 2
    const c = Math.cos(stand.turn), s = Math.sin(stand.turn)
    const x = stand.foot[0] + a * c - o * s, z = stand.foot[2] + a * s + o * c
    const radius = Math.hypot(a, o) + 25 // bay projections and the sub-cell origin
    largest = Math.max(largest, radius)
    const bx = Math.floor(x / bin), bz = Math.floor(z / bin)
    let row = bins.get(bx)
    if (!row) bins.set(bx, row = new Map())
    let lots = row.get(bz)
    if (!lots) row.set(bz, lots = [])
    lots.push({ stand, x, z, radius })
  }
  return (x: number, z: number, reach: number) => {
    const found: LampStand[] = [], span = largest + reach
    for (let bx = Math.floor((x - span) / bin); bx <= Math.floor((x + span) / bin); bx++) {
      const row = bins.get(bx)
      if (!row) continue
      for (let bz = Math.floor((z - span) / bin); bz <= Math.floor((z + span) / bin); bz++) {
        const lots = row.get(bz)
        if (!lots) continue
        for (const lot of lots) if (Math.hypot(lot.x - x, lot.z - z) <= reach + lot.radius) found.push(lot.stand)
      }
    }
    return found.sort((a, b) => a.sort - b.sort)
  }
}

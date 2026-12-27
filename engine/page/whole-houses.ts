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
export const HOUSE_LOT_MARGIN = 15

/** Whether a place (cells) is on one's lot, or on a wall of the building the survey had there. */
export function onHouseLot(core: HouseCore): (x: number, z: number) => boolean {
  const lots = houseStands(core).map(({ foot, turn }, i) => ({ x: foot[0], z: foot[2], cos: Math.cos(turn), sin: Math.sin(turn), wide: core.whole_house(i, 5), deep: core.whole_house(i, 6) }))
  return (x, z) => lots.some((l) => {
    const dx = x - l.x, dz = z - l.z, a = dx * l.cos + dz * l.sin, o = dz * l.cos - dx * l.sin
    return a > -HOUSE_LOT_MARGIN && o > -HOUSE_LOT_MARGIN && a < l.wide + HOUSE_LOT_MARGIN && o < l.deep + HOUSE_LOT_MARGIN
  })
}

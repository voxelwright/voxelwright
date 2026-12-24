import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { HELICOPTER_ID, ROTOR } from './craft.ts'
import { flightPads, HELIPADS } from './pads.ts'

type World = Parameters<typeof flightPads>[0]
type Place = NonNullable<Living['placeLocal']>

/** Try the checked pad walk-out first, then the other side. Use the live skid plane,
 * including after a turn, and the actual deck under the whole walking body. */
function stepOut(world: World, craft: Thing, place: Place): [number, number, number] | null {
  for (const side of [1, -1]) {
    const at = place(craft, [ROTOR.hub[0], 0, ROTOR.hub[2] + side * 15])
    if (!at) return null
    const [x, y, z] = at.map(Math.round)
    if (!world.loaded(x - 2, z - 2, x + 2, z + 2)) continue
    const deck = world.world_under(x, y + 2, z, 6)
    if (Math.abs(deck - at[1]) > 2) continue
    let clear = true
    for (let i = x - 2; clear && i <= x + 2; i++) for (let j = z - 2; j <= z + 2; j++) {
      const material = world.world_kind(i, deck - 1, j) & 255
      if (!material || material === 5 || material === 13 || world.world_under(i, deck + 18, j, 20) !== deck) {
        clear = false
        break
      }
    }
    if (clear) return [x / 10, (deck + 16.5) / 10, z / 10]
  }
  return null
}

/** Only visit nearby sites. Checking distant residency would keep old tiles pinned. */
export function flightPilot(world: World, lay: Parameters<typeof flightPads>[1], spawn: Living['spawn'], eye: { x: number; z: number }) {
  let visit = flightPads(world, lay, spawn)
  let wait = 0
  const sites = Object.keys(HELIPADS) as (keyof typeof HELIPADS)[]
  return {
    modelId: HELICOPTER_ID,
    exit: (craft: Thing, place: Place) => stepOut(world, craft, place),
    frame(dt: number) {
      wait -= dt
      if (wait > 0) return
      wait = 1
      for (const site of sites) {
        const { x, z } = HELIPADS[site]
        if (Math.hypot(eye.x * 10 - x, eye.z * 10 - z) < 1500) void visit(site)
      }
    },
    forget() {
      visit = flightPads(world, lay, spawn)
      wait = 0
    },
  }
}

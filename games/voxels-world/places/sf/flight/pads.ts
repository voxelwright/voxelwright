import type { CoreBrowserExports } from '../../../../../engine/page/core-abi.d.ts'
import { rows, type Edit } from '../../../../../engine/page/edits.ts'
import type { Living, Making } from '../../../../../engine/page/living.ts'
import { helicopter, ROTOR } from './craft.ts'

// Cell under the mast, y at the sole. Never follow a damaged roof down to the floor below.
export const HELIPADS = {
  waterfront: { x: 491200, y: 24, z: 655340 }, // Marina Green
  downtown: { x: 530780, y: 1485, z: 671740 }, // Fremont, between Mission and Market
} as const

type Site = keyof typeof HELIPADS
type World = Pick<CoreBrowserExports, 'world_under' | 'world_kind'> & {
  /** Finest tiles present throughout these inclusive world-cell bounds. */
  loaded(x0: number, z0: number, x1: number, z1: number): boolean
}

const apron = 30, walkOut = 60
const radius = ROTOR.radius, ceiling = Math.floor(ROTOR.hub[1]) + 10

/** White H and amber ring, recolouring the deck in place without changing its material. */
function paint(dx: number, dz: number, squared: number) {
  if (squared >= 27 ** 2 && squared <= apron ** 2) return 60
  if ((Math.abs(dx) <= 11 && Math.abs(dz) <= 2) ||
      (Math.abs(dx) >= 7 && Math.abs(dx) <= 11 && Math.abs(dz) <= 15)) return 1
  return 0
}

/** Check once on tile arrival or a nearby edit. The whole cabin and tail fit inside the disk.
 * world_under includes edits and returns the top of the first occupied cell, or i32::MIN.
 * The 1.1 m wide path runs from the right skid past the tips onto the surrounding deck. */
export function checkPad(world: World, site: Site) {
  const { x, y, z } = HELIPADS[site]
  if (!world.loaded(x - radius, z - radius, x + radius, z + walkOut)) return null

  const runs: number[] = []
  for (let dz = -radius; dz <= walkOut; dz++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const path = dz > 0 && Math.abs(dx) <= 5
      // Distance to the nearest point of the voxel square, including diagonal tip contacts.
      const nearX = Math.max(0, Math.abs(dx) - 0.5), nearZ = Math.max(0, Math.abs(dz) - 0.5)
      if (!path && nearX ** 2 + nearZ ** 2 > radius ** 2) continue
      const top = world.world_under(x + dx, y + ceiling, z + dz, ceiling + 2)
      if (top > y) return null
      const squared = dx * dx + dz * dz
      if (!path && squared > apron ** 2) continue
      if (top !== y) return null
      const material = world.world_kind(x + dx, y - 1, z + dz) & 255
      if (!material || material === 5 || material === 13) return null // air, water, leaves

      const colour = paint(dx, dz, squared)
      if (!colour) continue
      const kind = material | (colour << 8), last = runs.length - 5
      if (last >= 0 && runs[last + 3] === z + dz && runs[last + 1] === x + dx && runs[last + 4] === kind) {
        runs[last + 1]++
      } else runs.push(x + dx, x + dx + 1, y - 1, z + dz, kind)
    }
  }

  const low: Making['low'] = [x - Math.floor(ROTOR.hub[0]), y, z - Math.floor(ROTOR.hub[2])]
  const exit: Making['low'] = [x + 0.5, y, z + 15.5]
  const mark = rows(runs, [x - apron, y - 1, z - apron, x + apron + 1, y, z + apron + 1])
  return { low, exit, mark }
}

/** One instance per world. Keep the destination empty and reserve the pickup through the
 * asynchronous spawn, even if streaming revisits the pad after the pilot has flown away. */
export function flightPads(world: World, lay: (edit: Edit) => number, spawn: Living['spawn']) {
  const marked = new Set<Site>()
  const reserved = new Set<Site>()
  return async (site: Site) => {
    if (reserved.has(site)) return null
    const pad = checkPad(world, site)
    if (!pad) return null
    reserved.add(site)
    let keep = false
    try {
      if (!marked.has(site)) {
        if (!lay(pad.mark)) return null
        marked.add(site)
      }
      if (site === 'downtown') {
        keep = true
        return null
      }
      const craft = await spawn(helicopter(pad.low))
      keep = craft.alive
      return craft.alive ? craft : null
    } finally {
      if (!keep) reserved.delete(site)
    }
  }
}

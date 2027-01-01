// The ground under a skinned character's shoe (#1078), for `folk.footGround`. Apart from the page, so
// `engine/test/character-motion.mjs` can run it.

import type { CoreFullExports } from './core-abi.d.ts'

export type FootGroundCore =
  Pick<CoreFullExports, 'ground_at' | 'feet_at'> &
  Partial<Pick<CoreFullExports, 'world_road_top' | 'world_under'>>

const NOTHING_UNDER = -2147483648

/** Half a shoe's width (cells). */
const HALF_SHOE = 0.6
/** A body nearer than this to a top stands on it, and is not springing up or down (cells). */
const BOBS = 0.05
/** How far over or under the body a shoe's ground is looked for (cells). A landing springs the body up to four cells down. */
const REACH = 4

/**
 * Feet height (world cells) at a column for a body standing at `refY`: the map's height where it is within four cells
 * of the body (a camber, kerb or terrace step), never an awning overhead or the ground under a bridge. The map knows
 * nothing of edits, so where its height is not the body's the world as it stands is asked: a block laid there holds the
 * shoe, and a hole dug there is not filled back in. Where the map is further off, on a roof or a platform, the world is
 * asked for the top near the body (#3138), and only where it has none is the body's own height given back.
 */
export function footGroundAt(core: FootGroundCore, x: number, z: number, refY?: number): number {
  const top = support(core, x, z, refY)
  return Number.isInteger(top) ? core.world_road_top?.(x, z, top) ?? top : top
}

function support(core: FootGroundCore, x: number, z: number, refY?: number): number {
  const ix = Math.floor(x), iz = Math.floor(z)
  const g = core.ground_at(ix, iz)
  const f = core.feet_at(ix, iz)
  if (g <= -25) return refY ?? f
  if (refY === undefined) return (f - g > 25 || f < g - 4) ? g + 1 : f
  const map = Math.abs(f - refY) <= REACH ? f : Math.abs(g + 1 - refY) <= REACH ? g + 1 : NaN
  if (Number.isNaN(map)) {
    const near = topUnderShoe(core, x, z, refY)
    return near === NOTHING_UNDER ? refY : near
  }
  if (map < refY) {
    // (Within half a cell of the map the body is on it, and only bobs: a low wall beside it must not come and go.)
    const top = Math.ceil(refY)
    const laid = refY - map > 0.5 ? topNear(core, ix, iz, refY, map) : core.world_under?.(ix, top - 1, iz, top - map) ?? NOTHING_UNDER
    return laid === NOTHING_UNDER ? map : laid
  }
  if (map > refY) {
    const under = core.world_under?.(ix, map - 1, iz, map - Math.floor(refY) + 4) ?? map
    return under === NOTHING_UNDER ? refY : under
  }
  return map
}

/**
 * The top of the solid cells by a body at `refY`, no lower than `lowest`. A shoe takes up the cell at the body's height
 * and the one over it, so an awning any higher is not its ground. Where that is solid the body has sprung down into what
 * it stands on, and the top is looked for upwards: what goes on past the reach is a wall.
 */
function topNear(core: FootGroundCore, ix: number, iz: number, refY: number, lowest: number): number {
  const at = Math.floor(refY)
  let top = core.world_under?.(ix, at + 1, iz, at + 2 - lowest) ?? NOTHING_UNDER
  if (top < at + 2) return top
  while (core.world_under!(ix, top, iz, 1) !== NOTHING_UNDER) if (++top > at + REACH) return NOTHING_UNDER
  return top
}

/** A shoe half over an edge stays up on it: where the spot itself is lower or has nothing, the highest top the shoe reaches. */
function topUnderShoe(core: FootGroundCore, x: number, z: number, refY: number): number {
  const ix = Math.floor(x), iz = Math.floor(z), lowest = Math.ceil(refY) - REACH
  let top = topNear(core, ix, iz, refY, lowest)
  if (Math.abs(top - refY) < BOBS) return top
  const west = Math.floor(x - HALF_SHOE), east = Math.floor(x + HALF_SHOE), north = Math.floor(z - HALF_SHOE), south = Math.floor(z + HALF_SHOE)
  if (west !== ix) top = Math.max(top, topNear(core, west, iz, refY, lowest))
  if (east !== ix) top = Math.max(top, topNear(core, east, iz, refY, lowest))
  if (north !== iz) top = Math.max(top, topNear(core, ix, north, refY, lowest))
  if (south !== iz) top = Math.max(top, topNear(core, ix, south, refY, lowest))
  return top
}

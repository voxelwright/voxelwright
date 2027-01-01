// The ground under a skinned character's shoe (#1078), for `folk.footGround`. Apart from the page, so
// `engine/test/character-motion.mjs` can run it.

import type { CoreFullExports } from './core-abi.d.ts'

export type FootGroundCore =
  Pick<CoreFullExports, 'ground_at' | 'feet_at'> &
  Partial<Pick<CoreFullExports, 'world_road_top' | 'world_under'>>

const NOTHING_UNDER = -2147483648

/** Half a shoe's width, and how far from it the floor beside a low wall is looked for (cells). */
const HALF_SHOE = 0.6, ROUND = 3
/** A body nearer than this to a top stands on it, and is not springing up or down (cells). */
const BOBS = 0.25
/** How far over the body a shoe's ground is looked for (cells): a landing springs the body up to four down. */
const REACH = 4
/** How far under it. (Not a whole number: a body at rest has a whole height, give or take a bob.) */
const BELOW = 3.1
/** The most that a shoe steps up (cells): a stair. */
const STEP = 2
/** The top of cells that go on past the reach. */
const WALL = Infinity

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
  if (refY !== undefined && !Number.isFinite(refY)) return refY
  if (refY === undefined) return (f - g > 25 || f < g - 4) ? g + 1 : f
  const map = Math.abs(f - refY) <= REACH ? f : Math.abs(g + 1 - refY) <= REACH ? g + 1 : NaN
  if (Number.isNaN(map)) {
    const near = topUnderShoe(core, x, z, refY)
    return near === NOTHING_UNDER ? refY : near
  }
  if (map < refY) {
    // (Within half a cell of the map the body is on it, and only bobs: a low wall beside it must not come and go.)
    const top = Math.ceil(refY)
    if (refY - map > 0.5) {
      const near = topNear(core, ix, iz, refY, map)
      return near === NOTHING_UNDER || near === WALL ? map : near
    }
    const laid = core.world_under?.(ix, top - 1, iz, top - map) ?? NOTHING_UNDER
    return laid === NOTHING_UNDER ? map : laid > refY ? platform(core, ix, iz, refY, map) ?? laid : laid
  }
  if (map > refY) {
    // (From the cell over the map's ground: where something is built on it, the body may have sprung down into that.)
    const under = core.world_under?.(ix, map, iz, map - Math.floor(refY) + 5) ?? map
    return under === NOTHING_UNDER ? refY : under > map ? platform(core, ix, iz, refY, map) ?? map : under
  }
  return map
}

/**
 * The top of the solid cells by a body at `refY`, no lower than `lowest`. A shoe takes up the cell at the body's height
 * and the one over it, so an awning any higher is not its ground. Where that is solid, or there is nothing at all, the
 * body has sprung down into what it stands on or through it, and the top is looked for upwards.
 */
function topNear(core: FootGroundCore, ix: number, iz: number, refY: number, lowest: number): number {
  const at = Math.floor(refY)
  let top = core.world_under?.(ix, at + 1, iz, at + 3 - lowest) ?? NOTHING_UNDER
  if (top === NOTHING_UNDER) top = core.world_under?.(ix, at + REACH - 1, iz, REACH - 2) ?? NOTHING_UNDER
  if (top < at + 2) return top
  for (; top <= at + REACH; top++) if (core.world_under!(ix, top, iz, 1) === NOTHING_UNDER) return top
  return WALL
}

/** `topNear` at one of four spots round a column. */
function topRound(core: FootGroundCore, ix: number, iz: number, k: number, refY: number, lowest: number): number {
  const far = k < 2 ? ROUND : -ROUND
  return topNear(core, k % 2 ? ix : ix + far, k % 2 ? iz + far : iz, refY, lowest)
}

/** The top of what is built on the map's ground, where that is no lower all round: a low platform, not a low wall beside the body. */
function platform(core: FootGroundCore, ix: number, iz: number, refY: number, map: number): number | undefined {
  const top = topNear(core, ix, iz, refY, map)
  if (top === NOTHING_UNDER || top === WALL) return undefined
  for (let k = 0; k < 4; k++) if (topRound(core, ix, iz, k, refY, map) < top) return undefined
  return top
}

/** `topNear` far from the map's ground. In a wall, or a parapet too high to step on, it is the floor beside that. */
function floorNear(core: FootGroundCore, ix: number, iz: number, refY: number): number {
  const lowest = Math.ceil(refY - BELOW), top = topNear(core, ix, iz, refY, lowest)
  if (top - refY <= BOBS) return top
  let floor = NOTHING_UNDER
  for (let k = 0; k < 4; k++) {
    const beside = topRound(core, ix, iz, k, refY, lowest)
    if (beside !== NOTHING_UNDER && beside < top - STEP && !(Math.abs(beside - refY) >= Math.abs(floor - refY))) floor = beside
  }
  return floor !== NOTHING_UNDER || top === WALL ? floor : top
}

/** A shoe half over an edge, or half on a step, is on the highest top it reaches. */
function topUnderShoe(core: FootGroundCore, x: number, z: number, refY: number): number {
  const ix = Math.floor(x), iz = Math.floor(z), lowest = Math.ceil(refY - BELOW)
  const own = floorNear(core, ix, iz, refY)
  if (Math.abs(own - refY) <= BOBS) return own
  const most = own === NOTHING_UNDER ? refY + REACH : Math.max(own + STEP, refY + BOBS)
  let top = own
  for (let k = 0; k < 4; k++) {
    const d = k < 2 ? HALF_SHOE : -HALF_SHOE, jx = k % 2 ? ix : Math.floor(x + d), jz = k % 2 ? Math.floor(z + d) : iz
    if (jx === ix && jz === iz) continue
    const beside = topNear(core, jx, jz, refY, lowest)
    if (beside > top && beside <= most) top = beside
  }
  return top
}

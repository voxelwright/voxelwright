// The ground under a skinned character's shoe (#1078), for `folk.footGround`. Apart from the page, so
// `engine/test/character-motion.mjs` can run it.

export interface FootGroundCore {
  world_road_top?(x: number, z: number, top: number): number
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  /** Top solid cell + 1 at or below `y` within `depth` cells, edits and all, or `i32::MIN` if none. */
  world_under?(x: number, y: number, z: number, depth: number): number
}

const NOTHING_UNDER = -2147483648

/**
 * Feet height (world cells) at a column for a body standing at `refY`: the map's height where it is within four cells
 * of the body (a camber, kerb or terrace step), never an awning overhead or the ground under a bridge. The map knows
 * nothing of edits, so where its height is not the body's the world as it stands is asked: a block laid there holds the
 * shoe, and a hole dug there is not filled back in.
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
  const map = Math.abs(f - refY) <= 4 ? f : Math.abs(g + 1 - refY) <= 4 ? g + 1 : refY
  if (map < refY) {
    const top = Math.ceil(refY)
    const laid = core.world_under?.(ix, top - 1, iz, top - map) ?? NOTHING_UNDER
    return laid === NOTHING_UNDER ? map : laid
  }
  if (map > refY) {
    const under = core.world_under?.(ix, map - 1, iz, map - Math.floor(refY) + 4) ?? map
    return under === NOTHING_UNDER ? refY : under
  }
  return map
}

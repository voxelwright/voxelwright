// The walkers' nav upkeep each frame (#974): one dirty tile rebaked nearest the eye, else one cold tile baked round it
// so a crash's panic flow field and the walkers' wall avoidance find tiles ready. A tile bake is about 1 ms on the ROG
// Ally, and with a radius of 4 tiles (256 cells) round a car at speed it baked one in about a quarter of all frames of
// a chase: nine new tiles for every tile the car crossed, most of them behind it a second later. While the eye moves
// faster than a person runs it warms only the tiles next to it.

/** The core calls this uses (`engine/core` `nav_*`). */
export interface NavWarmLand {
  nav_rebake_budget?(fx: number, fz: number, maxTiles: number): number
  nav_dirty_count?(): number
  nav_bake_area?(fx: number, fz: number, radiusTiles: number, maxTiles: number): number
}

/** Tiles warmed round a slow eye, and round a fast one. */
export const WARM_TILES = 4
export const WARM_TILES_FAST = 1
/** Cells a second (10 cm cells: 15 m/s) above which the eye is fast. */
export const FAST_EYE = 150
/** Frames longer than this (s) are a hitch or a pause, not play: nothing is baked in them. */
const LONG_FRAME = 0.075

/** Where the eye was at the last frame, for its speed. */
export interface NavWarm { x: number; z: number; seen: boolean }
export const createNavWarm = (): NavWarm => ({ x: 0, z: 0, seen: false })

/** One frame's upkeep at the eye `(x, z)` after `dt` seconds of play. */
export function warmNav(land: NavWarmLand, at: NavWarm, x: number, z: number, dt: number): void {
  const speed = at.seen && dt > 0 ? Math.hypot(x - at.x, z - at.z) / dt : 0
  at.x = x; at.z = z; at.seen = true
  if (dt > LONG_FRAME) return
  if (land.nav_rebake_budget && (!land.nav_dirty_count || land.nav_dirty_count() > 0)) {
    land.nav_rebake_budget(x, z, 1)
  } else if (land.nav_bake_area) {
    land.nav_bake_area(x, z, speed > FAST_EYE ? WARM_TILES_FAST : WARM_TILES, 1)
  }
}

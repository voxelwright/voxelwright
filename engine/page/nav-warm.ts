// The walkers' nav upkeep each frame (#974): the dirty tile nearest the eye, else a cold tile round it, baked so a
// crash's panic flow field and the walkers' wall avoidance find tiles ready. With a radius of 4 tiles (256 cells)
// round a car at speed it baked one in about a quarter of all frames of a chase: nine new tiles for every tile the car
// crossed, most of them behind it a second later. While the eye moves faster than a person runs it warms only the
// tiles next to it.
//
// A tile is baked a slice at a time (`nav_upkeep`, about `UPKEEP_CELLS` cells a frame) and seen only when whole. A
// whole bake in one call took 7 ms at the 90th percentile and 17 ms at worst on the ROG Ally for a tile a crash had
// changed (its cells are made a sector at a time, where an untouched tile reads the Bay's columns directly), and the
// page's thread already spends about 12 of its 16.7 ms there.

/** The core call this uses (`engine/core` `nav_upkeep`); a land without it is left alone. */
export interface NavWarmLand {
  nav_upkeep?(fx: number, fz: number, radiusTiles: number, budgetCells: number): number
}

/** Tiles warmed round a slow eye, on phone, and round a fast one. */
export const WARM_TILES = 4
export const WARM_TILES_PHONE = 2
export const WARM_TILES_FAST = 1
/** Cells a second (10 cm cells: 15 m/s) above which the eye is fast. */
export const FAST_EYE = 150
/** Cells the nav upkeep examines in a frame (`nav_upkeep`, plus one sector-making unit at most): 0.28 ms at the
 * median and 1.9 ms at worst a frame on an M1 Pro while warming untouched San Francisco tiles. */
export const UPKEEP_CELLS = 16_000
/** Frames longer than this (s) are a hitch or a pause, not play: nothing is baked in them. */
const LONG_FRAME = 0.075

/** Where the eye was at the last frame, for its speed. */
export interface NavWarm { x: number; z: number; seen: boolean }
export const createNavWarm = (): NavWarm => ({ x: 0, z: 0, seen: false })

/** One frame's upkeep at the eye `(x, z)` after `dt` seconds of play. */
export function warmNav(land: object, at: NavWarm, x: number, z: number, dt: number, slowRadius = WARM_TILES): void {
  const speed = at.seen && dt > 0 ? Math.hypot(x - at.x, z - at.z) / dt : 0
  at.x = x; at.z = z; at.seen = true
  if (dt > LONG_FRAME) return
  ;(land as NavWarmLand).nav_upkeep?.(x, z, speed > FAST_EYE ? WARM_TILES_FAST : slowRadius, UPKEEP_CELLS)
}

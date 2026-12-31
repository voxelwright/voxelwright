// What a meeting was to one vehicle in it (#2017). The core tells what each side lost of its speed, which way it was
// pushed, and whether it still feels a harder blow. Rumble, camera, cabin, sparks and sound all ask here, so that one
// crash is one answer, as strong as what the car really took.
import { STRUCK_AGAIN, STRUCK_FIGURE_MASK, STRUCK_ROAD_LOAD, type Struck } from '../told.ts'

type V3 = readonly [number, number, number]

/** The least a blow takes of a car's speed to be answered (cells a second): catches light rounded-corner car clips (#2510) while keeping sub-threshold rubs quiet. */
export const BLOW_FROM = 4
/** The loudest a thing too light to slow a car is heard against it (cells a second): a sign knocks, it does not crash. */
const KNOCKS = 40

/** What a meeting took of vehicle `id`'s speed, or 0 where that is no blow of its own: the road under it, a person, or the aftermath of a harder one. */
export function blowTo(s: Struck, id: number): number {
  if (s.a !== id && s.b !== id) return 0
  const side = s.a === id ? 0 : 1
  return s.flags & (STRUCK_ROAD_LOAD | STRUCK_FIGURE_MASK | STRUCK_AGAIN[side]) ? 0 : s.took[side]
}

/** How strong a blow that took `took` is answered, 0 to 1. A wall at 86 km/h is all of it, a parked car clipped at that speed about half, a wall at walking pace a nudge. */
export const blowForce = (took: number): number => Math.min(1, (took / 240) ** 0.7)

/** How hard a meeting was on vehicle `id`, for what it costs its driver: what it took, or with the tuner's `crashFeel` at 0 how fast the two closed. */
export const crashOn = (s: Struck, id: number, tune: { readonly crashFeel: number }): number => (tune.crashFeel >= 0.5 ? blowTo(s, id) : s.speed)

/** The way vehicle `id` was pushed in a meeting, in its own frame: ahead and to its right, of a push one long. `front` and `up` are the ways its nose and its roof point, so on its roof its right is still its driver's. Nothing where the way was not told. */
export function pushOn(s: Struck, id: number, front: V3, up: V3): [number, number] | undefined {
  const by = changeOf(s, id, 1)
  return by && inFrame(by, front, up)
}

/** How far a way in the world points ahead and to the right of something whose nose and roof point `front` and `up`. */
export function inFrame([x, y, z]: V3, front: V3, up: V3): [number, number] {
  const right = [front[1] * up[2] - front[2] * up[1], front[2] * up[0] - front[0] * up[2], front[0] * up[1] - front[1] * up[0]]
  return [x * front[0] + y * front[1] + z * front[2], x * right[0] + y * right[1] + z * right[2]]
}

/** What a meeting did to vehicle `id`'s speed (world axes, cells a second), of the `took` it lost. Nothing where the way was not told. */
export function changeOf(s: Struck, id: number, took: number): [number, number, number] | undefined {
  const by = s.b === id ? -took : took
  return s.way.some((v) => v !== 0) ? [s.way[0] * by, s.way[1] * by, s.way[2] * by] : undefined
}

/** A crash loads up over so many frames at the most: a harder blow in them from the same thing is more of it. */
export const ONE_BLOW = 5

/** A blow the ridden vehicle was answered for: which way it changed its speed (one long), by what, where, how hard, and in which frame it began. */
export interface Answered { readonly id: number; readonly other: number; readonly way: V3; readonly at: V3; readonly frame: number; hit: number; took: number }

/** Two faces of the standing world that push the same way are one no further apart than this (cells), as in the core (`OTHER_FACE`). */
const OTHER_FACE = 10

/** Whether a blow to `id` from `other` is more of one it was answered for, and not another: from the same thing, the same way and off the same face, as the core tells them apart (living/mod.rs `feels`). */
export function moreOf(was: Answered, id: number, other: number, way: V3, at: V3): boolean {
  if (was.id !== id || was.other !== other) return false
  const told = (v: V3) => v[0] !== 0 || v[1] !== 0 || v[2] !== 0
  if (!told(way) || !told(was.way)) return true
  if (way[0] * was.way[0] + way[1] * was.way[1] + way[2] * was.way[2] <= 0.5) return false
  return other !== 0 || Math.abs((at[0] - was.at[0]) * way[0] + (at[1] - was.at[1]) * way[1] + (at[2] - was.at[2]) * way[2]) < OTHER_FACE
}

/** How hard a meeting with a vehicle in it is heard (cells a second), or 0 where it is no sound of its own. */
export function heardOf(s: Struck): number {
  if (s.flags & STRUCK_ROAD_LOAD) return 0
  let took = -1
  for (const side of [0, 1] as const) if (s.flags & (side ? 2 : 1) && !(s.flags & STRUCK_AGAIN[side])) took = Math.max(took, s.took[side])
  return took < 0 ? 0 : Math.max(took, Math.min(s.speed, KNOCKS))
}

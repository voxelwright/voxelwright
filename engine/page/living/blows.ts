// What a meeting was to one vehicle in it (#2017). The core tells what each side lost of its speed, which way it was
// pushed, and whether it still feels a harder blow. Rumble, camera, cabin, sparks and sound all ask here, so that one
// crash is one answer, as strong as what the car really took.
import { STRUCK_AGAIN, STRUCK_FIGURE_MASK, STRUCK_ROAD_LOAD, type Struck } from '../told.ts'

/** The least a blow takes of a car's speed to be answered (cells a second): less is a rub. */
export const BLOW_FROM = 8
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

/** The way vehicle `id` was pushed in a meeting, as told in its own frame: ahead and to its right, of a push one long. `front` is the way its nose points, level. */
export function pushOn(s: Struck, id: number, front: readonly [number, number]): [number, number] {
  const sign = s.b === id ? -1 : 1, long = Math.hypot(front[0], front[1]) || 1
  return [sign * (s.way[0] * front[0] + s.way[2] * front[1]) / long, sign * (s.way[2] * front[0] - s.way[0] * front[1]) / long]
}

/** How hard a meeting with a vehicle in it is heard (cells a second), or 0 where it is no sound of its own. */
export function heardOf(s: Struck): number {
  if (s.flags & STRUCK_ROAD_LOAD) return 0
  let took = -1
  for (const side of [0, 1] as const) if (s.flags & (side ? 2 : 1) && !(s.flags & STRUCK_AGAIN[side])) took = Math.max(took, s.took[side])
  return took < 0 ? 0 : Math.max(took, Math.min(s.speed, KNOCKS))
}

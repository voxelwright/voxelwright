// Round something small in the way of somebody at a run (#2590): a post, a hydrant, a planter, a crate of a shop's goods. They
// ran straight at it and stood against it for as long as the key was held, since nothing of the way they asked for was left
// along its side. A little before it they now bear off to the nearer side that is open, and straight on once they are clear.
// What is too wide for that, a wall or the flank of a car, still stops them. A car's end they meet as one who means to climb
// or slide over it; stopped there for a moment, they go round it too (in two of three runs down Clay St they had stood at the
// bonnet of a car that waited for them, for 4 to 13 seconds).

/** As fast as this (cells a second) is a run: at a walk somebody may well mean to stand against it. */
export const ROUND_FROM = 30
/** How far ahead it is looked for: so many seconds of the run, between so few and so many cells. */
const SECONDS_AHEAD = 0.35, NEAREST = 7, FURTHEST = 24
/** How far to the side (cells) they go for it at the most, how much further than just clear, and how much of the way past it has to be open. */
const ASIDE_MOST = 10, SPARE = 1, PAST = 8
/** For so long (seconds) they keep to the side they took. */
const KEEPS = 0.5
/** Slower than this (cells a second) for so long (seconds) they are held, and for so long after that a car is gone round, by
 *  one who has to go no further aside for it than so many cells. */
const HELD_UNDER = 8, HELD_FOR = 0.2, ROUND_CARS = 0.8, ASIDE_CAR = 17

/** How high the ground stands at `(x, z)` over where they are, for a body going along `(dx, dz)` whose ground stood `up` just
 *  before it: a kerb, a stair and a hill are followed. Infinity where it would be in something, NaN where that is a car,
 *  -Infinity over a drop. */
export type Ground = (x: number, z: number, dx: number, dz: number, up: number) => number

/** The way to go, for one who wants to go along `dir` (a unit way over the ground) from `at` at `speed` cells a second, and gets
 *  on by `gets` that way. */
export function createStepRound(ground: Ground): (at: readonly number[], dir: [number, number], speed: number, dt: number, gets: number) => [number, number] {
  let side = 0, kept = 0, held = 0, cars = 0
  /** How far on somebody is met with (cells): Infinity where nothing is. A drop ends the way too, where it is not to be gone `over`. */
  const open = (x: number, z: number, dx: number, dz: number, to: number, up: number, over: boolean): number => {
    for (let d = 1; d <= to; d++) {
      up = ground(x + dx * d, z + dz * d, dx, dz, up)
      if (up === -Infinity) return over ? Infinity : d
      if (!Number.isFinite(up)) return over && Number.isNaN(up) && cars <= 0 ? Infinity : d
    }
    return Infinity
  }
  return (at, dir, speed, dt, gets) => {
    kept -= dt; cars -= dt
    if (kept <= 0) side = 0
    if (!(speed >= ROUND_FROM)) { held = cars = 0; return dir }
    held = gets < HELD_UNDER ? held + dt : 0
    if (held >= HELD_FOR) cars = ROUND_CARS
    const [dx, dz] = dir, x = at[0], z = at[2]
    const met = open(x, z, dx, dz, Math.max(NEAREST, Math.min(FURTHEST, speed * SECONDS_AHEAD)), 0, true)
    if (met === Infinity) return dir
    if (cars > 0) cars = ROUND_CARS
    let best = Infinity, to = 0
    const most = cars > 0 ? ASIDE_CAR : ASIDE_MOST
    for (const s of side < 0 ? [-1, 1] : [1, -1]) {
      const ax = -dz * s, az = dx * s
      let up = 0
      for (let off = 1; off <= most && off < best; off++) {
        // (What is beside them already they are let out of, not kept from going by.)
        up = ground(x + ax * off, z + az * off, ax, az, up)
        if (!Number.isFinite(up)) break
        if (open(x + ax * off, z + az * off, dx, dz, met + PAST, up, false) < Infinity) continue
        best = off; to = s
        break
      }
      if (to && side) break
    }
    if (!to) return dir
    side = to; kept = KEEPS
    const by = best + SPARE, on = Math.max(0, met - 1), long = Math.hypot(by, on)
    return [(dx * on - dz * to * by) / long, (dz * on + dx * to * by) / long]
  }
}

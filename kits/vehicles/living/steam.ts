// How long a cracked radiator blows (#2504). It lets off hard after the hit and then settles to a wisp, so a struck car
// still shows it is hurt and its driver can see the road again.

/** From this much of an engine's damage it smokes and no longer steams: `puffs.ts` `engine`, stage 2. */
const SMOKES = 0.52
/** Seconds of full steam after a hit, when it has settled, and the share left from then on. */
const FULL = 2.5, SETTLED = 7, WISP = 0.18
/** A rise in damage this large is a new hit. An engine not asked about for this long was mended in between. */
const HIT = 0.03, FORGOTTEN = 1

interface Steaming { level: number; since: number; heard: number }

/** The share of full steam left `seconds` after the hit that let it out. */
export function steamAfter(seconds: number): number {
  const t = Math.min(1, Math.max(0, (seconds - FULL) / (SETTLED - FULL)))
  return 1 - (1 - WISP) * t * t * (3 - 2 * t)
}

/** Remembers when each car was last hit. Ask it every frame for a car whose engine is hurt, seen or not, on the world's clock. */
export function createSteam(): (car: object, level: number, clock: number) => number {
  const cars = new WeakMap<object, Steaming>()
  return (car, level, clock) => {
    const known = cars.get(car)
    if (!known || level > known.level + HIT || clock - known.heard > FORGOTTEN || clock < known.since) {
      cars.set(car, { level, since: clock, heard: clock })
      return 1
    }
    known.level = Math.max(known.level, level)
    known.heard = clock
    return level < SMOKES ? steamAfter(clock - known.since) : 1
  }
}

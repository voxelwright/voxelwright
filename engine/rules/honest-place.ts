// @ts-nocheck
// How far a stranger's word of where they are is taken (#2460). A page says ten times a second where its person is, and
// what may be built, boarded or hit goes by how near they are: a page changed by its player could be anywhere at once.
// So each person has a bucket of cells for the way they go. It fills as fast as anybody can really go here, holds what a
// line that stood still for two seconds delivers all at once, and a telling further off than what is in it is not taken.
//
// Too strict would throw honest people back on a bad line, which is worse than too loose: the numbers have room, and
// nobody is held for longer than it would have taken to go there. Pure: no clock of its own, no page and no world.
//
// The fastest there is of each (cells a second), and where it is said:
//   on foot            45, sprinting; a jump leaves the ground at 38 (page/person.ts `AS_IT_IS`, `jumpSpeedOf`)
//   parachute          75 along, 40 down (page/person.ts `CANOPY`)
//   free eye           600 with Shift held, as it starts (places/sf/main/camera.ts); its wheel makes it faster than anybody may go
//   jetpack            780 boosting whichever way it looks, 140 more straight up; its ceiling is 12,000 up (#2451, page/jetpack.ts `JET`)
//   out of a car       837: the fastest car's 675 (page/living/motor.ts) with its boost's 1.24 (core vehicle/drivetrain.rs); slower at once
//   thrown             by a car, no faster than the car
//   falling            nothing slows it: 800 from the tallest roof (326 m), 1534 from the jetpack's ceiling (98 cells a second, a second)
//   the grapple        joins two things by a cable and pulls nobody
// One who rides is where the world has their car, whatever their page says: not judged (`carried`).

/** Each way's own bucket: how fast it fills (cells a second), over the fastest above, and the most it holds: that for 2.3 seconds, and under 200 m along the ground. */
export const WAYS = { along: { fast: 900, holds: 1900 }, up: { fast: 950, holds: 2200 }, down: { fast: 1600, holds: 3700 } }
/** Going far at once is granted once in this long, and for this long after it nobody is taken for being near anything (ms). */
export const TRAVEL_EVERY = 10_000, SETTLES = 3_000
/** Where the world itself knows why they go far, that is not counted as theirs: the first place after they join, and the hospital after a fall it saw. How long after they join the first may be, how long the page has to say the other, before or after the world hears why, and how near before (ms). */
export const JOINS = 30_000, OWED = 10_000, JUST = 3_000
/** Further than this in one telling (cells) is going far at once, where it is said to be. */
export const AT_ONCE = 150

export type At = readonly number[]
/** What a step is of each way. @param {At} from @param {At} to */
const parts = (from: At, to: At) => ({ along: Math.hypot(to[0] - from[0], to[2] - from[2]), up: Math.max(0, to[1] - from[1]), down: Math.max(0, from[1] - to[1]) })
const NAMES = /** @type {const} */ (['along', 'up', 'down'])

/**
 * Whether going from one place to the other in so many seconds is no way anybody moves: a page asks it of its own two
 * last tellings, and says it as travel (page/link.ts). So whatever set its person down elsewhere is said.
 * @param {At} from @param {At} to @param {number} seconds
 */
export function leapt(from: At, to: At, seconds: number) {
  const d = parts(from, to), s = Math.max(0, seconds)
  return NAMES.some((k) => d[k] > AT_ONCE + WAYS[k].fast * s)
}

/**
 * Everyone's buckets. Times are ms of a clock that nobody sets.
 */
export function honestPlaces() {
  type Kept = { at: At; heard: number; along: number; up: number; down: number; travels: number | undefined; next: number; until: number; held: boolean; owed: number; excused: number} 
  /** @type {Map<string, Kept>} */
  const all: Map<string, Kept> = new Map()
  /** @param {Kept} s */
  const full = (s: Kept) => { for (const k of NAMES) s[k] = WAYS[k].holds }
  /** @param {string} by @param {At} at @param {number} now @param {number | undefined} travels */
  const arrive = (by: string, at: At, now: number, travels: number | undefined) => {
    // (One not heard of for as long as a travel takes to be granted is forgotten: they gain nothing by it.)
    for (const [k, s] of all) if (now - s.heard > TRAVEL_EVERY) all.delete(k)
    const s = { at, heard: now, along: 0, up: 0, down: 0, travels, next: -Infinity, until: now + SETTLES, held: false, owed: now + JOINS, excused: -Infinity }
    full(s)
    all.set(by, s)
    return s
  }
  return {
    /**
     * Where the world has someone once their page has said they are at `to`: there, or where they were.
     * @param {string} by
     * @param {{ from?: At, to: At, now: number, travel?: number, rate?: number }} told `from`: where the world has them, if it does.
     *   `travel`: how often their page says it has gone far at once, a number that changes when it does (so a telling lost on
     *   the way loses nothing); none from a page built before this, whose far jumps are taken for travel. `rate`: how fast the
     *   world's own clock goes.
     * @returns {At}
     */
    heard(by: string, { from, to, now, travel, rate = 1 }: { from?: At; to: At; now: number; travel?: number; rate?: number }): At {
      const s = all.get(by)
      if (!s || now - s.heard > TRAVEL_EVERY) { arrive(by, to, now, travel); return to }
      const was = from ?? s.at, d = parts(was, to), seconds = Math.max(0, now - s.heard) / 1000 * Math.max(1, rate)
      // Held, it fills past what it holds: nobody is kept back for longer than the way there takes.
      for (const k of NAMES) s[k] = Math.min(s.held ? Infinity : WAYS[k].holds, s[k] + WAYS[k].fast * seconds)
      s.heard = now
      const fits = NAMES.every((k) => d[k] <= s[k]), far = Math.hypot(d.along, d.up, d.down) > AT_ONCE
      const says = far && (travel === undefined ? !fits : travel !== s.travels)
      if (says && now < s.owed) { s.owed = -Infinity; full(s) }
      else if (says && now >= s.next) { s.next = now + TRAVEL_EVERY; full(s) }
      else if (fits) for (const k of NAMES) s[k] = Math.min(WAYS[k].holds, s[k] - d[k])
      else { s.held = true; s.at = was; return was }
      if (says || s.held) s.until = now + SETTLES
      s.held = false; s.travels = travel; s.at = to
      return to
    },
    /** Someone the world itself moves is where it has them: not judged, and they get off with a full bucket. @param {string} by @param {At} at @param {number} now @param {number} [travel] */
    carried(by: string, at: At, now: number, travel: number) {
      const s = all.get(by) ?? arrive(by, at, now, travel)
      s.at = at; s.heard = now; s.travels = travel; s.held = false
      full(s)
    },
    /**
     * The world knows why someone goes far just now: it is not counted, whether their page has said it a moment ago or
     * says it next. Once in TRAVEL_EVERY, for what the world knows of a fall may be a page's own word.
     * @param {string} by @param {number} now
     */
    excused(by: string, now: number) {
      const s = all.get(by)
      if (!s || now - s.excused < TRAVEL_EVERY) return
      s.excused = now
      if (s.next - TRAVEL_EVERY > now - JUST) s.next = -Infinity
      else s.owed = Math.max(s.owed, now + OWED)
    },
    /** Whether their page says they are somewhere the world does not have them. @param {string} by */
    held: (by: string) => all.get(by)?.held === true,
    /**
     * Whether where the world has someone may be gone by for what needs nearness: not while they are held, nor for
     * SETTLES after they went far at once. One who is not judged (an admin, a page at home) always is.
     * @param {string} by @param {number} now
     */
    honest: (by: string, now: number) => { const s = all.get(by); return !s || (!s.held && now >= s.until) },
  }
}

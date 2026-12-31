// When each person was where the world says they are (#2387). Everyone hears where people are about ten times a second,
// over lines that hold some tellings up and let the next ones catch them; a page can draw a steady walk out of that only
// if each place says when it was so (page/person-track.ts). So a place carries `t`, the server's clock in ms, and `n`, a
// number that only goes up. A telling of something else about a person (a blow, a move) says the same place again under
// the same number.
//
// A page's own clock is not gone by. But the time its telling ARRIVED has the unevenness of the line up in it: someone
// at a steady walk, stamped as they were heard, would be told as slowing and hurrying. Each telling is numbered by the
// page in ms (page/link.ts), so how far APART two were made is known, and how late each came against the quickest of the
// last few seconds. A telling is stamped that much before it was heard. The time is still the server's: never after it
// was heard, never more than HELD_UP before, and always after the last. That is all a page that lies can move it by.
import type { Person, Sampled } from './records.ts'

/** A telling may be stamped this long before it was heard, ms: about what one lost packet holds a line up for. */
export const HELD_UP = 500
/** The quickest telling is looked for over this long, twice, ms: long enough to have a quick one in it, short enough that a clock that was set is soon forgotten. */
const LATELY = 2000

/** A clock that is out by more than this against the last time was set, ms. */
const SET = 50

/** (Numbered from the clock, so that someone forgotten and back does not start under numbers already heard.) */
const fresh = (): Sampled => ({ t: -Infinity, n: Date.now(), riding: null, x: NaN, y: NaN, z: NaN, yaw: NaN, stepped: -Infinity, quick: Infinity, before: Infinity, since: 0, heard: NaN, mono: NaN })

function stamp(p: Person, s: Sampled, t: number, riding: string | null) {
  if (t <= s.t) {
    if (s.x === p.at[0] && s.y === p.at[1] && s.z === p.at[2] && s.yaw === p.yaw && s.riding === riding) return s
    t = s.t + 1
  }
  s.t = t; s.n++; s.riding = riding
  s.x = p.at[0]; s.y = p.at[1]; s.z = p.at[2]; s.yaw = p.yaw
  return s
}

/** The place `p` is in now was so at `t`. `riding`: the living thing that carries them there, by id, or null. */
export function mark(p: Person, t: number, riding: string | null = null) {
  const s = (p.sampled ??= fresh())
  // The server's clock was set back: gone on from there.
  if (s.stepped - t > SET) s.t = -Infinity
  s.stepped = t
  return stamp(p, s, t, riding)
}

/** The same for a place someone's page told, heard at `now` and numbered `seq` by the page's clock (ms), if it numbers them. `mono`: a clock here that nobody sets, ms. */
export function markHeard(p: Person, now: number, seq: number | undefined, mono: number = now) {
  const s = (p.sampled ??= fresh())
  // The server's clock was set, one way or the other: how late the tellings come is found out anew.
  if (now < s.heard - SET || Math.abs((now - s.heard) - (mono - s.mono)) > SET) { s.quick = s.before = Infinity; s.since = now; if (s.t > now) s.t = -Infinity }
  s.heard = now; s.mono = mono
  if (!Number.isFinite(seq)) return stamp(p, s, now, null)
  const took = now - seq!
  if (now - s.since > LATELY || now < s.since) { s.before = s.quick; s.quick = Infinity; s.since = now }
  s.quick = Math.min(s.quick, took)
  return stamp(p, s, now - Math.min(HELD_UP, took - Math.min(s.quick, s.before)), null)
}

/**
 * What is told of where `p` is: someone the world moves is there as of its last step (`stepped`), and so is one who has
 * just got out of what carried them, or they would be told as carried until their own page next says where they are.
 */
export const placed = (p: Person, stepped: number, now: number) => (!p.riding && (p.seat || p.sampled?.riding) ? mark(p, stepped) : p.sampled ?? mark(p, now))

/** The solver's own step, seconds (the core's `STEP`). */
export const SOLVED = 1 / 120
/**
 * What the solver was given and has not stepped yet, seconds: it had `owed`, was given `took` more and made `steps` whole
 * steps. The places it tells are that much older than now. Told as of now, a car at one speed was told as going by 8 ms
 * more in most tellings and by 8 less in one of twenty, and was seen to hitch there (#2387).
 */
export const leftOver = (owed: number, took: number, steps: number) => (took > 0 ? Math.min(SOLVED, Math.max(0, owed + took - steps * SOLVED)) : 0)

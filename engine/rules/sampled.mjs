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

/** A telling may be stamped this long before it was heard, ms: about what one lost packet holds a line up for. */
export const HELD_UP = 500
/** The quickest telling is looked for over this long, twice, ms: long enough to have a quick one in it, short enough that a clock that was set is soon forgotten. */
const LATELY = 2000

/** The place `p` is in now was so at `t`. `riding`: the living thing that carries them there, by id, or null. */
export function mark(p, t, riding = null) {
  const was = p.sampled
  // (Numbered from the clock, so that someone forgotten and back does not start under numbers already heard.)
  const s = was ?? { t: -Infinity, n: Date.now(), riding: null, x: NaN, y: NaN, z: NaN, yaw: NaN, quick: Infinity, before: Infinity, since: 0 }
  // The server's clock was set back: gone on from there.
  if (s.t - t > 1000) s.t = -Infinity
  if (t <= s.t) {
    if (s.x === p.at[0] && s.y === p.at[1] && s.z === p.at[2] && s.yaw === p.yaw && s.riding === riding) return s
    t = s.t + 1
  }
  s.t = t; s.n++; s.riding = riding
  s.x = p.at[0]; s.y = p.at[1]; s.z = p.at[2]; s.yaw = p.yaw
  return (p.sampled = s)
}

/** The same for a place someone's page told, heard at `now` and numbered `seq` by the page's clock (ms), if it numbers them. */
export function markHeard(p, now, seq) {
  if (!Number.isFinite(seq)) return mark(p, now)
  // (The first is as quick as any yet.)
  const s = p.sampled ?? mark(p, now), took = now - seq
  if (now - s.since > LATELY || now < s.since) { s.before = s.quick; s.quick = Infinity; s.since = now }
  s.quick = Math.min(s.quick, took)
  return mark(p, now - Math.min(HELD_UP, took - Math.min(s.quick, s.before)))
}

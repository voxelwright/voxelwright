// Where someone else in the world is drawn, from the places the world tells of them (#2387). About ten come a second,
// each with when it was so on the server's clock and a number (rules/sampled.mjs); on a real line some come late, and
// the ones held up behind them all at once. Going to each as it came, a person at a steady walk pulsed, stopped and ran.
// So the last few are kept and the person is drawn a little in the past, between two of them, by the clock everyone
// shares: how evenly the tellings came is then not seen, as long as the next one is here in time.
//
// How far in the past follows the line: enough that the next place has come when it is needed, by the latest any lately
// came, and never over MOST. It is changed a few parts in a hundred of the time that passes, so it is not seen as a
// change of pace. Past the newest place they go on as they were going for AHEAD, and then stand.
//
// Someone carried by a car or a board is the other way about: the thing is drawn where the last word of it put it, so
// they are drawn as of then too, on from their last place, and not a tenth of a second behind their own seat.
//
// Pure, so that a check runs it over any line: no page, no clock of its own. Nothing is made in `draw`.
import type { Someone } from './link.ts'

/** Between two places of someone who moves, ms (presence.ts, and the world's own steps, world.mjs). */
export const GAP = 100
/** Drawn at least this far in the past, a gap and a half, and at most this far, ms. */
export const LEAST = 1.5 * GAP, MOST = 300
/** Room over the latest that came lately, ms: a frame. */
const ROOM = 16
/** Gone on past the newest place for this long, ms, */
export const AHEAD = 150
/**
 * and, on foot, no further than this, cells, slowing towards it: nobody knows yet whether they stopped. (At a run 150 ms
 * is 70 cm, and someone who had stopped came back all that way.) Faster than ON_FOOT, cells a second, nobody stops at once.
 */
const REACH = 1.5, ON_FOOT = 60
/** How fast they fall further behind, and come closer again: parts of the time that passes. */
const BACK = 0.06, CLOSER = 0.02
/** How fast "the latest that came lately" is let go of, ms in each ms: a hold-up of 100 ms is forgotten in five seconds. */
const FORGET = 0.02
/** The quickest is looked for over this long, twice, ms. */
const LATELY = 2000
/** The way from where they were drawn to where a new place says they were then is made up at this rate, per second. */
const MEND = 9
/** Further than this in one gap from standing is no step but another place, cells; so is three times as far as they were going. */
const JUMP = 30
/** Nearer in time than this, two places are one, ms. */
const SAME = 20
/** Places kept of each. */
const KEPT = 16, T = 0, YAW = 4, WIDE = 5

export interface PersonTrack {
  /** Where they are drawn: the same three numbers, changed by `draw`. */
  readonly at: [number, number, number]
  readonly yaw: number
  /** How fast they were going along the ground there, by the places told, cells a second. */
  readonly speed: number
  readonly aloft: boolean
  readonly frame: Someone['frame']
  readonly riding: boolean
  /** How far in the past they are drawn, ms on the server's clock. */
  readonly behind: number
  /** A telling came: `clock` is the server's time now, ms. */
  hear(who: Someone, clock: number): void
  /** Puts them where they are at the server's time `clock`, ms; `dt` is the seconds since the last frame. */
  draw(clock: number, dt: number): void
}

const TURN = Math.PI * 2

export function personTrack(): PersonTrack {
  /** The places, oldest first: when, x, y, z, and the way they faced, unwound so that two are never most of a turn apart. */
  const rows = new Float64Array(KEPT * WIDE)
  const aloft: boolean[] = [], frames: Someone['frame'][] = []
  let count = 0, number = -Infinity, riding: string | undefined, heard = false
  /** How fast the last two places were apart, cells a second, jump or not. */
  let went = 0
  /** How late they come: the quickest of this while and of the one before, and the latest, sinking. */
  let quick = Infinity, before = Infinity, since = 0, late = 0, lateAt = 0
  /** The clock they are drawn by is this far behind the server's, and as of when. */
  let behind = LEAST, at = 0, drawnAt = 0
  /** Where they are by the places alone, and what is still to be made up to that: x, y, z, yaw. */
  const place = new Float64Array(4), owed = new Float64Array(4), was = new Float64Array(4)
  let speed = 0, near = 0

  /** Works out `place` at a time. */
  const find = (t: number) => {
    let i = count - 1
    while (i > 0 && rows[i * WIDE] > t) i--
    const a = i * WIDE, last = i === count - 1
    // Before the first place there is of them, they stand at it.
    let from = a, to = a, u = 0
    speed = 0; near = i
    if (t > rows[a] && !last) { to = a + WIDE; u = (t - rows[a]) / (rows[to] - rows[a]); if (u > 0.5) near = i + 1 }
    else if (last && i > 0) {
      from = a - WIDE; to = a
      const gap = rows[a] - rows[from], far = Math.hypot(rows[a + 1] - rows[from + 1], rows[a + 2] - rows[from + 2], rows[a + 3] - rows[from + 3])
      const on = Math.min(AHEAD, Math.max(0, t - rows[a])) / gap
      u = 1 + (riding === undefined && far > 0 && far / gap * 1000 < ON_FOOT ? REACH / far * (1 - Math.exp(-on * far / REACH)) : on)
    }
    for (let k = 0; k < 4; k++) {
      // (Someone on foot who has just turned does not turn on.)
      const way = k === 3 && u > 1 && riding === undefined ? 1 : u
      place[k] = rows[from + 1 + k] + (rows[to + 1 + k] - rows[from + 1 + k]) * way
    }
    if (to !== from && !(last && t - rows[a] >= AHEAD)) speed = Math.hypot(rows[to + 1] - rows[from + 1], rows[to + 3] - rows[from + 3]) / (rows[to] - rows[from]) * 1000
  }
  const push = (t: number, x: number, y: number, z: number, yaw: number, up: boolean, frame: Someone['frame']) => {
    if (count === KEPT) { rows.copyWithin(0, WIDE); aloft.shift(); frames.shift(); count-- }
    const r = count++ * WIDE
    rows[r + T] = t; rows[r + 1] = x; rows[r + 2] = y; rows[r + 3] = z; rows[r + YAW] = yaw
    aloft.push(up); frames.push(frame)
  }
  const pop = () => { count--; aloft.pop(); frames.pop() }
  /** How far behind the server's clock they should be drawn. */
  const wanted = () => {
    const least = Math.min(quick, before)
    // Nothing comes before it was sent, nor over a second late each time: then it is the clock that is out (a world
    // with no door has only the stamp on its history to go by, link.ts), and it is put right by as much.
    const out = least < 0 || least > 1000 ? least : 0
    return out + (riding !== undefined ? least - out : Math.max(LEAST, Math.min(MOST, late - out + GAP + ROOM)))
  }

  const self = {
    at: [0, 0, 0] as [number, number, number], yaw: 0, speed: 0, aloft: false, frame: undefined as Someone['frame'], riding: false,
    get behind() { return behind },
    hear(who: Someone, clock: number) {
      // A server from before this says neither when nor which: it is as of when it was heard.
      const told = Number.isFinite(who.t) && Number.isFinite(who.n), t = told ? who.t! : clock, n = told ? who.n! : Number.isFinite(number) ? number + 1 : 0
      const [x, y, z] = who.at
      if (n <= number || !Number.isFinite(x + y + z + who.yaw)) return
      const next = n === number + 1, on = who.riding !== riding
      number = n; riding = who.riding
      const took = clock - t
      if (clock - since > LATELY || clock < since) { before = quick; quick = Infinity; since = clock }
      quick = Math.min(quick, took)
      late = Math.max(took, late - Math.max(0, clock - lateAt) * FORGET); lateAt = clock
      if (!heard) late = took

      let r = (count - 1) * WIDE, yaw = who.yaw
      let fresh = !heard || on
      if (count) {
        yaw -= Math.round((yaw - rows[r + YAW]) / TURN) * TURN
        const gap = t - rows[r]
        if (gap <= 0) {
          // The server's clock was set back. What was before is of no use.
          while (count) pop()
        } else {
          const far = Math.hypot(x - rows[r + 1], y - rows[r + 2], z - rows[r + 3])
          if (far > JUMP * Math.max(1, gap / GAP) + 3 * went * gap / 1000) fresh = true
          went = far / Math.max(SAME, gap) * 1000
          // The world tells of someone it moves only as they move: until a gap ago they stood where they were.
          if (!fresh && next && who.seat && gap > 2.5 * GAP) { push(t - GAP, rows[r + 1], rows[r + 2], rows[r + 3], rows[r + YAW], aloft[count - 1], frames[count - 1]) }
          else if (gap < SAME && count > 1) pop()
        }
      }
      if (fresh) {
        while (count) pop()
        push(t, x, y, z, yaw, !!who.aloft, who.frame)
        owed.fill(0)
        if (!heard || on) behind = wanted()
        heard = true; at = drawnAt = clock
        self.riding = riding !== undefined
        self.draw(clock, 0)
        return
      }
      // What is now known of the moment they were last drawn at may not be where they were drawn: they go over to it, and do not jump.
      was.set(place)
      push(t, x, y, z, yaw, !!who.aloft, who.frame)
      find(drawnAt)
      for (let k = 0; k < 4; k++) owed[k] += was[k] - place[k]
      owed[3] -= Math.round(owed[3] / TURN) * TURN
    },
    draw(clock: number, dt: number) {
      if (!count) return
      const passed = Math.max(0, clock - at), want = wanted()
      at = clock
      if (Math.abs(want - behind) > 1000) behind = want
      else behind += Math.max(-passed * CLOSER, Math.min(passed * BACK, want - behind))
      drawnAt = clock - behind
      find(drawnAt)
      const left = Math.exp(-dt * MEND)
      for (let k = 0; k < 4; k++) owed[k] *= left
      // Too far to be made up on foot: they are there.
      if (Math.hypot(owed[0], owed[1], owed[2]) > 2 * JUMP) owed.fill(0)
      for (let k = 0; k < 3; k++) self.at[k] = place[k] + owed[k]
      self.yaw = place[3] + owed[3]
      self.speed = speed; self.aloft = aloft[near]; self.frame = frames[near]
    },
  }
  return self
}

// Where someone else in the world is drawn, from the places the world tells of them (#2387). About ten come a second,
// each with when it was so on the server's clock and a number (rules/sampled.mjs); on a real line some come late, and
// the ones held up behind them all at once. Going to each as it came, a person at a steady walk pulsed, stopped and ran.
// So the last few are kept and the person is drawn a little in the past, between two of them, by the clock everyone
// shares: how evenly the tellings came is then not seen, as long as the next one is here in time.
//
// How far in the past follows the line: enough that the next place has come when it is needed, by how late most of them
// have lately come. Hits are judged at the newest place the server has (rules/blows.mjs), so every ms of it is a longer
// lead for whoever aims: one held-up telling now and then is not waited for, only lateness that is frequent. Never over
// MOST, but where the line itself is slower than that. It is changed a few parts in a hundred of the time that passes,
// so it is not seen as a change of pace. Past the newest place they go on as they were going, a little way, and stand.
//
// Someone carried by a car or a board is drawn on their seat, wherever the thing itself is drawn (body-track.ts). Where
// the thing has no times it is drawn where the last word of it put it, so they are drawn as of then too, on from their
// last place, and not a tenth of a second behind their own seat.
//
// Pure, so that a check runs it over any line: no page, no clock of its own. Nothing is made in `draw`.
import type { BodyTrack } from './body-track.ts'
import type { Someone } from './link.ts'
import { eased, FAR_OUT, lateness } from './lateness.ts'

/** Between two places of someone who moves, ms (presence.ts, and the world's own steps, world.mjs). */
export const GAP = 100
/** Drawn at least this far in the past, a gap and a half, and at most this far, ms. */
export const LEAST = 1.5 * GAP, MOST = 300
/** Room over how late they come, ms: a frame. */
const ROOM = 16
/** Gone on past the newest place for this long, ms, */
export const AHEAD = 150
/**
 * and, unless carried, no further than about this, cells, slowing towards it: nobody knows yet whether they stopped. (At a
 * run 150 ms is 70 cm, and someone who had stopped came back all that way.) Faster than ON_FOOT, cells a second, it is as
 * much more, and never over FURTHEST. Up and down they do not go on at all: whoever falls is stopped by a floor.
 */
const REACH = 1.5, ON_FOOT = 60, FURTHEST = 10
/** Nobody is carried on faster than this, cells a second: 430 km/h. */
const TOP = 1200
/** With nothing newer they stand where they are after that, but as they were going, mid-step, for this long, ms: a hold-up is not a halt. */
const MID_STEP = 350
/** How late the last ones came is kept of this many, and one in this many may come later than the delay allows for. */
const HEARD = 40, SPARED = 8
/** The way from where they were drawn to where a new place says they were then is made up at this rate, per second. */
const MEND = 9
/** Further than this in one gap from standing is no step but another place, cells; so is three times as far as they were going. */
const JUMP = 30
/** Further than this from the seat they got out of, their feet are put on the ground beside it and do not slide there, cells. */
const BESIDE = 5
/** Nearer in time than this, two places are one, ms: how fast they went cannot be told from them. */
const SAME = 40
/** A time further from the clock than this is no time, ms, and a place further off than this is no place, cells. */
const NO_TIME = 86_400_000, NO_PLACE = 2 ** 31
/** Places kept of each. */
const KEPT = 16, T = 0, YAW = 4, WIDE = 5

export interface PersonTrack {
  /** Where they are drawn: the same three numbers, changed by `draw`. */
  readonly at: [number, number, number]
  readonly yaw: number
  /** How fast they were going along the ground there, by the places told, cells a second. */
  readonly speed: number
  /** How far along the ground the last `draw` moved them, cells: what their feet have to walk. Being put somewhere else is none. */
  readonly moved: number
  readonly aloft: boolean
  readonly frame: Someone['frame']
  readonly riding: boolean
  /** How far in the past they are drawn, ms on the server's clock. */
  readonly behind: number
  /** The server's time they were last drawn as of, ms. */
  readonly seen: number
  /** A telling came: `clock` is the server's time now, ms. */
  hear(who: Someone, clock: number): void
  /** Puts them where they are at the server's time `clock`, ms; `dt` is the seconds since the last frame. `thing`: what carries them, where it is drawn by the times told of it (body-track.ts), if it is: then they are on their seat in it. */
  draw(clock: number, dt: number, thing?: BodyTrack): void
}

const TURN = Math.PI * 2

export function personTrack(): PersonTrack {
  /** The places, oldest first: when, x, y, z, and the way they faced, unwound so that two are never most of a turn apart. */
  const rows = new Float64Array(KEPT * WIDE)
  const aloft: boolean[] = [], frames: Someone['frame'][] = []
  let count = 0, number = -Infinity, riding: string | undefined, heard = false
  /** How fast the last two places were apart, cells a second, jump or not. */
  let went = 0
  /** How late they come. */
  const line = lateness(HEARD, SPARED)
  /** The clock they are drawn by is this far behind the server's, and as of when. */
  let behind = LEAST, at = 0, drawnAt = 0
  /** Where they are by the places alone, and what is still to be made up to that: x, y, z, yaw. */
  const place = new Float64Array(4), owed = new Float64Array(4), was = new Float64Array(4)
  /** Where they sit in what carries them and which way they face there, in its own frame, and how well that is known (body-track.ts `seat`). */
  const seat = new Float64Array(6), other = new Float64Array(6)
  let sure = 0
  let speed = 0, near = 0, cut = true, gotOut = false

  /** Works out `place` at a time. */
  const find = (t: number) => {
    let i = count - 1
    while (i > 0 && rows[i * WIDE] > t) i--
    const a = i * WIDE, last = i === count - 1
    speed = 0; near = i
    // Before the first place there is of them, they stand at it.
    let from = a, to = a, u = 0
    if (!last && t >= rows[a]) { to = a + WIDE; u = (t - rows[a]) / (rows[to] - rows[a]); if (u > 0.5) near = i + 1 }
    for (let k = 1; k <= 4; k++) place[k - 1] = rows[from + k] + (rows[to + k] - rows[from + k]) * u
    if (last && i > 0) { from = a - WIDE; to = a }
    const gap = rows[to] - rows[from]
    if (gap < SAME) return
    const dx = rows[to + 1] - rows[from + 1], dy = rows[to + 2] - rows[from + 2], dz = rows[to + 3] - rows[from + 3], flat = Math.hypot(dx, dz)
    const over = t - rows[a]
    if (last && over >= MID_STEP) speed = 0
    else speed = Math.min(TOP, flat / gap * 1000)
    if (!last || over <= 0) return
    const on = Math.min(AHEAD, over)
    if (riding !== undefined) {
      const far = Math.hypot(flat, dy), pace = far / gap * 1000, w = on / gap * (pace > TOP ? TOP / pace : 1)
      place[0] += dx * w; place[1] += dy * w; place[2] += dz * w; place[3] += (rows[to + YAW] - rows[from + YAW]) * w
    } else if (flat > 1e-6) {
      // (Someone on foot who has just turned does not turn on.)
      const reach = Math.min(FURTHEST, REACH * Math.max(1, flat / gap * 1000 / ON_FOOT)), w = reach * (1 - Math.exp(-flat * on / gap / reach)) / flat
      place[0] += dx * w; place[2] += dz * w
    }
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
    const least = line.quick, late = line.late
    if (riding !== undefined) return least
    // Nothing comes before it was sent: then it is the clock that is slow (a world with no door has only the stamp on
    // its history to go by, link.ts), and it is put right by as much.
    const slow = Math.min(0, least), room = GAP + ROOM
    return slow + Math.max(LEAST, Math.min(late - slow + room, Math.max(MOST, least - slow + room)))
  }
  /** Draws them by another delay from now on, without their being seen to jump. */
  const put = (delay: number) => { was.set(place); behind = delay; drawnAt = at - behind; find(drawnAt); owe() }
  /** What was drawn is made up from where they are now known to be. */
  const owe = () => {
    for (let k = 0; k < 4; k++) owed[k] += was[k] - place[k]
    owed[3] -= Math.round(owed[3] / TURN) * TURN
  }

  const self = {
    at: [0, 0, 0] as [number, number, number], yaw: 0, speed: 0, moved: 0, aloft: false, frame: undefined as Someone['frame'], riding: false,
    get behind() { return behind },
    get seen() { return drawnAt },
    hear(who: Someone, clock: number) {
      const [x, y, z] = who.at
      if (!(Math.abs(x) < NO_PLACE && Math.abs(y) < NO_PLACE && Math.abs(z) < NO_PLACE && Number.isFinite(who.yaw))) return
      let yaw = who.yaw % TURN
      // A server from before this says neither when nor which: it is as of when it was heard. Nor does it say who rides
      // but by how they sit; and it says the same place again, as if new, with each telling of theirs between two steps.
      const told = Number.isFinite(who.n) && Math.abs(who.t! - clock) < NO_TIME, t = told ? who.t! : clock
      let r = (count - 1) * WIDE
      if (count) yaw -= Math.round((yaw - rows[r + YAW]) / TURN) * TURN
      const n = told ? who.n! : Number.isFinite(number) ? number + 1 : 0
      const on = told ? who.riding : who.move?.name === 'drive' || who.move?.name === 'sit' ? 'something' : undefined, changed = on !== riding
      if (n <= number) return
      if (!told && count && !changed && t - rows[r] < 1.5 * GAP && x === rows[r + 1] && y === rows[r + 2] && z === rows[r + 3] && Math.abs(yaw - rows[r + YAW]) < 1e-9) return
      const next = n === number + 1
      let fresh = !heard || changed, set = false
      number = n
      if (count) {
        const gap = t - rows[r]
        if (gap <= 0) {
          // The server's clock was set back. What was before is of no use.
          while (count) pop()
          line.forget(); went = 0; set = true
        } else {
          const far = Math.hypot(x - rows[r + 1], y - rows[r + 2], z - rows[r + 3])
          if (far > JUMP * Math.max(1, gap / GAP) + 3 * went * gap / 1000 || (gotOut && far > BESIDE)) fresh = true
          // The world tells of someone it moves only as they move: until a gap ago they stood where they were.
          if (!fresh && next && who.seat && gap > 2.5 * GAP) push(t - GAP, rows[r + 1], rows[r + 2], rows[r + 3], rows[r + YAW], aloft[count - 1], frames[count - 1])
          else if (gap < SAME && (count === 1 || t - rows[r - WIDE] < 2 * GAP)) pop()
          went = Math.min(TOP, far / Math.max(SAME, gap) * 1000)
        }
      }
      // (Where someone who got out was last carried may be said once more before their own feet are heard of.)
      gotOut = changed && heard && on === undefined
      riding = on
      line.note(clock - t, clock)
      if (fresh) {
        while (count) pop()
        push(t, x, y, z, yaw, !!who.aloft, who.frame)
        owed.fill(0)
        if (changed) sure = 0
        if (!heard || changed) behind = wanted()
        heard = cut = true; at = drawnAt = clock
        self.riding = riding !== undefined
        self.draw(clock, 0)
        return
      }
      // What is now known of the moment they were last drawn at may not be where they were drawn: they go over to it, and do not jump.
      was.set(place)
      push(t, x, y, z, yaw, !!who.aloft, who.frame)
      find(drawnAt); owe()
      if (set) put(wanted())
    },
    draw(clock: number, dt: number, thing?: BodyTrack) {
      if (!count) return
      const passed = Math.max(0, clock - at), out = wanted() - behind
      at = clock
      const aboard = riding !== undefined && thing !== undefined
      if (aboard) behind = clock - thing.at
      else if (Math.abs(out) > FAR_OUT) put(behind + out)
      else behind = eased(behind, behind + out, passed)
      drawnAt = clock - behind
      find(drawnAt)
      if (aboard) {
        // Told ten times a second, they would be thrown on where the car, told thirty times, has stopped: where in it they
        // sit is what is kept. It is looked at each time, for more may be known by now of where the car was then; what is
        // known is not given up for a guess.
        const r = (count - 1) * WIDE, known = thing.seat(rows[r], rows[r + 1], rows[r + 2], rows[r + 3], rows[r + YAW], other)
        if (known && known >= sure) { seat.set(other); sure = known }
        if (sure) { thing.seated(seat, place); owed.fill(0) }
      }
      const left = Math.exp(-dt * MEND)
      for (let k = 0; k < 4; k++) owed[k] *= left
      // Too far to be made up on foot: they are there.
      if (!(Math.hypot(owed[0], owed[1], owed[2]) <= 2 * JUMP && Number.isFinite(owed[3]))) { owed.fill(0); cut = true }
      const x = place[0] + owed[0], z = place[2] + owed[2]
      self.moved = cut ? 0 : Math.hypot(x - self.at[0], z - self.at[2])
      cut = false
      self.at[0] = x; self.at[1] = place[1] + owed[1]; self.at[2] = z
      self.yaw = place[3] + owed[3]
      self.speed = speed; self.aloft = aloft[near]; self.frame = frames[near]
    },
  }
  return self
}

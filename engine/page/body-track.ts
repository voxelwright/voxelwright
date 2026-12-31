// Where the cars and the other loose bodies of a shared world are drawn (#2387). The world steps by itself, and a page is
// told where each body is about thirty times a second, each time as of one step on the server's clock. Drawn as they
// came, a car moved in thirty uneven steps a second and stood for every late packet. So the last few places of each are
// kept, and it is drawn between two of them, by the clock everyone shares, as people are (person-track.ts).
//
// All bodies come in the same frames, so how late the line is, is found once for all of them. What nobody at this page
// drives is drawn a little in the past: by as long as the next place nearly always takes to come, and never more than
// MOST. The car driven here is drawn as if every place had come as quickly as the quickest do, on from its last two for
// the few ms between, and no further than a wall lets it. From one way to the other, and after a hold-up, a body's time
// goes slower or faster for a moment: it never leaves its path, and never jumps.
//
// A body that has stopped is told of once. A newer frame without it says it is still there.
//
// When a clock was set, the page's or the server's, nothing from before it can be put in one line with what comes after:
// the places kept are dropped and the delays found anew, all at once.
//
// Pure, so that a check runs it over any line: no page, no clock of its own. Nothing is made in `draw`.
import { eased, FAR_OUT, lateness } from './lateness.ts'

type V3 = [number, number, number]
type Q = [number, number, number, number]

/** Drawn at most this far in the past, ms, but where the line itself is slower than that. */
export const MOST = 300
/** Room over how late they come, ms. */
const ROOM = 4
/** How late the last ones came is kept of this many (four seconds), and one in this many may come later than is waited for. */
const HEARD = 120, SPARED = 30
/** The car driven here is drawn on past its last place for this long, ms; with nothing newer it stays there this long, and is then brought back to where it was last said to be, this fast. */
export const AHEAD = 80
const WAIT = 500, HOME = 200
/** A body's time goes this much slower or faster than the clock while it is brought to another delay, parts of it. */
const HURRY = 0.5
/** How fast the way from where the car driven here was drawn to where it turns out to be is made up, per second. */
const MEND = 12
/** Between two frames of places, about, ms; and a gap over this in which nothing was said of anything. */
const GAP = 33, SILENCE = 250
/** Nothing said of it for this long, it is at rest: no line is held up as long, ms. */
const QUIET = 1000
/** Further than this from standing is no movement but another place, cells; so is three times as far as it was going. The same for its turn, radians. */
const JUMP = 30, SPUN = 1.2
/** Slower than before by more than this from one gap to the next, a body has hit something or nearly stands. */
const HIT = 1.5
/** Moved less than this between two places it is at rest, cells. */
const STILL = 0.05
/** Nearer in time than this, how fast it went cannot be told from two places, ms. */
const SAME = 8
/** Places kept of each: when, x, y, z, and its turn (x, y, z, w). */
const KEPT = 24, WIDE = 8
/** A clock was set if a frame comes this much sooner than the quickest, ms, or if all of them have come over FAR_OUT later than it for this long. (One held up alone says nothing of any clock.) */
const SOONER = 100, FOR_LONG = 500

/** A body's size and its middle of mass from its low corner, in cells of the world (its `born`, told.ts). Not its `cell`, which is 0 where another mesh is drawn for it. */
export interface Shape { readonly size: Readonly<V3>; readonly com: Readonly<V3> }
type Solid = (x: number, y: number, z: number) => boolean

export interface BodyLine {
  /** How far in the past what is not driven here is drawn, and the car that is, ms on the server's clock. */
  readonly behind: number
  readonly own: number
  /** A frame of places came: `stamp` is the low 32 bits of the server's time of it, ms, and `clock` its time now. Before `hear` of what is in it. */
  told(stamp: number, clock: number): void
  /** The server's time now, ms: before `draw` of any of them, once a frame. */
  draw(clock: number): void
  /** One more body of this world. */
  track(): BodyTrack
}
export interface BodyTrack {
  /** Where it is drawn: the same numbers, changed by `draw`. */
  readonly pos: V3
  readonly rot: Q
  /** The server's time it is drawn at, ms. */
  readonly at: number
  /** Its place in the frame just told. */
  hear(pos: readonly number[], rot: readonly number[]): void
  /** Its middle is another now, this far off in its own frame, cells: it was cut, or weighed again. */
  shift(x: number, y: number, z: number): void
  /** Where someone is in it, and which way they face there, who was told at x, y, z facing `yaw` as of `t`, ms: into `out`. 2 if where it was then is known, 1 if that is a guess between two places, 0 if nothing is known and `out` is as it was. */
  seat(t: number, x: number, y: number, z: number, yaw: number, out: Float64Array): 0 | 1 | 2
  /** The other way about, as it is drawn now: x, y, z and yaw into `out`. */
  seated(seat: Float64Array, out: Float64Array): void
  /** Works out where it is. `own`: it is the car driven here. `shape`: what of it may not go into what is solid. False if it is where it was. */
  draw(own: boolean, shape?: Shape): boolean
}

/** Turns v by q, into `out`. */
const turned = (q: ArrayLike<number>, at: number, x: number, y: number, z: number, out: number[] | Float64Array) => {
  const a = q[at], b = q[at + 1], c = q[at + 2], w = q[at + 3]
  const tx = 2 * (b * z - c * y), ty = 2 * (c * x - a * z), tz = 2 * (a * y - b * x)
  out[0] = x + w * tx + b * tz - c * ty; out[1] = y + w * ty + c * tx - a * tz; out[2] = z + w * tz + a * ty - b * tx
}

/** `solid`: whether a cell of the world is. */
export function bodyLine(solid: Solid = () => false): BodyLine {
  const line = lateness(HEARD, SPARED), { ahead, under } = bumper(solid)
  /** The time of the newest frame of places, and of the one before it. When the server's clock was set back, all before is of another `age`. */
  let newest = NaN, before = NaN, age = 0
  let behind = NaN, own = NaN, at = NaN, passed = 0, started = false, late = NaN

  const wanted = () => {
    // (Nothing comes before it was sent: then it is the clock that is slow, and it is put right by as much.)
    const quick = line.quick, slow = Math.min(0, quick), room = GAP + ROOM
    return slow + Math.min(line.late - slow + ROOM, Math.max(MOST, quick - slow + room))
  }
  const near = (is: number, want: number) => (Math.abs(want - is) <= FAR_OUT ? eased(is, want, passed) : want)

  const track = (): BodyTrack => {
    const rows = new Float64Array(KEPT * WIDE), way: V3 = [0, 0, 0], owed = new Float64Array(7), was = new Float64Array(7), place = new Float64Array(7)
    const pos: V3 = [0, 0, 0], rot: Q = [0, 0, 0, 1], lastPos: V3 = [0, 0, 0], lastRot: Q = [0, 0, 0, 1]
    /** How far past its last place it may be drawn, along `way`. */
    let free = Infinity
    /** And how low, by the ground under it. */
    let low = -Infinity
    let count = 0, of = age, time = NaN, close = false, fresh = false, halted = false, shape: Shape | undefined

    const push = (t: number, p: ArrayLike<number>, i: number, q: ArrayLike<number>, j: number) => {
      if (count === KEPT) { rows.copyWithin(0, WIDE); count-- }
      const r = count * WIDE
      // The short way round: two turns next to each other are never on opposite sides.
      const s = count && rows[r - 4] * q[j] + rows[r - 3] * q[j + 1] + rows[r - 2] * q[j + 2] + rows[r - 1] * q[j + 3] < 0 ? -1 : 1
      rows[r] = t
      for (let k = 0; k < 3; k++) rows[r + 1 + k] = p[i + k]
      for (let k = 0; k < 4; k++) rows[r + 4 + k] = q[j + k] * s
      count++
    }
    const apart = (a: number, b: number) => Math.hypot(rows[a + 1] - rows[b + 1], rows[a + 2] - rows[b + 2], rows[a + 3] - rows[b + 3])
    /** Works out `place` at a time. */
    const find = (t: number) => {
      free = Infinity; low = -Infinity
      let i = count - 1
      while (i > 0 && rows[i * WIDE] > t) i--
      let a = i * WIDE, b = a, u = 0
      if (i < count - 1 && t > rows[a]) { b = a + WIDE; u = (t - rows[a]) / (rows[b] - rows[a]) }
      // Past its last place: only the car driven here goes on, and only while nothing newer says that it is still there.
      else if (i > 0 && t > rows[a] && close && newest === rows[a]) {
        const over = t - rows[a], gap = rows[a] - rows[a - WIDE]
        if (gap >= SAME) {
          let on = Math.min(over, AHEAD, Math.max(0, AHEAD * (1 - (over - AHEAD - WAIT) / HOME))) / gap
          // One that brakes goes on braking, and no further than to a stand. One that was stopped does not go on.
            // (Times are told in whole ms: what that alone can make look slower is not slower.)
          if (i > 1) {
            const was = rows[a - WIDE] - rows[a - 2 * WIDE], ratio = was >= SAME ? apart(a - WIDE, a - 2 * WIDE) / was / Math.max(1e-9, apart(a, a - WIDE) / gap) : 1
            // (In ways of this last gap a gap: how much slower it got, from the middle of one to the middle of the other, and how fast that leaves it.)
            if (ratio > HIT) on = 0
            else if (ratio > 1 + 1 / gap + 1 / was) { const less = (ratio - 1) * 2 * gap / (gap + was), left = Math.max(0, 1 - less / 2); on = Math.min(on, left / less); on = left * on - less / 2 * on * on }
          }
          if (shape) {
            for (let k = 0; k < 3; k++) lastPos[k] = rows[a + 1 + k]
            for (let k = 0; k < 4; k++) lastRot[k] = rows[a + 4 + k]
            const step = apart(a, a - WIDE)
            if (on > 0 && step > STILL) {
              // (As far as it is to be drawn: with what is still to be made up of where it was drawn before.)
              const far = on + Math.hypot(owed[0], owed[1], owed[2]) / step
              for (let k = 0; k < 3; k++) way[k] = (lastPos[k] - rows[a - WIDE + 1 + k]) / step
              free = far * step * ahead(shape, lastPos, lastRot, way[0] * step * far, way[1] * step * far, way[2] * step * far)
              on = Math.min(on, free / step)
            }
          }
          b = a; a -= WIDE; u = 1 + on
        }
      }
      // What it was drawn too far on is not made up beyond where it was stopped.
      if (halted && close && count > 1 && free === Infinity) {
        const l = (count - 1) * WIDE, step = apart(l, l - WIDE)
        if (step > 0) { free = 0; for (let k = 0; k < 3; k++) { lastPos[k] = rows[l + 1 + k]; way[k] = (lastPos[k] - rows[l - WIDE + 1 + k]) / step } }
      }
      for (let k = 0; k < 7; k++) place[k] = rows[a + 1 + k] + (rows[b + 1 + k] - rows[a + 1 + k]) * u
      // One that comes down lands: it goes on along the ground, and not into it.
      if (u > 1 && shape && place[1] < rows[b + 2]) { low = under(shape, place, lastRot, rows[b + 2]); place[1] = Math.max(place[1], low) }
    }

    const self = {
      pos, rot,
      get at() { return count && newest === rows[(count - 1) * WIDE] ? Math.min(time, newest + AHEAD) : time },
      hear(p: readonly number[], q: readonly number[]) {
        for (let k = 0; k < 3; k++) if (!Number.isFinite(p[k])) return
        for (let k = 0; k < 4; k++) if (!Number.isFinite(q[k])) return
        const t = newest
        if (of !== age) { count = 0; of = age }
        let jumped = !count
        if (count) {
          const r = (count - 1) * WIDE
          // How fast it was going, cells and radians a ms, and whether it was at rest.
          let went = 0, spun = 0, still = count === 1
          if (count > 1) {
            const gap = Math.max(SAME, rows[r] - rows[r - WIDE]), far = apart(r, r - WIDE)
            went = far / gap; spun = angle(rows, r + 4, rows, r - WIDE + 4) / gap; still = far < STILL
          }
          if (rows[r] < before) { push(before, rows, r + 1, rows, r + 4); went = spun = 0; still = true }
          // Nothing was said of anything for a while: it stood until just now.
          if (still && t - rows[(count - 1) * WIDE] > SILENCE) push(t - GAP, rows, r + 1, rows, r + 4)
          const l = (count - 1) * WIDE, gap = Math.max(0, t - rows[l])
          const far = Math.hypot(p[0] - rows[l + 1], p[1] - rows[l + 2], p[2] - rows[l + 3])
          halted = far * HIT < went * gap
          jumped = !(far <= JUMP + 3 * went * gap && angle(rows, l + 4, q, 0) <= SPUN + 3 * spun * gap)
          // The same step told again, with something done to it since.
          if (!jumped && t <= rows[l]) count--
        }
        if (jumped) { count = 0; fresh = true; owed.fill(0); push(t, p, 0, q, 0); for (let k = 0; k < 3; k++) pos[k] = p[k]; for (let k = 0; k < 4; k++) rot[k] = q[k]; return }
        if (!close || fresh || !(time > rows[(count - 1) * WIDE])) { push(t, p, 0, q, 0); return }
        // It was drawn on past its last place, and goes over from there to where it turns out to have been: it does not jump.
        const drawn = time
        was.set(place)
        push(t, p, 0, q, 0)
        find(drawn)
        const s = was[3] * place[3] + was[4] * place[4] + was[5] * place[5] + was[6] * place[6] < 0 ? -1 : 1
        for (let k = 0; k < 7; k++) owed[k] += (k > 2 ? s : 1) * was[k] - place[k]
      },
      shift(x: number, y: number, z: number) {
        for (let i = 0; i < count; i++) {
          const r = i * WIDE
          turned(rows, r + 4, x, y, z, way)
          for (let k = 0; k < 3; k++) rows[r + 1 + k] += way[k]
        }
        // What is still to be made up of where it was drawn is so of its new middle as well.
        if (!fresh && count) find(time)
        turned(rot, 0, x, y, z, way)
        for (let k = 0; k < 3; k++) pos[k] += way[k]
      },
      seat(t: number, x: number, y: number, z: number, yaw: number, out: Float64Array) {
        if (of !== age) return 0
        for (let i = count - 1; i >= 0; i--) {
          const r = i * WIDE
          if (rows[r] > t + 0.5) continue
          const after = t - rows[r] > 0.5, next = after && i < count - 1
          // Between two places it is a guess: part of the way; or all of it, once nothing has come of either for a second. Whoever rides is told of once more as it stops.
          const u = !next ? 0 : i === count - 2 && at - own - rows[r + WIDE] > QUIET ? 1 : (t - rows[r]) / (rows[r + WIDE] - rows[r])
          // After its last place it is still there if it was at rest, or if the world has gone on for a while and says
          // nothing newer of it. (So it does if nothing came at all for QUIET.)
          if (after && !next && !(i > 0 && apart(r, r - WIDE) < STILL) && !(Math.max(t, newest) - rows[r] > SILENCE) && !(at - own - rows[r] > QUIET)) return 0
          way[0] = x; way[1] = y; way[2] = z
          for (let k = 0; k < 3; k++) lastPos[k] = way[k] - rows[r + 1 + k] - (next ? (rows[r + WIDE + 1 + k] - rows[r + 1 + k]) * u : 0)
          let long = 0
          for (let k = 0; k < 4; k++) { lastRot[k] = rows[r + 4 + k] + (next ? (rows[r + WIDE + 4 + k] - rows[r + 4 + k]) * u : 0); long += lastRot[k] ** 2 }
          long = Math.sqrt(long) || 1
          for (let k = 0; k < 4; k++) lastRot[k] *= (k < 3 ? -1 : 1) / long
          turned(lastRot, 0, lastPos[0], lastPos[1], lastPos[2], out)
          // (Who faces `yaw` looks along sin yaw, 0, -cos yaw.)
          turned(lastRot, 0, Math.sin(yaw), 0, -Math.cos(yaw), way)
          for (let k = 0; k < 3; k++) out[3 + k] = way[k]
          return next ? 1 : 2
        }
        return 0
      },
      seated(seat: Float64Array, out: Float64Array) {
        turned(rot, 0, seat[3], seat[4], seat[5], way)
        const yaw = Math.atan2(way[0], -way[2])
        turned(rot, 0, seat[0], seat[1], seat[2], out)
        for (let k = 0; k < 3; k++) out[k] += pos[k]
        out[3] = yaw
      },
      draw(mine: boolean, shape_?: Shape) {
        if (!count || of !== age) return false
        shape = shape_
        const want = at - (mine ? own : behind), last = rows[(count - 1) * WIDE], out = want - time - passed
        if (!(Math.abs(out) <= FAR_OUT) || fresh) { time = want; close = mine }
        else {
          time += passed + Math.max(-HURRY * passed, Math.min(HURRY * passed, out))
          // (Whoever has just got out is still drawn as the driver was, until its time has fallen back to everyone's.)
          close = mine || (close && time - want > 0.01)
        }
        // With nothing newer than its last place, its time waits there: it goes on from it when more comes.
        if (newest === last) time = Math.min(time, last + (close ? AHEAD + WAIT + HOME : 0))
        find(time)
        let moved = fresh
        fresh = false
        const left = Math.exp(-passed / 1000 * MEND)
        let long = 0
        for (let k = 0; k < 7; k++) owed[k] *= left
        if (free < Infinity) {
          let on = -free
          for (let k = 0; k < 3; k++) on += (place[k] + owed[k] - lastPos[k]) * way[k]
          if (on > 0) for (let k = 0; k < 3; k++) owed[k] -= way[k] * on
        }
        if (place[1] + owed[1] < low) owed[1] = low - place[1]
        for (let k = 0; k < 7; k++) { if (Math.abs(owed[k]) < 1e-5) owed[k] = 0; if (k > 2) long += (place[k] + owed[k]) ** 2 }
        long = Math.sqrt(long) || 1
        for (let k = 0; k < 3; k++) { const v = place[k] + owed[k]; if (v !== pos[k]) { pos[k] = v; moved = true } }
        for (let k = 0; k < 4; k++) { const v = (place[3 + k] + owed[3 + k]) / long; if (v !== rot[k]) { rot[k] = v; moved = true } }
        return moved
      },
    }
    return self
  }

  return {
    get behind() { return behind }, get own() { return own },
    told(stamp, clock) {
      const whole = Math.floor(clock), t = whole + ((stamp - whole) | 0)
      const took = clock - t, known = !Number.isNaN(newest)
      if (!known || took - line.quick <= FAR_OUT) late = NaN
      else if (Number.isNaN(late)) late = clock
      if (known && (t < newest || line.quick - took > SOONER || clock - late > FOR_LONG)) { age++; line.forget(); newest = behind = own = late = NaN }
      if (t !== newest) { before = newest; newest = t }
      // What the next place has to be waited for: from when this last one was so until it is there.
      line.note(took, clock, clock - (before >= t - SILENCE ? before : t - GAP))
    },
    draw(clock) {
      passed = started ? Math.max(0, clock - at) : 0
      at = clock
      if (Number.isNaN(newest)) return
      behind = near(behind, wanted()); own = near(own, line.quick)
      started = true
    },
    track,
  }
}

/**
 * The server's time a frame is of, ms: `clock` is what it is now, `ran` the page's own time now and `frame` the time the
 * frame was given. A frame's code runs a few ms after its frame, never the same number of them, and what is drawn by the
 * time it ran wavers by that much.
 */
export const asOf = (clock: number, ran: number, frame: number): number => clock - Math.max(0, Math.min(250, ran - frame))

/** How far two turns are apart, radians. */
function angle(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number): number {
  return 2 * Math.acos(Math.min(1, Math.abs(a[i] * b[j] + a[i + 1] * b[j + 1] + a[i + 2] * b[j + 2] + a[i + 3] * b[j + 3])))
}

/**
 * What a body finds in its way. `ahead`: how much of the way (dx, dy, dz) it can go before the first solid cell in front of
 * it, 0 to 1: looked for from three points a little inside the end it goes by, at the height of its middle, so that no hill
 * is taken for a wall; the ground it comes down on is no wall either. `under`: the lowest its middle can be over `at` as it
 * comes down from the height `from`: looked for under its corners and its middle. A point that is in something already
 * says nothing: a car that rubs along a wall goes on. Nothing is made in either.
 */
function bumper(solid: Solid) {
  const back: Q = [0, 0, 0, 1], own: V3 = [0, 0, 0], point: V3 = [0, 0, 0]
  return {
    ahead({ size, com }: Shape, pos: Readonly<V3>, rot: Readonly<Q>, dx: number, down: number, dz: number): number {
      const dy = Math.max(0, down), far = Math.hypot(dx, dy, dz)
      if (!(far > 0.5)) return 1
      back[0] = -rot[0]; back[1] = -rot[1]; back[2] = -rot[2]; back[3] = rot[3]
      turned(back, 0, dx, dy, dz, own)
      const along = Math.abs(own[0]) >= Math.abs(own[2]) ? 0 : 2, across = 2 - along
      let free = far
      for (let i = 0; i < 3; i++) {
        const side = Math.min(2, size[across] / 4), deep = Math.min(6, size[along] / 4), end = own[along] > 0 ? size[along] - deep : deep
        const u = end - com[along], v = side + (size[across] - 2 * side) * i / 2 - com[across]
        turned(rot, 0, along ? v : u, size[1] / 2 - com[1], along ? u : v, point)
        for (let k = 0; k < 3; k++) point[k] += pos[k]
        if (solid(Math.floor(point[0]), Math.floor(point[1]), Math.floor(point[2]))) continue
        for (let s = 0.5; s < deep + free + 0.5; s += 0.5) {
          const w = s / far
          if (solid(Math.floor(point[0] + dx * w), Math.floor(point[1] + dy * w), Math.floor(point[2] + dz * w))) { free = Math.max(0, Math.min(free, s - 0.5 - deep)); break }
        }
      }
      return free / far
    },
    under({ size, com }: Shape, at: ArrayLike<number>, rot: Readonly<Q>, from: number): number {
      let drop = from - at[1]
      for (let i = 0; i < 5; i++) {
        const x = i === 4 ? size[0] / 2 : i & 1 ? size[0] - Math.min(1, size[0] / 4) : Math.min(1, size[0] / 4), z = i === 4 ? size[2] / 2 : i & 2 ? size[2] - Math.min(1, size[2] / 4) : Math.min(1, size[2] / 4)
        turned(rot, 0, x - com[0], -com[1], z - com[2], point)
        const cx = Math.floor(point[0] + at[0]), cz = Math.floor(point[2] + at[2]), foot = point[1] + from, top = Math.floor(foot + 1)
        if (solid(cx, top, cz)) continue
        for (let y = top - 1; y + 1 > foot - drop; y--) if (solid(cx, y, cz)) { drop = Math.max(0, foot - y - 1); break }
      }
      return from - drop
    },
  }
}

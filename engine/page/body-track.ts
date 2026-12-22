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

/** How much of the way (dx, dy, dz) from a place the body can go, 0 to 1. */
export type Reach = (pos: Readonly<V3>, rot: Readonly<Q>, dx: number, dy: number, dz: number) => number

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
  /** Where that is in its own frame, for a place told as of `t`, ms: into `out`, if where it was then is known, and with `exactly` only if it was told. */
  seat(t: number, at: Readonly<V3>, out: V3, exactly: boolean): boolean
  /** The other way about, as it is drawn now: into `out`. */
  seated(seat: Readonly<V3>, out: V3): void
  /** Works out where it is. `own`: it is the car driven here. False if it is where it was. */
  draw(own: boolean, reach?: Reach): boolean
}

/** Turns v by q, into `out`. */
const turned = (q: ArrayLike<number>, at: number, x: number, y: number, z: number, out: number[]) => {
  const a = q[at], b = q[at + 1], c = q[at + 2], w = q[at + 3]
  const tx = 2 * (b * z - c * y), ty = 2 * (c * x - a * z), tz = 2 * (a * y - b * x)
  out[0] = x + w * tx + b * tz - c * ty; out[1] = y + w * ty + c * tx - a * tz; out[2] = z + w * tz + a * ty - b * tx
}

export function bodyLine(): BodyLine {
  const line = lateness(HEARD, SPARED)
  /** The time of the newest frame of places, and of the one before it. When the server's clock was set back, all before is of another `age`. */
  let newest = NaN, before = NaN, age = 0
  let behind = NaN, own = 0, wantOwn = 0, at = NaN, passed = 0, started = false

  const wanted = () => {
    // (Nothing comes before it was sent: then it is the clock that is slow, and it is put right by as much.)
    const quick = line.quick, slow = Math.min(0, quick), room = GAP + ROOM
    return slow + Math.min(line.late - slow + ROOM, Math.max(MOST, quick - slow + room))
  }
  const near = (is: number, want: number) => (started && Math.abs(want - is) <= FAR_OUT ? eased(is, want, passed) : want)

  const track = (): BodyTrack => {
    const rows = new Float64Array(KEPT * WIDE), way: V3 = [0, 0, 0], owed = new Float64Array(7), was = new Float64Array(7), place = new Float64Array(7)
    const pos: V3 = [0, 0, 0], rot: Q = [0, 0, 0, 1], lastPos: V3 = [0, 0, 0], lastRot: Q = [0, 0, 0, 1]
    /** How far past its last place it may be drawn, along `way`. */
    let free = Infinity
    let count = 0, of = age, time = NaN, mine = false, close = false, fresh = false, halted = false, look: Reach | undefined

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
      free = Infinity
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
          if (look) {
            for (let k = 0; k < 3; k++) lastPos[k] = rows[a + 1 + k]
            for (let k = 0; k < 4; k++) lastRot[k] = rows[a + 4 + k]
            const step = apart(a, a - WIDE)
            if (on > 0 && step > STILL) {
              // (As far as it is to be drawn: with what is still to be made up of where it was drawn before.)
              const far = on + Math.hypot(owed[0], owed[1], owed[2]) / step
              for (let k = 0; k < 3; k++) way[k] = (lastPos[k] - rows[a - WIDE + 1 + k]) / step
              free = far * step * look(lastPos, lastRot, way[0] * step * far, way[1] * step * far, way[2] * step * far)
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
        if (jumped) { count = 0; fresh = true; owed.fill(0); push(t, p, 0, q, 0); return }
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
        turned(rot, 0, x, y, z, way)
        for (let k = 0; k < 3; k++) pos[k] += way[k]
      },
      seat(t: number, at: Readonly<V3>, out: V3, exactly: boolean) {
        if (of !== age) return false
        for (let i = count - 1; i >= 0; i--) {
          const r = i * WIDE
          if (rows[r] > t + 0.5) continue
          const next = i < count - 1 && t - rows[r] > 0.5, u = next ? (t - rows[r]) / (rows[r + WIDE] - rows[r]) : 0
          if ((next && exactly) || (i === count - 1 && t - rows[r] > 0.5)) return false
          for (let k = 0; k < 3; k++) lastPos[k] = at[k] - rows[r + 1 + k] - (next ? (rows[r + WIDE + 1 + k] - rows[r + 1 + k]) * u : 0)
          let long = 0
          for (let k = 0; k < 4; k++) { lastRot[k] = rows[r + 4 + k] + (next ? (rows[r + WIDE + 4 + k] - rows[r + 4 + k]) * u : 0); long += lastRot[k] ** 2 }
          long = Math.sqrt(long) || 1
          for (let k = 0; k < 4; k++) lastRot[k] *= (k < 3 ? -1 : 1) / long
          turned(lastRot, 0, lastPos[0], lastPos[1], lastPos[2], out)
          return true
        }
        return false
      },
      seated(seat: Readonly<V3>, out: V3) {
        turned(rot, 0, seat[0], seat[1], seat[2], out)
        for (let k = 0; k < 3; k++) out[k] += pos[k]
      },
      draw(own_: boolean, reach?: Reach) {
        if (!count || of !== age) return false
        mine = own_
        look = mine ? reach : undefined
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
        fresh = false
        const left = Math.exp(-passed / 1000 * MEND)
        let moved = false, long = 0
        for (let k = 0; k < 7; k++) owed[k] *= left
        if (free < Infinity) {
          let on = -free
          for (let k = 0; k < 3; k++) on += (place[k] + owed[k] - lastPos[k]) * way[k]
          if (on > 0) for (let k = 0; k < 3; k++) owed[k] -= way[k] * on
        }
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
      if (t < newest) { age++; line.forget(); newest = NaN }
      if (t !== newest) { before = newest; newest = t }
      const took = clock - t
      // What the next place has to be waited for: from when this last one was so until it is there.
      line.note(took, clock, clock - (before >= t - SILENCE ? before : t - GAP))
      // (After a hold-up longer than any line has, the quickest is of a clock that has been set since.)
      wantOwn = took - line.quick > FAR_OUT ? took : line.quick
    },
    draw(clock) {
      passed = started ? Math.max(0, clock - at) : 0
      at = clock
      if (Number.isNaN(newest)) return
      behind = near(behind, wanted()); own = near(own, wantOwn)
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
 * How far a car can go before the first solid cell in front of it: looked for from three points a little inside the end it
 * goes by, at the height of its middle, so that no hill is taken for a wall. A point that is in something already says
 * nothing: a car that rubs along a wall goes on. `of` says which body it is for: its size and its middle of mass from its
 * low corner in its own cells, and how big one of those is. (The same function each time: nothing is made.)
 */
export function bumper(solid: (x: number, y: number, z: number) => boolean): { of(size: Readonly<V3>, com: Readonly<V3>, cell: number): Reach } {
  let size: Readonly<V3> = [0, 0, 0], com: Readonly<V3> = size, cell = 1
  const back: Q = [0, 0, 0, 1], own: V3 = [0, 0, 0], from: V3 = [0, 0, 0]
  const reach: Reach = (pos, rot, dx, dy, dz) => {
    const far = Math.hypot(dx, dy, dz)
    if (!(far > 0.5)) return 1
    back[0] = -rot[0]; back[1] = -rot[1]; back[2] = -rot[2]; back[3] = rot[3]
    turned(back, 0, dx, dy, dz, own)
    const along = Math.abs(own[0]) >= Math.abs(own[2]) ? 0 : 2, across = 2 - along
    let free = far
    for (let i = 0; i < 3; i++) {
      const side = Math.min(2, size[across] / 4), deep = Math.min(6, size[along] / 4), end = own[along] > 0 ? size[along] - deep : deep
      const u = end - com[along], v = side + (size[across] - 2 * side) * i / 2 - com[across], inside = deep * cell
      turned(rot, 0, (along ? v : u) * cell, (size[1] / 2 - com[1]) * cell, (along ? u : v) * cell, from)
      for (let k = 0; k < 3; k++) from[k] += pos[k]
      if (solid(Math.floor(from[0]), Math.floor(from[1]), Math.floor(from[2]))) continue
      for (let s = 0.5; s < inside + free + 0.5; s += 0.5) {
        const w = s / far
        if (solid(Math.floor(from[0] + dx * w), Math.floor(from[1] + dy * w), Math.floor(from[2] + dz * w))) { free = Math.max(0, Math.min(free, s - 0.5 - inside)); break }
      }
    }
    return free / far
  }
  return { of(size_, com_, cell_) { size = size_; com = com_; cell = cell_; return reach } }
}

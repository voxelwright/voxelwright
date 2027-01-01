// The eye that rides behind someone, on foot (person.ts) or in a seat (living.ts), is kept out of what stands (#264, #367).

import { stepSpring } from './spring.ts'

/** How near what stands the eye comes (cells). */
const CLEAR = 3
/** How far apart the places are that a way is looked along at (cells), the first a cell out: here as in the core. */
const STRIDE = 0.85

/** Fast single-call camera clearance ray (`core.world_clear_way`), matching `clearWay` in one Wasm call. */
export type ClearWayFast = (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number

export type StandsFn = ((x: number, y: number, z: number) => boolean) & {
  readonly clearWayFast?: ClearWayFast
}

/** What the eye cannot be in or see through: all that stands but water and leaves. */
export const standsBy = (
  kind: ((x: number, y: number, z: number) => number) | undefined,
  clearWayFast?: ClearWayFast,
): StandsFn => {
  const fn = ((x: number, y: number, z: number) => {
    const k = (kind?.(Math.floor(x), Math.floor(y), Math.floor(z)) ?? 0) & 15
    return k !== 0 && k !== 5 && k !== 13
  }) as StandsFn & { clearWayFast?: ClearWayFast }
  if (clearWayFast) fn.clearWayFast = clearWayFast
  return fn
}
/**
 * How much of the way from a head out to where the eye would ride is clear (0 to 1): the eye on foot and the eye
 * that rides are both kept out of what stands by this. From the head out to where the eye would be (and a little
 * past, for the picture's near edge), the first thing that stands is as far as it goes, less that little; and
 * nothing stands close beside where that leaves it (a wall met at a slant was a cell from the eye, and the
 * picture's near edge cut into it). With no room at all it is 0: the eye is at the head.
 */
export function clearWay(stands: StandsFn, head: readonly number[], off: readonly number[]): number {
  const fast = stands.clearWayFast
  if (fast) {
    const res = fast(head[0], head[1], head[2], off[0], off[1], off[2])
    if (res >= 0) return res
  }
  const hx = head[0], hy = head[1], hz = head[2]
  const ox = off[0], oy = off[1], oz = off[2]
  const far = Math.hypot(ox, oy, oz)
  let free = 1
  if (far > 0) {
    const invFar = 1 / far
    const ux = ox * invFar, uy = oy * invFar, uz = oz * invFar
    let lastX = 1e9, lastY = 1e9, lastZ = 1e9
    for (let s = 1; s <= far + CLEAR; s += STRIDE) {
      const ix = Math.floor(hx + ux * s), iy = Math.floor(hy + uy * s), iz = Math.floor(hz + uz * s)
      if (ix === lastX && iy === lastY && iz === lastZ) continue
      lastX = ix; lastY = iy; lastZ = iz
      if (stands(ix, iy, iz)) { free = Math.max(0, s - CLEAR) * invFar; break }
    }
    while (free > 0) {
      const x = hx + ox * free, y = hy + oy * free, z = hz + oz * free
      if (!(stands(x + 2, y, z) || stands(x - 2, y, z) || stands(x, y + 2, z) || stands(x, y - 2, z) || stands(x, y, z + 2) || stands(x, y, z - 2))) break
      free = Math.max(0, free - invFar)
    }
  }
  return free
}

/** A slim thing is no thicker than `THROUGH` cells along the way, with nothing else in a ring `RING` cells round it: a lamp post, a parking meter, a trunk. */
const THROUGH = 9, RING = 8
/** How many such things one way is looked past. */
const SLIM_MOST = 3
/** Whether what stands at a place stands alone there: the ring round it is open. (A wall seen along its edge is as thin, and is met in the ring.) */
const alone = (stands: StandsFn, x: number, y: number, z: number, fine = false): boolean => {
  for (let i = 0; i < RING_X.length; i += fine ? 1 : 2) if (stands(x + RING_X[i], y, z + RING_Z[i])) return false
  return true
}
// (`fine`, once in for a fall, is two cells apart: at four, most walls a cell thick that stand aslant passed between them and were taken for a post, #3096. On the feet it stays at four, which the checks at doorways and holes were tuned to.)
const RING_X = Array.from({ length: 24 }, (_, i) => RING * Math.cos(i * Math.PI / 12)), RING_Z = Array.from({ length: 24 }, (_, i) => RING * Math.sin(i * Math.PI / 12))
const PAST = [0, 0, 0], LEFT = [0, 0, 0]
/** How many slim things the last `clearPast` looked past. */
let slim = 0
/**
 * `clearWay`, past what is slim (#2590). One post a cell thick, met at a run, took the eye from 4.7 m back to 1.9 m and let
 * it out again, and a street has one every few metres. What hides a hand's breadth of the picture is no wall, and is seen past.
 */
export function clearPast(stands: StandsFn, head: readonly number[], off: readonly number[], fine = false): number {
  let free = clearWay(stands, head, off)
  slim = 0
  if (free >= 1) return free
  const far = Math.hypot(off[0], off[1], off[2])
  if (!(far > 1)) return free
  const ux = off[0] / far, uy = off[1] / far, uz = off[2] / far
  const at = (d: number) => stands(head[0] + ux * d, head[1] + uy * d, head[2] + uz * d)
  for (let n = 0; n < SLIM_MOST; n++) {
    // What it met is a little further than it lets the eye go. (Looked for at the very places it was met at: it may be no more than a corner clipped.)
    const look = free * far + CLEAR + 4
    let d = 1
    while (d < look && !(d > free * far && at(d))) d += STRIDE
    if (d >= look) {
      // Nothing on the way itself: something close beside the end of it.
      const x = off[0] + head[0], y = off[1] + head[1], z = off[2] + head[2]
      for (let i = 0; i < 4; i++) {
        const bx = x + (i === 0 ? 2 : i === 1 ? -2 : 0), bz = z + (i === 2 ? 2 : i === 3 ? -2 : 0)
        if (stands(bx, y, bz)) return alone(stands, bx, y, bz, fine) ? 1 : free
      }
      return free
    }
    const met = d
    while (d <= met + THROUGH && at(d)) d += 0.5
    const mid = (met + d) / 2
    if (d > met + THROUGH || !alone(stands, head[0] + ux * mid, head[1] + uy * mid, head[2] + uz * mid, fine)) return free
    // On from behind it.
    slim++
    d += 0.5
    if (d >= far) return 1
    PAST[0] = head[0] + ux * d; PAST[1] = head[1] + uy * d; PAST[2] = head[2] + uz * d
    LEFT[0] = ux * (far - d); LEFT[1] = uy * (far - d); LEFT[2] = uz * (far - d)
    const on = clearWay(stands, PAST, LEFT)
    free = (d + (far - d) * on) / far
    if (on >= 1) return 1
  }
  return free
}

/**
 * How much of the way back the eye is this frame, from how much it was: `free` is what is clear now and `ahead` what
 * will be clear where the head is going to be in a third of a second. What is in the way now brings it in at once;
 * what is about to be brings it in over that third of a second, so that walking in at a doorway the eye is already
 * near the head as the lintel passes over (it came in 2.2 m in one frame); and it goes out again over most of a second.
 */
export function roomAfter(room: number, free: number, ahead: number, dt: number): number {
  if (free < room) room = free
  const to = Math.min(free, ahead)
  return to < room ? room + (to - room) * (1 - Math.exp(-dt * 10)) : Math.min(to, room + dt * 1.5)
}
/** How far ahead the eye looks for what will be in its way (seconds). */
export const AHEAD = 0.33

/** Whether nothing stands where the eye would be, nor a cell from it: nearer, the picture's near edge cuts into it. */
export const eyeClear = (stands: StandsFn, x: number, y: number, z: number): boolean =>
  !(stands(x, y, z) || stands(x + 1, y, z) || stands(x - 1, y, z) || stands(x, y + 1, z) || stands(x, y - 1, z) || stands(x, y, z + 1) || stands(x, y, z - 1))

/** The ways looked along about the eye's own, a fixed grid of the world's (radians round and up): turning in one place, what each says stays as it was. */
const ROUND = Math.PI / 32, UP = 0.14, TURNS = 64, ROWS = 23
/** One way looked along costs up to 0.09 ms in the city, so what it said is kept: for so many cells of the head's moving (more
 *  for one that is far from mattering), for so many seconds (the world is edited), and so many at the most are looked along again in a frame. */
const KEEP = 0.5, AGE = 0.3, AFRESH = 18
/** And this many more, one at a time, while what decides is out of date and has the eye nearer than `GONE` (cells; nearer, `near-eye.ts` says whether they are drawn), or is older than
 *  `OLDEST` (seconds). At a sprint every way is out of date in each frame and the nearest have all of `AFRESH`: one further round, past whose wall the
 *  head had gone by, was never looked along again and kept the eye in for as long as the sprint went on (#3165). */
const OVER = 4, GONE = 9, OLDEST = 1
/** How far (radians) something beside the way may be and still be taken as in it, and the seconds of turning or walking it is taken as in it ahead of. Twice the lag of `IN`, and a little. */
const BESIDE = 0.12, LEAD = 0.45
/** How fast the eye may come in for what it nears (cells a second), and the most and least that is for a radian of turning. */
const COME = 42, STEEP = 45, SHALLOW = 22
/** The furthest round and up it looks ahead of a turn (radians), the seconds it looks ahead along the way the head goes, and how far apart the places
 *  it looks from there are (cells, fixed on the ground as the ways round are): so close as far as `NEAR`, then every other one, and none past `FURTHEST`. */
const ROUND_MOST = 0.85, UP_MOST = 0.36, ON_MOST = 1, PACES = 2, NEAR = 20, FURTHEST = 48
/** How fast the eye comes in, goes out again, and stops coming in for what has gone (1/s): three lags in a row, as the drive camera's. */
const IN = 13, OUT = 4.4, STOP = 8, HEARS = 21
/** The most one frame takes it from where its last speed would have (cells): a long frame holds much of a move, and is seen as a step of it. And how
 *  gently it stops where it is to be: over the whole way there at 2, later and harder at more. */
const STEP = 0.6, BRAKE = 3
/** How long (seconds) something may stand between the eye and the head before the eye is put on this side of it: a glide in is done by then. */
const HIDDEN = 0.25
/** Round something slim that its own place would go through the eye steps aside: how clear of it (cells), at the most, how long before (seconds), and how fast it goes there and comes back (1/s). */
const ASIDE_GAP = 3, ASIDE_MOST = 8, ASIDE_LEAD = 0.55, ASIDE_GOES = 10, ASIDE_BACK = 5
/** How many frames ahead (each at least so many seconds) it looks for a corner it will brush by, and how clear of one it goes (cells). */
const SOON = 4, SOONEST = 0.033, SPARE = 0.5
/** A head that moves (cells) or a view that turns (radians) this much in a frame was put there: the eye is there at once. */
const PUT = 20, SPUN = 1.2
/** Taking aim, how far either side of the middle of the picture is kept clear as far as the body (cells), and the nearest behind the head the eye comes in for that. */
const SIGHT = 3, SIGHT_NEAREST = 5

/** A fall: how far under the head the feet are and how far to each side the body goes (cells), and how fast it gains speed (cells/s2). */
const FEET = 16, SIDE = 2, UP_ON = 4, GAINS = 98
/** A view that turns faster than this (radians/s) is not still. */
const STILL = 1.5
/** How finely and how far ahead a fall is looked along, and how long before something would hide the runner the eye has to be in front of it (seconds). Less time
 *  in the air than `HOP` is no fall: running downhill and down stairs, the feet leave the ground all the time. For what is only on the way down the eye comes no nearer than `PASSES` (cells). */
const FALL_STEP = 0.05, FALL_MOST = 0.55, FALL_LEAD = 0.35, HOP = 0.5, PASSES = 20

export interface FootEye {
  /** How much of the way from `head` out by `off` the eye is this frame (0 to 1). `sight`: the way it looks, while someone takes aim along it.
   *  `climbing`: a climbing recording has the body, so where the head has been going says nothing about where it will be (#3096).
   *  `falls`: the body's own speed up (cells/s) while it is off its feet and the air does not carry it, else nothing. */
  room(head: readonly number[], off: readonly number[], dt: number, sight?: readonly number[], climbing?: boolean, falls?: number): number
  /** How far to the right of that way (cells, level) the eye is this frame: round a post it would have gone through. */
  readonly aside: number
  /** The next frame's eye is at its place at once: a cut, or a body set down elsewhere. */
  cut(): void
}

/**
 * Keeps the eye behind someone on foot out of what stands, without a jump (#1924). One ray back said how far it could be and
 * it went there in a frame: turning slowly in a shop, the ray left the open door for the wall beside it, and the eye came
 * 2.49 m in 50 ms and then hopped from cell to cell. So the ways about its own are looked along too, and each lets it be as far
 * as that way is clear and a little more for every degree it still is from there: what it nears brings it in before it is met,
 * and how far it may be changes evenly, however uneven the walls are. The eye goes there with a speed that has no steps in it.
 * It is moved at once only out of something it would stand in.
 */
export function footEye(stands: StandsFn): FootEye {
  // How far (cells) it is in from its own place, and how fast and how hard it is going; `pace` is the speed the last frame showed.
  let short = 0, vel = 0, push = 0, pace = 0, held = false
  // How far the way straight back is clear, and for how long something has stood between the eye and the head.
  let clear = 0, hidden = 0
  // Whether something slim stands on the way straight back: it is seen past.
  let hides = false
  // The way back last frame and how fast it turns; where the head was and how fast it goes.
  let roundWas = 0, turning = 0, upWas = 0, rising = 0, wasX = 0, wasY = 0, wasZ = 0, goX = 0, goZ = 0, farWas = 0
  // How long the body has been off its feet, and whether the eye has come in for where it falls and not stopped since.
  let flown = 0, led = false
  // How far aside of its way it is and how fast it goes there, and that as a step on the ground.
  const beside = new Float64Array(2)
  let besideX = 0, besideZ = 0
  // How far aside it goes to stay beside someone who takes aim while it comes in (`inSight`).
  let keeps = 0, kept = false, keptAt = 0
  const own = [0, 0, 0]
  const way = [0, 0, 0], at = [0, 0, 0], next = [0, 0, 0], stop = [0, 0, 0]
  // What each way of the grid last said (cells), how long that way was, and from where and when it was looked along.
  // The second half is what the looks beyond `AFRESH` said, kept apart so that they do not change which ways have their turn.
  const WAYS = TURNS * ROWS, said = new Float32Array(WAYS * 2), long = new Float32Array(WAYS * 2), seen = new Float64Array(WAYS * 2).fill(-Infinity), from = new Float64Array(WAYS * 6)
  let clock = 0, afresh = 0
  // Whether what `along` last gave is so out of date that it may not decide.
  let doubt = false
  // The ways in doubt: how far the eye may be by each, its `i`, its `j` and its slack.
  const late: number[] = []
  /** How far the way `round`, `up` of the grid is clear from the head. `slack`: how far it is from mattering (cells).
   *  `beyond`: by the later of both halves and not looked along, or (`look`) looked along for the second. */
  const along = (head: readonly number[], i: number, j: number, far: number, slack: number, beyond = false, look = false): number => {
    // (Looked along a little past the eye's place, so that one that stands off or comes back does not ask them all again.)
    const reach = Math.ceil(far / 16) * 16
    const first = (j + (ROWS >> 1)) * TURNS + (i & (TURNS - 1)), n = look || (beyond && seen[first + WAYS] > seen[first]) ? first + WAYS : first, high = j * UP, flat = Math.cos(high)
    const ux = Math.cos(i * ROUND) * flat, uy = Math.sin(high), uz = Math.sin(i * ROUND) * flat
    const mx = head[0] - from[n * 3], my = head[1] - from[n * 3 + 1], mz = head[2] - from[n * 3 + 2]
    // (One after another, not all in one frame.)
    const age = clock - seen[n], old = age > 1 || long[n] < far
    const stale = old || age > AGE + (n % 7) * 0.03 || Math.hypot(mx, my, mz) > KEEP + slack / 12
    doubt = false
    if (look || (!beyond && stale && afresh < AFRESH)) {
      way[0] = ux * reach; way[1] = uy * reach; way[2] = uz * reach
      said[n] = reach * clearPast(stands, head, way, led); long[n] = reach; seen[n] = clock
      from[n * 3] = head[0]; from[n * 3 + 1] = head[1]; from[n * 3 + 2] = head[2]
      if (!look) afresh++
      return Math.min(far, said[n])
    }
    if (age === Infinity || said[n] >= long[n] - 1e-3) return far
    const alongRay = mx * ux + my * uy + mz * uz
    const limit = Math.min(far, Math.max(0, said[n] - alongRay))
    doubt = stale && (limit + slack < GONE || age > OLDEST)
    // Sprinting uphill can leave a downward ray waiting for a refresh (#3055). After projecting the
    // head's move along it, the new parallel ray can pass well above the old road hit. Fade that limit
    // over one clearance radius beyond CLEAR. Sideways motion still needs the warning at a doorway.
    const above = my - alongRay * uy
    if (uy >= 0 || above <= CLEAR) return limit
    return limit + (far - limit) * Math.min(1, (above - CLEAR) / CLEAR)
  }
  /** The exact step of three equal lags towards `goal`, into `to3`: where it is then, its speed and its push. */
  const ease = (goal: number, w: number, dt: number, to3: number[]): void => {
    const a = short - goal, b = vel + w * a, c = (push + 2 * w * b - w * w * a) / 2, left = Math.exp(-w * dt)
    const gap = a + (b + c * dt) * dt, slope = b + 2 * c * dt
    to3[0] = goal + gap * left; to3[1] = (slope - w * gap) * left; to3[2] = (2 * c - 2 * w * slope + w * w * gap) * left
  }
  /** How far it may be (cells, `most` at the most) by the ways about its own; `unsure` says whether one in doubt decided. `beyond`: that one, and
   *  the next as long as there is one, is looked along again. */
  let unsure = false
  const about = (head: readonly number[], far: number, round: number, up: number, most: number, beyond: boolean): number => {
    unsure = false
    const steep = Math.max(SHALLOW, Math.min(STEEP, COME / Math.max(1e-3, Math.abs(turning)))) * Math.max(1, far / 50)
    const lead = Math.max(-ROUND_MOST, Math.min(ROUND_MOST, turning * LEAD))
    const lo = round + Math.min(0, lead) - BESIDE, hi = round + Math.max(0, lead) + BESIDE
    // From the nearest way outwards, row by row and either side by turns: the nearer ones say the most, rule out the rest, and
    // are looked along afresh first. (Above and below its own height every other one will do.)
    const own = Math.round(up / UP), climb = Math.max(-UP_MOST, Math.min(UP_MOST, rising * LEAD))
    const under = up + Math.min(0, climb) - BESIDE, above = up + Math.max(0, climb) + BESIDE
    // (Its own row, the ones next to it, and those it is on its way up or down to.)
    const rows = 3 + Math.ceil(Math.abs(climb) / UP), to = climb < 0 ? -1 : 1
    for (let row = 0; row < rows; row++) {
      const j = own + (row < 2 ? row * to : row === 2 ? -to : (row - 1) * to)
      const high = j * UP, over = steep * Math.max(0, under - high, high - above), apart = j === own ? 1 : 2
      if (Math.abs(high) > 1.5) continue
      const first = Math.round(round / ROUND / apart) * apart
      let left = true, right = true
      for (let k = 0; left || right; k++) {
        const side = k % 2 ? 1 : -1
        if (!(side > 0 ? right : left)) continue
        const i = first + side * ((k + 1) >> 1) * apart, there = i * ROUND, more = over + steep * Math.max(0, lo - there, there - hi)
        if (more < most) {
          const out = along(head, i, j, far, more, beyond) + more
          if (out >= most) continue
          // (Nor does one in doubt rule out the rest.)
          if (beyond && doubt) late.push(out, i, j, more)
          else { most = out; unsure = doubt }
        } else if (there > hi) right = false
        else if (there < lo) left = false
        else if (over >= most) break
      }
    }
    for (let looks = 0; late.length; looks++) {
      let k = 0
      for (let n = 4; n < late.length; n += 4) if (late[n] < late[k]) k = n
      if (late[k] >= most) break
      if (looks === OVER) { most = late[k]; break }
      most = Math.min(most, along(head, late[k + 1], late[k + 2], far, late[k + 3], true, true) + late[k + 3])
      late[k] = Infinity
    }
    late.length = 0
    return most
  }
  /** Whether a body with its head there would be in a wall. */
  const inWall = (x: number, y: number, z: number): boolean => {
    for (let d = -2; d <= 9; d += 3) if (stands(x + SIDE, y - d, z) || stands(x - SIDE, y - d, z) || stands(x, y - d, z + SIDE) || stands(x, y - d, z - SIDE)) return true
    return false
  }
  /**
   * How far it may be (cells, `most` at the most) for nothing to come between it and somebody who falls, all the way down (#3096). Looking ahead along the
   * ground only, the roof just left was met once it hid the runner, and the eye sank through it.
   */
  const fallen = (head: readonly number[], off: readonly number[], far: number, most: number, falls: number): number => {
    let [x, y, z] = head, least = most
    for (let k = 1; k * FALL_STEP < FALL_MOST + 1e-6; k++) {
      const t = k * FALL_STEP, from = y, toX = x + goX * FALL_STEP, toZ = z + goZ * FALL_STEP
      y = head[1] + falls * t - GAINS / 2 * t * t
      // (At a wall it goes on straight down. What its feet are more than `UP_ON` under the top of is one too: it does not land on that.)
      if (!inWall(toX, y, toZ) && !stands(toX, from - FEET + UP_ON, toZ)) { x = toX; z = toZ } else if (inWall(x, y, z)) break
      // (Cell by cell on the way down: a floor may be thinner than one step of a fall.)
      let down = from
      while (down > y && !stands(x, down - 1 - FEET, z)) down--
      const lands = down > y
      if (lands) y = down
      // (Where it lands it stays, and there the eye has to come as near as that takes.)
      const more = COME * Math.max(0, t - FALL_LEAD), nearest = lands ? GONE : PASSES
      if (y < head[1] && nearest + more < least) {
        // (With the room the eye needs, as where it is now: by the line alone, a wall it came to at a glancing angle was seen 5 cells late, and the eye was pushed through its corner.)
        at[0] = x; at[1] = y; at[2] = z
        const free = clearWay(stands, at, off)
        if (free < 1) least = Math.min(least, Math.max(nearest, far * free) + more)
      }
      if (lands) return flown + t - FALL_STEP < HOP ? most : least // (Somewhere in that step: by its end, a hop downhill at 30 Hz came to 0.52 s.)
    }
    return least
  }
  /** How far it may be from the head (cells), by all it can see coming. */
  const may = (head: readonly number[], off: readonly number[], far: number, round: number, up: number): number => {
    const past = clearPast(stands, head, off, led)
    hides = slim > 0
    let most = clear = far * past
    most = about(head, far, round, up, clear, false)
    // (Never nearer for it.)
    if (unsure) most = Math.max(most, about(head, far, round, up, clear, true))
    // And from where the head will be, as far as it can go.
    const walks = Math.hypot(goX, goZ)
    if (walks > 2) {
      const dirX = goX / walks, dirZ = goZ / walks, here = head[0] * dirX + head[2] * dirZ, reach = Math.min(FURTHEST, walks * ON_MOST + PACES)
      way[0] = dirX * reach; way[1] = 0; way[2] = dirZ * reach
      const free = clearWay(stands, head, way) * reach
      // (Every other one of those further off will do.)
      for (let k = Math.floor(here / PACES) + 1, gone = 0; ; k++) {
        const d = k * PACES - here
        if (d > free) break
        if (d > NEAR && k % 2) continue
        // (What is in the way there may be from just past the place before it.)
        const more = COME * Math.max(0, gone / walks - LEAD)
        if (more >= most) break
        at[0] = head[0] + dirX * d; at[1] = head[1]; at[2] = head[2] + dirZ * d
        most = Math.min(most, far * clearPast(stands, at, off) + more)
        gone = d
      }
    }
    return most
  }
  /**
   * How far it may be from the head (cells) with nothing across the middle of the picture nearer than the body itself (#2590).
   * A trunk is seen past from behind someone who walks; taking aim past it, it stood on the reticle and over half the
   * picture for as long as the aim was held. The eye comes in past it and stays as far to the side as it was (`keeps`).
   */
  const inSight = (head: readonly number[], off: readonly number[], far: number, sight: readonly number[]): number => {
    keeps = 0
    const back = -(off[0] * sight[0] + off[1] * sight[1] + off[2] * sight[2]), level = Math.hypot(sight[0], sight[2]), flat = Math.hypot(off[0], off[2])
    if (!(back > SIGHT_NEAREST && level > 0.1 && flat > 1)) return far
    way[0] = -sight[0] * back; way[1] = -sight[1] * back; way[2] = -sight[2] * back
    let open = 1
    for (let side = -SIGHT; side <= SIGHT; side += SIGHT) {
      // From beside the head back to the eye.
      at[0] = head[0] + off[0] - way[0] - sight[2] / level * side; at[1] = head[1] + off[1] - way[1]; at[2] = head[2] + off[2] - way[2] + sight[0] / level * side
      if (!stands(at[0], at[1], at[2])) open = Math.min(open, clearWay(stands, at, way))
    }
    // (One right beside the body is in the picture wherever the eye is.)
    if (open >= 1 || open * back < SIGHT_NEAREST) return far
    way[0] = off[0] - way[0] * (1 - open); way[1] = off[1] - way[1] * (1 - open); way[2] = off[2] - way[2] * (1 - open)
    if (clearWay(stands, head, way) < 1) return far * open
    keeps = (way[2] * off[0] - way[0] * off[2]) / flat
    return far * (way[0] * off[0] + way[2] * off[2]) / (flat * flat)
  }
  /** Moves it in from any place it would stand in something. */
  const comeOut = (head: readonly number[], off: readonly number[], far: number): void => {
    const ux = off[0] / far, uy = off[1] / far, uz = off[2] / far
    while (short < far && !eyeClear(stands, head[0] + ux * (far - short) + besideX, head[1] + uy * (far - short), head[2] + uz * (far - short) + besideZ)) short = Math.min(far, short + 0.25)
  }
  /** Whether something stands between the head and the eye `out` cells off (not only close beside the way there). */
  const behindIt = (head: readonly number[], off: readonly number[], far: number, out: number): boolean => {
    for (let d = 1; d < out; d += 0.5) if (stands(head[0] + off[0] / far * d, head[1] + off[1] / far * d, head[2] + off[2] / far * d)) return true
    return false
  }
  /** How much further in (cells) it should come this frame, to be clear of what it will be too close to in the next few. */
  const brush = (head: readonly number[], off: readonly number[], far: number, dt: number): number => {
    let most = 0
    for (let k = 1; k <= SOON; k++) {
      const t = k * Math.max(dt, SOONEST), c = Math.cos(turning * t), s = Math.sin(turning * t), then = Math.min(far, short + vel * t)
      const ux = (off[0] * c - off[2] * s) / far, uy = off[1] / far, uz = (off[0] * s + off[2] * c) / far
      const hx = head[0] + goX * t + besideX, hz = head[2] + goZ * t + besideZ
      let x = then
      while (x < far && x < then + 6 && !eyeClear(stands, hx + ux * (far - x), head[1] + uy * (far - x), hz + uz * (far - x))) x += 0.25
      if (x > then && x < then + 6) most = Math.max(most, (x - then + SPARE) / (t / dt + 1))
    }
    return most
  }
  /** Where to the side of its way (cells) it should be, for something slim that its place will be at in the next half second. */
  const stepAside = (head: readonly number[], off: readonly number[], far: number): number => {
    const flat = Math.hypot(off[0], off[2]), part = (far - short) / far
    if (flat < 1 || part <= 0) return 0
    const rx = -off[2] / flat, rz = off[0] / flat
    // From a little behind where its place is now to where it will be: how that goes across the ground.
    const c = Math.cos(turning * ASIDE_LEAD), s = Math.sin(turning * ASIDE_LEAD)
    const x0 = head[0] + off[0] * part, y0 = head[1] + off[1] * part, z0 = head[2] + off[2] * part
    const mx = goX * ASIDE_LEAD + (off[0] * c - off[2] * s - off[0]) * part, mz = goZ * ASIDE_LEAD + (off[0] * s + off[2] * c - off[2]) * part
    const goes = Math.hypot(mx, mz)
    if (goes < 1 && !beside[0]) return 0
    const dx = goes > 1e-3 ? mx / goes : 0, dz = goes > 1e-3 ? mz / goes : 0, back = 4
    // (Looks down that way, a cell apart, say whether there is anything at all.)
    way[0] = dx * (goes + back); way[1] = 0; way[2] = dz * (goes + back)
    let any = goes < 1
    for (let i = -3; i <= 3 && !any; i++) { at[0] = x0 - dx * back + rx * i; at[1] = y0; at[2] = z0 - dz * back + rz * i; any = clearWay(stands, at, way) < 1 }
    if (!any) return 0
    for (let d = -back; d <= goes; d += 1) {
      let lo = 99, hi = -99
      for (let e = 0; e < 4; e++) for (let a = -5; a <= 5; a++) if (stands(x0 + dx * (d + e) + rx * a, y0, z0 + dz * (d + e) + rz * a)) { lo = Math.min(lo, a); hi = Math.max(hi, a) }
      if (hi < lo) { d += 2; continue }
      const mid = (lo + hi) / 2
      if (!alone(stands, x0 + dx * (d + 1.5) + rx * mid, y0, z0 + dz * (d + 1.5) + rz * mid)) return 0
      const right = hi + ASIDE_GAP, left = lo - ASIDE_GAP
      if (right <= 0 || left >= 0) return 0
      const to = beside[0] > 0.5 ? right : beside[0] < -0.5 ? left : right < -left ? right : left
      return Math.abs(to) <= ASIDE_MOST && eyeClear(stands, x0 + dx * d + rx * to, y0, z0 + dz * d + rz * to) ? to : 0
    }
    return 0
  }
  return {
    get aside() { return beside[0] },
    cut() { held = false },
    room(head, off, dt, sight, climbing, falls) {
      const far = Math.hypot(off[0], off[1], off[2])
      // (Nor is there a way back to judge from a place that is no number.)
      if (!(far >= 1 && Number.isFinite(far + head[0] + head[1] + head[2]))) { held = false; beside.fill(0); besideX = besideZ = 0; return 1 }
      const round = Math.atan2(off[2], off[0]), up = Math.asin(off[1] / far)
      const turned = wrap(round - roundWas), movedX = head[0] - wasX, movedZ = head[2] - wasZ
      if (held && (Math.abs(turned) > SPUN || Math.hypot(movedX, head[1] - wasY, movedZ) > PUT)) held = false
      const rose = up - upWas
      roundWas = round; upWas = up; wasX = head[0]; wasY = head[1]; wasZ = head[2]
      clock += dt > 0 ? dt : 0; afresh = 0
      // Its own place comes nearer or goes further (it stood off, or aims): what keeps it in is where it was.
      if (held) short = Math.max(0, Math.min(far, short + (far - farWas) * Math.min(1, short / 8)))
      farWas = far
      const goesOn = held, before = short
      let to = 0, put = !goesOn, stops = false
      if (!held) {
        turning = rising = goX = goZ = flown = vel = push = pace = hidden = 0
        beside.fill(0); besideX = besideZ = 0; kept = led = false
        seen.fill(-Infinity); afresh = -Infinity // (All of them, this once.)
        short = far - may(head, off, far, round, up)
        held = true
      } else if (dt > 1e-4) {
        const e = 1 - Math.exp(-dt * HEARS)
        turning += (turned / dt - turning) * e; rising += (rose / dt - rising) * e
        // A climb swings the body back and up for a tenth of a second at a time. Taken for a run, that had the eye look ahead along it and come
        // in onto the runner, where nobody is drawn (#3096). So nothing is looked ahead along while climbing, and none of it is left after.
        if (climbing) goX = goZ = 0
        else { goX += (movedX / dt - goX) * e; goZ += (movedZ / dt - goZ) * e }
        const sees = sight ? inSight(head, off, far, sight) : far
        // (To the side once it is in: on the way there it would go through the thing.)
        if (sight && keeps) { kept = true; keptAt = sees } else if (Math.abs(beside[0]) < 1) kept = false
        const side = sight && keeps ? (far - short < sees + 2 ? keeps : 0) : kept ? 0 : stepAside(head, off, far), pull = side ? ASIDE_GOES : ASIDE_BACK, flat = Math.max(1, Math.hypot(off[0], off[2]))
        beside[0] -= side
        stepSpring(beside, pull * pull, 2 * pull, dt)
        beside[0] += side
        if (!side && Math.abs(beside[0]) < 0.01 && Math.abs(beside[1]) < 0.1) beside.fill(0)
        besideX = -off[2] / flat * beside[0]; besideZ = off[0] / flat * beside[0]
        own[0] = off[0] + besideX; own[1] = off[1]; own[2] = off[2] + besideZ
        const inAir = falls !== undefined && !climbing
        let free = Math.min(sees, may(head, own, far, round, up))
        flown = inAir ? flown + dt : 0
        // (Not while the view turns or something is between them already: how the way back will lie is not known then.)
        const leads = inAir && Math.max(Math.abs(turning), Math.abs(rising), (Math.abs(turned) + Math.abs(rose)) / dt) < STILL && !(clear < far - short && !hides)
        if (leads) free = fallen(head, own, far, free, falls)
        led = leads || (led && (inAir || vel > 0))
        to = far - free
        // (The aim let go, it comes back behind the head before it goes out: straight out, the thing is in its way.)
        if (kept) to = Math.max(to, far - Math.min(far, keptAt))
        ease(to, to > short ? IN : OUT, dt, next)
        let then = next
        if (to <= short && vel > 0) {
          // Coming in, and what it came in for has gone: it stops first.
          ease(short, STOP, dt, stop)
          if (stop[0] <= next[0]) then = stop
        }
        const on = short + pace * dt, was = short
        short = then[0]; vel = then[1]; push = then[2]
        // What it did not see coming (built there, or a flick of the view) stands between it and the head: it goes to this side of that.
        // Climbing, no further than the way back and the aim need: what more it is to come in for, it eases in for (#3096).
        hidden = far - short > clear && !hides && behindIt(head, off, far, far - short) ? hidden + dt : 0
        // A corner it will brush by: it is out of the way of that by then, a little a frame.
        const more = hidden > 0 ? 0 : brush(head, off, far, dt)
        if (more > 0) { short += more; vel += more / dt }
        // (Harder only to stop where it is to be, or within 6 cells.)
        const step = short < on ? Math.max(STEP, (pace * dt) ** 2 / (BRAKE * Math.max(6, to - was))) : STEP
        if (Math.abs(short - on) > step) { short = on + step * Math.sign(short - on); vel = (short - was) / dt; push = 0 }
        // Asked no nearer than `GONE`, it does not coast over that line with what speed it has (#3165). (For a corner, that much further.)
        const line = far - GONE - 0.01
        // (Come in for a fall, not past where it is asked to either, nor as it lands: with the speed it had it went on to the head.)
        const least = led ? Math.max(was, line, to) : line
        if ((led || (was <= line && to <= line)) && short > least + more) { short = least + more; vel = push = 0; stops = true }
        if (hidden > HIDDEN) { short = Math.max(short, climbing ? Math.max(far - Math.min(sees, clear), kept ? far - Math.min(far, keptAt) : 0) : to); vel = push = pace = hidden = 0; put = true }
      }
      if (short < 0 || short > far) { short = Math.max(0, Math.min(far, short)); vel = push = 0 }
      const was = short
      comeOut(head, off, far)
      if (short - was > 6 && !led) {
        // Through the whole of something: that is a cut, to where it is to be. (Come in for a fall, it is near him already, and goes only to this side of it.)
        short = Math.max(short, to); vel = push = 0; put = true
        comeOut(head, off, far)
      } else if (short !== was) { vel = Math.max(0, vel); push = 0 } // (On at the speed it had: stopped there, it started again in the next frame.)
      // (What took it out of something is not its own speed: kept, that took it on into the head.)
      pace = put || stops || dt <= 1e-4 ? 0 : (was - before + Math.min(STEP, short - was)) / dt
      return 1 - short / far
    },
  }
}

/** Wraps an angle in radians to [-π, π] in O(1); returns 0 for non-finite inputs so NaN/±Infinity never hang or poison yaw. */
export const wrap = (a: number): number => (Number.isFinite(a) ? a - 2 * Math.PI * Math.round(a / (2 * Math.PI)) : 0)

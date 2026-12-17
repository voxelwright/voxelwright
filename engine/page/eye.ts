// The eye that rides behind someone, on foot (person.ts) or in a seat (living.ts), is kept out of what stands (#264, #367).

/** How near what stands the eye comes (cells). */
const CLEAR = 3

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
    for (let s = 1; s <= far + CLEAR; s += 0.85) {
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
/** How many frames ahead (each at least so many seconds) it looks for a corner it will brush by, and how clear of one it goes (cells). */
const SOON = 4, SOONEST = 0.033, SPARE = 0.5
/** A head that moves (cells) or a view that turns (radians) this much in a frame was put there: the eye is there at once. */
const PUT = 20, SPUN = 1.2

export interface FootEye {
  /** How much of the way from `head` out by `off` the eye is this frame (0 to 1). */
  room(head: readonly number[], off: readonly number[], dt: number): number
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
  // The way back last frame and how fast it turns; where the head was and how fast it goes.
  let roundWas = 0, turning = 0, upWas = 0, rising = 0, wasX = 0, wasY = 0, wasZ = 0, goX = 0, goZ = 0, farWas = 0
  const way = [0, 0, 0], at = [0, 0, 0], next = [0, 0, 0], stop = [0, 0, 0]
  // What each way of the grid last said (cells), how long that way was, and from where and when it was looked along.
  const said = new Float32Array(TURNS * ROWS), long = new Float32Array(TURNS * ROWS), seen = new Float64Array(TURNS * ROWS).fill(-Infinity), from = new Float64Array(TURNS * ROWS * 3)
  let clock = 0, afresh = 0
  /** How far the way `round`, `up` of the grid is clear from the head. `slack`: how far it is from mattering (cells). */
  const along = (head: readonly number[], i: number, j: number, far: number, slack: number): number => {
    // (Looked along a little past the eye's place, so that one that stands off or comes back does not ask them all again.)
    const reach = Math.ceil(far / 16) * 16
    const n = (j + (ROWS >> 1)) * TURNS + (i & (TURNS - 1)), high = j * UP, flat = Math.cos(high)
    const ux = Math.cos(i * ROUND) * flat, uy = Math.sin(high), uz = Math.sin(i * ROUND) * flat
    const mx = head[0] - from[n * 3], my = head[1] - from[n * 3 + 1], mz = head[2] - from[n * 3 + 2]
    // (One after another, not all in one frame.)
    const age = clock - seen[n], old = age > 1 || long[n] < far
    if (afresh < AFRESH && (old || age > AGE + (n % 7) * 0.03 || Math.hypot(mx, my, mz) > KEEP + slack / 12)) {
      way[0] = ux * reach; way[1] = uy * reach; way[2] = uz * reach
      said[n] = reach * clearWay(stands, head, way); long[n] = reach; seen[n] = clock
      from[n * 3] = head[0]; from[n * 3 + 1] = head[1]; from[n * 3 + 2] = head[2]
      afresh++
      return Math.min(far, said[n])
    }
    // What stands there is where it was, and the head has moved. (With nothing to go by yet, its turn comes in a frame or two.)
    return age === Infinity || said[n] >= long[n] - 1e-3 ? far : Math.min(far, Math.max(0, said[n] - mx * ux - my * uy - mz * uz))
  }
  /** The exact step of three equal lags towards `goal`, into `to3`: where it is then, its speed and its push. */
  const ease = (goal: number, w: number, dt: number, to3: number[]): void => {
    const a = short - goal, b = vel + w * a, c = (push + 2 * w * b - w * w * a) / 2, left = Math.exp(-w * dt)
    const gap = a + (b + c * dt) * dt, slope = b + 2 * c * dt
    to3[0] = goal + gap * left; to3[1] = (slope - w * gap) * left; to3[2] = (2 * c - 2 * w * slope + w * w * gap) * left
  }
  /** How far it may be from the head (cells), by all it can see coming. */
  const may = (head: readonly number[], off: readonly number[], far: number, round: number, up: number): number => {
    let most = clear = far * clearWay(stands, head, off)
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
        if (more < most) most = Math.min(most, along(head, i, j, far, more) + more)
        else if (there > hi) right = false
        else if (there < lo) left = false
        else if (over >= most) break
      }
    }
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
        most = Math.min(most, far * clearWay(stands, at, off) + more)
        gone = d
      }
    }
    return most
  }
  /** Moves it in from any place it would stand in something. */
  const comeOut = (head: readonly number[], off: readonly number[], far: number): void => {
    const ux = off[0] / far, uy = off[1] / far, uz = off[2] / far
    while (short < far && !eyeClear(stands, head[0] + ux * (far - short), head[1] + uy * (far - short), head[2] + uz * (far - short))) short = Math.min(far, short + 0.25)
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
      const hx = head[0] + goX * t, hz = head[2] + goZ * t
      let x = then
      while (x < far && x < then + 6 && !eyeClear(stands, hx + ux * (far - x), head[1] + uy * (far - x), hz + uz * (far - x))) x += 0.25
      if (x > then && x < then + 6) most = Math.max(most, (x - then + SPARE) / (t / dt + 1))
    }
    return most
  }
  return {
    cut() { held = false },
    room(head, off, dt) {
      const far = Math.hypot(off[0], off[1], off[2])
      // (Nor is there a way back to judge from a place that is no number.)
      if (!(far >= 1 && Number.isFinite(far + head[0] + head[1] + head[2]))) { held = false; return 1 }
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
      let to = 0, put = !goesOn
      if (!held) {
        turning = rising = goX = goZ = vel = push = pace = hidden = 0
        seen.fill(-Infinity); afresh = -Infinity // (All of them, this once.)
        short = far - may(head, off, far, round, up)
        held = true
      } else if (dt > 1e-4) {
        const e = 1 - Math.exp(-dt * HEARS)
        turning += (turned / dt - turning) * e; rising += (rose / dt - rising) * e
        goX += (movedX / dt - goX) * e; goZ += (movedZ / dt - goZ) * e
        to = far - may(head, off, far, round, up)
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
        hidden = far - short > clear && behindIt(head, off, far, far - short) ? hidden + dt : 0
        // A corner it will brush by: it is out of the way of that by then, a little a frame.
        const more = hidden > 0 ? 0 : brush(head, off, far, dt)
        if (more > 0) { short += more; vel += more / dt }
        // (Harder only to stop where it is to be, or within 6 cells.)
        const most = short < on ? Math.max(STEP, (pace * dt) ** 2 / (BRAKE * Math.max(6, to - was))) : STEP
        if (Math.abs(short - on) > most) { short = on + most * Math.sign(short - on); vel = (short - was) / dt; push = 0 }
        if (hidden > HIDDEN) { short = Math.max(short, to); vel = push = pace = hidden = 0; put = true }
      }
      if (short < 0 || short > far) { short = Math.max(0, Math.min(far, short)); vel = push = 0 }
      const was = short
      comeOut(head, off, far)
      if (short - was > 6) {
        // Through the whole of something: that is a cut, to where it is to be.
        short = Math.max(short, to); vel = push = 0; put = true
        comeOut(head, off, far)
      } else if (short !== was) { vel = Math.max(0, vel); push = 0 } // (On at the speed it had: stopped there, it started again in the next frame.)
      // (What took it out of something is not its own speed: kept, that took it on into the head.)
      pace = put || dt <= 1e-4 ? 0 : (was - before + Math.min(STEP, short - was)) / dt
      return 1 - short / far
    },
  }
}

/** Wraps an angle in radians to [-π, π] in O(1); returns 0 for non-finite inputs so NaN/±Infinity never hang or poison yaw. */
export const wrap = (a: number): number => (Number.isFinite(a) ? a - 2 * Math.PI * Math.round(a / (2 * Math.PI)) : 0)

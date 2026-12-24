// Cars, trams and cable cars as somebody on foot meets them (#2498): something to vault, slide over, pull oneself up onto,
// stand on and ride. They are no cells of the world. What each is round is known as its hull is (outline: one rectangle a
// cell of height), and where it is, how it lies and how fast it goes. The core holds the feet up on the same outlines
// (engine/core/src/bodies/living/decks.rs); here they are what a climber's look ahead sees, and what the body goes with.
import type { Living } from './living/types.ts'
import type { Columns, Vec3 } from './traverse.ts'

export interface Deck {
  /** The car itself, to know it again by in the next frame. */
  of: object
  /** Where its middle stands on the road (cells), and how it is turned (a quaternion). */
  at: [number, number, number]
  rot: [number, number, number, number]
  /** How fast it goes (cells a second), and turns about the vertical (radians a second, as a heading does). */
  vel: [number, number, number]
  turning: number
  /** The rectangle round it at each height from the road up: least and most x, least and most z, from its middle. */
  rows: Float32Array
  /** Told to the core by itself: it is stepped there. */
  lives: boolean
}
/** Fills `out` with what is within `reach` of a place, and says how many that is. (Its entries are used again.) */
export type DecksNear = (x: number, z: number, reach: number, out: Deck[]) => number

export const newDeck = (): Deck => ({ of: {}, at: [0, 0, 0], rot: [0, 0, 0, 1], vel: [0, 0, 0], turning: 0, rows: new Float32Array(0), lives: false })

/** The rectangle round a model's cells at each height, from the road up: least and most x, least and most z, from its
 * middle in its own axes. As a simulated car's hull is taken (engine/core/src/bodies/hull.rs). */
export function outlineOfCells(size: readonly [number, number, number], cells: ArrayLike<number>): Float32Array {
  const [sx, sy, sz] = size, rows = new Float32Array(sy * 4)
  for (let y = 0; y < sy; y++) {
    let x0 = sx, x1 = 0, z0 = sz, z1 = 0
    for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
      if (!cells[x + sx * (z + sz * y)]) continue
      x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); z0 = Math.min(z0, z); z1 = Math.max(z1, z + 1)
    }
    if (x1 > x0) rows.set([x0 - sx / 2, x1 - sx / 2, z0 - sz / 2, z1 - sz / 2], y * 4)
  }
  return rows
}
const outlines = new WeakMap<object, Float32Array>()
/** The same, worked out once for each set of cells. */
export function outlineKept(of: object, size: readonly [number, number, number], cells: () => ArrayLike<number>): Float32Array {
  let rows = outlines.get(of)
  if (!rows) outlines.set(of, rows = outlineOfCells(size, cells()))
  return rows
}

const halves = new WeakMap<Float32Array, number>()
/** The furthest any side of an outline is from its middle. */
function halfOf(rows: Float32Array): number {
  let half = halves.get(rows)
  if (half === undefined) { half = 0; for (const v of rows) half = Math.max(half, Math.abs(v)); halves.set(rows, half) }
  return half
}

/** Adds to `out`, from its `n`th on, the vehicles that live near a place: those that are driven, were struck or left standing. */
export function livingDecks(alive: Pick<Living, 'things' | 'riding' | 'where' | 'placeLocal'>, x: number, z: number, reach: number, out: Deck[], n: number): number {
  for (const t of alive.things) {
    const [sx, sy, sz] = t.size
    if (!t.alive || t === alive.riding || sx * sz < 100 || sy < 4) continue
    const w = alive.where(t)
    if (!w || Math.hypot(w.at[0] - x, w.at[2] - z) - Math.hypot(sx, sz) / 2 >= reach) continue
    const at = alive.placeLocal?.(t, [sx / 2, 0, sz / 2])
    if (!at) continue
    const d = out[n] ??= newDeck(), speed = t.state?.speed ?? 0
    d.of = t; d.rows = outlineKept(t.cells, t.size, () => t.cells); d.turning = 0; d.lives = true
    for (let a = 0; a < 3; a++) { d.at[a] = at[a]; d.vel[a] = w.front[a] * speed }
    for (let a = 0; a < 4; a++) d.rot[a] = w.rot[a]
    n++
  }
  return n
}

/** `v` in the axes of something turned by `q`. */
function into(q: readonly number[], x: number, y: number, z: number, out: Vec3): Vec3 {
  const tx = 2 * (q[2] * y - q[1] * z), ty = 2 * (q[0] * z - q[2] * x), tz = 2 * (q[1] * x - q[0] * y)
  out[0] = x + q[3] * tx + q[2] * ty - q[1] * tz
  out[1] = y + q[3] * ty + q[0] * tz - q[2] * tx
  out[2] = z + q[3] * tz + q[1] * tx - q[0] * ty
  return out
}
const FROM: Vec3 = [0, 0, 0], UP: Vec3 = [0, 0, 0]
/** How high the top of a car is at a place, straight up from the height of the road it stands on (NaN: it is not there). */
export function topOf(d: Deck, x: number, z: number): number {
  into(d.rot, x - d.at[0], 0, z - d.at[2], FROM)
  into(d.rot, 0, 1, 0, UP)
  if (UP[1] < 0.5) return NaN
  for (let i = d.rows.length - 4; i >= 0; i -= 4) {
    const h = (i / 4 + 1 - FROM[1]) / UP[1], lx = FROM[0] + UP[0] * h, lz = FROM[2] + UP[2] * h, r = d.rows
    if (lx >= r[i] && lx < r[i + 1] && lz >= r[i + 2] && lz < r[i + 3]) return h
  }
  return NaN
}
/** How fast a place on it goes. */
export function speedOf(d: Deck, x: number, z: number, out: Vec3): Vec3 {
  out[0] = d.vel[0] - (z - d.at[2]) * d.turning; out[1] = d.vel[1]; out[2] = d.vel[2] + (x - d.at[0]) * d.turning
  return out
}

/** `v` as something turned by `q` has it, in the world's axes. */
const outOf = (q: readonly number[], x: number, y: number, z: number, out: Vec3): Vec3 => into([-q[0], -q[1], -q[2], q[3]], x, y, z, out)
const headed = (q: readonly number[]): number => { const f = outOf(q, 1, 0, 0, [0, 0, 0]); return Math.atan2(f[2], f[0]) }

/**
 * A move about a place on a car that may be going (traverse.ts): the move is made as if the car stood where it was when the
 * move began, and this says where that is in the world by now, and the other way round. About that place it is as exact as
 * the car's own: up a hill and round a bend with it.
 */
export class Ride {
  readonly of: object
  readonly speed: Vec3 = [0, 0, 0]
  /** How far the car has turned since (radians, as a heading does). */
  turn = 0
  private readonly from: Vec3
  private readonly own: Vec3
  private readonly now: Vec3
  private readonly headed: number
  private c = 1
  private s = 0
  constructor(d: Deck, about: Readonly<Vec3>) {
    this.of = d.of; this.from = [...about]; this.now = [...about]; this.headed = headed(d.rot)
    this.own = into(d.rot, about[0] - d.at[0], about[1] - d.at[1], about[2] - d.at[2], [0, 0, 0])
    speedOf(d, about[0], about[2], this.speed)
  }
  /** Where the car has got to. Null: it is not known any more, and stays where it was. */
  goes(d: Deck | null): void {
    if (!d) { this.speed.fill(0); return }
    outOf(d.rot, this.own[0], this.own[1], this.own[2], this.now)
    for (let a = 0; a < 3; a++) this.now[a] += d.at[a]
    speedOf(d, this.now[0], this.now[2], this.speed)
    this.turn = headed(d.rot) - this.headed
    this.c = Math.cos(this.turn); this.s = Math.sin(this.turn)
  }
  /** A place of the move's in the world now, and a place in the world as the move has it. */
  out(p: Readonly<Vec3>): Vec3 { const [x, z] = this.wayOut(p[0] - this.from[0], p[2] - this.from[2]); return [this.now[0] + x, p[1] + this.now[1] - this.from[1], this.now[2] + z] }
  in(p: Readonly<Vec3>): Vec3 { const [x, z] = this.wayIn(p[0] - this.now[0], p[2] - this.now[2]); return [this.from[0] + x, p[1] + this.from[1] - this.now[1], this.from[2] + z] }
  /** The same for a way along the ground. */
  wayOut(x: number, z: number): [number, number] { return [x * this.c - z * this.s, x * this.s + z * this.c] }
  wayIn(x: number, z: number): [number, number] { return [x * this.c + z * this.s, z * this.c - x * this.s] }
}

/**
 * How far a body has been carried by what it stood on, added up since it was put in the world: a place `q` that went along
 * the whole way is at `turned(q) + (x, y, z)` now. Whoever keeps places by it (a shoe held to a roof: character-anim.ts)
 * remembers the one it last saw, and misses nothing however seldom it looks. `vx`, `vz`: how fast it is carried now.
 */
export interface Carried { x: number; y: number; z: number; turn: number; vx: number; vz: number }
export const uncarried = (): Carried => ({ x: 0, y: 0, z: 0, turn: 0, vx: 0, vz: 0 })
/** Adds `dt` seconds of being carried at `speed`, turning at `turning` about where the body is. */
export function carryOn(c: Carried, about: Readonly<Vec3>, speed: Readonly<Vec3>, turning: number, dt: number): void {
  const by = turning * dt, cos = Math.cos(by), sin = Math.sin(by), x = c.x - about[0], z = c.z - about[2]
  c.x = x * cos - z * sin + about[0] + speed[0] * dt; c.z = x * sin + z * cos + about[2] + speed[2] * dt
  c.y += speed[1] * dt; c.turn += by; c.vx = speed[0]; c.vz = speed[2]
}

/** What of a car's outline stands between two heights over its road: a rectangle in its own axes, or null for nothing. */
export function bandOf(rows: Float32Array, lo: number, hi: number, out: [number, number, number, number]): typeof out | null {
  let any = false
  for (let y = Math.max(0, Math.floor(lo)); y < hi && y * 4 < rows.length; y++) {
    const i = y * 4
    if (rows[i + 1] <= rows[i]) continue
    if (!any) { out[0] = rows[i]; out[1] = rows[i + 1]; out[2] = rows[i + 2]; out[3] = rows[i + 3]; any = true; continue }
    out[0] = Math.min(out[0], rows[i]); out[1] = Math.max(out[1], rows[i + 1]); out[2] = Math.min(out[2], rows[i + 2]); out[3] = Math.max(out[3], rows[i + 3])
  }
  return any ? out : null
}

/** How far a body of `radius` at (`lx`, `lz`), in a car's own axes, has to go to be out of a rectangle of it: into `out`, and whether it is in it at all. */
export function outOfBand(band: readonly [number, number, number, number], lx: number, lz: number, radius: number, out: [number, number]): boolean {
  const ex = lx - Math.max(band[0], Math.min(band[1], lx)), ez = lz - Math.max(band[2], Math.min(band[3], lz)), d = Math.hypot(ex, ez)
  if (d >= radius) return false
  if (d > 1e-4) { out[0] = ex / d * (radius - d); out[1] = ez / d * (radius - d); return true }
  // (Right inside it: out by the side it is nearest to.)
  const sides = [lx - band[0], band[1] - lx, lz - band[2], band[3] - lz], least = Math.min(...sides), side = sides.indexOf(least), by = least + radius
  out[0] = side === 0 ? -by : side === 1 ? by : 0; out[1] = side === 2 ? -by : side === 3 ? by : 0
  return true
}

export interface Decks {
  /** Asks what is round a place now: everything below is of that. `ahead`: how much later (seconds) it is to be of. */
  look(near: DecksNear | null, at: readonly number[], reach: number, ahead: number): void
  readonly some: boolean
  /** What holds a body up whose feet are at a place: its top no more than `up` over them and `down` under them. */
  under(x: number, y: number, z: number, up: number, down: number): Deck | null
  /** The one a place is on or in, a cell and a half round it counted. */
  at(x: number, y: number, z: number): Deck | null
  /** Whether a car stops somebody whose feet are at a place and who goes along `(dx, dz)` (a unit way over the ground): what is
   * before them and as near as they are thick, and stands higher than they step up. */
  stops(x: number, y: number, z: number, dx: number, dz: number): boolean
  /** One of an earlier look, as it is now. */
  again(of: object): Deck | null
  /** How much higher an eye `off` from a head has to be to see somebody over the cars between (cells): none for what it
   * cannot rise over, a van or a tram, nor for the one they stand on. */
  hides(head: readonly number[], off: readonly number[], on: Deck | null): number
  /** The cells ahead with those of the cars among them (`Columns`). */
  over(columns: Columns): Columns
  /** The cars in the words of `bodies_drawn_cars` (drawn.rs `DRAWN_HEAD`), for a core that steps none itself. */
  words(): Float32Array<ArrayBuffer>
}

/** The most cars there are to a body at once, and the most rows of one (drawn.rs `DRAWN_MOST`, `DRAWN_ROWS_MOST`): told one more, the core takes none. */
const MOST = 32, ROWS_MOST = 96
/** The eye over the cars: how far down a body it is to see, how clear of a roof it looks, and the most it rises for one (cells). */
const EYE_OVER = { chest: 6, clear: 1.5, most: 12 } as const
/** What stops somebody: what comes so near their middle (cells), higher over their feet than they step up and lower than their head. */
const STOPS = { round: 3.5, step: 4, head: 17 } as const
const BAND: [number, number, number, number] = [0, 0, 0, 0], OUT: [number, number] = [0, 0]
const SLACK = [[0, 0], [1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]] as const
export function createDecks(): Decks {
  const found: Deck[] = []
  let count = 0, kept = new Uint32Array(0)
  const list = () => found.slice(0, count)
  return {
    get some() { return count > 0 },
    look(near, at, reach, ahead) {
      count = near ? near(at[0], at[2], reach, found) : 0
      // The nearest of them, by their sides and not their middles: a bus stood on is nearer than a car beside it.
      if (count > MOST || found.some((d, i) => i < count && d.rows.length > ROWS_MOST * 4)) {
        const off = (d: Deck) => Math.hypot(d.at[0] - at[0], d.at[2] - at[2]) - halfOf(d.rows)
        const best = found.slice(0, count).filter((d) => d.rows.length <= ROWS_MOST * 4).map((d) => [off(d), d] as const).sort((a, b) => a[0] - b[0]).slice(0, MOST)
        const rest = found.filter((d) => !best.some((b) => b[1] === d))
        found.length = 0; found.push(...best.map((b) => b[1]), ...rest); count = best.length
      }
      if (ahead > 0) for (let i = 0; i < count; i++) {
        const d = found[i]
        for (let a = 0; a < 3; a++) d.at[a] += d.vel[a] * ahead
        if (d.turning) {
          // (A heading goes clockwise from above, and a quaternion about the vertical the other way.)
          const half = -d.turning * ahead / 2, s = Math.sin(half), c = Math.cos(half), [x, y, z, w] = d.rot
          d.rot[0] = c * x + s * z; d.rot[1] = c * y + s * w; d.rot[2] = c * z - s * x; d.rot[3] = c * w - s * y
        }
      }
    },
    under(x, y, z, up, down) {
      let best: Deck | null = null, high = -Infinity
      for (let i = 0; i < count; i++) {
        const top = found[i].at[1] + topOf(found[i], x, z)
        if (top <= y + up && top >= y - down && top > high) { best = found[i]; high = top }
      }
      return best
    },
    at(x, y, z) {
      for (const [dx, dz] of SLACK) for (let i = 0; i < count; i++) {
        const top = found[i].at[1] + topOf(found[i], x + dx, z + dz)
        if (y <= top + 1.5 && y >= found[i].at[1] - 1) return found[i]
      }
      return null
    },
    stops(x, y, z, dx, dz) {
      for (let i = 0; i < count; i++) {
        const d = found[i], half = halfOf(d.rows) * 1.42 + STOPS.round
        if (Math.abs(d.at[0] - x) > half || Math.abs(d.at[2] - z) > half) continue
        into(d.rot, x - d.at[0], y - d.at[1], z - d.at[2], FROM)
        const band = bandOf(d.rows, FROM[1] + STOPS.step, FROM[1] + STOPS.head, BAND)
        if (!band || !outOfBand(band, FROM[0], FROM[2], STOPS.round, OUT)) continue
        // (Only what is before them: a car beside them they run along.)
        into(d.rot, dx, 0, dz, UP)
        if (OUT[0] * UP[0] + OUT[1] * UP[2] < -0.3) return true
      }
      return false
    },
    again: (of) => { for (let i = 0; i < count; i++) if (found[i].of === of) return found[i]; return null },
    hides(head, off, on) {
      const n = Math.ceil(Math.hypot(off[0], off[2]) / 3)
      let most = 0
      for (let i = 0; i < count; i++) {
        const d = found[i]
        if (d === on) continue
        for (let k = Math.ceil(n * 0.2); k <= n; k++) {
          // From the chest: over the bonnet with only a head to see over it is no view of anybody.
          const t = k / n, top = d.at[1] + topOf(d, head[0] + off[0] * t, head[2] + off[2] * t) + EYE_OVER.clear
          const more = (top - (head[1] - EYE_OVER.chest) * (1 - t)) / t - head[1] - off[1]
          if (more > EYE_OVER.most) { most = 0; break }
          if (more > most) most = more
        }
      }
      return most
    },
    over: (columns) => (x, y0, z, dx, dz, steps, lanes, gap) => {
      const cells = columns(x, y0, z, dx, dz, steps, lanes, gap)
      if (!cells || !count) return cells
      const n = steps * lanes * 3, far = Math.hypot(steps, lanes / 2) * gap
      let out: Uint32Array | null = null
      for (const d of list()) {
        const half = halfOf(d.rows)
        if (Math.hypot(d.at[0] - x, d.at[2] - z) > far + half * 1.42) continue
        if (d.at[1] > y0 + 96 || d.at[1] + d.rows.length / 4 + half < y0) continue
        if (!out) { if (kept.length < n) kept = new Uint32Array(n); out = kept.subarray(0, n); out.set(cells.subarray(0, n)) }
        for (let lane = 0; lane < lanes; lane++) {
          const aside = (lane - (lanes - 1) / 2) * gap
          for (let step = 0; step < steps; step++) {
            const px = x + dx * step * gap - dz * aside, pz = z + dz * step * gap + dx * aside, top = topOf(d, px, pz)
            if (Number.isNaN(top)) continue
            // (A cell of the look is stood in where its middle is. It is as good as solid down to its road: nobody goes under.)
            const lo = Math.max(0, Math.ceil(d.at[1] - y0 - 0.5)), hi = Math.min(96, Math.round(d.at[1] + top - y0))
            for (let b = lo; b < hi; b++) out[(lane * steps + step) * 3 + (b >> 5)] |= 1 << (b & 31)
          }
        }
      }
      return out ?? cells
    },
    words() {
      const cars = list(), out = new Float32Array(cars.reduce((n, d) => n + 12 + d.rows.length, 0))
      let at = 0
      for (const d of cars) { out.set(wordsOf(d), at); out.set(d.rows, at + 12); at += 12 + d.rows.length }
      return out
    },
  }
}
/** The head of a car's words (drawn.rs `DRAWN_HEAD`); its rows come after. */
export const wordsOf = (d: Pick<Deck, 'at' | 'rot' | 'vel' | 'turning' | 'rows'>): number[] => [...d.at, ...d.rot, ...d.vel, d.turning, d.rows.length / 4]

// Going over, up and across what stands in the way on foot (#2498).
//
// The body's legs and its fall are the core's (person.ts). For as long as a move lasts the way it goes is this file's:
// it reads the cells ahead (`world_columns`), picks a move that fits them, and takes the body along that move's own
// recorded way, bent so that the hands meet the real edge and the feet the real floor. What it looks like is the
// recording's (`Take`); here is only where the body is, how far into the recording it is, and what each hand holds.
//
// What stands ahead may be a car, and going (decks.ts): a move about one is made as if it stood, and goes with it.
//
// Lengths are cells, times seconds. A move is told in its edge's own frame: `f` into the wall, `u` up from the edge's
// top, `r` to the right. The body's place is where its feet would be if it stood (its hips less how high they stand).
import { Ride, speedOf, type Deck, type Decks } from './decks.ts'
import { SEA } from './swim.ts'

export type Vec3 = [number, number, number]
/** What the core says stands ahead: three words a column (`world_columns`), or null where it cannot say. */
export type Columns = (x: number, y0: number, z: number, dx: number, dz: number, steps: number, lanes: number, gap: number) => Uint32Array | null

export type TakeName =
  | 'vaultSpeed' | 'vaultKong' | 'vaultStep' | 'mantleRun' | 'mantleHigh' | 'wallClimb'
  | 'ledgeHang' | 'ledgeClimb' | 'ledgeHop' | 'shimmyL' | 'shimmyR' | 'wallUp'
  | 'dropRoll' | 'landHeavy' | 'leap' | 'slide' | 'hoodSlide'

/** How a take is told to the others in a world (act.ts): by its place here. New ones go at the end. */
export const TOLD_TAKES: readonly TakeName[] = ['vaultSpeed', 'vaultKong', 'vaultStep', 'mantleRun', 'mantleHigh', 'wallClimb', 'ledgeHang', 'ledgeClimb', 'ledgeHop', 'shimmyL', 'shimmyR', 'wallUp', 'dropRoll', 'landHeavy', 'leap', 'slide', 'hoodSlide']

/** One hand's hold in a recording: which, from when to when, and where over the edge (`f`, `r`). */
export interface Grip { readonly right: boolean; readonly from: number; readonly to: number; readonly f: number; readonly r: number }
/** A recording as the page needs it: the way the body goes in it, and when it touches what. */
export interface Take {
  readonly seconds: number
  readonly hz: number
  /** `f, u, r` of the body's place at each sample, from the edge it was recorded at (a move with no edge: from where it starts). */
  readonly way: Float32Array
  /** When the first hand is on the edge, and when the feet are down past it. */
  readonly plant: number
  readonly land: number
  /** How deep what it was recorded over is, and where the floor it was recorded on lies from its edge (`u`, below 0). */
  readonly depth: number
  readonly floor: number
  /** Whether it comes down past what it goes over, not on top of it. */
  readonly past: boolean
  readonly grips: readonly Grip[]
  /** A landing: when in it the feet meet the ground. A slide or a roll: from when to when it is right down. */
  readonly down?: number
  readonly low?: readonly [number, number]
}
export type Takes = Partial<Record<TakeName, Take>>

/** What a hand is on: a place in the world, and how much of the hand is there (0 to 1). */
export interface Hold { readonly at: Vec3; readonly weight: number }
/** The body for one frame of a move. */
export interface Posed {
  readonly feet: Vec3
  readonly yaw: number
  readonly take: TakeName
  /** How far into the recording it is (seconds). */
  readonly t: number
  readonly left: Hold | null
  readonly right: Hold | null
  readonly speed: Vec3
}
/** How a move lets the body go: how fast, whether its feet are on something, which way it then faces, and where its feet are (left out: where they were). */
export interface Ends { readonly speed: Vec3; readonly grounded: boolean; readonly yaw: number; readonly feet?: Vec3 }

export interface Asks {
  /** The body's place, how fast it goes, and which way it faces (0 north, a quarter turn east). */
  readonly feet: Readonly<Vec3>
  readonly speed: Readonly<Vec3>
  readonly yaw: number
  /** Which way the player asks to go along the ground (a unit way), or null for nowhere. */
  readonly wish: readonly [number, number] | null
  readonly jump: boolean
  readonly pressed: boolean
  readonly crouch: boolean
  readonly off: boolean
  /** The fastest the legs take it. */
  readonly top: number
  /** How high the sea stands, for a body that swims in it (swim.ts). Left out for any other. */
  readonly water?: number
}

const STEPS = 72, LANES = 9, MIDDLE = 4, DOWN = 44, ROWS = 96
/** What the legs step up by themselves, and what a standing body needs over its feet. */
const STEP_UP = 4, STANDS = 18
/** How far behind the body the look for something overhead begins: it may stand well under it. */
const BACK = 16
/** The heights of what each move goes over or onto (over the feet). */
export const REACH = { hop: 7.5, vault: 13, mantle: 20.5, climb: 32 } as const
/** Out of the sea (#2372): how high a top is counted from the waterline, for a swimmer's feet are 14 cells under it. `least`: the lowest
 * taken by the hands, a ledge under water that a swimmer's legs do not reach; `deep`: how far under the feet may be, for a head that is
 * out; `ahead`: how far off a face is looked for, and `near`: taken hold of; `kick`: how fast the body comes up (cells a second). */
const SWIMMER = { least: -8, deep: 17, ahead: 14, near: 7, kick: 36 } as const
/** The deepest thing gone over without a foot on it, and how much room its top needs over it. */
const VAULT_DEEP = 9, TUCKED = 11
/** Where the body hangs from its hands: how far its place is under them, and how far out from the face. */
export const HANGS = { under: 20.5, out: 3.6 } as const
/** How far up a hand finds the next hold: by itself, and when the player leaps for it. */
const HOP = { least: 5, most: 16, leap: 23 } as const
/** Hand over hand on a bare wall, and along it (cells a second); how long bare hands hold there (seconds), and how fast a ledge rests them. */
export const WALL = { up: 13, down: 16, along: 11, grip: 11, rest: 3 } as const
const PULL = 98
/** How far down a slide or a roll follows the ground at once: further than this it is in the air (cells). */
const FOLLOWS_DOWN = 6
/** The part of a body that is never in anything, whatever its limbs do: its chest, over its place (cells). */
const CHEST = { from: 11, to: 15 } as const, CHEST_ROWS = (1 << (CHEST.to - CHEST.from)) - 1
/** How long the hands leave be what did not hold them, a move something stopped or one over in under half a second (seconds). */
const BALKS = 0.6
/** Space held on after a move asks for no other for this long: back on its feet it runs a few steps first. Held down along
 *  parked cars it leapt, vaulted and rolled without a step between (#2590). Pressed again, the next one comes at once. */
const RESTS = 0.5
/** Moves of one step, which it goes on from in its stride. */
const SMALL: ReadonlySet<string> = new Set(['vaultStep', 'mantleRun'])

/** A slide: how fast one has to be going, what the drop to the ground adds, the most it comes to down a hill, what the ground takes of it
 * (cells a second, a second), when it is over, and how quickly it is steered (radians a second). */
const SLIDE = { from: 48, push: 8, most: 125, drag: 33, stops: 26, steers: 1.1 } as const
/** How much quicker than recorded a body pulls itself up onto something, and how fast it sets off from there (cells a second); `run`: from
 * up a low thing that it took at a run. */
const PULLS = { pushed: 1.45, idle: 1.2, off: 26, run: 50 }

/** How hard the ground has to be met for a landing of its own (cells a second). */
const HARD = 68
/**
 * Coming round to a wall in the air, before a heavy landing beside it (#2962): over how long, how long before the feet are down that is
 * done (seconds), and by how much at most. `reach`, `wide`: how far ahead of its place and to each side the landing's own crouch gets;
 * `low`, `high`: between which heights over the floor; `near`: how much of the wall says which way it runs, to each side; `off`: how far
 * from that line a cell may be and still be the same wall (cells).
 */
const ROUND = { over: 0.4, holds: 0.1, most: 50 * Math.PI / 180, least: 3 * Math.PI / 180, reach: 8, wide: 3, low: 5, high: 17, near: 8, off: 2 } as const
/** How far over the ground a falling body feels it (cells). */
const FELT = 2

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const smooth = (u: number) => { const x = clamp(u, 0, 1); return x * x * (3 - 2 * x) }
const wrap = (a: number) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2
const yawOf = (way: readonly [number, number]) => Math.atan2(way[0], -way[1])

/** The cells ahead of a body, as one look at them found them. Heights are from the floor its feet are on. */
export class Section {
  private readonly bits = new Uint32Array(STEPS * LANES * 3)
  private base = 0
  x = 0; z = 0; floor = 0; dx = 0; dz = -1
  /** Looks from `at` along a unit way. False where nothing can be said. */
  look(columns: Columns, at: readonly number[], dx: number, dz: number, base = -DOWN): boolean {
    this.x = at[0]; this.z = at[2]; this.floor = Math.round(at[1]); this.dx = dx; this.dz = dz; this.base = base
    const found = columns(at[0], this.floor + base, at[2], dx, dz, STEPS, LANES, 1)
    if (!found || found.length < this.bits.length) return false
    this.bits.set(found.subarray(0, this.bits.length))
    return true
  }
  solid(lane: number, step: number, h: number): boolean {
    const n = h - this.base
    if (n < 0 || n >= ROWS || step < 0 || step >= STEPS || lane < 0 || lane >= LANES) return false
    return (this.bits[(lane * STEPS + step) * 3 + (n >> 5)] >>> (n & 31) & 1) === 1
  }
  /** Whether nothing stands from `lo` up to (not with) `hi`. */
  clear(lane: number, step: number, lo: number, hi: number): boolean {
    for (let h = lo; h < hi; h++) if (this.solid(lane, step, h)) return false
    return true
  }
  /** The top of the first thing met going down from `from` to `to`, or NaN. Inside something, NaN as well. */
  top(lane: number, step: number, from: number, to: number): number {
    if (this.solid(lane, step, from)) return NaN
    for (let h = from; h > to; h--) if (this.solid(lane, step, h - 1)) return h
    return NaN
  }
  /** Whether a body with its feet there has its chest in something. */
  chestIn(feet: Readonly<Vec3>): boolean {
    const x = feet[0] - this.x, z = feet[2] - this.z, step = Math.floor(x * this.dx + z * this.dz + 0.5), lane = MIDDLE + Math.round(z * this.dx - x * this.dz), h = Math.round(feet[1] - this.floor)
    return !this.clear(lane, step, h + CHEST.from, h + CHEST.to)
  }
  /** A place `step` ahead and `aside` to the right, `h` over the floor. */
  place(step: number, aside: number, h: number): Vec3 {
    return [this.x + this.dx * step - this.dz * aside, this.floor + h, this.z + this.dz * step + this.dx * aside]
  }
}

/** Something in the way: its near top edge, and what is past it. */
export interface Edge {
  /** Its near face, how high its top is over the feet, and how deep that top is before it ends. */
  readonly ahead: number
  readonly rise: number
  readonly depth: number
  /** How high the floor past it is over the feet, or NaN: something taller stands there, or nothing is known. */
  readonly beyond: number
  /** How much room is over its top (up to a standing body's). */
  readonly room: number
  /** How much higher than its edge it is where somebody up on it stands: a car's roof is, over its flank. */
  readonly up: number
  /** The edge itself in the world, and the way square into the face. */
  readonly at: Vec3
  readonly into: [number, number]
}
/** Where the floor falls away: how far ahead, and by how much (Infinity past what the look sees). */
export interface Drop { readonly ahead: number; readonly fall: number }

/** The way square into the face that stands `ahead`, from how far off it is in the lanes to each side. */
function square(s: Section, ahead: number, h: number): [number, number] | null {
  let n = 0, sx = 0, sy = 0, sxy = 0, sxx = 0
  for (let lane = 0; lane < LANES; lane++) {
    let at = -1
    for (let step = Math.max(0, ahead - 9); step <= ahead + 9; step++) if (s.solid(lane, step, h)) { at = step; break }
    if (at < 0) continue
    const x = lane - MIDDLE
    n++; sx += x; sy += at; sxy += x * at; sxx += x * x
  }
  if (n < 4) return null
  const m = (n * sxy - sx * sy) / (n * sxx - sx * sx), long = Math.hypot(1, m)
  // Into the face: the way looked, less how much further off it is to the right.
  return [(s.dx + s.dz * m) / long, (s.dz - s.dx * m) / long]
}

/** The first thing ahead that a step does not take, or where the floor ends before it: whichever comes first. */
export function readAhead(s: Section, reach = STEPS - 1): { edges: Edge[]; drop: Drop | null } {
  let ground = 0
  for (let step = 1; step <= reach; step++) {
    if (!s.clear(MIDDLE, step, ground + STEP_UP, ground + 17)) return { edges: edgesAt(s, step, ground), drop: null }
    const top = s.top(MIDDLE, step, ground + STEP_UP, -DOWN)
    if (Number.isNaN(top) || top < ground - STEP_UP) {
      // (A crack or a grate narrower than a foot is no end of the floor.)
      const past = s.top(MIDDLE, step + 3, ground + STEP_UP, -DOWN)
      if (past >= ground - STEP_UP) continue
      return { edges: [], drop: { ahead: step, fall: Number.isNaN(top) ? Infinity : ground - top } }
    }
    ground = top
  }
  return { edges: [], drop: null }
}

/** Every top the face at `step` has within a climber's reach, from `least` over the ground, lowest first. */
function edgesAt(s: Section, step: number, ground: number, least: number = STEP_UP): Edge[] {
  const edges: Edge[] = []
  for (let h = ground + least; h <= ground + REACH.climb; h++) {
    // (An edge may lie a little behind the first thing met, as a sill over a kerb, or stand out over it, as a ledge does.)
    let at = -1
    for (let i = -Math.min(5, step - 1); i < 4 && at < 0; i++) if (s.solid(MIDDLE, step + i, h - 1) && !s.solid(MIDDLE, step + i, h) && !s.solid(MIDDLE, step + i - 1, h - 1)) at = step + i
    if (at < 0 || !s.clear(MIDDLE, at, h, h + 5) || !s.clear(MIDDLE, at - 1, h - 1, h + 5)) continue
    let depth = 1, level = h
    const levels = [h]
    while (at + depth < STEPS - 6) {
      const top = s.top(MIDDLE, at + depth, level + 3, level - 4)
      if (Number.isNaN(top)) break
      level = top; depth++; levels.push(top)
    }
    let room = STANDS
    for (let i = 0; i < Math.min(depth, 6); i++) for (let up = 0; up < room; up++) if (s.solid(MIDDLE, at + i, levels[i] + up)) room = up
    const past = at + depth, blocked = s.solid(MIDDLE, past, level + 3)
    const beyond = blocked ? NaN : s.top(MIDDLE, Math.min(STEPS - 1, past + 3), level + 2, -DOWN)
    const into = square(s, at, h - 1)
    if (!into) continue
    edges.push({ ahead: at, rise: h, depth, beyond, room, up: Math.max(0, ...levels.slice(2, 6).map((v) => v - h)), at: s.place(at, 0, h), into })
    h += 4
  }
  return edges
}

/** Whether the body has room for it over an edge `wide` lanes to each side, from `lo` over the top, as far as `to` past the face. */
function roomOver(s: Section, edge: Edge, lo: number, hi: number, to: number, wide = 2): boolean {
  for (let lane = MIDDLE - wide; lane <= MIDDLE + wide; lane++) for (let step = Math.max(0, edge.ahead - 1); step <= Math.min(STEPS - 1, edge.ahead + to); step++) if (!s.clear(lane, step, edge.rise + lo, edge.rise + hi)) return false
  return true
}

/** Whether a body that goes over an edge has room where it comes down past it, and to be up on its feet there. */
function comesDown(s: Section, edge: Edge, take: Take): boolean {
  const down = Math.ceil(edge.depth + Math.max(2, wayAt(take, take.land)[0] - take.depth)), floor = Number.isFinite(edge.beyond) ? edge.beyond : edge.rise - 5
  for (let a = -1; a <= 1; a++) for (let i = edge.depth + 1; i <= down + 2; i++) if (!s.clear(MIDDLE + a, Math.min(STEPS - 1, edge.ahead + i), i < down - 2 ? edge.rise + 1 : floor + 5, Math.max(edge.rise + TUCKED, floor + STANDS))) return false
  return true
}

/** The recording's place at `t`: `f`, `u`, `r` from its edge. */
export function wayAt(take: Take, t: number): Vec3 {
  const n = take.way.length / 3, x = clamp(t * take.hz, 0, n - 1), i = Math.min(n - 2, Math.floor(x)), k = x - i, w = take.way
  return [0, 1, 2].map((a) => w[i * 3 + a] + (w[i * 3 + 3 + a] - w[i * 3 + a]) * k) as Vec3
}

/** Which recording takes a body going `speed` over or onto an edge, best first. */
export function movesFor(edge: Edge, speed: number): TakeName[] {
  const { rise, depth, beyond, room } = edge
  if (rise <= STEP_UP) return []
  const over = Number.isFinite(beyond) || (Number.isNaN(beyond) && room >= STANDS && depth <= VAULT_DEEP)
  if (over && depth <= VAULT_DEEP && rise <= REACH.vault && rise >= 5 && room >= TUCKED) {
    // (Every other wall is taken with both hands, by where it stands, so that a row of them is not one move over and over.)
    const both = (Math.floor(edge.at[0] / 40) + Math.floor(edge.at[2] / 40)) % 2 === 0
    if (speed >= 42) return both ? ['vaultKong', 'vaultSpeed', 'vaultStep'] : ['vaultSpeed', 'vaultKong', 'vaultStep']
    return ['vaultStep', 'vaultSpeed']
  }
  if (over && depth > VAULT_DEEP && depth <= 22 && rise >= 7 && rise <= REACH.vault && speed >= 45 && room >= 12) return ['hoodSlide', 'mantleRun']
  // Onto it: it has to be stood on.
  if (room < STANDS || (depth < 4 && Number.isNaN(beyond))) return []
  if (rise <= REACH.vault) return ['mantleRun', 'mantleHigh']
  if (rise <= REACH.mantle) return ['mantleHigh', 'wallClimb']
  return rise <= REACH.climb ? ['wallClimb', 'mantleHigh'] : []
}

/** Which recording takes a swimmer onto an edge, best first. The waterline says whether it is in reach, and how far the feet are under it how the body gets up. */
export function movesFromWater(edge: Edge, feetUnder: number): TakeName[] {
  if (edge.rise > REACH.climb || edge.room < STANDS || (edge.depth < 4 && Number.isNaN(edge.beyond))) return []
  const all = edge.rise + feetUnder
  return all <= REACH.vault ? ['mantleRun', 'mantleHigh'] : all <= REACH.mantle ? ['mantleHigh', 'wallClimb'] : ['wallClimb', 'mantleHigh']
}

/** What is done down on the ground. */
const LOW: ReadonlySet<string> = new Set(['dropRoll', 'landHeavy', 'slide'])
interface Move { step(dt: number, asks: Asks): Posed | Ends }
export const isEnd = (p: Posed | Ends): p is Ends => 'grounded' in p

/** Goes along a recording over a real edge. `sets`: from so far into it, where the body is brought to its place there first. */
function overEdge(name: TakeName, take: Take, edge: Edge, asks: Asks, sets?: number): Move {
  const { into, at } = edge, right: [number, number] = [-into[1], into[0]]
  const dx = asks.feet[0] - at[0], dz = asks.feet[2] - at[2]
  const from: Vec3 = [dx * into[0] + dz * into[1], asks.feet[1] - at[1], dx * right[0] + dz * right[1]]
  // Set off as near to the edge as the body already is, and no later than leaves the hands time to get there.
  const last = Math.max(0, take.plant - 0.12)
  let t = sets ?? 0
  if (sets === undefined) while (t < last && wayAt(take, t)[0] < from[0]) t += 1 / 120
  const began = t, first = wayAt(take, t), off = from.map((v, a) => v - first[a]) as Vec3
  const entry = Math.hypot(asks.speed[0], asks.speed[2])
  const own = Math.hypot(...[0, 2].map((a) => (wayAt(take, t + 0.05)[a] - wayAt(take, t)[a]) / 0.05))
  const haste = clamp(entry / Math.max(own, 12), 0.8, 1.3)
  // The floor it comes down on, from the edge: the recording is lifted or let down by what this one differs from its own.
  const floor = take.past ? edge.beyond - edge.rise : edge.up, lower = take.past ? floor - take.floor : floor
  const deeper = take.past ? Math.max(0, edge.depth - take.depth) : 0
  // Further down past it than the recording lands, the body is let go into the air: the fall is the core's.
  const falls = take.past && !(lower >= -5)
  const yaw0 = asks.yaw, turn = wrap(yawOf(into) - yaw0)
  const place = (t: number): Vec3 => {
    const w = wayAt(take, t), back = 1 - smooth((t - began) / Math.max(0.05, take.plant - began)), on = smooth((t - take.plant) / Math.max(0.05, take.land - take.plant))
    const f = w[0] + off[0] * back + deeper * on, u = w[1] + off[1] * back + (falls ? 0 : lower * on), r = w[2] + off[2] * back
    return [at[0] + into[0] * f + right[0] * r, at[1] + u, at[2] + into[1] * f + right[1] * r]
  }
  const hold = (hand: boolean): Hold | null => {
    for (const g of take.grips) {
      if (g.right !== hand) continue
      const weight = smooth((t - g.from + 0.12) / 0.12) * smooth((g.to + 0.1 - t) / 0.1)
      if (weight > 0) return { at: [at[0] + into[0] * g.f + right[0] * g.r, at[1], at[2] + into[1] * g.f + right[1] * g.r], weight }
    }
    return null
  }
  let was = place(t), speed: Vec3 = [...asks.speed]
  const lets = falls ? Math.max(take.plant + 0.05, ...take.grips.map((g) => g.to)) : take.land
  return {
    step(dt, asks) {
      // Up to the edge at the pace it came with. Up onto something the recording takes its time: pushed on, it is played quicker.
      const met = smooth((t - began) / Math.max(0.05, take.plant - began)), pushes = take.past || name === 'mantleRun' ? 1 : asks.wish ? PULLS.pushed : PULLS.idle
      t += dt * (haste + (pushes - haste) * met)
      const now = place(t)
      if (dt > 0) speed = now.map((v, a) => (v - was[a]) / dt) as Vec3
      was = now
      if (t >= lets || t >= take.seconds) {
        // On at the pace it came with, the way the player now asks for if that is not back over it.
        const way = asks.wish && asks.wish[0] * into[0] + asks.wish[1] * into[1] > 0.2 ? asks.wish : into
        // (Over something it keeps its run. Up on something it has stopped, and sets off from there.)
        const kept = take.past ? entry * 0.94 : Math.min(entry, name === 'mantleRun' ? PULLS.run : PULLS.off)
        const pace = asks.wish ? clamp(Math.max(kept, Math.hypot(speed[0], speed[2])), 0, asks.top) : Math.min(entry, 12)
        return { speed: [way[0] * pace, falls ? speed[1] : 0, way[1] * pace], grounded: !falls, yaw: yawOf(falls ? into : way), feet: falls ? undefined : [now[0], at[1] + floor, now[2]] }
      }
      return { feet: now, yaw: yaw0 + turn * smooth((t - began) / Math.max(0.05, (take.plant - began) * 0.8)), take: name, t, left: hold(false), right: hold(true), speed }
    },
  }
}

/** Up out of the sea onto an edge: a kick up the face to where the recording has a body that is as near to it, and on with that from there. */
function outOfWater(name: TakeName, take: Take, edge: Edge, asks: Asks): Move {
  const { into, at } = edge, from: Vec3 = [...asks.feet], dx = from[0] - at[0], dz = from[2] - at[2]
  const f = dx * into[0] + dz * into[1], r = dz * into[0] - dx * into[1]
  let sets = 0
  while (sets < take.land * 0.6 && wayAt(take, sets)[0] < f) sets += 1 / 120
  const w = wayAt(take, sets), to: Vec3 = [at[0] + into[0] * w[0] - into[1] * r, Math.max(from[1], at[1] + w[1]), at[2] + into[1] * w[0] + into[0] * r]
  const on = overEdge(name, take, edge, { ...asks, feet: to, speed: [0, 0, 0], yaw: yawOf(into) }, sets), turn = wrap(yawOf(into) - asks.yaw)
  const seconds = Math.max(0.2, Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) / SWIMMER.kick)
  let t = 0, was = from
  return {
    step(dt, asks) {
      const left = seconds - t
      t += dt
      if (t >= seconds) return on.step(dt - Math.max(0, left), asks)
      const k = smooth(t / seconds), feet = from.map((v, a) => v + (to[a] - v) * k) as Vec3, speed = (dt > 0 ? feet.map((v, a) => (v - was[a]) / dt) : [0, 0, 0]) as Vec3
      was = feet
      const first = on.step(0, asks) as Posed, held = (h: Hold | null) => h && { at: h.at, weight: h.weight * k }
      return { ...first, feet, yaw: yawOf(into) - turn * (1 - k), left: held(first.left), right: held(first.right), speed }
    },
  }
}

/** Whether a move has room for the body all the way, gone through beforehand as it is about to be. */
function fits(s: Section, move: Move, asks: Asks): boolean {
  let out = s.chestIn(asks.feet)
  for (let i = 0; i < 120; i++) {
    const p = move.step(1 / 30, asks), shut = !!p.feet && s.chestIn(p.feet)
    // (Out of something it is in already it may go.)
    if (shut && !out) return false
    out &&= shut
    if (isEnd(p)) return true
  }
  return true
}

/** Through the air from one place to another, the recording spread over the flight. */
function flight(name: TakeName, take: Take | undefined, from: Readonly<Vec3>, to: Vec3, up: number, yaw0: number, pull: number): Move {
  // The time it takes to come down to there, having gone up at `up`.
  const fall = from[1] - to[1], seconds = (up + Math.sqrt(Math.max(0, up * up + 2 * pull * fall))) / pull
  const along: [number, number] = [(to[0] - from[0]) / seconds, (to[2] - from[2]) / seconds], turn = wrap(yawOf(along) - yaw0)
  let t = 0
  return {
    step(dt, asks) {
      t += dt
      const speed: Vec3 = [along[0], up - pull * t, along[1]]
      if (t >= seconds) {
        const pace = asks.wish ? Math.min(asks.top, Math.hypot(...along)) : 20, long = Math.hypot(...along) || 1
        return { speed: [along[0] / long * pace, 0, along[1] / long * pace], grounded: true, yaw: yaw0 + turn, feet: to }
      }
      const at: Vec3 = [from[0] + along[0] * t, from[1] + up * t - pull / 2 * t * t, from[2] + along[1] * t]
      return { feet: at, yaw: yaw0 + turn * smooth(t / 0.15), take: name, t: take ? take.plant + (take.land - take.plant) * (t / seconds) : t, left: null, right: null, speed }
    },
  }
}

/** Where a leap over a drop comes down: the near edge of the next floor within the body's leap, and how fast it goes up. */
export function landing(s: Section, drop: Drop, speed: number, jump: number, pull = PULL): { to: Vec3; up: number } | null {
  let best: { to: Vec3; up: number } | null = null
  for (const up of [jump * 0.8, jump, jump * 1.15]) {
    for (let step = drop.ahead + 4; step < STEPS - 4; step++) {
      // (Higher than a jump's own height is caught by the hands, not the feet.)
      const h = s.top(MIDDLE, step, Math.floor(up * up / (2 * pull)) - 1, -DOWN)
      if (Number.isNaN(h) || h < -30) continue
      if (![-2, 0, 2].every((a) => Math.abs(s.top(MIDDLE + a, step + 3, h + 4, h - 5) - h) <= 4)) continue
      if (!s.clear(MIDDLE, step + 3, h + 4, h + STANDS)) continue
      const to = step + 4, seconds = (up + Math.sqrt(Math.max(0, up * up - 2 * pull * h))) / pull, needs = to / seconds
      if (needs > Math.max(speed, 30) * 1.18 || needs < speed * 0.55) break
      // Nothing may stand in the way there, from the knees to the head.
      const shut = Array.from({ length: to }, (_, i) => i + 1).some((i) => { const t = i / needs, y = Math.round(up * t - pull / 2 * t * t); return [-1, 0, 1].some((a) => !s.clear(MIDDLE + a, i, Math.max(y, h) + 5, Math.max(y, h) + STANDS)) })
      if (shut) return null
      best = { to: s.place(to, 0, h), up }
      return best
    }
  }
  return best
}

/**
 * How far round a body that lands heavily at `at` has to be for its crouch to go along the wall there and not into it (radians, to the
 * right), or 0: nothing in its reach, no one wall, or something else where it would turn to.
 */
export function roundTo(columns: Columns, at: Readonly<Vec3>, yaw: number): number {
  const rows = (1 << (ROUND.high - ROUND.low)) - 1, fx = Math.sin(yaw), fz = -Math.cos(yaw)
  /** The places the crouch is over, facing `a`, that something stands in: from the body's own. */
  const meets = (a: number): [number, number][] => {
    const ax = Math.sin(a), az = -Math.cos(a), steps = ROUND.reach + 1, lanes = ROUND.wide * 2 + 1, found = columns(at[0], at[1] + ROUND.low, at[2], ax, az, steps, lanes, 1), out: [number, number][] = []
    if (found) for (let lane = 0; lane < lanes; lane++) for (let step = 0; step < steps; step++) if (found[(lane * steps + step) * 3] & rows) { const r = lane - ROUND.wide; out.push([ax * step - az * r, az * step + ax * r]) }
    return out
  }
  let nearest = Infinity, cx = 0, cz = 0
  for (const [px, pz] of meets(yaw)) { const d = px * px + pz * pz; if (d < nearest) { nearest = d; cx = px; cz = pz } }
  if (nearest === Infinity) return 0
  // The face about there: a line through the cells of it that are open to the body's side, leaving out what is no part of it.
  const N = ROUND.near * 2 + 1, x0 = Math.floor(at[0] + cx) - ROUND.near + 0.5, z0 = Math.floor(at[2] + cz) - ROUND.near + 0.5
  const found = columns(x0, at[1] + ROUND.low, z0 + ROUND.near, 1, 0, N, N, 1)
  if (!found) return 0
  const face: [number, number][] = [], solid = (i: number, k: number) => i >= 0 && k >= 0 && i < N && k < N && (found[(k * N + i) * 3] & rows) !== 0
  for (let k = 0; k < N; k++) for (let i = 0; i < N; i++) {
    const px = x0 + i - at[0], pz = z0 + k - at[2], bx = i - Math.sign(px), bz = k - Math.sign(pz)
    // (What is next to it past the end of the look is not known to be open.)
    if (solid(i, k) && ((bx >= 0 && bx < N && !solid(bx, k)) || (bz >= 0 && bz < N && !solid(i, bz)))) face.push([px, pz])
  }
  let mx = cx, mz = cz, wx = 0, wz = 0, used = face
  for (let pass = 0; pass < 4; pass++) {
    if (used.length < 6) return 0
    mx = mz = 0
    for (const [px, pz] of used) { mx += px; mz += pz }
    mx /= used.length; mz /= used.length
    let xx = 0, xz = 0, zz = 0
    for (const [px, pz] of used) { xx += (px - mx) ** 2; xz += (px - mx) * (pz - mz); zz += (pz - mz) ** 2 }
    const a = Math.atan2(2 * xz, xx - zz) / 2
    wx = Math.cos(a); wz = Math.sin(a)
    const kept = face.filter(([px, pz]) => Math.abs((pz - mz) * wx - (px - mx) * wz) <= ROUND.off)
    if (kept.length === used.length) break
    used = kept
  }
  // Along it the short way round.
  if (wx * fx + wz * fz < 0) { wx = -wx; wz = -wz }
  const by = clamp(Math.atan2(fx * wz - fz * wx, fx * wx + fz * wz), -ROUND.most, ROUND.most)
  if (Math.abs(by) < ROUND.least) return 0
  // Not where that would have it in something else, on the body's own side of this wall.
  const side = Math.sign(mz * wx - mx * wz)
  return meets(yaw + by).some(([px, pz]) => ((pz - mz) * wx - (px - mx) * wz) * side < -ROUND.off) ? 0 : by
}

/** The ground under a body that keeps to it: how high it is at a place (NaN where there is none), and whether something is in the way there. */
interface Ground {
  floorAt(x: number, y: number, z: number): number
  /** Cells within 6 ahead, over what the legs step up by themselves and under `high`. */
  walled(at: Readonly<Vec3>, way: readonly [number, number], high: number): boolean
  /** A car or a person that puts the body back the way it came. */
  pushed(at: Readonly<Vec3>, way: readonly [number, number]): boolean
  /** Either of them. */
  shut(at: Readonly<Vec3>, way: readonly [number, number], high: number): boolean
}
/**
 * Along the ground on a recording that keeps to it: a roll, a heavy landing. A wall ends a roll. A heavy landing goes no nearer to it
 * and gets up where it is (#2962): let go of there, the legs had the body while it was still in a crouch.
 */
function along(name: TakeName, take: Take, asks: Asks, ground: Ground, out: number): Move {
  const way: [number, number] = [Math.sin(asks.yaw), -Math.cos(asks.yaw)], entry = Math.hypot(asks.speed[0], asks.speed[2])
  const at: Vec3 = [...asks.feet], below = ground.floorAt(at[0], at[1] + STEP_UP, at[2])
  // (Its feet are felt a little before they are down. The recording falls that last bit itself: it comes in as far over the ground as the body is.)
  let began = take.down ?? 0
  if (take.down !== undefined && at[1] - below > 0 && at[1] - below < 8) {
    const feet = wayAt(take, began)[1] + at[1] - below
    while (began > 0 && wayAt(take, began)[1] < feet) began -= 1 / 120
    at[1] = below
  }
  // How far along its way it has come, and how far the recording has: the same, till a wall stops the body at `most`.
  let t = began, gone = 0, recorded = 0, most = Infinity
  const stays = name === 'landHeavy'
  const own = (wayAt(take, take.land)[0] - wayAt(take, began)[0]) / Math.max(0.1, take.land - began), rate = clamp(entry / Math.max(own, 10), 0.75, 1.35)
  return {
    step(dt, asks) {
      const f = wayAt(take, t)[0]
      t += dt
      let go = (wayAt(take, t)[0] - f) * rate
      if (go > 0) {
        const wall = ground.walled(at, way, 8)
        if ((wall && !stays) || ground.pushed(at, way)) return { speed: [0, 0, 0], grounded: true, yaw: yawOf(way) }
        if (wall) most = Math.min(most, gone)
      }
      if (stays) {
        recorded += go
        // (Back from the wall it goes once the recording is back from there too, so what it stands on slips no more than it must.)
        if (most < Infinity) go = Math.min(recorded, most) - gone
        gone += go
      }
      const stopped = most < Infinity
      const x = at[0] + way[0] * go, z = at[2] + way[1] * go, floor = ground.floorAt(x, at[1] + STEP_UP, z)
      if (!(at[1] - floor <= FOLLOWS_DOWN)) { const keeps = stopped ? 0 : 0.8; return { speed: [way[0] * entry * keeps, 0, way[1] * entry * keeps], grounded: false, yaw: asks.yaw } }
      at[0] = x; at[2] = z
      at[1] += clamp(floor - at[1], -40 * dt, 30 * dt)
      if (t >= take.land) { const pace = stopped || (stays && ground.walled(at, way, 8)) ? 0 : asks.wish ? clamp(out * entry, 0, asks.top) : 10; return { speed: [way[0] * pace, 0, way[1] * pace], grounded: true, yaw: yawOf(way) } }
      return { feet: [...at], yaw: yawOf(way), take: name, t, left: null, right: null, speed: [way[0] * go / Math.max(dt, 1e-4), 0, way[1] * go / Math.max(dt, 1e-4)] }
    },
  }
}

/** Down on a hip at a run, and on for as long as the ground and the run carry it: down a steep street that is a long way. */
function slides(take: Take, asks: Asks, ground: Ground): Move {
  const at: Vec3 = [...asks.feet], low = take.low ?? [0.7, 1.35], middle = (low[0] + low[1]) / 2, was: Vec3 = [...asks.speed]
  let t = 0, held = 0, pace = Math.min(SLIDE.most, Math.hypot(was[0], was[2]) + SLIDE.push), way: [number, number] = [was[0], was[2]], slope = 0
  const long = Math.hypot(...way) || 1
  way = [way[0] / long, way[1] / long]
  return {
    step(dt, asks) {
      // (Held down, the recording waits in its middle, moving a little about it.)
      const holds = asks.crouch && pace > SLIDE.stops && t >= middle
      held = holds ? held + dt : 0
      if (!holds) t += dt
      if (asks.wish) {
        const side = way[0] * asks.wish[1] - way[1] * asks.wish[0], by = clamp(side, -1, 1) * SLIDE.steers * dt, c = Math.cos(by), s = Math.sin(by)
        way = [way[0] * c - way[1] * s, way[0] * s + way[1] * c]
      }
      pace = clamp(pace - (SLIDE.drag + slope * PULL) * dt, 0, SLIDE.most)
      const x = at[0] + way[0] * pace * dt, z = at[2] + way[1] * pace * dt, floor = ground.floorAt(x, at[1] + STEP_UP, z)
      if (ground.shut(at, way, 7)) return { speed: [0, 0, 0], grounded: true, yaw: yawOf(way) }
      // Off an edge, or up against something: the legs have it.
      if (!(at[1] - floor <= FOLLOWS_DOWN)) return { speed: [way[0] * pace, 0, way[1] * pace], grounded: false, yaw: yawOf(way) }
      const rise = clamp(floor - at[1], -60 * dt, 30 * dt)
      // (How steep it is, over a metre and a half: the ground is in steps of a cell.)
      const over = ground.floorAt(x + way[0] * 8, at[1] + 9, z + way[1] * 8), under = ground.floorAt(x - way[0] * 8, at[1] + 9, z - way[1] * 8), up = (over - under) / 16
      if (!Number.isNaN(up)) slope += (clamp(up, -0.6, 0.6) - slope) * Math.min(1, dt * 8)
      at[0] = x; at[1] += rise; at[2] = z
      // Up out of it: at once where it is let go, and into whatever is asked for then.
      if (t >= take.land || (asks.jump && t > low[0])) { const on = asks.wish ? Math.min(asks.top, Math.max(pace, 30)) : Math.min(pace, 20); return { speed: [way[0] * on, 0, way[1] * on], grounded: true, yaw: yawOf(way) } }
      return { feet: [...at], yaw: yawOf(way), take: 'slide', t: t + 0.07 * Math.sin(held * 4), left: null, right: null, speed: [way[0] * pace, 0, way[1] * pace] }
    },
  }
}

/** A hold on a wall: how far its lip stands from where the look began, how high it is over it, and whether its top can be stood on. */
interface Holds { readonly step: number; readonly h: number; readonly aside: number; readonly stands: boolean }

/** On a wall by the hands: hanging from a ledge, hopping to the next, hand over hand where there is none. */
function onWall(columns: Columns, takes: Takes, face: Vec3, into0: [number, number], ledge: boolean, asks: Asks, begin: (edge: Edge, name: TakeName) => Move | null): Move {
  let into = into0, hands: Vec3 = [...face], held = ledge, grip: number = WALL.grip, t = 0, phase = 0, reach = 0
  let hop: { from: Vec3; to: Vec3; out: number; t: number; seconds: number; ledge: boolean } | null = null
  const section = new Section(), right = (): [number, number] => [-into[1], into[0]]
  const placeOf = (h: Vec3): Vec3 => [h[0] - into[0] * HANGS.out, h[1] - HANGS.under, h[2] - into[1] * HANGS.out]
  // Drawn in from where it came: the body gets to its place on the wall over a fifth of a second, longer from further off.
  const came = placeOf(hands), off = asks.feet.map((v, a) => v - came[a]) as Vec3, yaw0 = asks.yaw
  const settles = clamp(0.12 + Math.hypot(...off) * 0.016, 0.2, 0.5)
  let since = 0, was: Vec3 = [...asks.feet], speed: Vec3 = [...asks.speed], next = 0
  // The pull up onto its top, once that has begun: it ends as that ends.
  let onto: Move | null = null
  /** The face in front of the hands now: how far off it is `h` over them. */
  const look = () => section.look(columns, [hands[0] - into[0] * 12, hands[1], hands[2] - into[1] * 12], into[0], into[1], -30)
  const faceAt = (h: number, lane = MIDDLE): number => { for (let i = 2; i < 24; i++) if (section.solid(lane, i, h)) return i; return NaN }
  const holdsOver = (most: number): Holds | null => {
    let best: Holds | null = null
    for (let h = HOP.least; h <= most; h++) for (const aside of [0, -2, 2, -4, 4]) for (let i = 3; i < 23; i++) {
      const lane = MIDDLE + aside
      if (!section.solid(lane, i, h - 1) || section.solid(lane, i - 1, h - 1) || !section.clear(lane, i, h, h + 3) || !section.clear(lane, i - 1, h, h + 3)) continue
      // The way there goes round the outside of it, never up through it.
      let through = false
      for (let up = 0; up < h - 1; up++) if (section.solid(lane, Math.min(i, 12) - 5, up)) through = true
      if (through) continue
      const stands = section.clear(lane, i + 2, h + 3, h + STANDS) && section.clear(lane, i + 5, h + 3, h + STANDS) && !Number.isNaN(section.top(lane, i + 3, h + 3, h - 4))
      const found = { step: i, h, aside, stands }
      // (Nor is there a hold where the body has no room to hang from it, or to get there.)
      const to = placeOf(section.place(i, aside, h)), from = placeOf(hands)
      if ([0.25, 0.5, 0.75, 1].some((u) => section.chestIn(from.map((v, a) => v + (to[a] - v) * u - (a === 1 ? 0 : into[a >> 1] * Math.sin(u * Math.PI) * Math.max(0, 12 - i) * 0.4)) as Vec3))) continue
      // The top of the wall is what they are after; short of it, the furthest a hand gets, straight up before aside.
      if (!best || (stands && !best.stands) || (stands === best.stands && h - Math.abs(aside) > best.h - Math.abs(best.aside))) best = found
      break
    }
    return best
  }
  const goTo = (to: Holds, leap: boolean) => {
    const target = section.place(to.step, to.aside, to.h), far = Math.hypot(target[0] - hands[0], target[1] - hands[1], target[2] - hands[2])
    hop = { from: [...hands], to: target, out: Math.max(0, 12 - to.step), t: 0, seconds: (leap ? 0.42 : 0.5) + far * 0.012, ledge: true }
  }
  return {
    step(dt, asks) {
      if (onto) return onto.step(dt, asks)
      since += dt; t += dt
      const ends = (speed: Vec3, yaw = yawOf(into)): Ends => ({ speed, grounded: false, yaw })
      if (asks.crouch) return ends([-into[0] * 6, -10, -into[1] * 6])
      const wish = asks.wish, up = wish ? wish[0] * into[0] + wish[1] * into[1] : 0, side = wish ? wish[0] * right()[0] + wish[1] * right()[1] : 0
      // Away from the wall and Space: off it, turned round, to whatever stands opposite.
      if (asks.pressed && up < -0.3 && wish) return ends([wish[0] * 48, 40, wish[1] * 48], yawOf(wish))
      let take: TakeName = 'ledgeHang', clip = t
      if (hop) {
        hop.t += dt
        const u = Math.min(1, hop.t / hop.seconds), k = smooth(clamp((u - 0.18) / 0.62, 0, 1)), arc = Math.sin(Math.PI * k)
        for (let a = 0; a < 3; a++) hands[a] = hop.from[a] + (hop.to[a] - hop.from[a]) * k
        hands[0] -= into[0] * arc * hop.out * 0.4; hands[2] -= into[1] * arc * hop.out * 0.4
        take = 'ledgeHop'; clip = u * (takes.ledgeHop?.seconds ?? 0.8)
        if (u >= 1) { hands = [...hop.to]; held = hop.ledge; hop = null; t = 0; next = since + 0.06 }
      } else if (since > settles * 0.8 && since >= next && look()) {
        const going = asks.jump || up > 0.35
        // (What it holds on to may be gone: shot away, or dug out from under it.)
        // (A lip is open over it and before it: the wall behind one that is gone is none.)
        if (held && ![-2, 0, 2].some((a) => [10, 11, 12, 13, 14, 15].some((i) => [-1, 0, 1].some((h) => section.solid(MIDDLE + a, i, h - 1) && !section.solid(MIDDLE + a, i - 1, h - 1) && section.clear(MIDDLE + a, i, h, h + 3))))) held = false
        // Down to the ground by its feet it stands on it.
        const floor = section.floor + section.top(MIDDLE, 8, -17, -30)
        if (!going && hands[1] - HANGS.under <= floor + 0.3) { const [x, , z] = placeOf(hands); return { speed: [0, 0, 0], grounded: true, yaw: yawOf(into), feet: [x, floor, z] } }
        const best = going ? holdsOver(asks.pressed ? HOP.leap : HOP.most) : null
        const over: Holds | null = held ? { step: 12, h: 0, aside: 0, stands: section.clear(MIDDLE, 14, 3, STANDS) && section.clear(MIDDLE, 17, 3, STANDS) && !Number.isNaN(section.top(MIDDLE, 15, 3, -4)) } : null
        if (going && over?.stands && takes.ledgeClimb) {
          const edge: Edge = { ahead: 12, rise: 0, depth: 12, beyond: NaN, room: STANDS, up: 0, at: [...hands], into }
          const move = begin(edge, 'ledgeClimb')
          const again = move && begin(edge, 'ledgeClimb')
          if (move && again && fits(section, again, { ...asks, feet: placeOf(hands) })) { onto = move; return move.step(dt, asks) }
        }
        if (going && best) goTo(best, asks.pressed)
        else {
          // Hand over hand: along the face as it is, however it turns.
          const vy = held && !going ? (up < -0.35 ? -WALL.down : 0) : up > 0.35 || asks.jump ? WALL.up : up < -0.35 ? -WALL.down : 0
          const vx = Math.abs(side) > 0.35 ? Math.sign(side) * WALL.along : 0
          const lane = MIDDLE + Math.sign(vx) * 3
          let open = !vx || !Number.isNaN(faceAt(-3, lane))
          if (held && vx) open = [-1, 0, 1].some((h) => section.solid(lane, 12, h - 1) || section.solid(lane, 13, h - 1)) && section.clear(lane, 11, 0, 3)
          if (vx && open) { hands[0] += right()[0] * vx * dt; hands[2] += right()[1] * vx * dt; take = vx > 0 ? 'shimmyR' : 'shimmyL' }
          if (vy) { hands[1] += vy * dt; held = false; take = 'wallUp' }
          if (vx || vy) phase += Math.hypot(vx && open ? vx : 0, vy) * dt
          if (!held) {
            const at = faceAt(0)
            // The body keeps outside of all it hangs before, a cornice it has just come up over as well; the hands reach in to the wall.
            let near = Number.isNaN(at) ? 99 : at
            for (let h = -1; h >= -18; h--) { const low = faceAt(h); if (low + 1 < near) near = low + 1 }
            reach += clamp((Number.isNaN(at) ? 0 : clamp(at - near, 0, 5)) - reach, -30 * dt, 30 * dt)
            if (near === 99) return ends([into[0] * 4, 0, into[1] * 4])
            const by = clamp((near - 12) * Math.min(1, dt * 12), -30 * dt, 30 * dt)
            hands[0] += into[0] * by; hands[2] += into[1] * by
            if (section.solid(MIDDLE, 9, 3) && vy > 0) hands[1] -= vy * dt
          }
          const turned = square(section, 12, -3)
          if (turned && turned[0] * into[0] + turned[1] * into[1] > 0.8) { const k = Math.min(1, dt * 6), x = into[0] + (turned[0] - into[0]) * k, z = into[1] + (turned[1] - into[1]) * k, long = Math.hypot(x, z); into = [x / long, z / long] }
          if (take !== 'ledgeHang') clip = phase / 7
        }
      }
      grip = held ? Math.min(WALL.grip, grip + dt * WALL.grip / WALL.rest) : grip - dt
      if (grip <= 0) return ends([-into[0] * 4, 0, -into[1] * 4])
      const k = 1 - smooth(since / settles), own = placeOf(hands), feet = own.map((v, a) => v + off[a] * k) as Vec3
      if (dt > 0) speed = feet.map((v, a) => (v - was[a]) / dt) as Vec3
      was = feet
      const r = right(), hand = (s: number): Hold => {
        // On a bare wall each hand stays where it took hold and is moved by turns; on a ledge both are on its lip.
        const lift = held || take === 'ledgeHang' ? 0 : 3.2 * Math.sin((phase / 7 + (s > 0 ? 0 : 0.5)) * Math.PI * 2)
        const far = 1 + (held ? 0 : reach)
        return { at: [hands[0] + r[0] * 2 * s + into[0] * far, hands[1] + (held ? 0 : lift), hands[2] + r[1] * 2 * s + into[1] * far], weight: smooth(since / (settles * 0.8)) * (hop && take === 'ledgeHop' ? 1 - Math.sin(Math.PI * clamp(hop.t / hop.seconds, 0, 1)) : 1) }
      }
      return { feet, yaw: yaw0 + wrap(yawOf(into) - yaw0) * smooth(since / settles), take, t: clip, left: hand(-1), right: hand(1), speed }
    },
  }
}
export interface Traverse {
  /** What move it is in, or null: the legs have the body. */
  readonly doing: TakeName | null
  /** The car the move is about, which carries the body for as long as it lasts, or null. */
  readonly rides: Ride | null
  /** Whether a held Space waits for something ahead: nothing else is to be made of the press. */
  readonly waits: boolean
  /** A frame. What the body does, how it was let go, or null where its legs still have it. */
  step(dt: number, asks: Asks): Posed | Ends | null
  /** Lets go of whatever it is doing: struck, or somebody else has the body. */
  drop(): void
  /**
   * A frame in the air: how far round from the way it faces the body is (radians, to the right). About to land heavily beside a wall it
   * comes round to go along it, by the time its feet are down. It is only how the body is held: its way through the air is as it was. With
   * nothing asked it comes back straight.
   */
  round(dt: number, asks: Asks | null): number
  /** How far round it is now. */
  readonly turned: number
  /** How far round it was: from now on it is not. */
  straight(): number
  /** Comes down from a height: a roll where it goes on, else down on its hands. False where there is no recording of it. */
  lands(asks: Asks, impact: number): boolean
}
/** `push`: how far cars and people put a body at a place aside, or null for not at all. `decks`: the cars round the body, looked for by whoever asks for a step. */
export function createTraverse(o: { columns: Columns; takes: () => Takes; jump: () => number; /** What falls gain here (cells a second, a second): 98, unless a rule says otherwise. */ pull?: () => number; decks?: Decks; push?: (at: Readonly<Vec3>) => readonly number[] | null | undefined }): Traverse {
  const section = new Section()
  // The car the move is about, if it is about one: the move knows nothing of its going, and all it asks and says is put right here.
  let ride: Ride | null = null
  const cells = o.decks ? o.decks.over(o.columns) : o.columns
  const columns: Columns = (x, y0, z, dx, dz, steps, lanes, gap) => {
    if (!ride) return cells(x, y0, z, dx, dz, steps, lanes, gap)
    const at = ride.out([x, y0, z]), [wx, wz] = ride.wayOut(dx, dz)
    return cells(at[0], Math.round(at[1]), at[2], wx, wz, steps, lanes, gap)
  }
  /** What was asked for in this step, as the world has it. */
  let told!: Asks
  /** The same as a move about a car has it. */
  const asOnIt = (asks: Asks): Asks => ride ? { ...asks, feet: ride.in(asks.feet), speed: lessOf(asks.speed, ride.speed, ride), yaw: asks.yaw - ride.turn, wish: asks.wish && ride.wayIn(asks.wish[0], asks.wish[1]) } : asks
  const lessOf = (v: Readonly<Vec3>, by: Readonly<Vec3>, r: Ride): Vec3 => { const [x, z] = r.wayIn(v[0] - by[0], v[2] - by[2]); return [x, v[1] - by[1], z] }
  /** Begins a move about a place: one on a car goes with it. */
  const about = (at: Readonly<Vec3>, make: (asks: Asks) => Move | null): Move | null => {
    const car = o.decks?.some ? o.decks.at(at[0], at[1] - 1, at[2]) : null
    ride = car && new Ride(car, at)
    const made = make(asOnIt(told))
    if (!made) ride = null
    return made
  }
  const held = (h: Hold | null): Hold | null => h && ride ? { at: ride.out(h.at), weight: h.weight } : h
  /** What a move says, in the world. */
  const inWorld = (p: Posed | Ends): Posed | Ends => {
    if (!ride) return p
    const [x, z] = ride.wayOut(p.speed[0], p.speed[2]), on = { yaw: p.yaw + ride.turn, speed: [x + ride.speed[0], p.speed[1] + ride.speed[1], z + ride.speed[2]] as Vec3 }
    return isEnd(p) ? { ...p, ...on, feet: p.feet && ride.out(p.feet) } : { ...p, ...on, feet: ride.out(p.feet), left: held(p.left), right: held(p.right) }
  }
  let move: Move | null = null, doing: TakeName | null = null, waits = false, airFor = 0, crouched = false, balked = 0, lasted = 0, rests = 0
  /** Where the move had the body last, as the move has it: the way on from there is looked along before it is gone. */
  let last: Vec3 | null = null
  /** Whether a body with its feet there has its chest in something. */
  const shutAt = (feet: Readonly<Vec3>): boolean => { const found = columns(feet[0], Math.round(feet[1]) + CHEST.from, feet[2], 1, 0, 1, 1, 1); return !!found && (found[0] & CHEST_ROWS) !== 0 }
  const through = (from: Readonly<Vec3>, to: Readonly<Vec3>): boolean => {
    const dx = to[0] - from[0], dz = to[2] - from[2], far = Math.hypot(dx, dz)
    if (far > 1.5) {
      const steps = Math.min(STEPS, Math.ceil(far)), found = columns(from[0], Math.round(Math.max(from[1], to[1])) + CHEST.from, from[2], dx / far, dz / far, steps, 1, 1)
      if (found) for (let i = 1; i < steps; i++) if (found[i * 3] & CHEST_ROWS) return !shutAt(from)
    }
    // (Out of something it is in already it may always go.)
    return shutAt(to) && !shutAt(from)
  }
  const floorAt = (x: number, y: number, z: number) => {
    const found = columns(x, Math.floor(y) - 64, z, 1, 0, 1, 1, 1)
    if (!found) return NaN
    for (let n = 64; n >= 0; n--) if (found[n >> 5] >>> (n & 31) & 1) return Math.floor(y) - 64 + n + 1
    return NaN
  }
  const ground: Ground = {
    floorAt,
    walled(at, way, high) {
      const found = columns(at[0], Math.round(at[1]) + STEP_UP + 1, at[2], way[0], way[1], 7, 1, 1), rows = (1 << (high - STEP_UP)) - 1
      if (found) for (let i = 2; i < 7; i++) if (found[i * 3] & rows) return true
      return false
    },
    pushed(at, way) {
      const by = o.push?.(ride ? ride.out(at) : at), [wx, wz] = ride ? ride.wayOut(way[0], way[1]) : way
      return !!by && by[0] * wx + by[2] * wz < -0.3
    },
    shut: (at, way, high) => ground.walled(at, way, high) || ground.pushed(at, way),
  }
  /** The car the body stands on, and how fast it goes over what it stands on, where that is a car: on a roof at 40 km/h somebody who stands still does not run. */
  let on: Deck | null = null
  const overGround = (asks: Asks): Asks => {
    on = !asks.off && o.decks?.some ? o.decks.under(asks.feet[0], asks.feet[1], asks.feet[2], 3, 3) : null
    if (!on) return asks
    const by = speedOf(on, asks.feet[0], asks.feet[2], [0, 0, 0])
    return { ...asks, speed: [asks.speed[0] - by[0], asks.speed[1] - by[1], asks.speed[2] - by[2]] }
  }
  const pick = (names: TakeName[]): [TakeName, Take] | null => { const takes = o.takes(); for (const n of names) { const t = takes[n]; if (t) return [n, t] } return null }
  const begin = (edge: Edge, name: TakeName, asks: Asks): Move | null => { const take = o.takes()[name]; return take ? overEdge(name, take, edge, asks) : null }
  const climb = (edge: Vec3, into: [number, number], ledge: boolean) => about([edge[0] + into[0], edge[1], edge[2] + into[1]], (asks) => {
    // (No room to hang there, or none on the way up to it.)
    const hangs: Vec3 = [edge[0] - into[0] * HANGS.out, edge[1] - HANGS.under, edge[2] - into[1] * HANGS.out]
    if (!shutAt(asks.feet) && [0.25, 0.5, 0.75, 1].some((u) => shutAt(asks.feet.map((v, a) => v + (hangs[a] - v) * u) as Vec3))) return null
    return onWall(columns, o.takes(), edge, into, ledge, asks, (e, name) => begin(e, name, { ...asks, feet: [e.at[0] - into[0] * HANGS.out, e.at[1] - HANGS.under, e.at[2] - into[1] * HANGS.out], speed: [0, 0, 0], yaw: yawOf(e.into) }))
  })
  /** What a body on its feet does about what is ahead, if it is near enough; `waits` where it soon will be. */
  const fromGround = (asks: Asks): Move | null => {
    const speed = Math.hypot(asks.speed[0], asks.speed[2]), way: readonly [number, number] = asks.wish ?? [Math.sin(asks.yaw), -Math.cos(asks.yaw)]
    // (Not asked for anything, only what a runner would step up onto matters: one narrow look says whether there is any.)
    if (!asks.jump) {
      if (speed <= 22 || !asks.wish) return null
      const near = columns(asks.feet[0], Math.round(asks.feet[1]) + STEP_UP, asks.feet[2], way[0], way[1], 12, 1, 1)
      if (!near || !near.some((word, i) => i % 3 === 0 && (word & 0x1fff) !== 0)) return null
    }
    if (!section.look(columns, asks.feet, way[0], way[1])) return null
    const { edges, drop } = readAhead(section)
    const soon = Math.max(12, speed * 0.65)
    if (drop) {
      if (!asks.jump || speed < 25) return null
      // The leap is from the last step there is.
      if (drop.ahead > Math.max(3, speed * 0.07)) { waits = drop.ahead < soon; return null }
      // (Off a car that goes it is thrown as far as that adds. Carried aside faster than it can make up for, no place it picked would be there.)
      const [wx, , wz] = told.speed, along = wx * way[0] + wz * way[1], aside = Math.abs(wx * way[1] - wz * way[0])
      const to = aside > 25 ? null : landing(section, drop, Math.max(speed, along), o.jump(), o.pull?.())
      return to && about(to.to, (asks) => flight('leap', o.takes().leap, asks.feet, to.to, to.up, asks.yaw, o.pull?.() ?? PULL))
    }
    const facing = edges[0] ? edges[0].into[0] * way[0] + edges[0].into[1] * way[1] : 0
    if (!edges.length || facing < 0.6) return null
    // A low thing is stepped up onto at a run without being asked. A car is not, but by one who is up on it.
    const [x, y, z] = edges[0].at, car = o.decks?.some ? o.decks.at(x, y - 1, z) : null
    const wanted = asks.jump || (speed > 22 && !!asks.wish && edges[0].rise <= REACH.hop && facing > 0.8 && (!car || car === on))
    if (!wanted) return null
    // (Where there is no room to go over it there may be to get up on it.)
    for (const edge of edges) for (const name of movesFor(edge, speed)) {
      const take = o.takes()[name], lets = name.startsWith('vault') || name === 'hoodSlide'
      if (!take) continue
      if (lets ? !roomOver(section, edge, 1, TUCKED, edge.depth + 4) || !comesDown(section, edge, take) : !roomOver(section, edge, edge.up + 3, edge.up + STANDS, 4)) continue
      // (`f` of its first sample is how far off it sets out; slower, it needs less of a run.)
      const starts = -wayAt(take, 0)[0] * clamp(speed / 45, 0.35, 1)
      if (edge.ahead - 0.5 > Math.max(starts, 5)) { waits = edge.ahead < Math.max(soon, starts + 8); return null }
      if (!fits(section, overEdge(name, take, edge, asks), asks)) continue
      doing = name
      return about(edge.at, (asks) => overEdge(name, take, edge, asks))
    }
    if (!asks.jump) return null
    const over = overhead(asks, way)
    if (over !== undefined) return over
    // Taller than one move: onto it by the hands, on the best hold there is or on the wall itself.
    const wall = section.clear(MIDDLE, Math.max(0, edges[0].ahead - 4), 17, 30)
    // (A car's roof with no way up onto it here is no wall to hang from.)
    if (!wall || ![0, 1, 2, 3, 4].some((i) => section.solid(MIDDLE, edges[0].ahead + i, 18))) return null
    if (edges[0].ahead > 8) { waits = edges[0].ahead < soon; return null }
    let hold: Edge | null = null
    for (const e of edges) if (e.rise >= 17 && e.rise <= 31) hold = e
    const [ix, iz] = edges[0].into
    return hold ? climb([...hold.at], hold.into, true) : climb([edges[0].at[0], asks.feet[1] + 25, edges[0].at[2]], [ix, iz], false)
  }
  /** What a swimmer does about a quay, a float or a boat: up onto the lowest top there is to stand on, no higher over the water than a climber reaches. */
  const fromWater = (asks: Asks, water: number): Move | null => {
    const under = water - asks.feet[1], way: readonly [number, number] = asks.wish ?? [Math.sin(asks.yaw), -Math.cos(asks.yaw)]
    if (!asks.jump || under > SWIMMER.deep || !section.look(columns, [asks.feet[0], water, asks.feet[2]], way[0], way[1])) return null
    // (All the way up at each step: a pier stands on piles, with nothing at the waterline.)
    for (let step = 1; step <= SWIMMER.ahead; step++) {
      if (section.clear(MIDDLE, step, SWIMMER.least, REACH.climb)) continue
      for (const edge of edgesAt(section, step, 0, SWIMMER.least)) {
        if (edge.into[0] * way[0] + edge.into[1] * way[1] < 0.6 || !roomOver(section, edge, edge.up + 3, edge.up + STANDS, 4)) continue
        const picked = pick(movesFromWater(edge, under))
        if (!picked) continue
        if (edge.ahead - 0.5 > SWIMMER.near) { waits = true; return null }
        if (!fits(section, outOfWater(...picked, edge, asks), asks)) continue
        doing = picked[0]
        return about(edge.at, (asks) => outOfWater(...picked, edge, asks))
      }
      // Past what stops a swimmer there is nothing to take hold of.
      if (!section.clear(MIDDLE, step, 0, 3)) return null
    }
    return null
  }
  /**
   * What hangs out over the wall it is at, as a bay does over a shop front: its lower edge is caught from outside, not reached for up
   * through it, wherever under it the body stands. Undefined where nothing does, null where it is not yet near enough.
   */
  const above = new Section()
  const overhead = (asks: Asks, way: readonly [number, number]): Move | null | undefined => {
    if (!above.look(columns, [asks.feet[0] - way[0] * BACK, asks.feet[1], asks.feet[2] - way[1] * BACK], way[0], way[1])) return undefined
    // From the head up: how far off the first thing at each height stands.
    const faceAt = (h: number) => { for (let i = 0; i < STEPS; i++) if (above.solid(MIDDLE, i, h)) return i; return Infinity }
    let foot = 0
    const wall = faceAt(12)
    for (let h = STANDS; h < REACH.climb && !foot; h++) if (faceAt(h) < wall - 3) foot = h
    if (!foot) return undefined
    // A shelf with nothing over it, a balcony or an awning: its lip is caught, and up onto it where there is room.
    const lip = faceAt(foot)
    let top = foot + 1
    while (top <= REACH.climb + 1 && above.solid(MIDDLE, lip, top)) top++
    if (top <= REACH.climb + 1 && [0, 1, 2].every((i) => above.solid(MIDDLE, lip + i, top - 1) && above.clear(MIDDLE, lip + i, top, top + 4)) && above.clear(MIDDLE, Math.max(0, lip - 5), 2, top + 4)) {
      if (lip > BACK + 8) { waits = lip - BACK < Math.max(12, Math.hypot(asks.speed[0], asks.speed[2]) * 0.65); return null }
      const into = square(above, lip, top - 1)
      if (into && into[0] * way[0] + into[1] * way[1] >= 0.6) return climb(above.place(lip, 0, top), into, true)
    }
    // (Its foot may have a sill round it: the hands go to the face over that.)
    const h = clamp(foot + 3, 25, REACH.climb), face = faceAt(h)
    // Something else than this wall's own: a wire, a branch, an awning with nothing over it.
    if (face > wall || !above.solid(MIDDLE, face, h + 6)) return undefined
    if (face > BACK + 8) { waits = face - BACK < Math.max(12, Math.hypot(asks.speed[0], asks.speed[2]) * 0.65); return null }
    const into = square(above, face, h)
    if (!into || into[0] * way[0] + into[1] * way[1] < 0.6 || !above.clear(MIDDLE, Math.max(0, face - 5), 2, h + 4)) return undefined
    return climb(above.place(face, 0, h), into, false)
  }
  /** A tall bare face has no edge in it at all: what stands ahead of the chest and goes on over the head. */
  const bareWall = (asks: Asks): Move | null => {
    const over = overhead(asks, asks.wish ?? [Math.sin(asks.yaw), -Math.cos(asks.yaw)])
    if (over !== undefined) return over
    const speed = Math.hypot(asks.speed[0], asks.speed[2])
    let ahead = -1
    for (let i = 1; i < 40 && ahead < 0; i++) if (section.solid(MIDDLE, i, 12) && section.solid(MIDDLE, i, 22)) ahead = i
    if (ahead < 0 || !section.clear(MIDDLE, Math.max(0, ahead - 4), 17, 30)) return null
    if (ahead > 8) { waits = waits || ahead < Math.max(12, speed * 0.65); return null }
    const into = square(section, ahead, 12)
    if (!into || into[0] * section.dx + into[1] * section.dz < 0.6) return null
    return climb([asks.feet[0] + section.dx * ahead, asks.feet[1] + 25, asks.feet[2] + section.dz * ahead], into, false)
  }
  /** Off its feet: an edge the hands can reach is caught. */
  const fromAir = (asks: Asks): Move | null => {
    if (!asks.jump || airFor < 0.12 || asks.speed[1] > 18) return null
    const way: readonly [number, number] = asks.wish ?? [Math.sin(asks.yaw), -Math.cos(asks.yaw)]
    if (!section.look(columns, asks.feet, way[0], way[1])) return null
    let best: { step: number; h: number } | null = null
    for (let h = 24; h >= 2 && !best; h--) for (let i = 1; i <= 8; i++) if (section.solid(MIDDLE, i, h - 1)) { if (!section.solid(MIDDLE, i - 1, h - 1) && section.clear(MIDDLE, i, h, h + 4)) best = { step: i, h }; break }
    if (!best) return null
    const into = square(section, best.step, best.h - 1)
    if (!into || into[0] * way[0] + into[1] * way[1] < 0.5) return null
    const at = section.place(best.step, 0, best.h), stands = section.clear(MIDDLE, best.step + 2, best.h + 3, best.h + STANDS) && !Number.isNaN(section.top(MIDDLE, best.step + 3, best.h + 3, best.h - 4))
    const edge: Edge = { ahead: best.step, rise: best.h, depth: 12, beyond: NaN, room: STANDS, up: 0, at, into }
    const picked = stands && best.h < 17 ? pick(best.h < 10 ? ['mantleRun', 'mantleHigh'] : ['mantleHigh', 'wallClimb']) : null
    if (picked && fits(section, overEdge(picked[0], picked[1], edge, asks), asks)) { doing = picked[0]; return about(at, (asks) => overEdge(picked[0], picked[1], edge, asks)) }
    return best.h >= 10 ? climb(at, into, true) : null
  }
  // How far round the body is held in the air, how fast that changes, and how quickly it may (radians, a second, a second).
  let turned = 0, spin = 0, pushes = 0
  /** What was last found of a place it would land at, facing so: it is looked at once, not at every frame of the fall. */
  let found: { at: Vec3; yaw: number; goal: number } | null = null
  /** What a fall comes down as. */
  const landsAs = (asks: Asks, pace: number): TakeName => asks.crouch && o.takes().slide && pace >= SLIDE.from * 0.7 ? 'slide' : asks.wish && pace > 18 ? 'dropRoll' : 'landHeavy'
  /** Where and when a fall meets the ground, if that is soon and hard: along its own way, and straight down from where a wall stops it. */
  const comesDownAt = (asks: Asks): { at: Vec3; left: number } | null => {
    const [x, y, z] = asks.feet, [vx, vy, vz] = asks.speed, pull = o.pull?.() ?? PULL, soon = ROUND.over + ROUND.holds + 0.05
    if (pull * soon - vy < HARD) return null
    const pace = Math.hypot(vx, vz), dx = pace > 0.1 ? vx / pace : 1, dz = pace > 0.1 ? vz / pace : 0
    const steps = Math.min(STEPS, Math.ceil(pace * soon) + 4), deep = Math.ceil(pull / 2 * soon * soon - vy * soon) + 2, top = Math.round(y) + CHEST.to
    const looks: Uint32Array[] = []
    for (let to = top; to > y - deep && looks.length < 3; to -= ROWS) { const found = columns(x, to - ROWS, z, dx, dz, steps, 1, 1); if (!found) return null; looks.push(found.slice(0, steps * 3)) }
    const solid = (step: number, h: number): boolean => { const n = top - 1 - h, look = looks[Math.floor(n / ROWS)], row = ROWS - 1 - n % ROWS; return n >= 0 && !!look && (look[step * 3 + (row >> 5)] >>> (row & 31) & 1) === 1 }
    let gone = 0, walled = false
    for (let t = 0; t <= soon; t += 1 / 120) {
      const h = y + vy * t - pull / 2 * t * t
      if (!walled) {
        const to = Math.min(steps - 4, pace * t)
        for (let c: number = CHEST.from; c < CHEST.to && !walled; c++) walled = solid(Math.round(to) + 2, Math.round(h) + c)
        if (!walled) gone = to
      }
      let floor = Math.floor(h)
      if (!solid(Math.round(gone), floor)) continue
      while (solid(Math.round(gone), floor)) if (++floor > y + 1) return null
      // (The ground is felt a little before the feet are on it.)
      const fast = (to: number) => Math.sqrt(Math.max(0, vy * vy + 2 * pull * (y - to)))
      // (And how hard is the speed of the frame before that: a cell sooner still.)
      return fast(floor + FELT + 1) < HARD ? null : { at: [x + dx * gone, floor, z + dz * gone], left: (fast(floor + FELT) + vy) / pull }
    }
    return null
  }
  return {
    get doing() { return move ? doing : null },
    round(dt, asks) {
      // (Space is for an edge to take hold of.)
      const falls = asks && !move && asks.off && !asks.jump && asks.water === undefined && o.takes().landHeavy && landsAs(asks, Math.hypot(asks.speed[0], asks.speed[2])) === 'landHeavy' ? comesDownAt(asks) : null
      let goal = 0, left = Infinity
      if (falls && falls.at[1] > SEA) {
        const [x, y, z] = falls.at, { yaw } = asks!
        if (!found || found.at[1] !== y || Math.hypot(found.at[0] - x, found.at[2] - z) > 0.7 || Math.abs(wrap(found.yaw - yaw)) > 0.02) found = { at: [x, y, z], yaw, goal: roundTo(columns, falls.at, yaw) }
        left = falls.left - ROUND.holds
        goal = found.goal
      } else found = null
      if (!goal && !turned && !spin) return 0
      // (As quick as has the whole of it done in its time, and no quicker with less time left: it then comes less far round.)
      if (goal) pushes = 4 * Math.max(Math.abs(goal), ROUND.most / 4) / ROUND.over ** 2
      const n = Math.max(1, Math.ceil(dt * 240)), by = dt / n
      for (let i = 0; i < n; i++) {
        const to = goal - turned, rest = Math.max(0, left - i * by)
        // (Slowed a little sooner than it has to be, so that it does not go past.)
        const wants = Math.sign(to) * Math.min(Math.sqrt(1.7 * pushes * Math.abs(to)), pushes * rest)
        spin += clamp(wants - spin, -pushes * by, pushes * by)
        turned += spin * by
        if (Math.abs(goal - turned) < 1e-3 && Math.abs(spin) < 2 * pushes * by) { turned = goal; spin = 0 }
      }
      return turned
    },
    get turned() { return turned },
    straight() { const was = turned; turned = spin = 0; return was },
    get rides() { return move ? ride : null },
    get waits() { return waits },
    step(dt, now) {
      told = now
      waits = false
      if (ride && move) ride.goes(o.decks!.again(ride.of))
      else ride = null
      const asks = overGround(now)
      airFor = asks.off ? airFor + dt : 0; balked = asks.pressed ? 0 : Math.max(0, balked - dt)
      if (!move) { lasted = 0; rests = asks.pressed ? 0 : Math.max(0, rests - dt) }
      const drops = asks.crouch && !crouched, slide = o.takes().slide
      crouched = asks.crouch
      if (!move && drops && slide && !asks.off && Math.hypot(asks.speed[0], asks.speed[2]) >= SLIDE.from) move = about(now.feet, (asks) => slides(slide, asks, ground))
      if (!move && balked === 0) move = asks.water !== undefined ? fromWater(asks, asks.water) : asks.off ? fromAir(asks) : rests > 0 ? fromGround({ ...asks, jump: false }) : fromGround(asks) ?? (asks.jump && !waits ? bareWall(asks) : null)
      if (!move) { doing = null; return null }
      const asked = asOnIt(now)
      let out = move.step(dt, asked)
      // Through a wall it does not go, whatever the move had in mind: it stops where it last was, and falls from there.
      // (A roll and a slide are lower than that, and look for themselves.)
      const to = out.feet, from: Readonly<Vec3> = last ?? asked.feet
      if (to && !LOW.has(doing ?? '') && through(from, to)) { balked = BALKS; out = { speed: [0, Math.min(0, asked.speed[1]), 0], grounded: false, yaw: out.yaw, feet: [...from] } }
      last = isEnd(out) || !to ? null : [...to]
      const said = inWorld(out)
      lasted += dt
      if (isEnd(out)) { if (!out.grounded && lasted < 0.5) balked = BALKS; if (!SMALL.has(doing ?? '')) rests = RESTS; move = null; ride = null; doing = null; airFor = 0 } else doing = out.take
      return said
    },
    drop() { move = null; ride = null; doing = null; waits = false; last = null; turned = spin = 0 },
    lands(now, impact) {
      if (move) return false
      told = now; ride = null
      const asks = overGround(now)
      const takes = o.takes(), pace = Math.hypot(asks.speed[0], asks.speed[2])
      const name = landsAs(asks, pace), take = takes[name]
      // Down at a run with the crouch held it goes on in a slide.
      if (name === 'slide' && takes.slide) { const slide = takes.slide; move = about(now.feet, (asks) => slides(slide, asks, ground)); doing = 'slide'; crouched = true; return true }
      if (!take || impact < HARD) return false
      // (A heavy landing goes the way the body has come round to.)
      if (name === 'landHeavy' && turned) { told = { ...now, yaw: now.yaw + turned }; turned = spin = 0 }
      move = about(now.feet, (asks) => along(name, take, asks, ground, 0.9)); doing = name
      return true
    },
  }
}

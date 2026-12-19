// Three things the player can use downtown (#1972), made of the world's own cells: a builder's load hung on one striped
// leg, a hoarding across Natoma Street, and a ramp. None is scripted to happen. The leg is sheared by whatever car
// strikes it (the core's breakaway supports, bodies/domino.rs) and its load is let go as bodies; the hoarding is loose
// timber a car drives through; the ramp is a slope. This file lays them, takes them away for a retry, and tells the
// opening's listeners when one pays off.
//
//   'creak'    the striped leg is cut
//   'drop'     the load lands; note 'behind' or 'ahead' of the player
//   'caught'   a police car was under it, or ran into it as it landed (once a drop)
//   'through'  the player's car meets the hoarding
//   'air'      the player's wheels leave the ramp, when it will fly for AIR_S or more
//   'land'     they are down again
import { AX, AZ, BRICK, CONCRETE, LOOSE, STEEL, WOOD, alongOf, editOf, grey, hue, kindOf, placeOf, rightOf, turned } from './fremont.ts'
import { M } from './chase.ts'
import type { StageFrame, StagePiece } from './stage.ts'

type World = StageFrame['world']
export interface PieceHost {
  registerRegion(spec: { cells: Int32Array; size: [number, number, number]; low: [number, number, number]; poolRoot: number; lod?: number }): Promise<number>
  registerBreakaway(spec: { lo: [number, number, number]; hi: [number, number, number]; shearDip: number; triggerRegion: number }): Promise<number>
}

// ── The load ──

/** Along the street, and from its open side (by the leg) to the kerb, metres. Four bays, each let go as one body. */
export const LOAD = { s: 112, bay: 2.2, bays: 4, t0: 1.2, t1: 7.4, leg: 1.95 } as const
/** Clear height under the load, its depth (cells), and the leg's width (four columns of 2 x 2, one to a bay). */
export const CLEAR = 48, DEPTH = 16, LEG = 4
const KERB_POST = 6.9
const FELL_S = 0.72, DOWN_S = 1.3
/**
 * What fell is swept up and the load hung again this long after its leg was cut (seconds): most of it has come to rest
 * as cells by then, and a run put back at once is still up the ramp. The last pieces rest later (4 to 9 s, by the speed
 * the leg was cut at), so the road under it is swept once more, unless the car is nearer than SWEEP_M by then.
 */
const RESTS_S = 5, LATE_S = 10, SWEEP_M = 20
/** It comes down against its kerb posts and over them: the pavement is swept to here, metres right. */
const PAVEMENT = 10
const steel = kindOf(STEEL, grey(8)), rail = kindOf(STEEL, grey(4)), plank = kindOf(WOOD, hue(3, 7)), dark = kindOf(WOOD, hue(2, 8))
const yellow = kindOf(WOOD, hue(4, 4)), black = kindOf(WOOD, grey(13)), crate = kindOf(WOOD, hue(4, 7)), pallet = kindOf(BRICK, hue(0, 7))

/** What the load is made of, `a` cells along it, `b` from its open side, `y` up from its underside. */
export function loadKind(a: number, b: number, y: number): number {
  const long = LOAD.bay * LOAD.bays * M, wide = (LOAD.t1 - LOAD.t0) * M
  const end = a < 2 || a >= long - 2, side = b < 2 || b >= wide - 2
  if (y < 2) return side || Math.abs(b - (LOAD.leg - LOAD.t0) * M) < 3 || a % 11 < 2 ? steel : 0
  if (y === 2) return Math.floor(b / 4) % 2 ? plank : dark
  // A striped board over each end: seen from the ramp, it says the whole thing hangs on the leg striped like it.
  if (end && y < 12) return Math.floor((b + y) / 6) % 2 ? yellow : black
  if (side) return y === 8 || y === 13 || a % 11 < 2 && y < 14 ? rail : 0
  if (a % 22 < 4 || a % 22 > 18) return 0
  if (b > 7 && b < 25) return y < 10 ? pallet : 0
  if (b > 33 && b < 53) return y < 14 && (y % 6 || b % 7) ? crate : 0
  return 0
}

export interface Bay { cells: Int32Array; size: [number, number, number]; low: [number, number, number] }
export interface Leg { lo: [number, number, number]; hi: [number, number, number] }
/** `posts` stand at the kerb and do not break. `data` has all of it but their feet, which go a cell into the pavement and stay. */
export interface LoadStamp { road: number; bays: Bay[]; legs: Leg[]; posts: Leg[]; data: number[]; feet: number[] }

export function loadStamp(top: (x: number, z: number) => number): LoadStamp {
  const { s: s0, bay, bays, t0, t1, leg } = LOAD
  const [lx, lz] = placeOf(s0 + 0.6, leg).map((v) => Math.round(v) - LEG / 2)
  const road = top(lx, lz), under = road + CLEAR, data: number[] = [], feet: number[] = [], made: Bay[] = [], legs: Leg[] = [], posts: Leg[] = []
  for (let i = 0; i < bays; i++) {
    const a0 = s0 + i * bay
    const part = turned(a0, a0 + bay, t0, t1, (s, t, _x, _z, put) => {
      const a = Math.floor((s - s0) * M), b = Math.floor((t - t0) * M)
      for (let y = 0; y < DEPTH; y++) { const k = loadKind(a, b, y); if (k) put(under + y, under + y + 1, k) }
    })
    const { box } = editOf(part), size = [0, 1, 2].map((k) => Math.ceil((box[k + 3] - box[k]) / 4) * 4) as [number, number, number]
    const cells = new Int32Array(size[0] * size[1] * size[2])
    for (let n = 0; n < part.length; n += 7) for (let x = part[n]; x < part[n + 1]; x++) {
      cells[x - box[0] + size[0] * (part[n + 4] - box[2] + size[2] * (part[n + 2] - box[1]))] = part[n + 6]
    }
    made.push({ cells, size, low: [box[0], box[1], box[2]] })
    data.push(...part)
    const x = lx + (i & 1) * 2, z = lz + (i >> 1) * 2
    legs.push({ lo: [x, road, z], hi: [x + 2, under, z + 2] })
    for (let y = road; y < under; y += 4) data.push(x, x + 2, y, Math.min(under, y + 4), z, z + 2, (y - road) / 4 % 2 ? black : yellow)
    // The kerb's own posts are not breakaway: they stand, and the load tips off them toward the road.
    const [px, pz] = placeOf(a0 + bay / 2, KERB_POST).map(Math.round)
    const foot = top(px, pz)
    posts.push({ lo: [px - 1, foot, pz - 1], hi: [px + 2, under, pz + 2] })
    data.push(px - 1, px + 2, foot, under, pz - 1, pz + 2, steel)
    feet.push(px - 1, px + 2, foot - 1, foot, pz - 1, pz + 2, steel)
  }
  return { road, bays: made, legs, posts, data, feet }
}

// ── The hoarding ──

/** Across the mouth of Natoma Street, from wall to wall: how far in from Fremont, and how tall (cells): over a car. A
 *  street pole stands 16 m in: boards round it took it down with them, and what was left shut the lane to the next car. */
export const HOARDING = { s0: 161.6, s1: 173.4, t: -14.5, tall: 28 } as const
const red = kindOf(WOOD, hue(0, 4)) | LOOSE, white = kindOf(WOOD, grey(1)) | LOOSE, ply = kindOf(WOOD, hue(3, 6)) | LOOSE, stud = kindOf(WOOD, hue(2, 8)) | LOOSE

export function hoardingData(top: (x: number, z: number) => number, solid: World['solid'] = () => false): number[] {
  const { s0, s1, t, tall } = HOARDING
  return turned(s0, s1, t - 0.4, t + 0.2, (s, at, x, z, put) => {
    const y = top(x, z)
    // Into a wall, or up one: what stands there stays as it is.
    if (Math.abs(y - top(...placeOf(167.5, t).map(Math.round) as [number, number])) > 8 || solid(x, y + 2, z)) return
    const board = at > t, a = Math.floor((s - s0) * M)
    if (!board) { if (a % 20 < 2) put(y, y + tall, stud); return }
    put(y, y + 8, ply)
    put(y + 8, y + 14, Math.floor(a / 9) % 2 ? red : white)
    put(y + 14, y + tall - 4, ply)
    put(y + tall - 4, y + tall, Math.floor(a / 9) % 2 ? white : red)
  })
}

/** The boards as the solver's breakaway pieces, so a car at 36 km/h or more takes out every one its body meets and not
 *  only the cells its sampled points fall in (slower, it ploughs through them, being loose). World-square boxes along the
 *  line, each lapping the next: they are met at once, and the car pays the solver's toll for one blow. */
const PANEL = 8, STEP = 3, OPENING = 20
export function panels(list: ArrayLike<number>): Leg[] {
  const road = new Map<string, number>()
  for (let i = 0; i < list.length; i += 7) for (let x = list[i]; x < list[i + 1]; x++) {
    const key = `${x},${list[i + 4]}`
    road.set(key, Math.min(road.get(key) ?? Infinity, list[i + 2]))
  }
  const out: Leg[] = []
  for (let s = HOARDING.s0; s < HOARDING.s1; s += STEP * Math.SQRT2 / M) {
    const [x, z] = placeOf(s, HOARDING.t - 0.1).map((v) => Math.round(v) - PANEL / 2)
    let low = Infinity
    for (let i = 0; i < PANEL * PANEL; i++) low = Math.min(low, road.get(`${x + i % PANEL},${z + Math.floor(i / PANEL)}`) ?? Infinity)
    if (low < Infinity) out.push({ lo: [x, low, z], hi: [x + PANEL, low + OPENING, z + PANEL] })
  }
  return out
}

// ── The ramp ──

/** Its foot and lip, metres along; its middle, metres right; half its width and its height; how it steepens (1 is a plain
 *  slope, which throws a car's nose down as its back wheels leave: the curve lifts the nose as it goes). */
export const RAMP = { s: 308, lip: 330, t: 0, half: 3.8, rise: 1.2, curve: 2 } as const
/** The least flight that counts as one, seconds of the world. */
export const AIR_S = 0.4
const asphalt = kindOf(CONCRETE, grey(11)), gold = kindOf(CONCRETE, hue(4, 4)), chalk = kindOf(CONCRETE, grey(1))
/** Its top over its foot, metres, at `s`. */
export const rampRise = (s: number) => RAMP.rise * Math.max(0, (s - RAMP.s) / (RAMP.lip - RAMP.s)) ** RAMP.curve
/** How long a car leaving the lip at `speed` (m/s) is off the ground. */
export function flight(speed: number): number {
  const up = speed * Math.sin(Math.atan(RAMP.curve * RAMP.rise / (RAMP.lip - RAMP.s)))
  return (up + Math.sqrt(up * up + 2 * 9.8 * RAMP.rise)) / 9.8
}
export function rampData(top: (x: number, z: number) => number): number[] {
  const foot = top(...placeOf(RAMP.s, RAMP.t).map(Math.round) as [number, number])
  return turned(RAMP.s, RAMP.lip, RAMP.t - RAMP.half, RAMP.t + RAMP.half, (s, t, x, z, put) => {
    const y = foot + Math.round(rampRise(s) * M), ground = top(x, z), side = Math.abs(t - RAMP.t)
    if (y <= ground) return
    // Free roam's own ramp (street-course.ts) is painted so: gold edges and lip, chalk arrows up the middle.
    const arrow = s - RAMP.s + 0.7 * side
    put(ground, y, side > RAMP.half - 0.5 || s > RAMP.lip - 0.4 ? gold : side < 2.5 && arrow > 5 && arrow < 19 && arrow % 3 < 0.8 ? chalk : asphalt)
  })
}

// ── In play ──

/** A piece is laid once its street is in and the car is this near (metres along). */
const NEAR_M = 260
type State = 'none' | 'arming' | 'stands' | 'falling' | 'spent'

export function setPieces(host: PieceHost | null): StagePiece & { readonly state: { load: State; hoarding: State; ramp: State } } {
  let world: World | null = null, ramp: State = 'none', hoarding: State = 'none', load: State = 'none'
  let boards: number[] = [], slope: number[] = [], stamp: LoadStamp | null = null
  let cutAt = 0, clock = 0, dropped = false, flying = false, littered = false, late = false, warned = false, over = false
  /** Bays the solver still holds: a body and its part of the leg told once, until that part is cut. */
  const told = new Set<number>()
  /** The hoarding's panels the solver holds. */
  const held = new Map<string, Leg>()
  const struck = new Set<number>(), pose = new Float64Array(5)
  const top = (x: number, z: number) => world!.roadTop(x, z, 0)
  const near = (s: number, at: number, t = 0) => { const [x, z] = placeOf(at, t); return Math.abs(s - at) < NEAR_M && world!.ready(x, z) }

  // What fell lies where the next try drives: the air over that stretch is put back before the load stands again, and
  // once more `under` it when the last of it has come to rest.
  const sweep = (under = false) => {
    if (!stamp || !world) return
    const { road } = stamp, stands = under ? [...stamp.legs, ...stamp.posts] : []
    world.lay(editOf(turned(LOAD.s - 12, LOAD.s + 22, -6, PAVEMENT, (_s, _t, x, z, put) => {
      const y = top0.get(`${x},${z}`)
      if (y === undefined || stands.some(({ lo, hi }) => x >= lo[0] && x < hi[0] && z >= lo[2] && z < hi[2])) return
      put(y, road + CLEAR + (under ? 0 : DEPTH + 4), 0)
    })))
  }
  // The road's own height under that stretch, read before anything is laid on it. A column in which the city has something
  // (a lamp, a tree, a signal's arm over the road) is not in it, and is never swept.
  const top0 = new Map<string, number>()
  let surveyed = false
  /** A metre of street at a time, with the page's other work between: in one go it held the frame for 0.17 s, mid-chase. */
  const survey = async () => {
    if (surveyed) return
    const road = top(...placeOf(LOAD.s, LOAD.leg).map(Math.round) as [number, number]), high = road + CLEAR + DEPTH + 4
    for (let s0 = LOAD.s - 12; s0 < LOAD.s + 22; s0++) {
      turned(s0, s0 + 1, -6, PAVEMENT, (s, t, x, z) => {
        const y = top(x, z)
        if (t > KERB_POST - 0.5 && (s < LOAD.s - 2 || s > LOAD.s + 13 || y > road + 8)) return
        // An arm is two cells thick.
        for (let up = y + 1; up < high; up += 2) if (world!.solid(x, up, z)) return
        top0.set(`${x},${z}`, y)
      })
      await new Promise((next) => setTimeout(next, 0))
      if (over) return
    }
    surveyed = true
  }

  async function arm() {
    if (!host || !world) return
    load = 'arming'
    await survey()
    if (over) return
    if (littered) { sweep(); littered = false; late = true }
    const made = loadStamp(top), at = world
    // Every body and leg is known to the solver before a cell is laid, so a refusal never leaves a post that will not break.
    for (let i = 0; i < made.bays.length; i++) {
      if (told.has(i)) continue
      const { cells, size, low } = made.bays[i], { lo, hi } = made.legs[i]
      const region = await host.registerRegion({ cells, size, low, poolRoot: 0, lod: 0 })
      const leg = region ? await host.registerBreakaway({ lo, hi, shearDip: 0.06, triggerRegion: region }) : 0
      if (!leg) throw new Error('the solver refused the load')
      told.add(i)
    }
    if (over) return
    if (!at.lay(editOf([...made.data, ...made.feet]))) throw new Error('the load was not laid')
    stamp = made
    load = 'stands'
  }

  const partStands = (i: number) => { const { lo, hi } = stamp!.legs[i]; return world!.solid(lo[0], (lo[1] + hi[1]) >> 1, lo[2]) }
  /** How many of the leg's parts still stand; the cut ones are no longer the solver's. */
  const standing = () => { let n = 0; for (let i = 0; i < stamp!.legs.length; i++) if (partStands(i)) n++; else if (seen) told.delete(i); return n }
  let seen = false

  return {
    get state() { return { load, hoarding, ramp } },
    step(f) {
      if (over) return
      world = f.world
      clock = f.clock
      const { at, front, speed, feet } = f.car, s = alongOf(at[0], at[2]), t = rightOf(at[0], at[2])
      if (s < -NEAR_M || s > 600 || Math.abs(t) > NEAR_M) return
      if (ramp === 'none' && near(s, RAMP.lip)) {
        slope = rampData(top)
        if (f.world.lay(editOf(slope))) ramp = 'stands'
      }
      if (hoarding === 'none' && near(s, 167.5, HOARDING.t)) {
        boards = hoardingData(top, f.world.solid)
        if (f.world.lay(editOf(boards))) {
          hoarding = 'stands'
          // Only those the solver does not hold yet: a panel nobody broke is still its own on a retry.
          for (const leg of host ? panels(boards) : []) {
            const key = leg.lo.join()
            if (held.has(key)) continue
            held.set(key, leg)
            void host!.registerBreakaway({ ...leg, shearDip: 0.05, triggerRegion: 0 }).then((id) => { if (!id) held.delete(key) }, () => held.delete(key))
          }
        }
      }
      if (load === 'none' && near(s, LOAD.s) && s < LOAD.s - 25 && (!littered || Math.abs(f.clock - cutAt) > RESTS_S)) {
        void arm().catch((e) => { load = 'spent'; if (!warned) { warned = true; console.warn('intro: no load over Fremont Street', e) } })
      }
      if (load === 'stands' && late && clock - cutAt > LATE_S) {
        late = false
        if (Math.abs(s - LOAD.s) > SWEEP_M) sweep(true)
      }
      if (load === 'stands' && stamp) {
        const up = standing()
        if (up === LOAD.bays) seen = true
        else if (seen) { load = 'falling'; littered = true; cutAt = f.clock; dropped = false; struck.clear(); f.emit('creak') }
      }
      if (load === 'falling') {
        const down = f.clock - cutAt
        if (down >= FELL_S && down <= DOWN_S) {
          const wide = LOAD.bay * LOAD.bays
          for (const id of f.police) {
            if (struck.has(id) || !f.street.where(id, pose)) continue
            const cs = alongOf(pose[0], pose[2]), ct = rightOf(pose[0], pose[2])
            if (cs < LOAD.s - 1.5 || cs > LOAD.s + wide + 1.5 || ct < LOAD.t0 - 0.6 || ct > LOAD.t1 + 0.6) continue
            if (struck.size === 0) f.emit('caught')
            struck.add(id)
            // The bodies strike it themselves; this is the rule every fallen breaker has for what is under it (features/pursuit-breakers.ts).
            f.street.hitCar(id, [pose[0], pose[1] + 14, pose[2]], [0, -1, 0], 'rocket', [0, 1, 0])
          }
        }
        if (!dropped && (struck.size > 0 || down >= 0.95)) {
          dropped = true
          f.emit('drop', s > LOAD.s + 2 ? 'behind' : 'ahead')
        }
        if (down > DOWN_S) load = 'spent'
      }
      if (hoarding === 'stands' && s > HOARDING.s0 - 1 && s < HOARDING.s1 + 1) {
        // Its nose at the boards, going in or coming out.
        const nose = t + (front[2] * AX - front[0] * AZ) * 2.4
        if (Math.min(t, nose) <= HOARDING.t + 0.4 && Math.max(t, nose) >= HOARDING.t - 0.4 && speed > 20) { hoarding = 'spent'; f.emit('through') }
      }
      if (!flying && feet === 0 && s > RAMP.lip - 1 && s < RAMP.lip + 8 && Math.abs(t - RAMP.t) < RAMP.half + 1 && front[0] * AX + front[2] * AZ > 0.7 && flight(speed / M) >= AIR_S) {
        flying = true
        f.emit('air')
      } else if (flying && feet >= 2) { flying = false; f.emit('land') }
    },
    reset() {
      if (world) {
        // Boards a car went through, or none did: both are taken out, and stand whole for the next try.
        for (const [key, { lo, hi }] of held) {
          let stands = false
          for (let i = 0; i < PANEL * PANEL && !stands; i++) stands = world.solid(lo[0] + i % PANEL, (lo[1] + hi[1]) >> 1, lo[2] + Math.floor(i / PANEL))
          if (!stands) held.delete(key)
        }
        if (boards.length) world.lay(editOf(boards, 0))
        // A load nobody brought down stands as it is (or goes on being laid). One that fell is swept up and hung again.
        if (stamp && (load === 'falling' || load === 'spent' && littered)) { standing(); load = 'none'; seen = false }
      }
      hoarding = 'none'; boards = []
      flying = false; dropped = false; struck.clear()
    },
    // The solver still holds the legs and panels nobody broke. One with no cells left breaks for nobody.
    clear() {
      over = true
      if (!world) return
      if (slope.length) world.lay(editOf(slope, 0))
      ramp = 'none'; slope = []
      if (!stamp) return
      world.lay(editOf(stamp.data, 0))
      if (littered || late) {
        sweep()
        const rest = LATE_S - (clock - cutAt)
        if (rest > 0) setTimeout(() => sweep(), rest * 1000)
      }
      load = 'spent'
    },
  }
}

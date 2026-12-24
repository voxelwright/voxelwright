// Taking cover on foot (#2568): one's back to what hides one, along it, and out past it to aim.
//
// It is one more move of traverse.ts: for as long as it lasts the body is where this says. The verbs and the states:
//
//   comes   a press of Cover with something near that hides a body: to it, and round with the back to it
//   in      standing behind what is as tall as a body, crouched behind what is not. Along it by the keys, to its end
//   out     aiming or firing: up over a low one, a step past the end of a tall one; back in when that is over
//
// It ends (the legs have the body again) by Cover pressed again, by going away from it, by Space over it (traverse.ts
// tries its own moves), when what hid the body is gone, when a car it was goes, and by whatever ends any other move:
// struck, knocked down, a car's door, the jetpack, the world put back.
//
// What hides is asked of the cells again every frame. Nothing is remembered of it but where its face is.
//
// Lengths are cells (10 cm), times seconds, speeds cells a second. `into` is the way square into the face, `right` the
// way along it to the right of one who looks at it. The body itself looks the other way: along to `right` it goes to its left.
import type { Asks, Columns, Ends, Ground, Move, Posed, Take, TakeName, Takes, Vec3 } from './traverse.ts'

export const COVER = {
  /** How far off it is looked for: three metres, a second's jog. */
  reach: 30,
  /** What hides a crouched body stands from under its knees to `low`, a standing one's to `tall`; up to `over` one aims over it standing. */
  low: 8, tall: 16, over: 13,
  /** How far the body's middle is from the face: its back is on it (kits/test/character-moves.mjs measures it on the drawn body). */
  out: { tall: 2.85, low: 2.6 },
  /** Down behind a low one, how high over its feet others see it by, still and as it goes along (15 for one who stands). */
  eyes: { still: 9.3, along: 11.1 },
  /** How fast along it, by hand of the wall. */
  along: { tall: 9, low: 8, up: 11 },
  /** How near to its end the body's middle goes. */
  edge: 2,
  /** To aim: how far past the end of it the middle comes, on the side of the hand with the gun and on the other; how far from the face; how fast. */
  past: { right: 2.6, left: 4.4 }, stands: 3.4, back: 6, steps: 40,
  /** From how far along it an end is stepped to. */
  corner: 8,
  /** How long the aim is let go before it is back in, going away is meant, and a gap in it counts. */
  settles: 0.3, pulls: 0.16, gone: 0.1,
  /** A car that goes faster than this is no cover any more. */
  drives: 10,
} as const

/** The takes of one in cover; `coverOut` has no recording: the body is drawn as it always is, coming to it, aiming. */
export const COVER_TAKES: ReadonlySet<string> = new Set<TakeName>(['coverStand', 'coverSideL', 'coverSideR', 'coverLow', 'coverLowL', 'coverLowR', 'coverOut'])
/** Those down behind something low. */
export const COVER_LOW: ReadonlySet<string> = new Set<TakeName>(['coverLow', 'coverLowL', 'coverLowR'])

const STEP_UP = 4, UNDER = 24
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const smooth = (u: number) => { const x = clamp(u, 0, 1); return x * x * (3 - 2 * x) }
const wrap = (a: number) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2
const yawOf = (way: readonly [number, number]) => Math.atan2(way[0], -way[1])
const wayOf = (yaw: number): [number, number] => [Math.sin(yaw), -Math.cos(yaw)]
type Way = [number, number]

/** The takes that go along it. */
const ASIDE: ReadonlySet<string> = new Set<TakeName>(['coverSideL', 'coverSideR', 'coverLowL', 'coverLowR'])
/** How far to its right a recording has gone at `t`, rounds and all. */
function alongAt(take: Take, t: number): number {
  const n = take.way.length / 3 - 1, x = (t % take.seconds) * take.hz, i = Math.min(n - 1, Math.floor(x)), at = (k: number) => take.way[k * 3 + 2] - take.way[2]
  return Math.floor(t / take.seconds) * at(n) + at(i) + (at(i + 1) - at(i)) * Math.min(1, x - i)
}

/** Columns of cells as one look found them, heights from a floor. */
class Look {
  private readonly bits: Uint32Array
  readonly mid: number
  readonly steps: number
  readonly lanes: number
  constructor(steps: number, lanes: number) { this.steps = steps; this.lanes = lanes; this.mid = (lanes - 1) / 2; this.bits = new Uint32Array(steps * lanes * 3) }
  read(columns: Columns, x: number, floor: number, z: number, way: Readonly<Way>): boolean {
    const found = columns(x, Math.round(floor) - UNDER, z, way[0], way[1], this.steps, this.lanes, 1)
    if (!found || found.length < this.bits.length) return false
    this.bits.set(found.subarray(0, this.bits.length))
    return true
  }
  solid(lane: number, step: number, h: number): boolean {
    const n = h + UNDER
    if (n < 0 || n >= 96 || step < 0 || step >= this.steps || lane < 0 || lane >= this.lanes) return false
    return (this.bits[(lane * this.steps + step) * 3 + (n >> 5)] >>> (n & 31) & 1) === 1
  }
  /** The first step at which anything from `lo` up to (not with) `hi` stands, or -1. */
  face(lane: number, lo: number, hi: number, from = 0, to = this.steps - 1): number {
    for (let i = Math.max(0, from); i <= to; i++) for (let h = lo; h < hi; h++) if (this.solid(lane, i, h)) return i
    return -1
  }
  /** How high what stands about `step` hides a body: 0 where it hides none. (The side of a car leans in by its windows.) */
  hides(lane: number, step: number, ground = 0): number {
    let h = 3
    for (; h < COVER.tall; h++) { let any = false; for (let i = -2; i <= 3 && !any; i++) any = this.solid(lane, step + i, ground + h); if (!any) break }
    return h < COVER.low ? 0 : h
  }
}

/** The way square into the face about `step`, from how far off it is in each lane. */
function square(look: Look, way: Readonly<Way>, step: number, lo: number, hi: number): Way | null {
  let n = 0, sx = 0, sy = 0, sxy = 0, sxx = 0
  for (let lane = Math.max(0, look.mid - 5); lane <= Math.min(look.lanes - 1, look.mid + 5); lane++) {
    const at = look.face(lane, lo, hi, step - 7, step + 7), x = lane - look.mid
    if (at < 0) continue
    n++; sx += x; sy += at; sxy += x * at; sxx += x * x
  }
  if (n < 4) return null
  const m = (n * sxy - sx * sy) / (n * sxx - sx * sx), long = Math.hypot(1, m)
  return [(way[0] + way[1] * m) / long, (way[1] - way[0] * m) / long]
}

export interface Spot { /** On the face, at the height of the floor before it. */ readonly at: Vec3; readonly into: Way; /** How high it hides (`COVER.tall` for all of a body). */ readonly high: number }

/** The ways looked, from the way one goes: straight on first, and behind one last. */
const FAN = [0, 0.5, -0.5, 1, -1, 1.57, -1.57, 2.3, -2.3, Math.PI]
/** What a step to the side costs against one ahead (cells a radian): a wall a metre off at one's shoulder is as near as one 2.5 m ahead. */
const ROUND = 9
const far = new Look(COVER.reach + 6, 9)

/** The nearest thing to be behind, or null. `clear`: whether one sees through what stands at a place (a shop's window hides nobody). */
export function findCover(columns: Columns, feet: Readonly<Vec3>, yaw: number, clear?: (x: number, y: number, z: number) => boolean): Spot | null {
  let best: Spot | null = null, least = Infinity
  for (const by of FAN) {
    const way = wayOf(yaw + by), costs = Math.abs(by) * ROUND
    if (costs >= least || !far.read(columns, feet[0], feet[1], feet[2], way)) continue
    let ground = 0, at = -1
    for (let i = 1; i <= COVER.reach && i + costs < least; i++) {
      if (far.face(far.mid, ground + STEP_UP, ground + 17, i, i) >= 0) { at = i; break }
      let top = ground + STEP_UP
      while (top > ground - 7 && !far.solid(far.mid, i, top - 1)) top--
      // (Over a drop it does not go. A crack is none.)
      if (top <= ground - 7) { if (far.face(far.mid, ground - 7, ground + STEP_UP, i + 1, i + 3) < 0) break; continue }
      ground = top
    }
    if (at < 0) continue
    const high = Math.min(...[-1, 0, 1].map((a) => far.hides(far.mid + a, at, ground)))
    if (!high) continue
    const into = square(far, way, at, ground + 3, ground + COVER.low)
    if (!into || into[0] * way[0] + into[1] * way[1] < 0.5) continue
    const x = feet[0] + way[0] * at, z = feet[2] + way[1] * at, y = Math.round(feet[1]) + ground
    if (clear && [5, 7].some((h) => clear(x + into[0] * 0.5, y + h, z + into[1] * 0.5))) continue
    best = { at: [x, y, z], into, high }; least = at + costs
  }
  return best
}

/** How far the look along the face begins before it. */
const BEFORE = 8

/** In cover at a spot. */
export function inCover(columns: Columns, takes: () => Takes, spot: Spot, asks: Asks, ground: Ground): Move {
  let into: Way = [...spot.into], high = spot.high, state: 'comes' | 'in' | 'out' = 'comes'
  // Where the body's back is, on the face; how far it is off that to aim (along to the right, and back from the face).
  const face: Vec3 = [...spot.at], off: Way = [0, 0], aim: Way = [0, 0]
  const right = (): Way => [-into[1], into[0]]
  const near = new Look(20, 2 * (COVER.corner + 4) + 1)
  const from: Vec3 = [...asks.feet], yaw0 = asks.yaw
  let y = asks.feet[1], yaw = yaw0, was: Vec3 = [...asks.feet], speed: Vec3 = [...asks.speed]
  let t = 0, clip = 0, pace = 0, name: TakeName = 'coverOut', low = high < COVER.tall, since = 1, lets = 0, pulls = 0, gone = 0, held = asks.wish, fresh = !held, side: -1 | 0 | 1 = 0
  const outBy = () => low ? COVER.out.low : COVER.out.tall
  const place = (): Way => { const r = right(), b = outBy() + off[1]; return [face[0] + r[0] * off[0] - into[0] * b, face[2] + r[1] * off[0] - into[1] * b] }
  const [sx, sz] = place(), way0 = Math.hypot(sx - from[0], sz - from[2])
  const seconds = clamp(1.5 * way0 / clamp(Math.hypot(asks.speed[0], asks.speed[2]), 50, 90), 0.18, 0.9)
  /** How many cells along it to the first place one sees past it, or 0: it goes on further than that. */
  const endOf = (s: number): number => { for (let n = 1; n <= COVER.corner; n++) if (near.face(near.mid + s * n, 9, COVER.tall, 0, BEFORE + 4) < 0) return n; return 0 }
  /** Where the body goes to aim: over a low one, past the nearer end of a tall one (that on the side it looks to first), or a step out from it. */
  const picksAim = (look: number) => {
    const w = wayOf(look), r = right(), to = w[0] * r[0] + w[1] * r[1]
    aim[0] = 0; aim[1] = COVER.stands - outBy(); side = 0
    if (high <= COVER.over) return
    const ends = ([1, -1] as const).map((s) => [s, endOf(s)] as const).filter(([, n]) => n > 0).sort((a, b) => (a[1] - a[0] * to * 6) - (b[1] - b[0] * to * 6))
    for (const [s, n] of ends) {
      const by = s * (n - 0.5 + (s > 0 ? COVER.past.right : COVER.past.left)), b = COVER.stands, x = face[0] + r[0] * by - into[0] * b, z = face[2] + r[1] * by - into[1] * b
      const floor = ground.floorAt(x, y + STEP_UP, z)
      if (!(Math.abs(floor - y) <= STEP_UP) || near.face(Math.round(near.mid + by), STEP_UP + 1, 17, BEFORE - 5, BEFORE - 2) >= 0) continue
      aim[0] = by; side = s
      return
    }
    aim[1] = COVER.back
  }
  const ends = (to: Way, faces: number): Ends => ({ speed: [to[0], 0, to[1]], grounded: true, yaw: faces, feet: [was[0], y, was[2]] })
  return {
    get into() { return into },
    step(dt, asks) {
      t += dt; since += dt
      const wish = asks.wish, r = right()
      if (!wish || !held || wish[0] * held[0] + wish[1] * held[1] < 0.7) fresh = true
      // Away from it, once that is asked anew: held since before, it is only the way the body came, or went along it
      // before the face turned (round the corner of a car).
      pulls = wish && fresh && wish[0] * into[0] + wish[1] * into[1] < -0.7 ? pulls + dt : 0
      if ((asks.cover && t > dt) || pulls > COVER.pulls) return ends(wish && pulls ? [wish[0] * 26, wish[1] * 26] : [0, 0], wish && pulls ? yawOf(wish) : yaw)
      // What there is of it now, along the face where the body is.
      const seen = near.read(columns, face[0] - into[0] * BEFORE, y, face[2] - into[1] * BEFORE, into)
      let moves = 0
      if (seen) {
        const about = [-2, -1, 0, 1, 2].map((a) => near.hides(near.mid + a, BEFORE)), hiding = about.filter((h) => h > 0)
        gone = hiding.length >= 2 && about.slice(1, 4).some((h) => h > 0) ? 0 : gone + dt
        if (gone > COVER.gone) return ends([0, 0], yaw)
        // (Down as soon as any of it is low, up again when all of it is tall.)
        if (hiding.length && gone === 0) { high = Math.min(...hiding); const down = high < COVER.tall; if (down !== low && (down || since > 0.35)) { low = down; since = 0 } }
        // The body keeps square to it and as near, however it goes on.
        const steps = [-1, 0, 1].map((a) => near.face(near.mid + a, 3, COVER.low, BEFORE - 5, BEFORE + 5)).filter((i) => i >= 0)
        if (steps.length) {
          // (A look says only which cell the face is in; how far into it, two more questions do.)
          const step = Math.min(...steps), open = (d: number) => { const found = columns(face[0] + into[0] * d, Math.round(y) + 3, face[2] + into[1] * d, 1, 0, 1, 1, 1); return !found || (found[0] & 0x1f) === 0 }
          let hi: number = step - BEFORE, lo = hi - 1
          for (let i = 0; i < 3; i++) { const m = (lo + hi) / 2; if (open(m)) lo = m; else hi = m }
          const by = clamp(((lo + hi) / 2) * Math.min(1, dt * 10), -30 * dt, 30 * dt)
          face[0] += into[0] * by; face[2] += into[1] * by
        }
        const turned = square(near, into, BEFORE, 3, COVER.low)
        if (turned && turned[0] * into[0] + turned[1] * into[1] > 0.8) { const k = Math.min(1, dt * 5), x = into[0] + (turned[0] - into[0]) * k, z = into[1] + (turned[1] - into[1]) * k, long = Math.hypot(x, z); into = [x / long, z / long] }
      }
      // Out to aim, and in again a moment after.
      if (asks.aims && t > 0.12) { if (state !== 'out' || lets > COVER.settles) picksAim(asks.look); state = 'out'; lets = 0 } else if (state === 'out') { lets += dt; if (lets > COVER.settles) { aim.fill(0); side = 0 } }
      const back = state === 'out' && lets > COVER.settles
      const dx = aim[0] - off[0], dz = aim[1] - off[1], left = Math.hypot(dx, dz), by = left > 0 ? Math.min(1, Math.max(6, Math.min(COVER.steps, left * 14)) * dt / left) : 0
      off[0] += dx * by; off[1] += dz * by
      if (back && Math.hypot(off[0], off[1]) < 0.8) { state = 'in'; since = 0 }
      // Along it.
      const over = state === 'out' && !back && aim[0] === 0 && high <= COVER.over
      const asked = wish && (state === 'in' || over) ? wish[0] * r[0] + wish[1] * r[1] : 0, s = Math.abs(asked) > 0.4 ? Math.sign(asked) : 0
      let may = s !== 0 && seen && near.hides(near.mid + s * COVER.edge, BEFORE) > 0 && near.hides(near.mid + s, BEFORE) > 0
      if (may) {
        const [px, pz] = place(), floor = ground.floorAt(px + r[0] * s * 2, y + STEP_UP, pz + r[1] * s * 2)
        may = Math.abs(floor - y) <= STEP_UP && !ground.shut([px, y, pz], [r[0] * s, r[1] * s], low ? 9 : 15)
      }
      if (may && !pulls) { held = wish; fresh = false }
      const goes = may ? s * (over ? COVER.along.up : low ? COVER.along.low : COVER.along.tall) : 0
      pace += clamp(goes - pace, -90 * dt, 60 * dt)
      if (!may && s !== 0) pace = 0
      const going = state !== 'out' && ASIDE.has(name) && Math.abs(pace) > 1 ? takes()[name] : undefined
      if (going) {
        // The recording says when the body goes and when it waits for its other foot: so the shoes stay where they stand.
        const next = clip + (Math.abs(pace) * dt * going.seconds) / Math.max(1, Math.abs(alongAt(going, going.seconds)))
        moves = Math.sign(pace) * Math.abs(alongAt(going, next) - alongAt(going, clip)); clip = next
      } else moves = pace * dt
      face[0] += r[0] * moves; face[2] += r[1] * moves

      // Where that puts the body, and which way it looks.
      const u = clamp(t / seconds, 0, 1), k = 1 - (1 - u) ** 1.5, [px, pz] = place()
      const feet: Vec3 = [from[0] + (px - from[0]) * k, y, from[2] + (pz - from[2]) * k]
      const floor = ground.floorAt(feet[0], y + STEP_UP, feet[2])
      if (!(y - floor <= STEP_UP + 2)) return { speed: [speed[0], 0, speed[2]], grounded: false, yaw }
      feet[1] = y += clamp(floor - y, -40 * dt, 30 * dt)
      const behind = yawOf([-into[0], -into[1]])
      if (state === 'comes') {
        // It runs there, and comes round over the last of it.
        const goesTo = way0 > 5 ? yawOf([(sx - from[0]) / way0, (sz - from[2]) / way0]) : yaw0, first = yaw0 + wrap(goesTo - yaw0) * smooth(u / 0.35)
        yaw = first + wrap(behind - first) * smooth((u - 0.45) / 0.55)
        if (u >= 1) state = 'in'
      } else yaw += wrap((state === 'out' && !back ? asks.look : behind) - yaw) * (1 - Math.exp(-dt * 16))

      const settled = state === 'in' || (state === 'comes' && u > 0.72)
      const sides = settled && Math.abs(pace) > 1
      // (`pace` to the right of one who looks at the wall is to the left of one with their back to it.)
      const next: TakeName = !settled ? 'coverOut' : low ? (sides ? (pace > 0 ? 'coverLowL' : 'coverLowR') : 'coverLow') : sides ? (pace > 0 ? 'coverSideL' : 'coverSideR') : 'coverStand'
      if (next !== name) { name = next; clip = 0 }
      const take = takes()[name]
      if (take) {
        if (!sides) clip += dt
        // (Round and round is the figure's to make of it: others are told a time that goes on. They are told no more than a minute.)
        if (clip > 50) clip %= Math.max(0.1, take.seconds)
      }
      if (dt > 0) speed = feet.map((v, a) => (v - was[a]) / dt) as Vec3
      was = feet
      return { feet: [...feet], yaw, take: name, t: clip, left: null, right: null, speed, side: state === 'out' && !back ? side : 0, covered: state === 'in' || back || (state === 'out' && left > 1.2) }
    },
  }
}

// The Bay Bridge Run. Time here is time spent in control, in seconds.
import { CHASE_ROUTE } from './chase-route.ts'
import { M, Route } from './chase.ts'
import { LOOSE, stampBoxes, looseTimber } from '../../../../../engine/page/racing/pursuit-breakers.ts'

export const OPENING_M = 1980
export const OPENING_SPEED = 95 * 0.44704 * M
export const FORK_M = CHASE_ROUTE.marks.anchorage
// Three and a half seconds to choose a lane before the first hit at 95 mph.
export const BARRIER_M = OPENING_M + 150
export const CLEAR_S = 8
/** Seconds from the boost to the objective to hide, whoever is still talking. */
export const HIDE_BY_S = 7
/** Mack's door (metres: garage-sites.ts `avenue-body-shop`), and how near it the prompt turns from the way there to the door. */
export const BAY = [51292.9, 69774.2] as const, BAY_NEAR_M = 120
/**
 * The quiet drive is cut short (#2063): once the car is this far (metres) from where the police gave up, or after this long
 * (seconds) wherever it is, so a locked street cannot hold it. Not before the all-clear has been heard, nor this near the bay.
 */
export const CUT_AFTER_M = 250, CUT_LATEST_S = 40, CUT_LEAST_S = 4, CUT_FAR_M = 600
/** Unseen for this long (seconds), the car counts as hidden and the prompt says to stay put. */
export const HIDDEN_S = 2
/** Seconds stationary beside a cruiser before containment triggers (`BOXED IN`). */
export const PINNED_S = 5
/** Max cruiser distance (metres) that counts as surrounding a stationary player car (`BOXED IN`). */
export const PINNED_M = 22
/**
 * Kept within this of one place (metres) with a cruiser on it for this long (seconds), a car is contained whether it
 * stands or shuffles to and fro. Without it one that rocked at 2 m/s beside a cruiser was neither caught nor away.
 */
export const CORNERED_M = 25, CORNERED_S = 12
/**
 * And this long in one place before there is anywhere to hide, wherever the cruisers are: what the car struck can keep them
 * off it, and it stood there neither caught nor away. Longer than it takes to back out and go round.
 */
export const STALLED_S = 15
/** Minimum car speed (m/s, ~50 mph) before Unit 22 calls the player out as flying at 140. */
export const BOOST_CALL_MS = 22
export const TORO = { model: 'toro_furia_60', respray: { colour: '#ff670b', finish: 1 } } as const

/** Share the surveyed upper deck with the highway checks. At Rincon the
 * pilots and navigation both turn onto the actual two-lane downtown ramp. */
export function downtownRoute(): Route {
  const { points, spans, downtown: ramp } = CHASE_ROUTE
  const bridge: number[] = []
  for (let i = 0; i < spans.length && spans[i] < ramp.fork; i += 3) bridge.push(spans[i], spans[i + 1], spans[i + 2])
  // The graph marks the bottom as ground 90 m early. Read the actual
  // deck to its end, where the placement code falls back to the street.
  for (let i = 0; i < ramp.spans.length; i += 3) bridge.push(ramp.fork + ramp.spans[i], ramp.spans[i + 1], ramp.spans[i + 2] || 2)
  return new Route({ points: [...points.slice(0, 2 * ramp.fork), ...ramp.points], spans: bridge })
}

// Leave the two right lanes open (or, for `side` 1, the two left). The striped planks are real breakable cells.
export function bridgeBarricade(route: Route, top: (x: number, z: number, layer: number) => number, at = BARRIER_M, side: -1 | 1 = -1) {
  const p = route.spot(at * M), ax = p.dx, az = p.dz, fx = az * side, fz = -ax * side
  const ox = p.x - fx * 31, oz = p.z - fz * 31
  const y = top(Math.round(ox), Math.round(oz), p.layer)
  const board = stampBoxes({ ax, az, fx, fz, ox, oz, blueprint: looseTimber(8.8) }, y)
  const blocks = Array.from(board.data)
  for (let i = 0; i < 4; i++) {
    const cx = Math.round(ox + fx * 50 - ax * i * 34), cz = Math.round(oz + fz * 50 - az * i * 34)
    const road = top(cx, cz, p.layer)
    for (let k = 0; k < 7; k++) {
      const r = k === 0 ? 2 : k < 4 ? 1 : 0
      blocks.push(cx - r, cx + r + 1, road + k, road + k + 1, cz - r, cz + r + 1, 10 | LOOSE | ((k === 4 ? 1 : 39) << 8))
    }
  }
  return Int32Array.from(blocks)
}

/** High-visibility breakable right-edge chevrons and cones guiding the driver into the Downtown right exit (`FORK_M`). */
export function exitMarker(route: Route, top: (x: number, z: number, layer: number) => number) {
  const blocks: number[] = []
  for (const back of [165, 115, 65, 20]) {
    const p = route.spot((FORK_M - back) * M), ax = p.dx, az = p.dz, rx = -az, rz = ax
    // Right edge of the 5-lane deck (~75 cells right of centre): clear of the open right exit lanes, breakable if clipped.
    const edge = (p.lanes * 33) / 2 - 4
    const ox = p.x + rx * edge, oz = p.z + rz * edge
    const road = top(Math.round(ox), Math.round(oz), p.layer)
    // Two staggered striped orange/white pylons per station so the right lane reads as an exit from 150+ m out.
    for (let j = 0; j < 2; j++) {
      const cx = Math.round(ox - ax * j * 18 - rx * j * 6), cz = Math.round(oz - az * j * 18 - rz * j * 6)
      const y = top(cx, cz, p.layer)
      for (let k = 0; k < 16; k++) {
        const r = k < 3 ? 2 : 1
        blocks.push(cx - r, cx + r + 1, y + k, y + k + 1, cz - r, cz + r + 1, 10 | LOOSE | ((k % 4 < 2 ? 39 : 1) << 8))
      }
    }
    // Tall striped orange/white chevron sign post just inside the right parapet, clearly visible above car roofs.
    const bx = Math.round(ox + rx * 2), bz = Math.round(oz + rz * 2)
    for (let k = 8; k < 28; k += 4) {
      blocks.push(bx - 2, bx + 3, road + k, road + k + 4, bz - 2, bz + 3, 10 | LOOSE | (((k / 4) % 2 === 0 ? 39 : 1) << 8))
    }
  }
  return Int32Array.from(blocks)
}

export type Scene = 'bridge' | 'boost' | 'hide' | 'garage' | 'done'
export type Cue = 'opening' | 'call' | 'boost' | 'hide' | 'lost' | 'hot' | 'clear' | 'boxed' | 'wreck'
export type Failure = 'boxed' | 'wreck'
export interface Sight { x: number; y: number; z: number; heading: number }

/** Whether a car this far right of the road's middle (cells) meets the planks of a barricade that shuts `side`. */
export const meetsPlanks = (right: number, side: -1 | 1) => right * side > -23 && right * side < 85

/** A nearby cruiser can see alongside itself. Farther out the target must
 * be ahead and visible through the actual world, including opened gaps. */
export function seesCar(
  c: Sight,
  at: ArrayLike<number>,
  solid: (x: number, y: number, z: number) => boolean,
  los?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => boolean,
): boolean {
  const dx = at[0] - c.x, dz = at[2] - c.z, d = Math.hypot(dx, dz)
  if (d > 180 * M || (d > 24 * M && dx * Math.cos(c.heading) + dz * Math.sin(c.heading) < 0.48 * d)) return false
  const y0 = c.y + 8, dy = at[1] + 5 - y0
  if (Math.abs(dy) > Math.max(45, d * 0.45)) return false
  // Check both bumper-level and roof/lightbar-level rays so a low curb or passing sedan on a straight street
  // cannot blind a cruiser; real buildings and corners still block both heights.
  const clearRay = (ya: number, yb: number) => {
    if (los) return los(c.x, ya, c.z, at[0], yb, at[2])
    const n = Math.ceil(d / 2), span = yb - ya // Two-cell outer walls must not fall between samples.
    for (let i = 1; i < n; i++) {
      const t = i / n
      if (solid(Math.floor(c.x + dx * t), Math.floor(ya + span * t), Math.floor(c.z + dz * t))) return false
    }
    return true
  }
  return clearRay(y0, at[1] + 5) || clearRay(c.y + 14, at[1] + 12)
}

export interface RunFrame {
  downtown: boolean
  boosted: boolean
  onAir: boolean
  /** A cruiser sees the car. */
  seen: boolean
  /** A cruiser the street still owes the chase is on its way: nobody has got away yet, though nobody sees the car. */
  owed?: boolean
  nearest: number // metres to the closest cruiser
  speed: number // metres per second
  wreck: boolean
  /** Held still by a cruiser across the front (pressure.ts): it counts as contained at once. */
  held?: boolean
  /** Where the car is (metres, x and z), to tell a car going somewhere from one kept to a spot. */
  at?: readonly [number, number]
}

export class BayRun {
  scene: Scene = 'bridge'
  lost = 0
  seen = true
  boosted = false
  failure: Failure | null = null
  private _pinned = 0
  private spot: readonly [number, number] | null = null
  private cornered = 0
  private stalled = 0
  private inScene = 0
  private sinceBoost = 0
  private spotted = 0
  /** Seconds since a cruiser last saw the car. */
  unseen = 0
  /** Metres to Mack's door. */
  toBay = Infinity
  /** The rest of the way to Mack's is to be cut. A retry is a new run and decides again. */
  cut = false
  private clearAt: readonly [number, number] | null = null
  private warned = false
  private calledSearch = false
  /** Seconds contained by a cruiser within PINNED_M (0..PINNED_S), so the HUD warns before BOXED IN. */
  get pinned(): number { return this._pinned }
  /** The press on the car now, for the prompt: what it is and the cruiser's side. */
  press: { stage: 'tail' | 'flank' | 'squeeze' | 'box'; side: number } = { stage: 'tail', side: 1 }
  /** A slow cruiser is close ahead in the ramp's left lane: the right one is the way by. */
  slowAhead = false
  private readonly say: (cue: Cue) => void
  /** `from`: the scene a retry picks up in. Its first line was already heard. */
  constructor(say: (cue: Cue) => void, from: Scene = 'bridge') { this.say = say; this.scene = from; this.boosted = from === 'hide' }

  private enter(scene: Scene, cue: Cue) {
    this.scene = scene
    this.inScene = 0
    this.say(cue)
  }

  tick(dt: number, f: RunFrame) {
    if (this.scene === 'done' || this.failure || dt <= 0) return
    this.inScene += dt
    this.seen = f.seen
    const away = !f.seen && !f.owed
    if (f.at) this.toBay = Math.hypot(f.at[0] - BAY[0], f.at[1] - BAY[1])
    this.unseen = away ? this.unseen + dt : 0
    const onIt = this.scene !== 'garage' && f.nearest < PINNED_M && f.seen
    if (f.at && (!this.spot || Math.hypot(f.at[0] - this.spot[0], f.at[1] - this.spot[1]) > CORNERED_M)) { this.spot = [f.at[0], f.at[1]]; this.cornered = this.stalled = 0 }
    if (f.at) {
      this.cornered = onIt ? this.cornered + dt : Math.max(0, this.cornered - dt)
      this.stalled = this.scene === 'bridge' || this.scene === 'boost' ? this.stalled + dt : 0
    }
    this._pinned = onIt && (f.speed < 1.5 || this.cornered >= CORNERED_S) || this.stalled >= STALLED_S ? this._pinned + dt : 0
    if (f.wreck || this._pinned >= PINNED_S || (f.held && this.scene !== 'garage')) {
      this.failure = f.wreck ? 'wreck' : 'boxed'
      this.say(this.failure)
      return
    }
    if (this.scene === 'garage') {
      if (!f.at) return
      this.clearAt ??= [f.at[0], f.at[1]]
      const gone = Math.hypot(f.at[0] - this.clearAt[0], f.at[1] - this.clearAt[1])
      this.cut ||= !f.onAir && this.inScene >= CUT_LEAST_S && this.toBay > CUT_FAR_M && (gone >= CUT_AFTER_M || this.inScene >= CUT_LATEST_S)
      return
    }
    if (this.scene === 'bridge') {
      if (f.downtown) this.enter('boost', 'call')
      return
    }
    if (this.scene === 'boost') {
      if (f.boosted && f.speed >= BOOST_CALL_MS && !this.boosted) { this.boosted = true; this.say('boost'); return }
      if (this.boosted) this.sinceBoost += dt
      // An empty bottle or a different turn must never lock a player in the tutorial.
      // Finish the exchange about boost before telling the driver to hide, but not past HIDE_BY_S: the exchange lasts
      // 12 s, and until the objective changes there is only a straight street to hold the wheel down.
      // The caption clock runs even on devices with no speech support.
      if ((!f.onAir || this.sinceBoost >= HIDE_BY_S) && this.inScene >= 4 && (this.boosted || away || f.nearest > 55 || this.inScene >= 16)) this.enter('hide', 'hide')
      return
    }
    this.spotted = f.seen ? this.spotted + dt : 0
    // The eight-second sweep starts on Dispatch's "Visual lost". Getting
    // behind cover during Mack's call is useful, but never queue a stale
    // sighting that only airs after the player has been spotted again.
    if (!away) this.calledSearch = false
    if (away && !this.calledSearch && !f.onAir) { this.calledSearch = true; this.say('lost') }
    this.lost = this.calledSearch && away ? this.lost + dt : 0
    if (this.spotted >= 25 && !this.warned) { this.warned = true; this.say('hot') }
    if (this.lost >= CLEAR_S && !f.onAir) this.enter('garage', 'clear')
  }
}

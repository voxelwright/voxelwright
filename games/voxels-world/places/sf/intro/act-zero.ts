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
export const TORO = { model: 'furia', respray: { colour: '#ff670b', finish: 1 } } as const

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
  at: readonly number[],
  solid: (x: number, y: number, z: number) => boolean,
  los?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => boolean,
): boolean {
  const dx = at[0] - c.x, dz = at[2] - c.z, d = Math.hypot(dx, dz)
  if (d > 180 * M || (d > 24 * M && dx * Math.cos(c.heading) + dz * Math.sin(c.heading) < 0.48 * d)) return false
  const y0 = c.y + 8, dy = at[1] + 5 - y0
  if (Math.abs(dy) > Math.max(45, d * 0.45)) return false
  if (los) return los(c.x, y0, c.z, at[0], at[1] + 5, at[2])
  const n = Math.ceil(d / 2) // Two-cell outer walls must not fall between samples.
  for (let i = 1; i < n; i++) {
    const t = i / n
    if (solid(Math.floor(c.x + dx * t), Math.floor(y0 + dy * t), Math.floor(c.z + dz * t))) return false
  }
  return true
}

export interface RunFrame {
  downtown: boolean
  boosted: boolean
  onAir: boolean
  seen: boolean
  nearest: number // metres to the closest cruiser
  speed: number // metres per second
  wreck: boolean
  /** Held still by a cruiser across the front (pressure.ts): it counts as contained at once. */
  held?: boolean
}

export class BayRun {
  scene: Scene = 'bridge'
  lost = 0
  seen = true
  boosted = false
  failure: Failure | null = null
  private pinned = 0
  private inScene = 0
  private spotted = 0
  private warned = false
  private calledSearch = false
  /** The press on the car now, for the prompt: what it is and the cruiser's side. */
  press: { stage: 'tail' | 'flank' | 'squeeze' | 'box'; side: number } = { stage: 'tail', side: 1 }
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
    this.pinned = this.scene !== 'garage' && f.nearest < 12 && f.seen && f.speed < 1.5 ? this.pinned + dt : 0
    if (f.wreck || this.pinned >= 5 || (f.held && this.scene !== 'garage')) {
      this.failure = f.wreck ? 'wreck' : 'boxed'
      this.say(this.failure)
      return
    }
    if (this.scene === 'garage') return
    if (this.scene === 'bridge') {
      if (f.downtown) this.enter('boost', 'call')
      return
    }
    if (this.scene === 'boost') {
      if (f.boosted && !this.boosted) { this.boosted = true; this.say('boost'); return }
      // An empty bottle or a different turn must never lock a player in the tutorial.
      // Finish the exchange about boost before telling the driver to hide.
      // The caption clock runs even on devices with no speech support.
      if (!f.onAir && this.inScene >= 4 && (this.boosted || !f.seen || f.nearest > 55 || this.inScene >= 16)) this.enter('hide', 'hide')
      return
    }
    this.spotted = f.seen ? this.spotted + dt : 0
    // The eight-second sweep starts on Dispatch's "Visual lost". Getting
    // behind cover during Mack's call is useful, but never queue a stale
    // sighting that only airs after the player has been spotted again.
    if (f.seen) this.calledSearch = false
    if (!f.seen && !this.calledSearch && !f.onAir) { this.calledSearch = true; this.say('lost') }
    this.lost = !this.calledSearch || f.seen ? 0 : this.lost + dt
    if (this.spotted >= 25 && !this.warned) { this.warned = true; this.say('hot') }
    if (this.lost >= CLEAR_S && !f.onAir) this.enter('garage', 'clear')
  }
}

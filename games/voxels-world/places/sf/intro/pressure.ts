// How the police press the player in the opening, and where a failed run starts again. Plain numbers: features/intro.ts
// turns the orders into what the core's pilots are told, and test/intro-chase.mjs steps the same machine with no GPU.
//
// The bound comes from the player. One who holds a line and never reacts is stopped; one who answers within about two
// seconds of a cruiser drawing level is not. A press always shows itself in the same order:
//   tail    behind, at the pack's gaps
//   flank   one cruiser draws level and holds there for LEVEL_S: the warning
//   squeeze it leans on the car, while the other goes by on the outside
//   box     the other cuts in ahead and brakes to a stop
// A lane change, a hard brake or pulling away ends a press at any stage, and none starts again for REST_S.
import { FORK_M, OPENING_M } from './act-zero.ts'
import { LANE, M, PACK_TOP } from './chase.ts'

// ── Where a failed run starts again ──

export type BeatId = 'bridge' | 'gate' | 'fork' | 'ramp' | 'downtown' | 'hide'
/** The beats on the route, metres: each starts on a straight, clear of what it holds. The last is the ramp's foot. */
export const BEATS: readonly { id: BeatId; at: number; speed: number }[] = [
  { id: 'bridge', at: OPENING_M, speed: 42.5 },
  { id: 'gate', at: 2440, speed: 40 },
  { id: 'fork', at: 2870, speed: 40 },
  { id: 'ramp', at: 3335, speed: 26 },
  { id: 'ramp', at: 3850, speed: 24 },
]
/** Downtown starts again this far before the ramp's end (metres), at this speed (m/s). */
export const DOWNTOWN_BACK_M = 40, DOWNTOWN_MS = 20
/** Hiding starts again where it began, at this speed (m/s), with the cruisers this far back on the way driven (metres). */
export const HIDE_MS = 15, HIDE_GAPS_M = [45, 60]

/** The beat a run that failed at `m` metres in `scene` goes back to. */
export function beatFor(scene: string, m: number, length: number): { id: BeatId; at: number; speed: number } {
  if (scene === 'hide' || scene === 'garage') return { id: 'hide', at: -1, speed: HIDE_MS }
  if (scene === 'boost') return { id: 'downtown', at: length - DOWNTOWN_BACK_M, speed: DOWNTOWN_MS }
  let best = BEATS[0]
  for (const b of BEATS) if (b.at <= m) best = b
  return best
}

// ── What stands on the bridge ──

/** Breakable barricades, metres, and the side each shuts (-1 left and middle, +1 right and middle). */
export const GATES = [{ at: OPENING_M + 150, side: -1 }, { at: 2640, side: 1 }, { at: 2790, side: -1 }] as const
/** The slow cruiser at the fork: made when the player is here, this far ahead of them, and what it goes at. */
export const PINCER_M = FORK_M - 352, PINCER_AHEAD_M = 170, PINCER_MS = 16
/** The first seven seconds are the player's to learn the steering in: no cruiser comes alongside before this. */
export const PRESS_FROM_M = OPENING_M + 300
/** A press that comes whatever the player does, once the car is this far. */
export const PRESS_M: readonly number[] = [PRESS_FROM_M, 3845]

// ── The press ──

export type Stage = 'tail' | 'flank' | 'squeeze' | 'box'
/** Where a police car is from the player's: metres ahead (- behind), cells to the right. */
export interface Near { live: boolean; ahead: number; aside: number }
export interface PressFrame {
  dt: number
  /** The player's speed (m/s) and place across the road (cells right of its middle), or how far they have turned (radians) in town. */
  speed: number
  right: number
  way: number
  /** Cells of road beside the car's middle, left and right. */
  left: number
  open: number
  city: boolean
  /** No new press now (a barricade is close), and one that is due. */
  hold: boolean
  due: boolean
  cops: readonly Near[]
}
/** What one police car is told: its place by the player's car, cells aside of it, and its own speed when it leads (m/s). */
export interface Order { role: 'tail' | 'beside' | 'front'; aside: number; speed: number }

/** A body's width is 20 cells: level with daylight between, then touching and leaning. */
export const LEVEL_ASIDE = 27, LEAN_ASIDE = 16, PASS_ASIDE = 60
/** How long a cruiser holds level before it leans, seconds: time to see it and choose. */
export const LEVEL_S = 1.4
/** Shaken cruisers in town go no faster than this (m/s) for this long (seconds), and keep these gaps (metres). */
export const SHAKEN_MS = 18, SHAKEN_S = 3.5, TOWN_GAPS_M = [22, 32]
const LEAN_S = 1.2, REST_S = 5, TRY_S = 7
/** Held to one lane, or to one way in town, this long (seconds) draws a press. So does crawling. */
export const STILL_S = 3.5, SLOW_S = 1.5
const DODGE = 22, TURN = 0.45, SLOW_ROAD = 20, SLOW_CITY = 12
/** The blocker sits this far ahead (metres, middle to middle) and slows at this (m/s a second). */
const FRONT_M = 9, FRONT_BRAKE = 7
/** A press is off when the blocker is this far ahead (the player braked) or the one beside this far behind (pulled away). */
const PAST_M = 3.5
const SLIPPED_M = 15, OUTRUN_M = 9
/** The slowest the player can go with a blocker against them and not be held (m/s), and how long they are held for. */
export const HELD_MS = 4, HELD_S = 2.5

export class Pressure {
  stage: Stage = 'tail'
  /** The side the press is on: -1 left, +1 right. */
  side = 1
  /** Seconds the car has been held by the box. */
  held = 0
  private t = 0
  private level = 0
  private rest = 0
  private still = 0
  private slow = 0
  private ref = 0
  private anchor = { right: 0, way: 0, speed: 0 }
  private cap = Infinity
  private readonly say: (kind: string, note?: string) => void
  readonly orders: Order[] = [{ role: 'tail', aside: 0, speed: 0 }, { role: 'tail', aside: 0, speed: 0 }]
  constructor(say: (kind: string, note?: string) => void) { this.say = say }

  /** Just shaken off: in town the cruisers are slow to come again, so an answer wins the metres it takes to get out of sight. */
  get shaken(): boolean { return this.rest > REST_S - SHAKEN_S }

  reset(): void { this.off(null); this.rest = 0; for (const o of this.orders) { o.role = 'tail'; o.aside = 0 } }

  private enter(stage: Stage) { this.stage = stage; this.t = 0; this.say(stage, this.side < 0 ? 'left' : 'right') }
  private off(kind: 'broke' | null) {
    if (kind) this.say(kind)
    this.stage = 'tail'; this.rest = REST_S; this.still = 0; this.slow = 0; this.level = 0; this.held = 0
  }

  step(f: PressFrame): void {
    if (f.dt <= 0) return
    const lane = f.city ? f.way : f.right, dodge = f.city ? TURN : DODGE
    if (Math.abs(lane - this.ref) >= dodge) { this.ref = lane; this.still = 0 } else this.still += f.dt
    this.slow = f.speed < (f.city ? SLOW_CITY : SLOW_ROAD) ? this.slow + f.dt : 0
    this.rest = Math.max(0, this.rest - f.dt)
    this.t += f.dt
    // In town there is seldom room for two beside the car: one goes by and cuts in, the other closes from behind.
    const a = f.cops[0], b = f.cops[1], front = f.city ? a : b, beside = f.city ? null : a
    if (this.stage === 'tail') {
      const near = f.cops.some((c) => c.live && c.ahead > -40 && c.ahead < 10)
      const wide = Math.max(f.left, f.open) >= LEVEL_ASIDE + 10
      if (near && wide && !f.hold && a?.live && (f.due || (this.rest <= 0 && (this.slow >= SLOW_S || this.still >= STILL_S)))) {
        this.side = f.open >= f.left ? 1 : -1
        this.anchor = { right: f.right, way: f.way, speed: f.speed }
        this.level = 0; this.held = 0; this.cap = Infinity
        this.enter('flank')
      }
    } else {
      const room = this.side > 0 ? f.open : f.left, lead = beside ?? front
      const swerved = f.city ? Math.abs(f.way - this.anchor.way) >= TURN
        : this.stage === 'flank' ? Math.abs(f.right - this.anchor.right) >= DODGE
          // Leaned on, being pushed along is no answer: shoving back is, or getting a lane's daylight from it.
          : (f.right - this.anchor.right) * this.side >= DODGE || (!!beside?.live && Math.abs(beside.aside) > LEVEL_ASIDE + 8 && Math.abs(f.right - this.anchor.right) >= DODGE)
      const braked = this.stage === 'box' ? !!front?.live && front.ahead > SLIPPED_M : this.anchor.speed - f.speed > 9 && f.speed > (f.city ? SLOW_CITY : SLOW_ROAD)
      const outran = !!lead?.live && this.level > 0 && lead.ahead < -OUTRUN_M
      if (swerved || braked || outran) this.off('broke')
      else if (!lead?.live || !front?.live && this.stage === 'box' || (this.stage !== 'box' && this.t > TRY_S) || room < LEVEL_ASIDE) this.off(null)
      else {
        if (Math.abs(lead.ahead) < 4 || (lead.ahead > 0 && f.city)) this.level += f.dt
        const ahead = !!front?.live && front.ahead >= FRONT_M - 2
        if (this.stage === 'flank' && this.level >= LEVEL_S) this.enter(f.city ? 'box' : 'squeeze')
        else if (this.stage === 'squeeze' && this.t >= LEAN_S && ahead) this.enter('box')
        if (this.stage === 'box') {
          // Only once it is across the car's own lane does it brake, and then at its own rate: a player who brakes harder
          // sees it slide away ahead, and has the lane behind it to turn into.
          if (front!.ahead > PAST_M && Math.abs(front!.aside) < 17) this.cap = Math.max(0, (this.cap === Infinity ? f.speed + 2 : this.cap) - FRONT_BRAKE * f.dt)
          this.held = front!.ahead > PAST_M && front!.ahead < 12 && Math.abs(front!.aside) < 20 && f.speed < HELD_MS ? this.held + f.dt : 0
        }
      }
    }
    this.tell(f, front)
  }

  /** The orders for this stage. A cruiser going back to its place keeps off the player's lane until it is behind. */
  private tell(f: PressFrame, front: Near | undefined): void {
    const top = PACK_TOP / M, far = f.open >= f.left ? 1 : -1
    for (let i = 0; i < this.orders.length; i++) {
      const o = this.orders[i], c = f.cops[i]
      o.role = 'tail'; o.speed = 0
      o.aside = c?.live && c.ahead > -7 && this.stage === 'tail' ? (Math.abs(c.aside) > LEVEL_ASIDE ? c.aside : far * (LEVEL_ASIDE + 8)) : 0
    }
    if (this.stage === 'tail') return
    if (!f.city) { const o = this.orders[0]; o.role = 'beside'; o.aside = this.side * (this.stage === 'flank' ? LEVEL_ASIDE : LEAN_ASIDE) }
    const o = this.orders[f.city ? 0 : 1]
    // Two abreast need the width: with less the second stays behind.
    if (!front?.live || (!f.city && (this.side > 0 ? f.open : f.left) < PASS_ASIDE + 8)) return
    o.role = 'front'
    // Cutting in, it aims a little to the side the car is being pushed to, and once in it stays in.
    const by = front.ahead >= FRONT_M - 2 || (this.stage === 'box' && front.ahead > PAST_M)
    o.aside = by && this.stage !== 'flank' ? (f.city ? 0 : -this.side * 10) : this.side * (f.city ? LEVEL_ASIDE : PASS_ASIDE)
    const want = f.city && this.stage === 'flank' ? 0 : FRONT_M + 1
    o.speed = Math.max(0, Math.min(top, (by && this.stage === 'box' ? this.anchor.speed : f.speed) + Math.max(-8, Math.min(13, 1.5 * (want - front.ahead)))))
    if (this.stage === 'box') o.speed = Math.min(o.speed, this.cap)
  }
}

/** How much road is beside a car `right` cells right of the middle of `lanes` lanes: cells to the left and right edge. */
export const roomBeside = (right: number, lanes: number) => ({ left: (lanes * LANE) / 2 + right, open: (lanes * LANE) / 2 - right })

// A pack of four to six rival racers driving a checkpoint race over the macro junction graph (junction-graph.ts).
//
// Each rival keeps a race-ai.ts route cursor (`RivalState`), so `macroHandoff` and `updateRival` steer and replan it
// as they do any racer. This file is the pack's driver: per frame it says how fast each rival wants to go, whether it
// burns nitrous and where in the lane it wants to be. It never moves a car. The game's physics owns every pose and
// writes it into the input columns; the pack writes only the output columns.
//
// Pacing keeps a race close without cheating. Every rival has a skill (`pace`, the share of its car's limit it drives
// at when level with the player). Ahead of the player it eases off by up to `ease`; behind it pushes by up to `push`,
// but never past 1: the target is always at or under the car's physical limit for that frame (`cap`): its top speed,
// the corner speed its tyres allow at braking distance, the slipstream it is really in and the nitrous it really has
// in the tank. The bias moves at most `BIAS_SLEW` per second, so nobody sees a rival suddenly find speed. A player
// faster than the pack's cars still leaves it behind.
//
// Archetypes differ only in line choice, pacing, nitrous and steering; the route costs are the racer profile of the
// router, shared by all:
//   apexRunner      the fastest line, the best grip, nitrous out of slow corners
//   shortcutHunter  the line with most alley and shortcut length among those within 1.15 times the fastest line's
//                   time (the racer profile's own surcharge on shortcuts)
//   draftCloser     sits in the slipstream, then pulls out and burns nitrous to pass
//   brawler         leans into the player when side by side and burns nitrous to catch them
//
// A rival lives from the grid to the finish (or a restart) whether or not the street carries it (#704). The street's
// traffic lives only near the eye, and lets a car go out of sight or out of its reach; a rival it is not carrying
// (`street[i]` 0) the pack drives itself along its route on the junction graph at the speed it wants (`targetSpeed`,
// never past its car's limit), and says where it is (`x`, `z`, `heading`) for the race's standings and for the street
// to take it back once it is in reach and out of sight. That is the same route cursor, pacing and nitrous either way;
// what the pack cannot see off the street is the street's traffic, its lights and its kerbs.
//
// A newly blocked road (a crater, a collapsed pursuit breaker, a wreck) is handled by `hazard`: every rival whose
// remaining route crosses it replans on the same call, and one about to drive into it steers away and brakes.
//
// Speeds are m/s, distances along roads are metres, positions and lane offsets are cells (10 cells = 1 m). The game
// clock is integer milliseconds. A frame allocates nothing (engine/test/racing-ai.mjs counts it); planning a new leg
// costs a few hundred bytes in the router.
import { J_ALLEY, J_SHORTCUT, ROUTE_PROFILES, type JunctionRouter } from '../junction-graph.ts'
import { RIVAL_REPLANNED, RIVAL_STRANDED, createLineScratch, createRival, planRivalLines, updateRival, type LineScratch, type RivalState } from '../race-ai.ts'

export type RivalArchetype = 'apexRunner' | 'shortcutHunter' | 'draftCloser' | 'brawler'
export const RIVAL_ARCHETYPES: readonly RivalArchetype[] = ['apexRunner', 'shortcutHunter', 'draftCloser', 'brawler']

/** How an archetype drives. Fractions are of the car's own limit. */
export interface RivalStyle {
  /** Share of the limit it drives at when level with the player. */
  readonly pace: number
  /** Most it eases off when far ahead, and pushes when far behind (pace + push <= 1). */
  readonly ease: number
  readonly push: number
  /** Lateral grip, m/s²: corner speed is sqrt(grip x radius). */
  readonly grip: number
  /** Metres behind the player beyond which it burns nitrous on a straight. */
  readonly nitroBehind: number
  /** Which of the first leg's lines it takes: the fastest; one by its seed, so a pack splits at the first fork
   * (race-ai's `planRivalLines`); or the one with most alley and shortcut metres within `lineTolerance` times the
   * fastest's time. On later legs only `shortcuts` chooses again; the rest take the fastest from where they are. */
  readonly line: 'fastest' | 'spread' | 'shortcuts'
  readonly lineTolerance: number
  /** Metres behind a car on its road within which it moves into that car's line to draft, then pulls out a lane to
   * pass under 8 m (0: never; every car drafts when it happens to be in line within DRAFT_RANGE). */
  readonly seekDraft: number
  /** Cells per second it leans toward the player's lane when side by side (0: never). */
  readonly lean: number
}

export const RIVAL_STYLES: Readonly<Record<RivalArchetype, RivalStyle>> = {
  apexRunner: { pace: 0.92, ease: 0.08, push: 0.08, grip: 12, nitroBehind: 40, line: 'fastest', lineTolerance: 1, seekDraft: 0, lean: 0 },
  // Its tolerance is the racer profile's shortcut surcharge: it counts a shortcut as free.
  shortcutHunter: { pace: 0.9, ease: 0.08, push: 0.1, grip: 10.5, nitroBehind: 30, line: 'shortcuts', lineTolerance: ROUTE_PROFILES.racer.shortcut, seekDraft: 0, lean: 0 },
  draftCloser: { pace: 0.9, ease: 0.06, push: 0.1, grip: 11, nitroBehind: 60, line: 'spread', lineTolerance: 1, seekDraft: 40, lean: 0 },
  brawler: { pace: 0.91, ease: 0.07, push: 0.09, grip: 10, nitroBehind: 15, line: 'spread', lineTolerance: 1, seekDraft: 0, lean: 40 },
}

/** The car under a rival: physical limits the pacing can never exceed. */
export interface RivalCar {
  /** Top speed, m/s. */
  readonly top: number
  /** Extra top speed while nitrous burns, as a fraction of `top`. */
  readonly nitroTop: number
  /** Seconds a full tank burns. */
  readonly nitroSeconds: number
  /** Braking, m/s²: how late it may brake for a corner. */
  readonly brake: number
}

export const DEFAULT_RIVAL_CAR: RivalCar = { top: 62, nitroTop: 0.12, nitroSeconds: 6, brake: 9 }

export interface RivalSpec {
  readonly archetype: RivalArchetype
  readonly seed: number
  readonly car?: RivalCar
}

/** Rivals a pack may hold. */
export const MAX_RIVALS = 6
/** Metres of gap over which the pacing bias goes from nothing to all of `ease` or `push`. */
export const PACE_RANGE = 150
/** Metres of gap either side of the player inside which nobody is paced: they just race. */
export const PACE_DEAD_ZONE = 12
/** Most the pacing bias moves per second. */
export const BIAS_SLEW = 0.04
/** Metres behind a car on the same road within which the slipstream works, and the top speed it adds at closest. */
export const DRAFT_RANGE = 25
export const DRAFT_GAIN = 0.04
/** Cells either side of a leader's lane within which a car is in its slipstream. */
export const DRAFT_WIDTH = 20
/** Tank fraction refilled per second on its own, and per second in a slipstream. */
export const NITRO_REFILL = 0.015
export const NITRO_DRAFT_REFILL = 0.08
/** Least tank to light nitrous, least metres of straight ahead, and least seconds a burn lasts once lit. */
export const NITRO_MIN = 0.15
export const NITRO_STRAIGHT = 120
export const NITRO_HOLD = 1
/** Metres ahead on its own road within which a hazard makes a rival swerve, and seconds the swerve is held. */
export const EVADE_LOOK = 70
export const EVADE_HOLD = 1.5
/** Metres short of a hazard on its own road a rival plans to stop. */
export const STOP_SHORT = 15
/** Lane width, cells. */
export const LANE_CELLS = 33
/** Longest frame (s) the pacing and nitrous count: a hitch must not jump a bias or empty a tank. */
export const MAX_DT = 0.1
/** Milliseconds between the slow congestion checks of each rival's route. */
export const SLOW_TICK_MS = 250

// Player input slots (`RivalPack.player`).
export const P_X = 0
export const P_Z = 1
export const P_SPEED = 2
/** Macro edge the player is on (`router.nearest` with its heading), -1 off the graph. */
export const P_EDGE = 3
/** Fraction along it. */
export const P_T = 4
/** Lane offset, cells, + to the right of travel. */
export const P_LANE = 5
/** Index of the checkpoint the player is racing to. */
export const P_CHECKPOINT = 6
const P_FIELDS = 7

const NO_LIMIT = 1e9

/** Corner radius in metres for a turn whose direction changes by the angle with cosine `cos`. */
function cornerRadius(cos: number): number {
  const s = Math.sqrt(Math.max(0, (1 - cos) * 0.5)) // sin of half the angle
  return s < 0.05 ? NO_LIMIT : 10 / s
}

function smooth01(x: number): number {
  const t = x < 0 ? 0 : x > 1 ? 1 : x
  return t * t * (3 - 2 * t)
}

export class RivalPack {
  readonly router: JunctionRouter
  readonly count: number
  readonly rivals: readonly RivalState[]
  readonly styles: readonly RivalStyle[]
  readonly cars: readonly RivalCar[]
  readonly archetypes: readonly RivalArchetype[]

  // ── Inputs: the game writes these every frame from its physics. ──
  /** Macro edge each rival is driving (the next junction is its end), -1 off the graph. */
  readonly edge: Int32Array
  /** Fraction along it. */
  readonly t: Float64Array
  /** Speed, m/s. */
  readonly speed: Float64Array
  /** Lane offset, cells, + to the right of travel. */
  readonly lane: Float64Array
  /** The player's place: slots P_X .. P_CHECKPOINT. */
  readonly player = new Float64Array(P_FIELDS)
  /** 1 while a street car carries the rival (the game writes its edge, t, speed and lane); 0 while the pack drives it
   * along its route itself (`step` writes them, and `x`, `z`, `heading`). */
  readonly street: Uint8Array
  /** True while the race holds everyone on the grid: a rival the pack drives stays where it is. */
  held = true

  // ── Outputs. ──
  /** Speed it wants now, m/s, always <= cap. */
  readonly targetSpeed: Float64Array
  /** The physical limit this frame: top speed (with slipstream and lit nitrous) and the corners ahead at braking distance. */
  readonly cap: Float64Array
  /** 1 while it burns nitrous. */
  readonly nitro: Uint8Array
  /** Nitrous left, 0..1. */
  readonly tank: Float64Array
  /** Lane offset it wants, cells, + to the right of travel. */
  readonly steer: Float64Array
  /** Pacing bias, -ease .. +push. */
  readonly bias: Float64Array
  /** Race distance covered, metres, and its lead over the player (negative behind). */
  readonly progress: Float64Array
  readonly gap: Float64Array
  /** Checkpoint it is racing to (== checkpoints.length once finished). */
  readonly checkpoint: Int32Array
  /** Slipstream it is in, 0 (none) .. 1 (right behind a car), and metres to the car ahead on its road. */
  readonly draft: Float64Array
  readonly lead: Float64Array
  /** Seconds left of a swerve away from a hazard. */
  readonly evade: Float64Array
  /** Where a rival the pack drives is, cells, and which way it faces (radians from +x, as the street's cars have it). */
  readonly x: Float64Array
  readonly z: Float64Array
  readonly heading: Float64Array
  /** Total seconds of nitrous burnt, and burnt while behind / ahead of the player by more than PACE_DEAD_ZONE. */
  readonly nitroSeconds: Float64Array
  readonly nitroBehindSeconds: Float64Array
  readonly nitroAheadSeconds: Float64Array

  /** The race's checkpoints (junctions), and the metres of race up to each. */
  private checkpoints: Int32Array = new Int32Array(0)
  private legEnd: Float64Array = new Float64Array(0)
  private readonly scratch: LineScratch
  private readonly burnUntil: Float64Array
  private readonly evadeSide: Float64Array
  /** A hazard on the rival's own road, told by `hazard`: its edge (-1: none) and fraction along it. The rival brakes
   * for it only while it is ahead; a hazard behind, or a block it was not told of, it leaves to local driving. */
  private readonly hazardT: Float64Array
  private readonly hazardEdge: Int32Array
  private readonly slowAt: Int32Array
  /** Scalars kept in a typed array so they never box (a double passed to or returned from a call that is not
   * inlined is allocated): 0 dt, 1 player's metres left to its checkpoint, 2 player's route metres after its current
   * edge, 3 player's race distance. */
  private readonly f = new Float64Array(4)
  private lastMs = -1
  // The player's own route to its checkpoint, kept to measure its distance left the same way as a rival's.
  private readonly playerRoute: Int32Array
  private playerLen = 0
  private playerIndex = 0
  private playerEdge = -1
  private playerGoal = -1
  /** When false, nobody is paced (bias stays 0): for comparison. */
  pacing = true

  constructor(router: JunctionRouter, specs: readonly RivalSpec[], maxRoute = 1024) {
    if (specs.length < 1 || specs.length > MAX_RIVALS) throw new RangeError(`rival pack: ${specs.length} rivals (1..${MAX_RIVALS}; a race runs 4 to 6)`)
    this.router = router
    const n = specs.length
    this.count = n
    this.rivals = specs.map((s, i) => createRival(i, s.seed, maxRoute))
    this.styles = specs.map((s) => RIVAL_STYLES[s.archetype])
    this.cars = specs.map((s) => s.car ?? DEFAULT_RIVAL_CAR)
    this.archetypes = specs.map((s) => s.archetype)
    for (const s of this.styles) if (s.pace + s.push > 1 + 1e-9) throw new RangeError('rival style: pace + push exceeds the car')
    this.edge = new Int32Array(n).fill(-1)
    this.street = new Uint8Array(n).fill(1)
    this.x = new Float64Array(n)
    this.z = new Float64Array(n)
    this.heading = new Float64Array(n)
    this.t = new Float64Array(n)
    this.speed = new Float64Array(n)
    this.lane = new Float64Array(n)
    this.targetSpeed = new Float64Array(n)
    this.cap = new Float64Array(n)
    this.nitro = new Uint8Array(n)
    this.tank = new Float64Array(n).fill(1)
    this.steer = new Float64Array(n)
    this.bias = new Float64Array(n)
    this.progress = new Float64Array(n)
    this.gap = new Float64Array(n)
    this.checkpoint = new Int32Array(n)
    this.draft = new Float64Array(n)
    this.lead = new Float64Array(n)
    this.evade = new Float64Array(n)
    this.nitroSeconds = new Float64Array(n)
    this.nitroBehindSeconds = new Float64Array(n)
    this.nitroAheadSeconds = new Float64Array(n)
    this.burnUntil = new Float64Array(n)
    this.evadeSide = new Float64Array(n)
    this.hazardT = new Float64Array(n).fill(-1)
    this.hazardEdge = new Int32Array(n).fill(-1)
    this.slowAt = new Int32Array(n)
    this.scratch = createLineScratch(4, maxRoute)
    this.playerRoute = new Int32Array(maxRoute)
    this.player[P_EDGE] = -1
  }

  /**
   * Starts a race through `checkpoints` (junctions, the last is the finish) from junction `from`, or onward from the
   * end of `afterEdge` (the grid's edge). Plans the first leg's lines and spreads the pack over them. Returns false
   * when the first checkpoint cannot be reached. Allocates only when the number of checkpoints changes.
   */
  start(checkpoints: ArrayLike<number>, from: number, afterEdge = -1, nowMs = 0): boolean {
    const r = this.router, g = r.graph
    if (this.checkpoints.length !== checkpoints.length) {
      this.checkpoints = new Int32Array(checkpoints.length)
      this.legEnd = new Float64Array(checkpoints.length)
    }
    for (let c = 0; c < checkpoints.length; c++) this.checkpoints[c] = checkpoints[c]
    // The race's length: the racer's fastest route through every checkpoint.
    let at = from, after = afterEdge, total = 0
    const route = this.playerRoute
    for (let c = 0; c < this.checkpoints.length; c++) {
      const n = r.route(at, this.checkpoints[c], 'racer', route, after)
      if (n < 0) return false
      for (let i = 0; i < n; i++) total += g.edgeLen[route[i]] / 10
      this.legEnd[c] = total
      if (n > 0) { after = route[n - 1]; at = -1 }
    }
    for (let i = 0; i < this.count; i++) {
      this.checkpoint[i] = 0
      this.tank[i] = 1
      this.bias[i] = 0
      this.nitro[i] = 0
      this.evade[i] = 0
      this.hazardEdge[i] = -1
      this.nitroSeconds[i] = this.nitroBehindSeconds[i] = this.nitroAheadSeconds[i] = 0
    }
    this.playerEdge = -1
    this.playerGoal = -1
    this.lastMs = -1
    return this.planLeg(from, this.checkpoints[0], afterEdge, -1, nowMs)
  }

  /**
   * Plans lines from `from` (or the end of `afterEdge`) to `goal` for rival `only`, or for the whole pack when -1,
   * and gives each its line by its style (`RivalStyle.line`).
   */
  private planLeg(from: number, goal: number, afterEdge: number, only: number, nowMs: number): boolean {
    const r = this.router, g = r.graph, s = this.scratch
    if (only >= 0) {
      const rival = this.rivals[only]
      rival.goal = goal
      rival.replan = true
      rival.readyAt = 0
      // Mid-race, the fastest line from here is the one to take unless hunting shortcuts.
      if (this.styles[only].line !== 'shortcuts') return updateRival(r, rival, afterEdge, nowMs) !== RIVAL_STRANDED
    }
    const found = only >= 0
      ? r.alternates(from, goal, 'racer', 3, s.out, s.starts, afterEdge)
      : planRivalLines(r, from, goal, this.rivals, s, 3, afterEdge)
    if (!found) return false
    const best = r.routeCost(s.out, s.starts[0], s.starts[1], 'racer')
    for (let i = only >= 0 ? only : 0; i < (only >= 0 ? only + 1 : this.count); i++) {
      const style = this.styles[i]
      if (style.line === 'spread') continue // planRivalLines spread them
      let pick = 0, pickShort = -1
      if (style.line === 'shortcuts') {
        for (let l = 0; l < found; l++) {
          const a = s.starts[l], b = s.starts[l + 1]
          if (r.routeCost(s.out, a, b, 'racer') > best * style.lineTolerance) continue
          let short = 0
          for (let k = a; k < b; k++) if (g.edgeFlags[s.out[k]] & (J_ALLEY | J_SHORTCUT)) short += g.edgeLen[s.out[k]]
          if (short > pickShort) { pick = l; pickShort = short }
        }
      }
      const rival = this.rivals[i]
      const a = s.starts[pick], n = Math.min(s.starts[pick + 1] - a, rival.route.length)
      for (let k = 0; k < n; k++) rival.route[k] = s.out[a + k]
      rival.length = n
      rival.index = 0
      rival.line = pick
      rival.goal = goal
      rival.replan = false
      rival.edge = afterEdge
      rival.readyAt = nowMs
    }
    return true
  }

  /**
   * Roads changed (a crater, a collapsed breaker, a wreck or a police block was added to the router): every rival
   * whose remaining route crosses a blocked edge replans now, whatever its cooldown. Returns how many replanned.
   */
  roadsChanged(nowMs: number): number {
    const r = this.router
    let replanned = 0
    for (let i = 0; i < this.count; i++) {
      const rival = this.rivals[i]
      if (this.checkpoint[i] >= this.checkpoints.length) continue
      let hit = false
      for (let k = rival.index; k < rival.length; k++) if (r.blocked[rival.route[k]] > 0) { hit = true; break }
      if (!hit) continue
      rival.replan = true
      rival.readyAt = 0
      if (updateRival(r, rival, this.edge[i], nowMs) === RIVAL_REPLANNED) replanned++
    }
    return replanned
  }

  /**
   * A hazard appeared at (x, z) cells with `radius` cells (the game has already added it to the router as a crater
   * or a block). Replans every rival it cuts off, as `roadsChanged`, and swerves and brakes any rival about to drive
   * into it on its own road. Returns how many replanned.
   */
  hazard(x: number, z: number, radius: number, nowMs: number): number {
    const r = this.router, g = r.graph
    const replanned = this.roadsChanged(nowMs)
    for (let i = 0; i < this.count; i++) {
      const e = this.edge[i]
      if (e < 0) continue
      const d = r.distanceTo(e, x, z)
      const along = r.nearT
      const half = g.edgeLanes[e] * LANE_CELLS * 0.5
      if (d > radius + half) continue
      this.hazardEdge[i] = e
      this.hazardT[i] = along
      const ahead = (along - this.t[i]) * g.edgeLen[e] / 10
      if (ahead < 0 || ahead > EVADE_LOOK) continue
      // Which side of the road's line the hazard lies: steer to the other.
      r.pointAt(e, along)
      const dx = g.endDirX[e] * along + g.startDirX[e] * (1 - along), dz = g.endDirZ[e] * along + g.startDirZ[e] * (1 - along)
      const side = (x - r.nearX) * -dz + (z - r.nearZ) * dx // + when the hazard is right of travel
      this.evadeSide[i] = side > 0 ? -1 : side < 0 ? 1 : (this.lane[i] >= 0 ? 1 : -1)
      this.evade[i] = EVADE_HOLD
    }
    return replanned
  }

  /** The player's race distance into f[3], measured along its own racer route to its checkpoint (rerouted only when
   * it leaves that route), as a rival's is along its own. */
  private playerProgress(): void {
    const r = this.router, g = r.graph, p = this.player, f = this.f
    const e = p[P_EDGE] | 0, cp = p[P_CHECKPOINT] | 0
    const last = this.checkpoints.length - 1
    const goal = this.checkpoints[cp < 0 ? 0 : cp > last ? last : cp]
    if (e < 0) { f[3] = this.legEnd[this.leg(cp)] - (cp > last ? 0 : f[1]); return }
    if (goal !== this.playerGoal || e !== this.playerEdge) {
      let i = this.playerIndex
      while (i < this.playerLen && this.playerRoute[i] !== e) i++
      if (goal === this.playerGoal && i < this.playerLen) {
        for (let k = this.playerIndex; k <= i; k++) f[2] -= g.edgeLen[this.playerRoute[k]] / 10
        this.playerIndex = i + 1
      } else {
        const n = r.route(-1, goal, 'racer', this.playerRoute, e)
        this.playerLen = n < 0 ? 0 : n
        this.playerIndex = 0
        f[2] = 0
        for (let k = 0; k < this.playerLen; k++) f[2] += g.edgeLen[this.playerRoute[k]] / 10
      }
      this.playerEdge = e
      this.playerGoal = goal
    }
    f[1] = (1 - p[P_T]) * g.edgeLen[e] / 10 + f[2]
    f[3] = this.legEnd[this.leg(cp)] - (cp > last ? 0 : f[1])
  }

  /** The leg whose end `legEnd` holds for checkpoint index cp (race distance = legEnd[leg] - metres left; past the
   * last checkpoint, the race's length). An integer, so it never boxes. */
  private leg(cp: number): number {
    const last = this.checkpoints.length - 1
    return cp < 0 ? 0 : cp > last ? last : cp
  }

  /**
   * One frame: reads the input columns, writes the output columns. `nowMs` is the game clock in integer
   * milliseconds. Call after the game has written every rival's edge, t, speed and lane and the player's slots.
   */
  step(nowMs: number): void {
    const r = this.router, g = r.graph, f = this.f
    f[0] = this.lastMs < 0 ? 0 : Math.min(MAX_DT, Math.max(0, (nowMs - this.lastMs) / 1000))
    this.lastMs = nowMs
    const dt = f[0]
    if (!this.checkpoints.length) return
    for (let i = 0; i < this.count; i++) if (!this.street[i]) this.drive(i, nowMs)
    this.playerProgress()
    const playerAt = f[3]
    const pe = this.player[P_EDGE] | 0
    for (let i = 0; i < this.count; i++) {
      const rival = this.rivals[i], style = this.styles[i], car = this.cars[i]
      const last = this.checkpoints.length
      if (this.checkpoint[i] >= last) { this.targetSpeed[i] = 0; this.cap[i] = 0; this.nitro[i] = 0; continue }
      const e = this.edge[i]
      // Keep the route cursor on the car; replan when cut off or clogged (race-ai's rules), on edge changes and on a
      // slow tick.
      if (e >= 0 && (e !== rival.edge || nowMs >= this.slowAt[i])) {
        this.slowAt[i] = nowMs + SLOW_TICK_MS
        updateRival(r, rival, e, nowMs)
        // On the last edge into the checkpoint: take the next leg's route now, so it is ready at the junction.
        if (g.edgeTo[e] === rival.goal && rival.index >= rival.length) {
          if (this.checkpoint[i] < last - 1) {
            this.checkpoint[i]++
            this.planLeg(-1, this.checkpoints[this.checkpoint[i]], e, i, nowMs)
          } else if (this.t[i] >= 0.98) {
            this.checkpoint[i] = last
            this.targetSpeed[i] = 0; this.cap[i] = 0; this.nitro[i] = 0
            continue
          }
        }
      }
      if (e !== this.hazardEdge[i]) this.hazardEdge[i] = -1
      // Race distance: metres to its checkpoint along its route, as the player's is measured.
      let left = e >= 0 ? (1 - this.t[i]) * g.edgeLen[e] / 10 : 0
      for (let k = rival.index; k < rival.length; k++) left += g.edgeLen[rival.route[k]] / 10
      this.progress[i] = this.legEnd[this.leg(this.checkpoint[i])] - left
      const gap = this.progress[i] - playerAt
      this.gap[i] = gap

      // Pacing: ease off ahead, push behind, slewed.
      let want = 0
      if (this.pacing) {
        if (gap > PACE_DEAD_ZONE) want = -style.ease * smooth01((gap - PACE_DEAD_ZONE) / PACE_RANGE)
        else if (gap < -PACE_DEAD_ZONE) want = style.push * smooth01((-gap - PACE_DEAD_ZONE) / PACE_RANGE)
      }
      const b0 = this.bias[i], step = BIAS_SLEW * dt
      const b = want > b0 + step ? b0 + step : want < b0 - step ? b0 - step : want
      this.bias[i] = b
      const level = Math.min(1, style.pace + b)

      // Slipstream: the nearest car ahead on the same road; it draws when within range and roughly in line.
      let leadAhead = NO_LIMIT, leadLane = 0
      if (e >= 0) {
        const len = g.edgeLen[e] / 10, mine = this.t[i] * len
        for (let k = 0; k < this.count; k++) {
          if (k === i || this.edge[k] !== e) continue
          const ahead = this.t[k] * len - mine
          if (ahead > 0 && ahead < leadAhead) { leadAhead = ahead; leadLane = this.lane[k] }
        }
        if (pe === e) {
          const ahead = this.player[P_T] * len - mine
          if (ahead > 0 && ahead < leadAhead) { leadAhead = ahead; leadLane = this.player[P_LANE] }
        }
      }
      const inLine = Math.abs(leadLane - this.lane[i]) <= DRAFT_WIDTH
      const draft = leadAhead < DRAFT_RANGE && inLine ? 1 - leadAhead / DRAFT_RANGE : 0
      this.draft[i] = draft
      this.lead[i] = leadAhead

      // Corners ahead: the speed each allows at braking distance, over the next two junctions; and the straight.
      let cornerCap = NO_LIMIT, straight = NO_LIMIT
      if (e >= 0) {
        const toEnd = (1 - this.t[i]) * g.edgeLen[e] / 10
        let dist = toEnd, from = e
        for (let k = rival.index; k < rival.length && k < rival.index + 2; k++) {
          const to = rival.route[k]
          const cos = g.endDirX[from] * g.startDirX[to] + g.endDirZ[from] * g.startDirZ[to]
          const vc = Math.sqrt(style.grip * cornerRadius(cos))
          const v = Math.sqrt(vc * vc + 2 * car.brake * dist)
          if (v < cornerCap) cornerCap = v
          if (straight === NO_LIMIT && vc < car.top * 0.9) straight = dist
          dist += g.edgeLen[to] / 10
          from = to
        }
        // No way on (stranded, or the route ends short of the goal): stop at the junction.
        let stop = NO_LIMIT
        if (rival.length <= rival.index && g.edgeTo[e] !== rival.goal) stop = toEnd
        // A hazard ahead on its own road: stop short of it.
        if (r.blocked[e] > 0 && this.hazardEdge[i] === e && this.hazardT[i] >= this.t[i]) {
          const at = (this.hazardT[i] - this.t[i]) * g.edgeLen[e] / 10
          if (at < stop) stop = at
        }
        if (stop < NO_LIMIT) {
          const v = Math.sqrt(2 * car.brake * Math.max(0, stop - STOP_SHORT))
          if (v < cornerCap) cornerCap = v
          if (stop < straight) straight = stop
        }
      }

      // Nitrous: a finite tank; lit on a straight by the archetype's rule, held at least NITRO_HOLD.
      let tank = this.tank[i] + (NITRO_REFILL + NITRO_DRAFT_REFILL * draft) * dt
      let burning = this.nitro[i] === 1 && tank > 0 && straight > 40 && (nowMs < this.burnUntil[i] || this.wantsNitro(i))
      if (!burning && this.nitro[i] === 0 && tank >= NITRO_MIN && straight >= NITRO_STRAIGHT && this.wantsNitro(i)) {
        burning = true
        this.burnUntil[i] = nowMs + NITRO_HOLD * 1000
      }
      if (burning) {
        const burn = dt / car.nitroSeconds
        tank -= burn
        this.nitroSeconds[i] += dt
        if (gap < -PACE_DEAD_ZONE) this.nitroBehindSeconds[i] += dt
        else if (gap > PACE_DEAD_ZONE) this.nitroAheadSeconds[i] += dt
        if (tank <= 0) { tank = 0; burning = false }
      }
      this.tank[i] = tank > 1 ? 1 : tank
      this.nitro[i] = burning ? 1 : 0

      // The limit, then the target under it.
      const top = car.top * (1 + (burning ? car.nitroTop : 0)) * (1 + DRAFT_GAIN * draft)
      const cap = top < cornerCap ? top : cornerCap
      this.cap[i] = cap
      let target = cap * level
      if (this.evade[i] > 0) target *= 0.85
      this.targetSpeed[i] = target

      // Where in the lane: hold it; swerve from a hazard; tuck into a slipstream or pull out to pass; lean on the player.
      const half = e >= 0 ? g.edgeLanes[e] * LANE_CELLS * 0.5 : LANE_CELLS
      let s = this.lane[i]
      if (this.evade[i] > 0) {
        s = this.evadeSide[i] * half
        this.evade[i] = Math.max(0, this.evade[i] - dt)
      } else if (leadAhead < style.seekDraft) {
        // A draft closer moves into the line of the car ahead, then pulls out a lane when close enough to pass.
        s = leadAhead < 8 ? leadLane + (leadLane > 0 ? -LANE_CELLS : LANE_CELLS) : leadLane
      } else if (style.lean > 0 && pe === e && Math.abs(gap) < 6) {
        const toward = this.player[P_LANE] - this.lane[i]
        const most = style.lean * dt
        s = this.lane[i] + (toward > most ? most : toward < -most ? -most : toward)
      }
      this.steer[i] = s > half ? half : s < -half ? -half : s
    }
  }

  /** Whether rival i has raced to its last checkpoint. */
  finished(i: number): boolean { return this.checkpoint[i] >= this.checkpoints.length }

  /**
   * The street let rival i go (its car was on edge `e`, fraction `t`): from now the pack drives it, from a route
   * planned afresh from there (the street's routing may have taken it off the pack's own line).
   */
  leaveStreet(i: number, e: number, t: number, nowMs: number): void {
    this.street[i] = 0
    if (e < 0) return
    this.edge[i] = e
    this.t[i] = t
    const rival = this.rivals[i]
    if (this.checkpoint[i] >= this.checkpoints.length) return
    rival.replan = true
    rival.readyAt = 0
    updateRival(this.router, rival, e, nowMs)
  }

  /**
   * Drives rival i, which no street car carries, along its route for this frame (f[0] seconds) at the speed it wanted
   * last frame, edge to edge through the route cursor (race-ai.ts `updateRival`), and writes where it is. It waits at
   * a junction its route does not go on from (the next leg is planned by `step` when it reaches its checkpoint).
   */
  private drive(i: number, nowMs: number): void {
    const r = this.router, g = r.graph, rival = this.rivals[i]
    let e = this.edge[i]
    if (e < 0) return
    const v = this.held || this.checkpoint[i] >= this.checkpoints.length ? 0 : this.targetSpeed[i]
    this.speed[i] = v
    this.lane[i] = 0
    let t = this.t[i] + (v * 10 * this.f[0]) / Math.max(1, g.edgeLen[e])
    for (let hop = 0; t >= 1 && hop < 8; hop++) {
      updateRival(r, rival, e, nowMs)
      if (rival.index >= rival.length) {
        // The route ends here: at its checkpoint `step` plans the next leg; anywhere else it plans the way on.
        if (g.edgeTo[e] !== rival.goal) { rival.replan = true; updateRival(r, rival, e, nowMs) }
        if (rival.index >= rival.length) { t = 1; break }
      }
      const next = rival.route[rival.index]
      t = ((t - 1) * g.edgeLen[e]) / Math.max(1, g.edgeLen[next])
      e = next
      updateRival(r, rival, e, nowMs)
    }
    this.edge[i] = e
    this.t[i] = t > 1 ? 1 : t
    r.pointAt(e, this.t[i] < 0.995 ? this.t[i] + 0.005 : this.t[i])
    const ax = r.nearX, az = r.nearZ
    r.pointAt(e, this.t[i] < 0.995 ? this.t[i] : this.t[i] - 0.005)
    this.x[i] = r.nearX; this.z[i] = r.nearZ
    const dx = ax - r.nearX, dz = az - r.nearZ
    this.heading[i] = dx * dx + dz * dz > 1e-6 ? Math.atan2(dz, dx) : Math.atan2(g.endDirZ[e], g.endDirX[e])
  }

  /** Whether rival i's archetype wants nitrous now, from this frame's gap, draft and lead (its straight and tank are
   * checked by the caller). */
  private wantsNitro(i: number): boolean {
    const style = this.styles[i], car = this.cars[i], gap = this.gap[i], draft = this.draft[i], leadAhead = this.lead[i]
    if (gap < -style.nitroBehind) return true
    if (gap > PACE_DEAD_ZONE * 3) return false // well ahead: save it
    switch (this.archetypes[i]) {
      case 'apexRunner': return this.speed[i] < car.top * 0.7
      case 'draftCloser': return draft > 0 && leadAhead < 10
      case 'brawler': return gap < 0 && gap > -30
      default: return false
    }
  }
}

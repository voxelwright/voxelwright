// Rival racers and police intercepts on the macro junction graph (junction-graph.ts).
//
// A rival holds a route of macro edges and a cursor (traffic-ai.ts `MacroRouteCursor`), so `macroHandoff` steers it at
// each junction while the local driving code changes lanes and pulls round craters. Rivals start on different lines
// (`planRivalLines`), and `updateRival` replans when the road ahead is cratered or clogs: the racer archetype weighs
// congestion hard and takes alleys and destructible shortcuts cheaply, so a clogged corridor sends it down them.
//
// Police plan a pincer ahead of the player (`InterceptPlanner`): predict the player's line from its edge and speed,
// find how soon each unit can reach each junction on it, send one unit to the earliest junction it reaches first (the
// front) and another to the side street the player would escape by before that junction (the flank). The rest chase.
//
// Everything here allocates when created and never while planning or updating.
import { J_ALLEY, J_SHORTCUT, ROUTE_NONE, type JunctionRouter, type MacroArchetype } from './junction-graph.ts'
import type { MacroRouteCursor } from './traffic-ai.ts'

// ── Rival racers ────────────────────────────────────────────────────────────────────────────────────────────────

export interface RivalState extends MacroRouteCursor {
  readonly id: number
  readonly seed: number
  /** Junction the rival races to. */
  goal: number
  /** The line it was given (0 the fastest); -1 after it replanned its own. */
  line: number
  /** Macro edge it is driving now (the next junction is its end), or -1 before it is placed. */
  edge: number
  /** Game clock (integer ms) before which it may not replan again. */
  readyAt: number
  replans: number
  /** Replans whose next few edges include an alley or a destructible shortcut. */
  shortcutReplans: number
}

export function createRival(id: number, seed: number, maxRoute = 1024): RivalState {
  return { id, seed, route: new Int32Array(maxRoute), length: 0, index: 0, replan: false, goal: -1, line: 0, edge: -1, readyAt: 0, replans: 0, shortcutReplans: 0 }
}

/** Edges ahead a rival watches for clogging. */
export const RACE_LOOKAHEAD = 4
/** Congestion (0..1) on any watched edge that makes a rival look for another way. */
export const CLOG_THRESHOLD = 0.55
/** Milliseconds between a rival's replans. */
export const REPLAN_COOLDOWN_MS = 750

/** Scratch for planning several lines at once; allocate once per race. */
export interface LineScratch {
  readonly out: Int32Array
  readonly starts: Int32Array
}

export function createLineScratch(lines = 4, maxRoute = 1024): LineScratch {
  return { out: new Int32Array(lines * maxRoute), starts: new Int32Array(lines + 1) }
}

/**
 * Plans up to `lines` distinct racing lines from the start (junction `from`, or onward from `afterEdge`) to `goal`
 * and spreads the rivals over them by seed, so a pack splits at the first fork instead of queueing. Returns the
 * number of lines found (0: no route).
 */
export function planRivalLines(
  router: JunctionRouter,
  from: number,
  goal: number,
  rivals: readonly RivalState[],
  scratch: LineScratch,
  lines = 3,
  afterEdge = -1,
): number {
  const found = router.alternates(from, goal, 'racer', Math.min(lines, scratch.starts.length - 1), scratch.out, scratch.starts, afterEdge)
  for (let r = 0; r < rivals.length; r++) {
    const rival = rivals[r]
    rival.goal = goal
    rival.index = 0
    rival.replan = false
    rival.readyAt = 0
    rival.edge = afterEdge
    if (!found) { rival.length = 0; rival.line = -1; continue }
    // Most rivals take the fastest line; the rest spread over the others.
    const pick = (rival.seed >>> 0) % (found + 1)
    const line = pick >= found ? 0 : pick
    const a = scratch.starts[line], b = scratch.starts[line + 1]
    const n = Math.min(b - a, rival.route.length)
    for (let i = 0; i < n; i++) rival.route[i] = scratch.out[a + i]
    rival.length = n
    rival.line = line
  }
  return found
}

/** Results of `updateRival`. */
export const RIVAL_KEEP = 0
export const RIVAL_REPLANNED = 1
export const RIVAL_STRANDED = 2

/**
 * Call when a rival reaches a junction (or on a slow tick) with the macro edge it is now driving and the game clock
 * in integer milliseconds (an integer stays unboxed; a fractional dt passed per call would allocate). Replans when
 * the handoff asked for it, when an edge ahead is blocked, or when one clogs past `CLOG_THRESHOLD`, at most once per
 * `REPLAN_COOLDOWN_MS` unless the way ahead is blocked.
 */
export function updateRival(router: JunctionRouter, rival: RivalState, edge: number, nowMs: number, archetype: MacroArchetype = 'racer'): number {
  if (edge >= 0 && edge !== rival.edge) {
    rival.edge = edge
    // Keep the cursor on the edge after the one being driven.
    for (let i = rival.index > 0 ? rival.index - 1 : 0; i < rival.length; i++) if (rival.route[i] === edge) { rival.index = i + 1; break }
  }
  if (rival.goal < 0 || rival.edge < 0) return RIVAL_KEEP
  if (router.graph.edgeTo[rival.edge] === rival.goal && rival.index >= rival.length) return RIVAL_KEEP
  let blocked = false, clogged = false
  const end = Math.min(rival.length, rival.index + RACE_LOOKAHEAD)
  for (let i = rival.index; i < end; i++) {
    const e = rival.route[i]
    if (router.blocked[e] > 0) blocked = true
    else if (router.congestion[e] >= CLOG_THRESHOLD) clogged = true
  }
  if (!(rival.replan || blocked || clogged || rival.length === 0)) return RIVAL_KEEP
  if (nowMs < rival.readyAt && !blocked) return RIVAL_KEEP
  rival.readyAt = nowMs + REPLAN_COOLDOWN_MS
  const n = router.route(-1, rival.goal, archetype, rival.route, rival.edge)
  rival.replan = false
  if (n < 0) { rival.length = 0; rival.index = 0; return RIVAL_STRANDED }
  rival.length = n
  rival.index = 0
  rival.line = -1
  rival.replans++
  for (let i = 0; i < Math.min(n, RACE_LOOKAHEAD); i++) {
    if (router.graph.edgeFlags[rival.route[i]] & (J_ALLEY | J_SHORTCUT)) { rival.shortcutReplans++; break }
  }
  return RIVAL_REPLANNED
}

// ── Police intercepts ───────────────────────────────────────────────────────────────────────────────────────────

export const ROLE_NONE = 0
/** Reaches a junction on the player's line before the player does and blocks it. */
export const ROLE_FRONT = 1
/** Covers the side street the player would escape by before the front's junction. */
export const ROLE_FLANK = 2
/** Follows the player. */
export const ROLE_CHASE = 3

export interface PoliceUnit extends MacroRouteCursor {
  readonly id: number
  /** Macro edge the unit is driving (it is heading for its end). Set by the game before planning. */
  edge: number
  role: number
  /** Junction it is sent to. */
  target: number
  /** Seconds it expects to need to get there, and the seconds the player is predicted to need. */
  eta: number
  playerEta: number
}

export function createPoliceUnit(id: number, maxRoute = 512): PoliceUnit {
  return { id, route: new Int32Array(maxRoute), length: 0, index: 0, replan: false, edge: -1, role: ROLE_NONE, target: -1, eta: Infinity, playerEta: Infinity }
}

export interface PlayerTrack {
  /** Macro edge the player is on (`router.nearest` with its heading finds it) and the fraction along it. */
  edge: number
  t: number
  /** Speed, m/s. */
  speed: number
}

/** Predicts the player's line and assigns police to cut it off. One planner per chase; reuse it every plan. */
export class InterceptPlanner {
  readonly router: JunctionRouter
  /** Seconds ahead the player's line is predicted. */
  horizon: number
  /** Seconds a unit must arrive before the player to count as ahead. */
  lead = 1.5
  // The predicted line: edges, the junction each ends at and the player's seconds to it.
  readonly predEdge: Int32Array
  readonly predNode: Int32Array
  readonly predEta: Float64Array
  /** At each predicted junction, the second-likeliest way on (the escape), or -1. */
  readonly escapeEdge: Int32Array
  predCount = 0
  private readonly frontIdx: Int32Array
  private readonly frontEta: Float64Array
  private readonly flankIdx: Int32Array
  private readonly flankEta: Float64Array
  /**
   * The plan's scalars, kept in a typed array so that no number in it is ever boxed (#704): before V8's top tier has
   * the planner (about 1,100 plans, nine minutes of chase at two a second), its middle tier boxed the doubles held in
   * locals across the loops, 1.5 KB a plan. 0 speed, 1 eta, 2 best score, 3 second score, 4 score, 5 a unit's
   * seconds to a junction, 6 the player's seconds to the far end of an escape.
   */
  private readonly f = new Float64Array(7)

  constructor(router: JunctionRouter, maxUnits = 16, maxPredict = 64, horizon = 30) {
    this.router = router
    this.horizon = horizon
    this.predEdge = new Int32Array(maxPredict)
    this.predNode = new Int32Array(maxPredict)
    this.predEta = new Float64Array(maxPredict)
    this.escapeEdge = new Int32Array(maxPredict)
    this.frontIdx = new Int32Array(maxUnits)
    this.frontEta = new Float64Array(maxUnits)
    this.flankIdx = new Int32Array(maxUnits)
    this.flankEta = new Float64Array(maxUnits)
  }

  /** Predicts where the player goes: straight on where it can, bigger roads over smaller, at its speed or the road's. */
  predict(player: PlayerTrack): number {
    const r = this.router, g = r.graph, s = this.f
    s[0] = player.speed
    if (!(s[0] >= 6)) s[0] = 6
    else if (s[0] > 50) s[0] = 50
    let e = player.edge
    s[1] = player.t
    if (!(s[1] >= 0)) s[1] = 0
    else if (s[1] > 1) s[1] = 1
    s[1] = ((g.edgeLen[e] / 10) * (1 - s[1])) / s[0]
    let count = 0
    while (count < this.predEdge.length && s[1] <= this.horizon) {
      this.predEdge[count] = e
      this.predNode[count] = g.edgeTo[e]
      this.predEta[count] = s[1]
      let best = -1, second = -1
      s[2] = -Infinity; s[3] = -Infinity
      for (let k = g.turnStart[e]; k < g.turnStart[e + 1]; k++) {
        const f = g.turnTo[k]
        if (r.blocked[f] > 0 || g.edgeFlags[f] & J_SHORTCUT) continue
        s[4] = (g.endDirX[e] * g.startDirX[f] + g.endDirZ[e] * g.startDirZ[f]) * 2 + g.edgeCls[f] * 0.15
        if (g.edgeFlags[f] & J_ALLEY) s[4] -= 0.6
        if (s[4] > s[2]) { second = best; s[3] = s[2]; best = f; s[2] = s[4] } else if (s[4] > s[3]) { second = f; s[3] = s[4] }
      }
      this.escapeEdge[count] = second
      count++
      if (best < 0) break
      e = best
      // At the player's speed, or 80 % of the road's when that is faster (25 m/s on big roads, 14 on the rest).
      s[4] = g.edgeCls[e] >= 6 ? 20 : 11.2
      s[1] += g.edgeLen[e] / 10 / (s[0] > s[4] ? s[0] : s[4])
    }
    this.predCount = count
    return count
  }

  /**
   * Predicts the player's line and assigns `units`: the front, then the flank, then chasers. Writes each unit's
   * role, target, ETAs and route (a macro route its `macroHandoff` follows). Returns the number of units that were
   * given a role ahead of the player (front or flank).
   */
  plan(player: PlayerTrack, units: readonly PoliceUnit[]): number {
    const r = this.router, g = r.graph, s = this.f
    const count = this.predict(player)
    const n = Math.min(units.length, this.frontIdx.length)
    for (let u = 0; u < n; u++) {
      const unit = units[u]
      this.frontIdx[u] = -1; this.flankIdx[u] = -1; this.frontEta[u] = Infinity; this.flankEta[u] = Infinity
      unit.role = ROLE_NONE
      if (unit.edge < 0 || !count) continue
      // How soon this unit reaches every junction near the player's line.
      r.reach(-1, 'interceptor', this.horizon, unit.edge)
      for (let i = 0; i < count; i++) {
        s[5] = r.reachSeconds(this.predNode[i])
        if (this.frontIdx[u] < 0 && s[5] + this.lead <= this.predEta[i]) { this.frontIdx[u] = i; this.frontEta[u] = s[5] }
        const esc = this.escapeEdge[i]
        if (esc >= 0 && this.flankIdx[u] < 0) {
          // The player needs to reach junction i and drive the escape street; the unit must be at its far end first.
          s[5] = r.reachSeconds(g.edgeTo[esc])
          s[6] = player.speed > 8 ? player.speed : 8
          s[6] = this.predEta[i] + g.edgeLen[esc] / 10 / s[6]
          if (s[5] + this.lead <= s[6]) { this.flankIdx[u] = i; this.flankEta[u] = s[5] }
        }
      }
    }
    // Front: the unit that can block the earliest junction (ties: whoever arrives with most time to spare).
    let front = -1
    for (let u = 0; u < n; u++) {
      if (this.frontIdx[u] < 0) continue
      if (front < 0 || this.frontIdx[u] < this.frontIdx[front] ||
        (this.frontIdx[u] === this.frontIdx[front] && this.frontEta[u] < this.frontEta[front])) front = u
    }
    // Flank: another unit covering an escape at or before the front's junction (or anywhere, with no front).
    let flank = -1
    const limit = front >= 0 ? this.frontIdx[front] : count - 1
    for (let u = 0; u < n; u++) {
      if (u === front || this.flankIdx[u] < 0 || this.flankIdx[u] > limit) continue
      if (flank < 0 || this.flankIdx[u] > this.flankIdx[flank]) flank = u
    }
    let ahead = 0
    for (let u = 0; u < n; u++) {
      const unit = units[u]
      if (u === front) {
        const i = this.frontIdx[u]
        unit.eta = this.frontEta[u]; unit.playerEta = this.predEta[i]
        this.assign(unit, ROLE_FRONT, this.predNode[i])
      } else if (u === flank) {
        const i = this.flankIdx[u]
        unit.eta = this.flankEta[u]; unit.playerEta = this.predEta[i]
        this.assign(unit, ROLE_FLANK, g.edgeTo[this.escapeEdge[i]])
      } else if (unit.edge >= 0 && count) {
        // Chase: make for the junction the player reaches next, or the one after when it is the unit's own.
        const i = this.predNode[0] === g.edgeTo[unit.edge] && count > 1 ? 1 : 0
        unit.eta = Infinity; unit.playerEta = this.predEta[i]
        this.assign(unit, ROLE_CHASE, this.predNode[i])
      }
      if (unit.role === ROLE_FRONT || unit.role === ROLE_FLANK) ahead++
    }
    return ahead
  }

  /** Routes a unit to `target` in `role`; its `eta` and `playerEta` are already set (Infinity: take the route's). */
  private assign(unit: PoliceUnit, role: number, target: number): void {
    unit.target = target
    unit.index = 0
    unit.replan = false
    const n = this.router.route(-1, target, 'interceptor', unit.route, unit.edge)
    if (n === ROUTE_NONE || n < 0) { unit.role = ROLE_NONE; unit.length = 0; return }
    unit.role = role
    unit.length = n
    if (unit.eta === Infinity) unit.eta = this.router.cost
  }
}

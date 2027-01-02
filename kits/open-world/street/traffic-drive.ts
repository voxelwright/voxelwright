// Main per-frame ambient traffic driving loop: lane following, signals, detours, overtakes, sirens, and near-misses.
import type { View } from '../../../engine/page/march.ts'
import { chance } from '../../../engine/page/residents.ts'
import { lightFor } from '../../../engine/sf-walks.mjs'
import {
  blockedSetKey,
  crosswalkYieldBuffer,
  detectPedestrianNearMiss,
  evaluateSirenYield,
  isLaneClear,
  planLocalDetour,
  rainDrivingFactors,
  stepLateralShift,
} from '../../../engine/page/traffic-ai.ts'
import {
  BRAKE,
  CURVE,
  GATHER,
  LINE_CLEAR,
  RACE_GRIDLOCK_S,
  RACE_MARSHAL_WAIT_S,
  TRAFFIC_RETIRE,
  type Car,
  type Junction,
  type Road,
  type TrafficObstacle,
  LANE_CELLS,
  PAVEMENT_TOP,
} from './types.ts'
import {
  VF_DMG_HIT,
  VF_HAS_GROUND,
  VF_SIREN_YIELDING,
  isBlockedByObstruction,
  isDriven,
  isEntryHeld,
  isEvicted,
  isLanding,
  isQueued,
  isResolvingBlock,
  isRetiring,
  vehicleDepotOf,
  vehicleRtStuckOf,
  vehicleThingOf,
  vehicleUTurnOf,
} from './vehicles.ts'
import {
  along,
  boxGap,
  boxesApart,
  comesAgainst,
  crossingGap,
  offLine,
  stepDeepensOverlap,
  isPlatformCell,
  trafficObstacleGap,
} from './geometry.ts'
import { type TrafficShared } from './traffic-state.ts'
import { LANE_REACH, LANE_SMOOTH, YAW_RATE_MAX, turnAboutPose } from './lane-path.ts'

/** Cells ahead that a car looks for the next crossing, over as many pieces of road as that takes. */
const APPROACH = 400
/** How fast the lean into a sideways move may change its rate (rad/s²), and the slowest a sharp bend makes a car go (cells/s). */
const STEER_ACC = 8, BEND_CREEP = 12
/** The cells a car rolls for each radian it leans, at the least. */
const LEAN_ROLL = 15
/** How fast a falling speed limit may slow a turn (rad/s²). */
const YAW_SLOW = 30
/** A vehicle this long does not enter a crossing it cannot leave. Cars do: held back, they starve the short blocks behind them. */
const LONG_VEHICLE = 80
/** Cells past a crossing without lights at which a car is clear of it, tail and all, and the next may go. */
const CLEAR_OF = 80
/** Cells nearer to a crossing without lights than a stop line would be that a car still keeps its turn, and the road it has to have before that. */
const MOUTH_GAP = 16, MOUTH_ROOM = 90
/** Seconds in one place, longer than a whole light cycle, after which a car nobody sees goes back to the street's pool. */
const STOOD_S = 75
/** Seconds that a circle of cars waits for itself before one of them does something about it: twice this is still under the 12 s a person calls stuck. */
const STANDOFF_S = 4
/** Seconds for which two that wait for each other may then close up, before one of them backs up, and the speed (cells/s) that ends the wait:
 * two that wedge each other side by side creep on by a cell now and then, and never got apart. */
const PART_S = 4, WAIT_OVER_V = 10
/** Seconds and clear forward distance (cells) before a car that retired behind a temporary obstruction resumes driving. */
const RETIRE_RESUME_S = 25, RETIRE_RESUME_GAP = 75
/** Cells between the places looked at along a car's way, how far it looks ahead, how far one backs up, and the most cars of a file that do so together. */
const BACK_STEP = 4, WAY_AHEAD = 100, BACK_MOST = 70, FILE_MOST = 6
/** Someone who stands in the road is honked at, and this long (s) after that gone round, at this pace, with this much room (cells).
 * Who has stood there for `ROUND_BODY_LONG` s is not going to move: the next driver only stops short.
 * It goes no further than `ROUND_BODY_SIDE` out of its lane, and plans on `ROUND_BODY_SWEEP` cells aside for each it drives; more than
 * `ROUND_BODY_STEEP` it cannot steer.
 * Who comes back into the lane after an overtake looks `BODY_ON` cells on for somebody. */
const ROUND_BODY_S = 1.5, ROUND_BODY_LONG = 10, BODY_ON = 70, ROUND_BODY_V = 28, ROUND_BODY_ROOM = 9, ROUND_BODY_SIDE = 40, ROUND_BODY_SWEEP = 0.33, ROUND_BODY_STEEP = 0.5
/** The most cells aside that a car goes for each it drives, below this speed (cells/s) while it swings out round somebody, and the seconds
 * after which one that stands too near for that looks again whether it can back up. */
const STEER_MOST = 0.55, SWING_V = 20, SWING_AGAIN_S = 1
/** Cells a second that a car backs up, and the room it leaves behind it to another body, and to a person or a hole. */
export const BACK_SPEED = 14
const BACK_CLEAR = 2, BACK_CLEAR_FEET = 8
/** Seconds that a car which backed up lets the others go first. */
const GIVES_WAY_S = 7
/** Cells before the end of a road from which a car looks for one that runs into the same lane behind it, extended when two long vehicles approach on the same corridor, and the seconds ahead it judges who gets there first. */
const MERGE_LOOK = 220, MERGE_LOOK_LONG = 300, MERGE_AHEAD_S = 1

export function createTrafficDrive(tc: TrafficShared) {
  const {
    roads,
    roadsFrom,
    roadsTo,
    slots,
    takenSlots,
    lines,
    tramLines,
    busPieces,
    busRoutes,
    roadGrid,
    slotGrid,
    squares,
    blockedRoads,
    markSlotTaken,
    roadsAroundSlot,
    roadsNearPoint,
    junctionOf,
    busyJunction,
    mouthOf,
    runInto,
    laneOff,
    lanePoint,
    inLane,
    carInTrack,
    feetAt,
    changedNear,
    tunnelSurfaceAt,
    bridgeSurfaceAt,
    specialSurfaceAt,
    hasLoadedGround,
  } = tc.world
  const {
    ready,
    patrolCar,
    serviceById,
    robotaxiModels,
    serviceOf,
    lods,
    wakeParts,
    carvedProfiles,
    fineKept,
    fineKeptSync,
    askedAhead,
    preFallbackKeys,
    KITS_ON,
    isHuskModel,
    ownWheelsOf,
    huskWheelsOf,
    paletteOf,
    bodyPaletteOf,
    wakesCoarseHero,
    bornOf,
    fineCells,
    trimIdleFineKept,
    settle,
    show,
    hide,
    carLampState,
  } = tc.models
  /** Whether a long vehicle fits on `exit` clear of the crossing, behind what stands or crawls in its lane there. */
  const roomBeyond = (c: Car, approach: Road, exit: Road, j: Junction): boolean => {
    const lane = Math.min(c.lane!, exit.lanes - 1), clear = mouthOf(exit, lane, true)
    const on = exit.len < 200 && exit.next.length === 1 ? roads.get(exit.next[0]) : undefined
    let tail = Infinity, coming = 0
    const n = tc.trafficGrid.queryRadius(j.x, j.z, 420, tc.trIdxScratch)
    for (let k = 0; k < n; k++) {
      const o = tc.vehicles.records[tc.trIdxScratch[k]]
      if (!o || o === c || o.kind !== 'traffic' || isEvicted(o.lifecycle) || !o.road || Math.min(o.lane!, exit.lanes - 1) !== lane) continue
      const at = o.road === exit ? o.s! : on && o.road === on ? exit.len + o.s! : -1
      if (at >= 0) { if (o.v <= 12) tail = Math.min(tail, at - o.model.long / 2) }
      else if (o.next === exit && o.road.b === approach.b && o.road.len - o.s! < mouthOf(o.road, o.lane!) + o.model.long / 2) coming += o.model.long + 12
    }
    // A wreck or a car that someone left there stops the bus as well as traffic does.
    along(exit.p, exit.cum, 0, tc.Q)
    const tx = tc.Q.tx, tz = tc.Q.tz, off = laneOff(exit, lane)
    for (const b of tc.aliveBoxes) {
      const dx = b.x - tc.Q.x, dz = b.z - tc.Q.z, at = dx * tx + dz * tz
      if (at <= 0 || at >= 420 || Math.abs(dz * tx - dx * tz - off) >= 20) continue
      const deck = bridgeSurfaceAt(exit, b.x, b.z)
      if (Math.abs(b.y - (deck > -1_000_000 ? deck : feetAt(b.x, b.z))) <= 25) tail = Math.min(tail, at - b.halfL)
    }
    return tail - coming > clear + c.model.long + 10
  }

  /** The road after `r` where no other street joins: the one that does not turn back. */
  const onward = (r: Road): Road | undefined => {
    for (const k of r.next) { const n = roads.get(k); if (n && n.b !== r.a) return n }
    return undefined
  }
  /**
   * Whether a long vehicle would have to stop in the crossing at the end of `last`, `hops` roads on from its own. Where its
   * line ends there, or a race holds the way its line takes, it settles on a way out that has room (`c.exit`) and keeps to it.
   */
  const boxedIn = (c: Car, last: Road, hops: number, j: Junction): boolean => {
    const R = c.route, known = hops === 0 ? c.next : R ? roads.get(R.piece.keys[R.i + hops + 1] ?? '') : undefined
    if (known && !tc.civilHeld(c, known)) return !roomBeyond(c, last, known, j)
    if (hops === 0) return false
    const way = tc.exitOf(c, last) ?? tc.choose(last, c.model.kind)
    if (!way) return false
    c.exit = { from: last.key, to: way.key }
    if (roomBeyond(c, last, way, j)) return false
    for (const k of last.next) {
      const n = roads.get(k)
      if (!n || n === way || n.b === last.a || n.blocked || tc.civilHeld(c, n) || tc.activeCongested.has(k) || !tc.open(n) || !roomBeyond(c, last, n, j)) continue
      c.exit.to = k
      return false
    }
    return true
  }

  // ── Standoffs: cars that each wait for the next, in a circle. Nothing outside it will ever free them. ──
  /** The car that is to act for the circle `c` waits in, or undefined when what it waits for can move by itself. */
  const actsFor = (c: Car): Car | undefined => {
    let first: Car | undefined = c.racer === undefined ? c : undefined
    for (let o = c.waitsOn, k = 0; o && k < 64; o = o.waitsOn, k++) {
      // Who stands aside already has to be given the time for it, and who has left the street is in nobody's way there.
      if (o.v >= 2 || !o.road || isEvicted(o.lifecycle) || tc.standsAside(o)) return undefined
      if (o === c) return first
      if (o.racer === undefined && (!first || o.id < first.id)) first = o
    }
    return undefined
  }
  /** Whom a standing car waits for at a crossing that others hold: one who stands there because of `c` itself, else one who stands. */
  const heldBy = (c: Car, h: ReadonlyMap<Car, { ax: number; az: number; straight: boolean }>, ax: number, az: number, straight: boolean): Car | undefined => {
    let stands: Car | undefined
    for (const [k, o] of h) {
      if (k.v >= 2 || k === c || (straight && o.straight && Math.abs(o.ax * ax + o.az * az) > 0.8)) continue
      if (tc.standsFor(k, c)) return k
      stands ??= k
    }
    return stands
  }
  const racerWaits = (c: Car): boolean => {
    for (let o = c.waitsOn, k = 0; o && o !== c && k < 64; o = o.waitsOn, k++) if (o.racer !== undefined) return true
    return false
  }
  /** Whether two cars may close up on each other, as far as their bodies clear. Not while one of them still backs up. */
  const partingFrom = (a: Car, b: Car, now: number) => !!a.road && !!b.road && !a.backing && !b.backing
    && ((a.parting?.car === b && a.parting.until > now) || (b.parting?.car === a && b.parting.until > now))
  /** The road that runs straight into the start of `r`. */
  const cameFrom = (r: Road): Road | undefined => {
    along(r.p, r.cum, 0, tc.Q)
    const tx = tc.Q.tx, tz = tc.Q.tz
    let best: Road | undefined, most = 0.8
    for (const n of roadsTo.get(r.a) ?? []) {
      if (!n.next.includes(r.key)) continue
      along(n.p, n.cum, n.len, tc.Q)
      const dot = tc.Q.tx * tx + tc.Q.tz * tz
      if (dot > most) { most = dot; best = n }
    }
    return best
  }
  /** Before a car leaves its road: the road before it goes onto `Car.passed`, as far back as its bend is drawn from. */
  const rememberPassed = (c: Car) => {
    if (!c.prev) { c.passed = undefined; return }
    // A new list each time: a step taken back (`prevPose`, `imagine`) puts the old one back.
    const list = [{ road: c.prev, lane: c.fromLane ?? c.lane! }, ...(c.passed ?? [])]
    let reach = 0, k = 0
    while (k < list.length && reach < LANE_REACH) reach += list[k++].road.len
    list.length = k
    c.passed = list
  }
  /**
   * Lets go of the crossings that a car is `CLEAR_OF` cells past. The road out of one is often a crosswalk's few metres and ends
   * before that, so it is measured over all the pieces driven since: a crossing held by somebody long gone kept every other
   * way into it standing for 25 s (#2602).
   */
  const letGoBehind = (c: Car) => {
    let past = c.s!
    for (let k = -1, r = c.prev; r; past += r.len, r = c.passed?.[++k]?.road) {
      if (past <= CLEAR_OF || r.b === c.road!.b) continue
      const h = tc.holds.get(r.b)
      if (h?.delete(c) && !h.size) tc.holds.delete(r.b)
    }
  }
  /** The road a car may back onto from the start of its own. A bus keeps to its line, and a car with a plan to the road it is on. */
  const backOnto = (c: Car, r: Road, i = c.route?.i): Road | undefined => {
    if (c.macro) return undefined
    if (c.route) return i! > 0 ? roads.get(c.route.piece.keys[i! - 1]) : undefined
    return (r === c.road ? c.prev : undefined) ?? cameFrom(r)
  }
  /**
   * Takes a car `by` cells back along its way, onto the road before its own where that one ends. False where there is none, or
   * where the car would come back to another lane than the one it is in: it would jump sideways.
   */
  const stepBack = (c: Car, by: number, recenter = false): boolean => {
    const r = c.road!
    // A car that was put on this road did not come round the bend at its start. It may go back round it from before the bend
    // begins; from within, it would jump onto the curve.
    if (!c.prev && c.s! >= Math.min(CURVE, r.len / 2)) c.prev = backOnto(c, r) ?? null
    if (c.s! - by >= 0) { c.s! -= by }
    else {
      const from = c.prev && backOnto(c, r)
      if (!from) return false
      const lane = Math.min(c.fromLane ?? c.lane!, from.lanes - 1)
      if (tc.laneInto(c, r, lane) !== c.lane) return false
      if (c.route) {
        const R = c.route
        // What it served on the furthest road it was on holds when it comes back there. The stops on the road behind are served.
        R.past ??= { i: R.i, served: R.served }
        R.i--; R.served = from.len; R.dwell = undefined
      }
      // Asked while it is still on the road ahead: after that, "the road before" would be the one it is on.
      const was = c.passed?.[0], before = was && was.road.b === from.a && !c.route ? was : undefined
      c.prev = before?.road ?? backOnto(c, from) ?? null
      c.passed = before ? c.passed!.slice(1) : undefined
      c.plan = c.next && !c.route && !c.macro ? [{ from: r.key, to: c.next.key }, ...(c.plan ?? [])] : c.plan
      c.next = r; c.road = from
      c.lane = lane; c.fromLane = before?.lane
      c.s! += from.len - by
    }
    if (recenter && Math.abs(c.overtakeShift ?? 0) > 0.01) {
      const sh = c.overtakeShift!, pull = Math.min(Math.abs(sh), by * STEER_MOST)
      c.overtakeShift = sh > 0 ? sh - pull : sh + pull
    }
    return true
  }
  /** Runs `look` with a car moved along its way, and puts it back as it was. */
  const imagine = <T>(c: Car, look: () => T): T => {
    const was = { x: c.x, z: c.z, heading: c.heading, s: c.s, road: c.road, prev: c.prev, next: c.next, lane: c.lane, fromLane: c.fromLane, passed: c.passed, plan: c.plan, overtakeShift: c.overtakeShift }, route = c.route && { ...c.route, past: c.route.past }
    const seen = look()
    Object.assign(c, was); if (route) Object.assign(c.route!, route)
    return seen
  }
  /** Has a car that just took another lane start over from where it is drawn. Where the lanes bend they do not lie side by side as they do on
   * the straight, and it would jump, along its lane or aside. It is to be `on` cells further on than it was drawn last. */
  const startFromDrawn = (c: Car, r: Road, hx: number, hz: number, on: number) => {
    const { x, z, heading } = c
    let ahead = 0, right = 0, turned = 0
    const look = () => { tc.place(c); ahead = (c.x - x) * hx + (c.z - z) * hz - on; right = (c.z - z) * hx - (c.x - x) * hz; turned = c.heading - heading }
    for (let n = 0; n < 4; n++) {
      imagine(c, look)
      if (Math.abs(ahead) < 0.2 && Math.abs(right) < 0.2) break
      c.s = Math.max(0, Math.min(r.len - 0.01, c.s! - ahead)); c.laneShift = c.laneShift! - right
    }
    c.steerYaw = (c.steerYaw ?? 0) - Math.atan2(Math.sin(turned), Math.cos(turned))
  }
  type Box = { x: number; z: number; hx: number; hz: number; halfL: number; halfW: number }
  const boxOf = (c: Car): Box => ({ x: c.x, z: c.z, hx: Math.cos(c.heading), hz: Math.sin(c.heading), halfL: c.model.long / 2, halfW: c.model.wide / 2 })
  const between = (a: Box, b: Box) => boxGap(a.x, a.z, a.hx, a.hz, a.halfL, a.halfW, b.x, b.z, b.hx, b.hz, b.halfL, b.halfW)
  type Near = { box: Box; by?: Car; room: number; gap: number }
  /** All that stands within `reach` cells of a car: other cars, parked ones too, what the player left, people and holes. */
  const nearTo = (c: Car, reach: number): Near[] => {
    const here = boxOf(c), near: Near[] = []
    const n = tc.obstacleGrid.queryRadius(c.x, c.z, c.model.long / 2 + reach, tc.obIdxScratch)
    for (let k = 0; k < n; k++) {
      const ob = tc.obstacles[tc.obIdxScratch[k]], by = ob.car
      if (by === c || (by && isEvicted(by.lifecycle)) || (ob.y !== undefined && Math.abs(ob.y - c.y) > 25)) continue
      const box = by ? boxOf(by) : { x: ob.x, z: ob.z, hx: ob.hx, hz: ob.hz, halfL: ob.long, halfW: ob.wide }
      near.push({ box, by, room: ob.isPedestrian || ob.isCrater ? BACK_CLEAR_FEET : BACK_CLEAR, gap: between(here, box) })
    }
    return near
  }
  /** What a car at its present place has come too close to, of all that was near it. What was as close before does not count. */
  const runsInto = (c: Car, near: Near[]): Near | undefined => {
    const box = boxOf(c)
    return near.find((e) => { const g = between(box, e.box); return g < e.room && g < e.gap - 1e-3 })
  }
  /** Clear road behind a car, round the bend it came by, and the car of the street's that ends it, if one does. */
  const roomBehind = (c: Car): { room: number; by?: Car } => imagine(c, () => {
    const most = BACK_MOST + 6, near = nearTo(c, most + 12)
    let room = 0
    while (room + BACK_STEP <= most && stepBack(c, BACK_STEP)) {
      tc.place(c)
      const met = runsInto(c, near)
      if (met) return { room, by: met.by }
      room += BACK_STEP
    }
    return { room }
  })
  /** The road a car drives onto next, as far as that can be told without its plan: its line, or the only way there is. */
  const surelyOnto = (c: Car, r: Road): Road | undefined => {
    if (c.route) return roads.get(c.route.piece.keys[c.route.i + 1] ?? '')
    if (c.exit?.from === r.key) return roads.get(c.exit.to)
    const ways = r.next.filter((k) => { const n = roads.get(k); return n && n.b !== r.a })
    return ways.length === 1 ? roads.get(ways[0]) : undefined
  }
  /** How far `c` has to back up to be out of the way that `o` is about to drive, or 0 where backing up does not get it out. */
  const outOfTheWay = (c: Car, o: Car): number => {
    const way = imagine(o, () => {
      const at: Box[] = []
      for (let d = 0; d < WAY_AHEAD; d += BACK_STEP) {
        o.s! += BACK_STEP
        if (o.s! >= o.road!.len) {
          if (!o.next) break
          o.s! -= o.road!.len; o.fromLane = o.lane; o.prev = o.road!; o.road = o.next
          o.lane = tc.laneInto(o, o.road, o.lane!)
          if (o.route) o.route.i++
          o.next = surelyOnto(o, o.road) ?? null
        }
        tc.place(o); at.push(boxOf(o))
      }
      return at
    })
    if (!way.length) return 0
    return imagine(c, () => {
      const opposing = c.road && !(c.road.flags & 1) && (c.overtakeShift ?? 0) * tc.sideSign < -4
      const near = opposing ? nearTo(c, BACK_MOST + 12) : undefined
      let tight = 0
      for (let d = BACK_STEP; d <= BACK_MOST; d += BACK_STEP) {
        const pulled = near && imagine(c, () => stepBack(c, BACK_STEP, true) && (tc.place(c), !runsInto(c, near)))
        if (!stepBack(c, BACK_STEP, !!pulled)) break
        tc.place(c)
        const box = boxOf(c)
        if (way.every((b) => between(box, b) > 5)) return d
        if (!tight && way.every((b) => between(box, b) > 2)) tight = d
      }
      return tight
    })
  }
  const near: Car[] = [], MERGE: { room: number; lead: number; by: Car | undefined; lane: number } = { room: Infinity, lead: 0, by: undefined, lane: 0 }
  /** The road (cells) that the street's hardest brake takes to stop from `v`. */
  const stopsIn = (v: number) => (v * v) / (6 * BRAKE)
  /** The road `car` takes after `r` if already determined (its settled exit, plan, route, or the single way on). */
  const nextAlong = (car: Car, r: Road): Road | undefined => {
    if (car.exit?.from === r.key) return roads.get(car.exit.to)
    const planned = car.plan?.find((e) => e.from === r.key)
    if (planned) return roads.get(planned.to)
    if (car.route) {
      const keys = car.route.piece.keys, idx = keys.indexOf(r.key, car.route.i)
      return idx >= 0 ? roads.get(keys[idx + 1] ?? '') : undefined
    }
    const ways = r.next.filter((k) => { const n = roads.get(k); return n && n.b !== r.a })
    return ways.length === 1 ? roads.get(ways[0]) : undefined
  }
  /** The road (cells) `o` has to the end of `from`, over the short pieces before it, and in `MERGE.lane` its lane there. Infinity if it does not go on to `to`. */
  const roadToEnd = (o: Car, from: Road, to: Road, look: number): number => {
    let r = o.road!, next = o.next ?? undefined, lane = o.lane!, d = r.len - o.s!
    for (; r !== from; d += r.len) {
      if (!next || d > look) return Infinity
      lane = tc.laneInto(o, next, lane); r = next; next = nextAlong(o, r)
    }
    MERGE.lane = lane
    return next === to ? d : Infinity
  }
  /** Whether `fromCar` already yields to `target` (directly or transitively across a 3+ lane merge) before `now`. */
  const afterChainHas = (fromCar: Car, target: Car, now: number): boolean => {
    for (let a = fromCar.after, k = 0; a && a.until > now && k < 16; a = a.car.after, k++) {
      if (a.car === target) return true
    }
    return false
  }
  /**
   * The road (cells) to `c` before it has to stand for another vehicle that runs into the same lane; how fast and who is in `MERGE`. A bus that comes into line swings its tail out, so side by side the guard between
   * bodies stops both for good. One of them goes first, and the other stays clear of the turn and the tail until there is room
   * behind. They settle it once, when they first see each other, and keep to it (`Car.after`): judged anew at every step, it
   * turned round halfway through a bend. Two cars settle it too: side by side round a corner they wedged as a bus and a car
   * do, and stood in the crossing far longer than who waits for the other. It asks for no harder stop than the street's hardest.
   */
  const mergeAhead = (c: Car, left: number, now: number): number => {
    MERGE.room = Infinity
    const long = c.model.long > LONG_VEHICLE, maxLook = long ? MERGE_LOOK_LONG : MERGE_LOOK
    if (!c.next || left >= maxLook || tc.isOffLane(c)) return Infinity
    const count = tc.trafficGrid.queryRadius(c.x, c.z, maxLook + 100, tc.trIdxScratch)
    near.length = 0
    for (let k = 0; k < count; k++) {
      const o = tc.vehicles.records[tc.trIdxScratch[k]]
      if (!o || o === c || !o.road || o.kind !== 'traffic') continue
      if (!isEvicted(o.lifecycle) && !tc.isOffLane(o) && !tc.standsAside(o) && !partingFrom(c, o, now)) near.push(o)
    }
    // `from` ends where the lanes meet: our road, or one past the short pieces that most streets have before a light.
    let from = c.road!, to: Road | undefined = c.next, end = left, lane = c.lane!
    for (; near.length && to && end < maxLook; from = to, to = nextAlong(c, to), end += from.len) {
      // Never extend the long-vehicle look past an intermediate busy junction so waiting vehicles do not block cross-streets.
      if (from !== c.road && end >= MERGE_LOOK && busyJunction(from.a)) break
      const into = tc.laneInto(c, to, lane), turns = -Math.min(LANE_SMOOTH, from.len / 2), mine = c.model.long / 2 - end
      for (const o of near) {
        const oLong = o.model.long > LONG_VEHICLE
        if (end >= MERGE_LOOK && !(long && oLong)) continue
        // Both noses in cells past the end of `from`, and how far each may come while the other turns.
        const half = o.model.long / 2, meets = oLong ? turns - half : turns
        let nose = half + o.s!
        if (o.road !== to || o.lane !== into) {
          const pairLook = long && oLong ? MERGE_LOOK_LONG : MERGE_LOOK
          nose = half - roadToEnd(o, from, to, pairLook)
          if (nose === -Infinity || MERGE.lane === lane || tc.laneInto(o, to, MERGE.lane) !== into) continue
          const theirs = long ? turns - c.model.long / 2 : turns
          if (nose < theirs && o.v < 2) continue // It stands further back, at a stop or in a queue.
          if (tc.standsFor(o, c) || afterChainHas(o, c, now)) continue
          if (c.after?.car !== o || c.after.until <= now) {
            // Whoever is already past its stop line (or can no longer stop before it) clears first, else whoever is judged to be there first.
            const itPast = nose > theirs, iPast = mine > meets
            const itGoes = nose + stopsIn(o.v) > theirs, iGo = mine + stopsIn(c.v) > meets
            const ahead = itPast !== iPast ? (itPast ? 1 : -1)
              : itGoes !== iGo ? (itGoes ? 1 : -1)
              : itGoes ? (nose + stopsIn(o.v) - theirs) - (mine + stopsIn(c.v) - meets)
              : nose + o.v * MERGE_AHEAD_S - mine - c.v * MERGE_AHEAD_S
            if (ahead < 0 || (ahead === 0 && o.id > c.id)) continue
          }
          c.after = { car: o, until: now + 1 }
        }
        const behind = nose - o.model.long - mine
        const target = Math.max(behind, meets - mine)
        const floor = c.v > 4 ? Math.max(6, stopsIn(c.v)) : 0
        const room = Math.max(target, floor)
        if (room < MERGE.room) {
          MERGE.room = room
          // Only match the leader's speed once our nose is actually behind its tail; alongside it we must brake to let it clear.
          MERGE.lead = behind > 0 && behind >= meets - mine ? o.v : 0
          MERGE.by = o
        }
      }
      lane = into
    }
    return MERGE.room
  }
  /** Whether a car may be told to back up: one that drives in the street, and neither stands aside already nor is about to leave. */
  const mayBack = (c: Car) => c.kind === 'traffic' && !!c.road && c.racer === undefined && c.v < 2 && !tc.standsAside(c) && !isEvicted(c.lifecycle)
    && !isRetiring(c.lifecycle) && !isEntryHeld(c.lifecycle) && !vehicleRtStuckOf(c.lifecycle) && !vehicleUTurnOf(c.lifecycle)
  /** The cars that have to back up for `c` to have `need` cells: itself and those close behind it, as far as one that has the room. */
  const fileBehind = (c: Car, need: number, skip?: Car | readonly Car[]): { cars: Car[]; room: number } | undefined => {
    if (!mayBack(c)) return undefined
    const cars = [c]
    for (let last = c; ;) {
      const { room, by } = roomBehind(last)
      if (room >= need) return { cars, room }
      const excluded = !by || (Array.isArray(skip) ? skip.includes(by) : by === skip)
      if (excluded || !mayBack(by) || cars.length >= FILE_MOST || cars.includes(by) || Math.cos(by.heading - last.heading) < 0.5) return undefined
      cars.push(last = by)
    }
  }
  /**
   * First the two may close up on each other, for where their bodies still clear; when that has not done it, one of the circle
   * backs up out of the way of the car that waits for it, with the cars close behind it, and gives way: whoever takes the fewest
   * back, and of those the one with the shortest way. Where nobody gets out of the way, whoever has the most road behind backs
   * up as far as that goes. No car ever passes through another.
   */
  const endStandoff = (c: Car, now: number) => {
    if (!c.parting || c.parting.until < now - 10) { c.parting = { car: c.waitsOn!, until: now + PART_S }; c.standoff = STANDOFF_S - PART_S; return }
    const ring = [c]
    for (let o = c.waitsOn; o && o !== c && ring.length < 16; o = o.waitsOn) ring.push(o)
    let best: { cars: Car[]; by: number; past: Car } | undefined, last: { cars: Car[]; by: number } | undefined
    const tryOut = (o: Car, waits: Car) => {
      const out = mayBack(o) ? outOfTheWay(o, waits) : 0, file = out ? fileBehind(o, out + 6, waits) : undefined
      if (file && (!best || file.cars.length < best.cars.length || (file.cars.length === best.cars.length && out < best.by))) best = { cars: file.cars, by: out, past: waits }
    }
    for (let i = 0; i < ring.length; i++) tryOut(ring[i], ring[(i + ring.length - 1) % ring.length])
    // Wedged where they stand: then one of those who stand around them and wait for them makes room for another of those.
    if (!best) for (const w of tc.traffic) {
      const o = w.waitsOn
      if (o && w.v < 2 && w.road && !ring.includes(o) && Math.hypot(o.x - c.x, o.z - c.z) < 200 && tc.standsFor(o, c)) tryOut(o, w)
    }
    if (!best) for (const o of ring) {
      const any = fileBehind(o, BACK_MOST + 6, ring) ?? fileBehind(o, 15, ring)
      if (any && (!last || any.room - 6 > last.by)) last = { cars: any.cars, by: Math.min(BACK_MOST, any.room - 6) }
    }
    if (best) {
      const o = best.cars[0], others: Car[] = []
      // It gets out of the way of everybody who stands there for it, not only of the one it waits in a circle with.
      for (const w of tc.traffic) if (w !== best.past && w.v < 2 && w.waitsOn === o && w.road && !best.cars.includes(w)) {
        const out = outOfTheWay(o, w), file = out > best.by ? fileBehind(o, out + 6) : undefined
        if (file) { best.cars = file.cars; best.by = out }
        if (out && out <= best.by) others.push(w)
      }
      // Once it is out of the way, they drive by close to it, and do not take it for a car ahead.
      const until = now + best.by / BACK_SPEED + GIVES_WAY_S
      o.parting = { car: best.past, until }
      for (const w of others) w.parting = { car: o, until }
    }
    const move = best ?? last
    // Its turn at the crossing goes to the others with it; an opposing-lane overtaker caught in a standoff abandons the pass to pull back into its own lane.
    for (const o of move?.cars ?? []) {
      o.backing = move!.by
      if (o.road && !(o.road.flags & 1) && (o.overtakeShift ?? 0) * tc.sideSign < -4) o.overtake = undefined
      tc.letGo(o)
    }
  }

  /** Since when each body on foot (a player's) has stood where it is. */
  const bodyStands: { x: number; y: number; z: number; at: number }[] = []
  /** Where a car would stand, and which way it would look, had it come straight along its lane as that runs `ahead` cells on: what lies
   * beside its way there is judged from this. One that comes out of a turn still points across the street. */
  const alongLane = (c: Car, r: Road, ahead: number) => {
    const on = c.s! + ahead, road = on > r.len && c.next ? c.next : r, was = (c.overtakeShift ?? 0) + (c.sirenYieldShift ?? 0) + (c.laneShift ?? 0)
    lanePoint(road, Math.min(c.lane!, road.lanes - 1), Math.max(0, Math.min(road.len, road === r ? on : on - r.len)), tc.Q)
    const { x, z, tx, tz } = tc.Q
    return { x: x - tx * ahead - tz * was, z: z - tz * ahead + tx * was, tx, tz, was }
  }
  /** How far a car that goes `out` cells aside still has to go to be past the side of somebody `ahead` of it. */
  const asideFor = (c: Car, r: Road, ob: { x: number; z: number }, ahead: number, target: number): { short: number; out: number } => {
    const { x, z, tx, tz, was } = alongLane(c, r, ahead), out = target - was
    return { short: c.model.wide / 2 + 6 + Math.sign(out) * ((ob.z - z) * tx - (ob.x - x) * tz), out: Math.abs(out) }
  }
  /** Whether a car that swings out round somebody will be past their side by the time it gets to them, `g` cells on. */
  const willClear = (c: Car, r: Road, hx: number, hz: number, ob: { x: number; z: number }, g: number): boolean => {
    const { short, out } = asideFor(c, r, ob, (ob.x - c.x) * hx + (ob.z - c.z) * hz, c.overtake!.shiftTarget)
    return short <= 0 || (out >= short && short < g * ROUND_BODY_STEEP)
  }
  /** Sends a car round a person who stands in its way, on the side with the shorter way, if there is roadway free there: no
   * car, no wall, no pavement, and on a two-way street nobody oncoming. */
  const goRound = (c: Car, r: Road, hx: number, hz: number, ob: { x: number; z: number }) => {
    const ahead = (ob.x - c.x) * hx + (ob.z - c.z) * hz, { x, z, tx, tz, was } = alongLane(c, r, ahead)
    const right = (ob.z - z) * tx - (ob.x - x) * tz + was
    const half = c.model.wide / 2, room = half + 3 + ROUND_BODY_ROOM, dist = ahead + c.model.long + 20
    const ways = [right - room, right + room].sort((a, b) => Math.abs(a - was) - Math.abs(b - was))
    // Who queues behind it waits for it already, and is no reason to stay: only who comes up beside it is.
    const near = tc.queryLocalAiObstacles(c.x, c.z, dist + 140).filter((o) => {
      const along = (o.x - x) * tx + (o.z - z) * tz, off = Math.abs((o.z - z) * tx - (o.x - x) * tz)
      return along > -(c.model.long / 2 + o.halfL) || (o.v > 3 && off > half + o.halfW)
    })
    for (const shift of ways) {
      if (Math.abs(shift) > ROUND_BODY_SIDE) continue
      const opposing = !(r.flags & 1) && (laneOff(r, c.lane!) + shift) * tc.sideSign < half
      if (!isLaneClear({ id: c.id, x, y: c.y, z, hx: tx, hz: tz, halfL: c.model.long / 2, halfW: half, v: c.v, lateralShift: shift - was, forwardClear: dist, opposingLane: opposing, margin: 4 }, near)) continue
      if (!tc.isLateralPathClearOfWalls(r, c.lane!, c.s!, dist, shift, Math.max(9, half)) || !onRoadway(c, r, dist, shift + Math.sign(shift) * half)) continue
      c.overtake = { shiftTarget: shift, clearS: c.s! + ahead + c.model.long / 2 + 12, roadKey: r.key, startedAt: tc.simTimeNow(), aroundBody: true }
      c.stuck = 0
      // From too near it cannot get past their side in one sweep (`willClear`): it backs up for that first, as far as is free.
      const { short } = asideFor(c, r, ob, ahead, shift), back = short / ROUND_BODY_SWEEP + 3 - (ahead - c.model.long / 2 - 3)
      if (back > 0) c.backing = Math.min(BACK_MOST, back)
      return
    }
  }
  /** A car's next step aside, from `from` to `to`: no faster than `rate`, and all its moves aside together no further than its wheels carry
   * it at `v` cells/s, whatever way it had on. `moved` is what the others took of that. */
  const steerAside = (from: number, to: number, dt: number, rate: number, was: number, acc: number, v: number, moved: number): { value: number; vel: number } => {
    const step = stepLateralShift(from, to, dt, rate, was, acc), most = v * STEER_MOST, by = (step.value - from) / Math.max(dt, 1e-6)
    const may = Math.max(-most - moved, Math.min(most - moved, by))
    return may === by ? step : { value: from + may * dt, vel: may }
  }
  /** Lets a car that wants to swing out from too near behind somebody back up first, with the cars close behind it, as far as it needs to
   * get by their side in one sweep. `aside`: how far it still means to go. */
  const makeRoomToSwing = (c: Car, hx: number, hz: number, ob: TrafficObstacle, gap: number, aside: number) => {
    const across = Math.abs((ob.x - c.x) * hz - (ob.z - c.z) * hx), wide = Math.abs(ob.hx * hz - ob.hz * hx) * ob.long + Math.abs(ob.hx * hx + ob.hz * hz) * ob.wide
    const need = Math.min(aside, c.model.wide / 2 + wide + 3 - across) / ROUND_BODY_SWEEP + 5 - gap
    if (need < BACK_STEP) return
    const file = fileBehind(c, Math.min(BACK_MOST, need) + BACK_CLEAR) ?? fileBehind(c, BACK_STEP * 3)
    if (!file) return
    const by = Math.min(BACK_MOST, need, file.room - BACK_CLEAR)
    for (const o of file.cars) { o.backing = by; tc.letGo(o) }
  }
  /** Whether somebody on foot (a player) is where a car would come back into its lane, `shift` cells to its right: beside it or not far on. */
  const bodyBeside = (c: Car, hx: number, hz: number, shift: number): boolean => bodyStands.some((b) => {
    const on = (b.x - c.x) * hx + (b.z - c.z) * hz, right = (b.z - c.z) * hx - (b.x - c.x) * hz
    return Math.abs(b.y - c.y) < 25 && on > -(c.model.long / 2 + 4) && on < c.model.long / 2 + BODY_ON && Math.abs(right - shift) < c.model.wide / 2 + ROUND_BODY_ROOM
  })
  /** Whether a line beside a car's lane, `side` cells to its right, stays off the pavement and transit platforms for `dist` cells on. */
  const onRoadway = (c: Car, r: Road, dist: number, side: number): boolean => {
    const top = tc.o.land.top_at
    if (!top) return true
    let road = r, from = c.s!
    for (let d = 0; d <= dist; d += 12) {
      if (from + d > road.len && c.next && road !== c.next) { from -= road.len; road = c.next }
      lanePoint(road, Math.min(c.lane!, road.lanes - 1), Math.min(road.len, from + d), tc.Q)
      const sx = Math.round(tc.Q.x - tc.Q.tz * side), sz = Math.round(tc.Q.z + tc.Q.tx * side)
      if (top(sx, sz) === PAVEMENT_TOP || isPlatformCell(tc.o.land, sx, sz)) return false
    }
    return true
  }

  /** Whether a car's box stands in something solid, by its corners and the middles of its sides and its nose. */
  const obbHitsBarrier = (box: { x: number; z: number; heading: number; halfL: number; halfW: number }, baseY: number, checkBuildings: boolean): boolean => {
    const fx = Math.cos(box.heading), fz = Math.sin(box.heading)
    const rx = -fz, rz = fx
    const hl = Math.max(1, box.halfL - 0.5), hw = Math.max(1, box.halfW - 0.5)
    return tc.isBarrierAt(box.x + fx * hl - rx * hw, baseY, box.z + fz * hl - rz * hw, checkBuildings)
      || tc.isBarrierAt(box.x + fx * hl + rx * hw, baseY, box.z + fz * hl + rz * hw, checkBuildings)
      || tc.isBarrierAt(box.x + fx * hl, baseY, box.z + fz * hl, checkBuildings)
      || tc.isBarrierAt(box.x - rx * hw, baseY, box.z - rz * hw, checkBuildings)
      || tc.isBarrierAt(box.x + rx * hw, baseY, box.z + rz * hw, checkBuildings)
      || tc.isBarrierAt(box.x - fx * hl - rx * hw, baseY, box.z - fz * hl - rz * hw, checkBuildings)
      || tc.isBarrierAt(box.x - fx * hl + rx * hw, baseY, box.z - fz * hl + rz * hw, checkBuildings)
  }

  /** Where each of `tc.obstacles` stands and how far it reaches whichever way it is turned, three numbers each: every car looks over
   * all of them at every step, and nearly all lie behind it or beside its way. */
  let spots = new Float64Array(3 * 512)
  const pushObstacle = (ob: TrafficObstacle) => {
    const idx = tc.obstacles.length
    tc.obstacles.push(ob)
    tc.obstacleGrid.insertCircle(idx, ob.x, ob.z, Math.max(ob.long, ob.wide) + 8)
    if (idx * 3 >= spots.length) { const more = new Float64Array(spots.length * 2); more.set(spots); spots = more }
    spots[idx * 3] = ob.x; spots[idx * 3 + 1] = ob.z; spots[idx * 3 + 2] = ob.long + ob.wide + 3
  }
  const LEAD: { gap: number; ob: TrafficObstacle | undefined } = { gap: Infinity, ob: undefined }
  /** How far a car can go on before one obstacle, or `Infinity` if that is not in its way. `tc.meCarScratch` is the car. */
  const gapTo = (c: Car, r: Road, hx: number, hz: number, ob: TrafficObstacle, simTime: number, pedYieldBuf: number): number => {
    if (ob.car === c || (ob.car && partingFrom(c, ob.car, simTime))) return Infinity
    if (Math.abs(ob.x - c.x) > 450 || Math.abs(ob.z - c.z) > 450) return Infinity
    let g = trafficObstacleGap(tc.meCarScratch, ob)
    if (g === Infinity) return g
    // A car that stands keeps the lean it had: pointed at a parked car beside its lane by that alone, it would stand there for good.
    if (c.v < 6 && c.steerYaw && !ob.car && !ob.alive && !ob.isPedestrian && !ob.isCrater) {
      const me = tc.meCarScratch, straight = c.heading - c.steerYaw
      me.hx = Math.cos(straight); me.hz = Math.sin(straight)
      g = trafficObstacleGap(me, ob)
      me.hx = hx; me.hz = hz
      if (g === Infinity) return g
    }
    if (ob.stood !== undefined && c.overtake?.aroundBody) {
      if (willClear(c, r, hx, hz, ob, g)) return Infinity
    } else if (ob.isPedestrian && g > 4) g = Math.max(0.5, g - pedYieldBuf)
    return g
  }
  /** The obstacle a car comes to first and how far off it is, into `LEAD`. */
  const nearestAhead = (c: Car, r: Road, hx: number, hz: number, simTime: number, pedYieldBuf: number) => {
    const at = spots, n = tc.obstacles.length, x = c.x, z = c.z, side = c.model.wide / 2
    let gap = Infinity, ob: TrafficObstacle | undefined, tied = false
    for (let i = 0, k = 0; i < n; i++, k += 3) {
      const dx = at[k] - x, dz = at[k + 1] - z, reach = at[k + 2], ahead = dx * hx + dz * hz, across = dz * hx - dx * hz
      // Behind it, too far on, or off its way whichever way it is turned (`trafficObstacleGap` says `Infinity` to all three).
      if (!(ahead > -reach && ahead < 400 + reach && across < side + reach && across > -side - reach)) continue
      const g = gapTo(c, r, hx, hz, tc.obstacles[i], simTime, pedYieldBuf)
      if (g < gap) { gap = g; ob = tc.obstacles[i]; tied = false } else if (g === gap && ob) tied = true
    }
    if (tied) {
      // Two at the same distance: the first in the order the grid gives them.
      const count = tc.obstacleGrid.queryRadius(x, z, 450, tc.obIdxScratch)
      for (let oi = 0; oi < count; oi++) {
        const one = tc.obstacles[tc.obIdxScratch[oi]]
        if (gapTo(c, r, hx, hz, one, simTime, pedYieldBuf) === gap) { ob = one; break }
      }
    }
    LEAD.gap = gap; LEAD.ob = ob
  }
  /** What stopped a car's last move, for `sweptInto`: how it waits for it, and the street's own car if it is one. */
  type Swept = { wait: string; car: Car | undefined }
  const BOX_WAS = { x: 0, z: 0, heading: 0, halfL: 0, halfW: 0 }, BOX_IS = { x: 0, z: 0, heading: 0, halfL: 0, halfW: 0 }, BOX_ITS = { x: 0, z: 0, heading: 0, halfL: 0, halfW: 0 }
  /** What a car's move from `was` (at height `wasY`) to where it now is ran into: something solid, or somebody's body deeper than before. */
  const sweptInto = (c: Car, wasY: number, checkBuildings: boolean): Swept | null => {
    const pBox = BOX_WAS, nBox = BOX_IS
    nBox.x = c.x; nBox.z = c.z; nBox.heading = c.heading; nBox.halfL = pBox.halfL = c.model.long / 2; nBox.halfW = pBox.halfW = c.model.wide / 2
    const boxMoved = nBox.x !== pBox.x || nBox.z !== pBox.z || nBox.heading !== pBox.heading || c.y !== wasY
    // (Where it was is asked only once it runs into something: nearly always it does not.)
    if (boxMoved && obbHitsBarrier(nBox, c.y, checkBuildings) && !obbHitsBarrier(pBox, wasY, checkBuildings)) return { wait: 'blast', car: undefined }
    if (!bodiesNear(c)) return null
    const nLv = tc.liveVehicleGrid.queryRadius(c.x, c.z, c.model.long + 160, tc.lvIdxScratch)
    for (let j = 0; j < nLv; j++) {
      const le = tc.liveEntries[tc.lvIdxScratch[j]]
      if (le.car === c) continue
      if (le.car) {
        const oCar = le.car, its = BOX_ITS
        if (isEvicted(oCar.lifecycle) || Math.abs(oCar.y - c.y) > 25) continue
        its.x = oCar.x; its.z = oCar.z; its.heading = oCar.heading; its.halfL = oCar.model.long / 2; its.halfW = oCar.model.wide / 2
        if (stepDeepensOverlap(pBox, nBox, its)) return { wait: oCar.kind === 'tram' || oCar.kind === 'cable' ? 'tram' : 'car', car: oCar.kind === 'traffic' ? oCar : undefined }
      } else {
        if (Math.abs(le.y - c.y) > 25) continue
        if (stepDeepensOverlap(pBox, nBox, le)) return { wait: 'vehicle', car: undefined }
      }
    }
    return null
  }
  /** Whether any other body in the street is so near a car that the two could touch. */
  const bodiesNear = (c: Car): boolean => {
    const x = c.x, z = c.z, mine = c.model.long / 2 + c.model.wide / 2
    for (let i = 0; i < tc.liveEntries.length; i++) {
      const le = tc.liveEntries[i], o = le.car ?? le
      if (o !== c && !boxesApart(o.x - x, o.z - z, mine + le.halfL + le.halfW)) return true
    }
    return false
  }
  /** The body a slow car stands in, more than two cells deep: `null` for none, and the car if it is one of the street's own. */
  const overlapped = (c: Car): { car: Car | undefined } | null => {
    if (!bodiesNear(c)) return null
    const cfx = Math.cos(c.heading), cfz = Math.sin(c.heading)
    const hl = c.model.long / 2, hw = c.model.wide / 2
    const nLv = tc.liveVehicleGrid.queryRadius(c.x, c.z, 190, tc.lvIdxScratch)
    for (let j = 0; j < nLv; j++) {
      const le = tc.liveEntries[tc.lvIdxScratch[j]]
      if (le.car === c) continue
      if (le.car) {
        const oCar = le.car
        if (isEvicted(oCar.lifecycle) || Math.abs(oCar.y - c.y) > 25) continue
        if (oCar.kind === 'traffic' && (oCar.v >= 12 || c.id <= oCar.id)) continue
        if (Math.abs(oCar.x - c.x) > 180 || Math.abs(oCar.z - c.z) > 180) continue
        if (boxGap(c.x, c.z, cfx, cfz, hl, hw, oCar.x, oCar.z, Math.cos(oCar.heading), Math.sin(oCar.heading), oCar.model.long / 2, oCar.model.wide / 2) < -2) return { car: oCar.kind === 'traffic' ? oCar : undefined }
      } else {
        if (Math.abs(le.x - c.x) > 180 || Math.abs(le.z - c.z) > 180 || Math.abs(le.y - c.y) > 25) continue
        if (boxGap(c.x, c.z, cfx, cfz, hl, hw, le.x, le.z, le.hx, le.hz, le.halfL, le.halfW) < -2) return { car: undefined }
      }
    }
    return null
  }

  /** Who comes fast enough for a car to wait for at a crossing, of those `gather` saw. */
  const fast: TrafficObstacle[] = []
  const pushLiveEntry = (x: number, y: number, z: number, heading: number, hx: number, hz: number, halfL: number, halfW: number, v: number, car?: Car) => {
    const idx = tc.liveEntries.length
    tc.liveEntries.push({ x, y, z, heading, hx, hz, halfL, halfW, v, car })
    const r = Math.max(halfL, halfW) + 32
    tc.liveVehicleGrid.insertCircle(idx, x, z, r)
  }
  /** Writes down everybody and everything in the street for this step: what a car may have to stop for, drive round or come up against. Gives
   * the people that a car may pass too close. */
  const gather = (simTime: number, rainNow: number): [number, number][] => {
    for (let ti = 0; ti < tc.traffic.length; ti++) {
      const c = tc.traffic[ti]
      const at = tc.vehicles.face(c), ch = tc.vehicles.faceX[at], sh = tc.vehicles.faceZ[at]
      const rtStuck = vehicleRtStuckOf(c.lifecycle)
      if (rtStuck) tc.stuckRobotaxis.push(c)
      const stalled = Boolean(rtStuck || isRetiring(c.lifecycle) || (c.v < 2 && !isQueued(c.lifecycle) && (c.stuck ?? 0) > 1.2))
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c, stalled, offLane: tc.isOffLane(c) })
      tc.pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id, stalled })
      tc.trafficGrid.insertPoint(c.slotIdx, c.x, c.z)
      if (c.v > tc.maxTrafficSpeed) tc.maxTrafficSpeed = c.v
      if (c.racer !== undefined && c.racer > tc.maxTrafficSpeed) tc.maxTrafficSpeed = c.racer
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
      if (c.road && (Math.abs(c.laneShift ?? 0) > 2 || c.overtake)) {
        lanePoint(c.road, c.lane!, c.s!, tc.P)
        const targetSh = c.overtake ? c.overtake.shiftTarget : 0
        tc.pushAiObstacle({
          x: tc.P.x - tc.P.tz * targetSh, y: c.y, z: tc.P.z + tc.P.tx * targetSh,
          halfL: hl + 4, halfW: hw + 1,
          v: c.v, hx: tc.P.tx, hz: tc.P.tz, id: c.id,
        })
      }
      if (tc.hasSirenActive(c)) {
        tc.emitters.push({ id: c.id, kind: c.emergency!, x: c.x, y: c.y, z: c.z, hx: ch, hz: sh, v: c.v, active: true })
      }
      if (c.road) {
        if (rtStuck) {
          if (c.road.lanes === 1) tc.activeCongested.add(c.road.key)
          else tc.stalledPerRoad.set(c.road.key, (tc.stalledPerRoad.get(c.road.key) ?? 0) + 2)
        } else if (isBlockedByObstruction(c.lifecycle) && c.v < 4) {
          tc.stalledPerRoad.set(c.road.key, (tc.stalledPerRoad.get(c.road.key) ?? 0) + 1)
        }
      }
    }
    for (const [rKey, cnt] of tc.stalledPerRoad) {
      if (cnt >= 3) tc.activeCongested.add(rKey)
    }
    tc.activeBlockedSig = blockedSetKey(tc.activeCongested)
    tc.aiStats.activeEmergency = tc.emitters.length
    tc.streetMacro?.tick(tc.simMs(), rainNow, tc.craters)

    for (const c of tc.depotCars) {
      const at = tc.vehicles.face(c), ch = tc.vehicles.faceX[at], sh = tc.vehicles.faceZ[at]
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      tc.pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
    }
    for (const c of tc.parked.values()) if (!vehicleThingOf(c.lifecycle)) {
      const at = tc.vehicles.face(c), ch = tc.vehicles.faceX[at], sh = tc.vehicles.faceZ[at]
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: 0, hx: ch, hz: sh })
      tc.pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: 0, hx: ch, hz: sh })
    }
    for (const h of tc.craters) {
      pushObstacle({ x: h.x, z: h.z, long: h.r, wide: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
      tc.pushAiObstacle({ x: h.x, z: h.z, halfL: h.r, halfW: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
    }
    for (let j = 0; j < tc.cables.length; j++) {
      const c = tc.cables[j], at = tc.vehicles.face(c), ch = tc.vehicles.faceX[at], sh = tc.vehicles.faceZ[at]
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      tc.pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
    }
    for (let j = 0; j < tc.trams.length; j++) {
      const c = tc.trams[j], at = tc.vehicles.face(c), ch = tc.vehicles.faceX[at], sh = tc.vehicles.faceZ[at]
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      tc.pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
    }
    tc.aliveBoxes.length = 0
    fast.length = 0
    for (const th of tc.o.alive.things) {
      const w = tc.o.alive.where(th)
      if (w) {
        const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
        const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
        const hdg = Math.atan2(w.front[2], w.front[0])
        const ob: TrafficObstacle = { x: w.at[0], y: w.at[1], z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], alive: true, stalled: v < 2.5 }
        pushObstacle(ob)
        const flat = Math.hypot(ob.hx, ob.hz)
        if (v > 0 && flat > 0.5) { const way = (th.state?.speed ?? 0) < 0 ? -1 / flat : 1 / flat; fast.push({ ...ob, hx: ob.hx * way, hz: ob.hz * way }) }
        tc.pushAiObstacle({ x: w.at[0], y: w.at[1], z: w.at[2], halfL: hl, halfW: hw, v, hx: w.front[0], hz: w.front[2], stalled: v < 2.5 })
        tc.aliveBoxes.push({ x: w.at[0], y: w.at[1], z: w.at[2], heading: hdg, halfL: hl, halfW: hw })
        pushLiveEntry(w.at[0], w.at[1], w.at[2], hdg, w.front[0], w.front[2], hl, hw, v)
      }
    }
    let pedPtIdx = 0
    for (const [x, y, z] of tc.hooks.getCrossing()) {
      pushObstacle({ x, y, z, long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true })
      tc.pushPedPt(x, z, pedPtIdx++)
    }
    let bodyIdx = 0
    bodyStands.length = Math.min(bodyStands.length, tc.o.bodies().length)
    for (const b of tc.o.bodies()) {
      const was = bodyStands[bodyIdx]
      const since = was && Math.hypot(was.x - b[0], was.z - b[2]) < 5 ? was : (bodyStands[bodyIdx] = { x: b[0], y: b[1], z: b[2], at: simTime })
      since.y = b[1]
      bodyIdx++
      pushObstacle({ x: b[0], y: b[1], z: b[2], long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true, stood: Math.max(0, simTime - since.at) })
      tc.pushPedPt(b[0], b[2], pedPtIdx++)
    }
    const nearPeds = tc.hooks.getNearPeds()
    let nearMissPeds = tc.pedPts
    if (nearPeds.length) {
      tc.nearMissPedsScratch.length = 0
      for (let k = 0; k < tc.pedPts.length; k++) tc.nearMissPedsScratch.push(tc.pedPts[k])
      for (let k = 0; k < nearPeds.length; k++) tc.nearMissPedsScratch.push(nearPeds[k])
      nearMissPeds = tc.nearMissPedsScratch
    }
    for (let k = 0; k < nearMissPeds.length; k++) {
      tc.pedNearMissGrid.insertPoint(k, nearMissPeds[k][0], nearMissPeds[k][1])
    }
    return nearMissPeds
  }
  /** Whether something solid stands close before a car, by the street's own surface or in it: rubble, a wall it broke, a barrier. */
  const runsUpAgainst = (c: Car, onSurface: boolean, hx: number, hz: number, simTime: number): boolean => {
    c.dmgAt = simTime
    c.dmgX = c.x
    c.dmgZ = c.z
    let dmgHit = false
    const d1 = c.model.long * 0.5 + 4
    const d2 = c.model.long * 0.5 + 14
    const hw = Math.max(0, c.model.wide * 0.5 - 1)
    const rx = -hz, rz = hx
    for (let di = 0; di < 2 && !dmgHit; di++) {
      const dProbe = di === 0 ? d1 : d2
      const px = c.x + hx * dProbe, pz = c.z + hz * dProbe
      if (onSurface) {
        const pg = tc.o.land.ground_at(Math.round(px), Math.round(pz))
        const wy = Math.floor(Math.max(c.y, pg > -25 ? pg : c.y) + 8)
        if (tc.isSolidBuildingMat(tc.o.land.world_kind(Math.floor(px), wy, Math.floor(pz)) & 15)) {
          dmgHit = true
          if (!tc.craters.some((h) => Math.hypot(h.x - px, h.z - pz) < 24)) tc.craters.push({ x: px, z: pz, r: 24 })
          break
        }
      }
      if (tc.isBarrierAt(px, c.y, pz, false)) {
        dmgHit = true
        if (onSurface && !tc.craters.some((h) => Math.hypot(h.x - px, h.z - pz) < 24)) {
          tc.craters.push({ x: px, z: pz, r: 24 })
        }
        break
      }
      // Check front corners at close range for road barriers (concrete/steel/wood) without tripping on cross-street corner walls.
      if (di === 0 && (tc.isBarrierAt(px - rx * hw, c.y, pz - rz * hw, false) || tc.isBarrierAt(px + rx * hw, c.y, pz + rz * hw, false))) {
        dmgHit = true
        break
      }
    }
    return dmgHit
  }
  /** A car before a road that is shut for good turns round, or takes a way out near it, or goes when nobody sees. Whether that is all it does this step. */
  const leaveBlocked = (c: Car, i: number, r: Road, view: View): boolean => {
    if (c.macro && tc.streetMacro) tc.streetMacro.detoured(c.macro)
    const back = roads.get(`${r.way}/${r.b}/${r.a}`)
    if (back) {
      const ns = Math.max(0, back.len - c.s!)
      let backClearOfCraters = !back.blocked
      if (!backClearOfCraters) {
        backClearOfCraters = true
        for (let ds = ns + 15; ds <= back.len; ds += 25) {
          lanePoint(back, 0, ds, tc.Q)
          if (tc.craters.some((h) => Math.hypot(tc.Q.x - h.x, tc.Q.z - h.z) < h.r + 14)) { backClearOfCraters = false; break }
        }
      }
      if (backClearOfCraters) {
        lanePoint(back, 0, ns, tc.Q)
        if (!tc.taken(tc.Q.x, tc.Q.z, tc.Q.tx, tc.Q.tz, c.model.long / 2 + 8, c.model.wide / 2 + 2, 2)) {
          tc.aiStats.detours++; tc.aiStats.deadlocksResolved++
          tc.startUTurn(c, back, 0, ns, view)
          return true
        }
      } else if (tc.unseen(c.x, c.z, view)) { tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); return true }
    } else {
      // One-way street completely sealed by rubble with no reverse edge: first look for a nearby open
      // cross-street or parallel escape road so visible pursuing police cruisers and traffic can cut
      // around the roadblock instead of stalling indefinitely (#1774).
      let escaped = false
      const allowEscape = c.racer === undefined || (c.emergency === 'police' && !tc.racing)
      if (allowEscape && ((c.stuck ?? 0) > 2.5 || (c.blockedAheadTime ?? 0) > 2.5)) {
        let bestCand: typeof r | null = null
        let bestS = 0
        let bestDist = Infinity
        const baseY = Number.isFinite(c.y) ? c.y : tc.o.land.ground_at(Math.round(c.x), Math.round(c.z))
        const near = roadsNearPoint(c.x, c.z, 180)
        for (let ni = 0; ni < near.length; ni++) {
          const cand = near[ni]
          if (cand === r || cand.blocked || cand.layer !== r.layer || !tc.open(cand)) continue
          const sharesNode = cand.a === r.a || cand.b === r.a || cand.a === r.b || cand.b === r.b
          const candS = Math.min(Math.max(8, cand.len * 0.25), Math.max(0, cand.len - 12))
          lanePoint(cand, 0, candS, tc.Q)
          const dist = Math.hypot(tc.Q.x - c.x, tc.Q.z - c.z)
          if (dist >= bestDist || dist > (sharesNode ? 180 : 120)) continue
          if (tc.craters.some((h) => Math.hypot(tc.Q.x - h.x, tc.Q.z - h.z) < h.r + 18)) continue
          // Verify straight-line U-turn chord stays clear of intervening craters, buildings, and rubble mounds.
          let chordBlocked = false
          for (let step = 1; step <= 4; step++) {
            const frac = step * 0.2
            const sx = c.x + (tc.Q.x - c.x) * frac
            const sz = c.z + (tc.Q.z - c.z) * frac
            if (tc.craters.some((h) => Math.hypot(sx - h.x, sz - h.z) < h.r + 14)) {
              chordBlocked = true
              break
            }
            const sy = tc.o.land.ground_at(Math.round(sx), Math.round(sz))
            if (sy > baseY + 6) {
              chordBlocked = true
              break
            }
          }
          if (chordBlocked) continue
          if (tc.o.land.ground_at(Math.round(tc.Q.x), Math.round(tc.Q.z)) > baseY + 8) continue
          if (tc.taken(tc.Q.x, tc.Q.z, tc.Q.tx, tc.Q.tz, c.model.long / 2 + 8, c.model.wide / 2 + 2, 2)) continue
          bestCand = cand
          bestS = candS
          bestDist = dist
        }
        if (bestCand) {
          tc.aiStats.detours++; tc.aiStats.deadlocksResolved++
          tc.startUTurn(c, bestCand, 0, bestS, view)
          escaped = true
        }
      }
      if (escaped) return true
      if (tc.unseen(c.x, c.z, view)) {
        tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); return true
      }
      if ((c.stuck ?? 0) > 3.5 && allowEscape) {
        const dBlk = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (c.emergency === 'police' && !tc.racing) c.racer = undefined
        tc.aiStats.deadlocksResolved++
        tc.retireOrRemove(c, i, view, dBlk)
        return true
      }
    }
    return false
  }

  const drive = (dt: number, view: View, t: number) => {
    if (dt <= 0) return
    const simTime = tc.simTimeNow()
    for (let k = tc.nearMissCues.length - 1; k >= 0; k--) {
      if (simTime - tc.nearMissCues[k].at > 2.4) tc.nearMissCues.splice(k, 1)
    }
    const rainNow = tc.o.rain()
    tc.obstacles.length = 0
    tc.aiObstacles.length = 0
    tc.emitters.length = 0
    tc.pedPts.length = 0
    tc.stalledPerRoad.clear()
    tc.activeCongested.clear()
    tc.stuckRobotaxis.length = 0
    tc.obstacleGrid.clear()
    tc.aiObstacleGrid.clear()
    tc.trafficGrid.clear()
    tc.maxTrafficSpeed = 0
    tc.liveVehicleGrid.clear()
    tc.pedNearMissGrid.clear()
    tc.liveEntries.length = 0
    for (const k of blockedRoads) tc.activeCongested.add(k)

    const nearMissPeds = gather(simTime, rainNow)

    tc.racers.length = 0
    if (tc.racing?.line) {
      const me = tc.o.alive.riding ? tc.o.alive.where(tc.o.alive.riding) : null
      if (me) tc.racers.push(me.at[0], me.at[2])
      else tc.racers.push(view.eye[0], view.eye[2])
      for (const car of tc.traffic) if (car.racer !== undefined) tc.racers.push(car.x, car.z)
    }

    let rtStuckCount = tc.stuckRobotaxis.length

    for (let i = tc.traffic.length - 1; i >= 0; i--) {
      const c = tc.traffic[i], r = c.road!
      if (isRetiring(c.lifecycle)) {
        const dRet = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (dRet > TRAFFIC_RETIRE || tc.unseen(c.x, c.z, view)) { tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue }
        c.gridS = (c.gridS ?? 0) + dt
        if (tc.racing?.line && c.racer === undefined && !c.macro && c.gridS > RACE_GRIDLOCK_S && tc.marshalled(c.x, c.z)) {
          tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue
        }
        // A visible car that retired behind a temporary obstruction resumes driving once the lane ahead stays clear.
        if (!r.blocked && c.next) {
          const rf = tc.vehicles.face(c), rhx = tc.vehicles.faceX[rf], rhz = tc.vehicles.faceZ[rf]
          tc.meCarScratch.x = c.x; tc.meCarScratch.y = c.y; tc.meCarScratch.z = c.z; tc.meCarScratch.hx = rhx; tc.meCarScratch.hz = rhz
          tc.meCarScratch.halfL = c.model.long / 2; tc.meCarScratch.halfW = c.model.wide / 2; tc.meCarScratch.v = 0; tc.meCarScratch.id = c.id; tc.meCarScratch.offLane = tc.isOffLane(c)
          nearestAhead(c, r, rhx, rhz, simTime, 0)
          c.retireClearS = LEAD.gap > RETIRE_RESUME_GAP ? (c.retireClearS ?? 0) + dt : 0
          if (c.retireClearS >= RETIRE_RESUME_S) {
            c.retireClearS = 0; c.gridS = 0; c.stuck = 0; c.blockedAheadTime = 0; c.wait = ''
            tc.vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
            tc.syncVehicle(c)
            for (const o of tc.traffic) {
              if (o !== c && isRetiring(o.lifecycle) && o.road === r && o.lane === c.lane && (o.s ?? 0) < (c.s ?? 0)) {
                o.retireClearS = Math.max(o.retireClearS ?? 0, RETIRE_RESUME_S - 1)
              }
            }
            continue
          }
        }
        c.v = 0; c.stuck = 0; c.wait = 'queue'
        tc.syncVehicle(c)
        continue
      }
      if (c.racer === 0) {
        c.v = 0; c.stuck = 0; c.wait = 'queue'; tc.setDrivingFlags(c, true)
        c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0
        tc.syncVehicle(c)
        continue
      }
      if (isEntryHeld(c.lifecycle)) {
        c.v = 0; c.stuck = 0; c.wait = 'entry'
        tc.syncVehicle(c)
        continue
      }
      const uturn = vehicleUTurnOf(c.lifecycle)
      if (uturn) {
        uturn.t += dt
        const f = Math.min(1, uturn.t / uturn.dur)
        turnAboutPose(uturn, f, c)
        c.v = 0; c.stuck = 0; c.wait = 'queue'
        settle(c)
        tc.syncVehicle(c)
        if (f >= 1) {
          tc.vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
          tc.pose(c)
        }
        continue
      }

      const faces = tc.vehicles.face(c), hx = tc.vehicles.faceX[faces], hz = tc.vehicles.faceZ[faces]
      const profile = tc.ensureProfile(c)
      const rf = rainDrivingFactors(profile, rainNow)
      const pedYieldBuf = crosswalkYieldBuffer(profile, c.v, rainNow)
      let gap = Infinity, lead = 0, why = '', ahead: TrafficObstacle | undefined, leadCar: Car | undefined, holder: Car | undefined, leadAlive = false, hitCrater = false, body: (typeof tc.obstacles)[number] | undefined
      tc.meCarScratch.x = c.x; tc.meCarScratch.y = c.y; tc.meCarScratch.z = c.z; tc.meCarScratch.hx = hx; tc.meCarScratch.hz = hz
      tc.meCarScratch.halfL = c.model.long / 2; tc.meCarScratch.halfW = c.model.wide / 2; tc.meCarScratch.v = c.v; tc.meCarScratch.id = c.id; tc.meCarScratch.offLane = tc.isOffLane(c)

      nearestAhead(c, r, hx, hz, simTime, pedYieldBuf)
      if (LEAD.ob) {
        const ob = LEAD.ob
        body = ob.stood !== undefined ? ob : undefined
        ahead = ob
        gap = LEAD.gap
        lead = ob.v * (ob.hx * hx + ob.hz * hz)
        why = ob.car ? 'car' : ob.isPedestrian ? 'person' : ob.isCrater ? 'crater' : 'vehicle'
        leadCar = ob.car
        leadAlive = !!ob.alive
        hitCrater = !!ob.isCrater
      }
      {
        const onSurface = !r.bridge && !(r.layer > 0) && !r.excavatedTunnel
        const needCheck = c.dmgAt === undefined || simTime - c.dmgAt >= 0.12 || Math.hypot(c.x - (c.dmgX ?? 0), c.z - (c.dmgZ ?? 0)) >= 10
        if (needCheck) {
          tc.vehicles.setFlag(c, VF_DMG_HIT, runsUpAgainst(c, onSurface, hx, hz, simTime))
        }
        if (tc.vehicles.hasFlag(c, VF_DMG_HIT)) {
          gap = 0; lead = 0; why = 'blast'; hitCrater = true
          if (onSurface) { r.blocked = true; blockedRoads.add(r.key) }
        }
      }

      // Emergency acoustic siren yielding (drivingSide-aware: right kerb in RHD, left kerb in LHD)
      const sy = tc.emitters.length ? evaluateSirenYield({ id: c.id, x: c.x, y: c.y, z: c.z, hx, hz, lane: c.lane, lanes: r.lanes, emergency: c.emergency }, tc.emitters) : null
      const syYielding = sy?.yielding ?? false
      const wasSyYielding = tc.vehicles.hasFlag(c, VF_SIREN_YIELDING)
      if (syYielding && !wasSyYielding) {
        tc.vehicles.setFlag(c, VF_SIREN_YIELDING, true)
        tc.aiStats.sirenYields++
      } else if (!syYielding && wasSyYielding) {
        tc.vehicles.setFlag(c, VF_SIREN_YIELDING, false)
      }
      // (Who goes round somebody is already on the way out of the siren's: it would stand behind them both for good.)
      let safeSirenTarget = sy && !c.overtake?.aroundBody ? sy.targetShift * tc.sideSign : 0
      if (Math.abs(safeSirenTarget) > 0.5) {
        const curSy = c.sirenYieldShift ?? 0
        const deltaNeed = safeSirenTarget - curSy
        if (Math.abs(deltaNeed) > 0.5 && !isLaneClear({
          id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
          halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
          lateralShift: deltaNeed, forwardClear: 12, rearClear: 8, margin: 2,
        }, tc.queryLocalAiObstacles(c.x, c.z, 120))) {
          safeSirenTarget = tc.sideSign > 0 ? Math.max(curSy, safeSirenTarget * 0.45) : Math.min(curSy, safeSirenTarget * 0.45)
        }
        if (Math.abs(safeSirenTarget) > 0.5 && !tc.isLateralPathClearOfWalls(r, c.lane!, c.s!, 40, safeSirenTarget, Math.max(9, c.model.wide * 0.45))) {
          safeSirenTarget = 0
        }
      }

      const isEmergencyActive = tc.hasSirenActive(c) || c.racer !== undefined
      const left = r.len - c.s!
      let held = false
      let emergencyCaution = false
      let leftTurnCheck: { ax: number; az: number; jx: number; jz: number } | null = null
      const line = (at: number, because: string) => { if (left - at < gap) { gap = left - at; lead = 0; why = because } held = true }

      if (!isEmergencyActive && mergeAhead(c, left, simTime) < gap) { gap = MERGE.room; lead = MERGE.lead; why = 'car'; leadCar = MERGE.by; ahead = undefined; leadAlive = hitCrater = false }

      // Most signals stand at the end of a piece of road shorter than its own crossing is wide: the stop line is then on a
      // piece before it. It lies clear of the lanes that cross, so a car at it is in nobody's way.
      let last = r, toNode = left, hops = 0
      for (let n = c.next ?? undefined; n && toNode < APPROACH && !busyJunction(last.b); n = onward(n)) { last = n; toNode += n.len; hops++ }
      if (hops && (last.ctl < 2 || !busyJunction(last.b))) { last = r; toNode = left; hops = 0 }
      const across = !hops && left < APPROACH && !!c.next && tc.turning(r, c.next) === tc.sideSign
      const stopAt = last.ctl >= 2 && toNode < APPROACH ? Math.max(35, Math.min(mouthOf(last, c.lane!) + c.model.long / 2 + LINE_CLEAR, runInto(last) - c.model.long / 2)) : 35
      const turnAt = Math.max(35, c.model.long / 2 + 12)
      let marshal = toNode < 115 + stopAt && tc.racing?.line && !isEmergencyActive && busyJunction(last.b) ? tc.raceMarshal(c, last) : ''
      if (marshal === 'hold' && (c.held ?? 0) > RACE_MARSHAL_WAIT_S) marshal = ''
      if (marshal === 'hold') {
        const at = last.ctl >= 2 ? stopAt : 30
        if (toNode > at - 5) line(at - (toNode - left), 'marshal')
        else if (across && left > 25) line(30, 'marshal')
      }
      if (toNode < 115 + stopAt && busyJunction(last.b) && !marshal) {
        const j = junctionOf(last.b)
        along(last.p, last.cum, last.len, tc.P)
        const ax = tc.P.tx, az = tc.P.tz
        if (last.ctl >= 2) {
          const light = lightFor(j, ax, az, t)
          const effBrakeStop = (BRAKE / rf.brakeMult) * 0.8
          if (isEmergencyActive) {
            if (light === 'red' && toNode < 95 && toNode > 12) emergencyCaution = true
          } else {
            // Past its line a car is in the crossing, and clears it whatever the light turns to.
            const inside = toNode < stopAt - 1
            if (!inside && (light === 'red' || (light === 'amber' && toNode - stopAt > (c.v * c.v) / (2 * effBrakeStop)))) {
              line(stopAt - (toNode - left), 'lights')
            } else if (across && tc.yieldLeft && left > turnAt - 5.5 && (c.held ?? 0) < 90 && (holder = tc.oncoming(c, r, ax, az, j.x, j.z))) {
              line(turnAt, 'oncoming')
            } else if (!inside && c.model.long > LONG_VEHICLE && toNode < stopAt + 70) {
              if (boxedIn(c, last, hops, j)) line(stopAt - (toNode - left), 'no room')
            }
          }
          if (!isEmergencyActive && light !== 'red' && left >= turnAt - 5 && across) {
            leftTurnCheck = { ax, az, jx: j.x, jz: j.z }
          }
        } else {
          const inside = left < 29
          if (r.ctl === 1 && c.stopped !== r.b && !inside) {
            if (isEmergencyActive) {
              if (left < 60 && left > 10) emergencyCaution = true
              c.stopped = r.b
            } else {
              if (c.v < 1.5 && left < 60) { c.stopped = r.b; tc.signStops++ }
              else line(30, 'stop sign')
            }
          }
          if (!held && !isEmergencyActive && !tc.standsAside(c)) {
            let h = tc.holds.get(r.b)
            if (!h) tc.holds.set(r.b, h = new Map())
            if (h.has(c)) {
              // It keeps its turn as far back as where it stands clear of the lanes that cross: given back there, both sides took it and met inside.
              const mouth = c.model.long > LONG_VEHICLE ? 30 : Math.max(30, Math.min(mouthOf(r, c.lane!) + c.model.long / 2 + LINE_CLEAR - MOUTH_GAP, r.len - MOUTH_ROOM))
              if (c.v < 2 && left > mouth + 10) {
                c.holdStall = (c.holdStall ?? 0) + dt
                if (c.holdStall > 2) { tc.letGo(c); c.holdStall = 0 }
              } else {
                c.holdStall = 0
              }
            } else if (gap > left - 35 || left <= 40) {
              let straight = true
              if (c.next) { along(c.next.p, c.next.cum, 0, tc.Q); straight = ax * tc.Q.tx + az * tc.Q.tz > 0.8 }
              for (const k of h.keys()) if (!tc.vehicles.isValid(k.handle) || isEvicted(k.lifecycle)) h.delete(k)
              const priority = j.stops && r.ctl === 0
              const clear = priority || [...h.values()].every((o2) => straight && o2.straight && Math.abs(o2.ax * ax + o2.az * az) > 0.8)
              let yielding = false
              if (!priority && j.stops && !j.allway) {
                const nNear = tc.trafficGrid.queryRadius(j.x, j.z, 260, tc.trIdxScratch)
                for (let k = 0; k < nNear; k++) {
                  const o2 = tc.vehicles.records[tc.trIdxScratch[k]]
                  if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && o2.road && o2.road.b === r.b && o2.road.ctl === 0 && o2.road.len - o2.s! < 200 && o2.v > 5) {
                    yielding = true; break
                  }
                }
              }
              if ((clear && !yielding) || inside || (c.held ?? 0) > 25) { h.set(c, { ax, az, straight }); c.holdStall = 0 }
              else { line(30, 'its turn'); if (c.v < 2) holder = heldBy(c, h, ax, az, straight) }
            }
          }
        }
      }
      // Somebody who comes fast across its way, or down the street it turns across: it waits for them, if it can still stop.
      if (fast.length && !isEmergencyActive) for (const ob of fast) {
        if (Math.abs(ob.x - c.x) > 1500 || Math.abs(ob.z - c.z) > 1500) continue
        const g = crossingGap(tc.meCarScratch, ob, BRAKE * 2, GATHER)
        if (g < gap) line(left - g, 'fast car')
        else if (across && left > turnAt - 5.5 && (c.v * c.v) / (BRAKE * 4) <= Math.max(left - turnAt, 1) && comesAgainst(tc.meCarScratch, ob, left, GATHER)) line(turnAt, 'fast car')
      }
      if (c.route && !(tc.racing?.line && tc.raceWay(r) === 1)) {
        const R = c.route
        for (const [ri, at] of R.piece.stops) {
          if (ri !== R.i || at <= R.served) continue
          const ahead = at - c.s!
          if (ahead < -15) { R.served = at; continue }
          if (ahead > 300) break
          if (ahead < 15 && c.v < 3) {
            R.dwell ??= t + 10 + 12 * chance(c.seed, Math.round(at))
            if (t >= R.dwell) { R.served = at; R.dwell = undefined; tc.busStops++; continue }
          }
          if (Math.max(0, ahead) < gap) { gap = Math.max(0, ahead); lead = 0; why = 'bus stop' }
          break
        }
      }
      if (c.next && left > Math.min(LANE_REACH, r.len / 2) && left < 240 && (c.next.blocked || tc.activeCongested.has(c.next.key))) {
        const detour = planLocalDetour(tc.detourGraph, r, tc.activeCongested, { kind: c.model.kind, cache: tc.detourCache, blockedSignature: tc.activeBlockedSig })
        if (detour) {
          const alt = roads.get(detour.nextKey)
          if (alt && alt !== c.next) {
            c.next = alt
            if (c.route) c.route = undefined
            if (c.macro && tc.streetMacro) tc.streetMacro.detoured(c.macro)
            tc.setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
            tc.aiStats.detours++
          }
        }
      }
      if (tc.civilHeld(c, c.next)) { c.route = undefined; c.next = tc.choose(r, c.model.kind) }
      if (!c.next && left < 220) {
        if (c.route && c.route.i + 1 >= c.route.piece.keys.length) c.route = undefined
        c.next = tc.nextOf(c, r)
        if (!c.next && !tc.isImmediateTunnelMouth(r) && left - 10 < gap) { gap = left - 10; lead = 0; why = 'end' }
      }

      let v0 = c.racer ?? tc.limit(r) * profile.speedBias * rf.topSpeedScale
      const nowDrive = simTime
      const isRT = c.model.kind === 'robotaxi'
      const nudged = !!c.honked && nowDrive - c.honked < 2.5
      if (nudged && c.shaken !== undefined) c.shaken = undefined
      if (c.shaken !== undefined && simTime - c.shaken < 5) { v0 = 0.01; gap = Math.min(gap, 1); why = why || 'blast' }
      const onLineFlag = !!c.racerLine && !!c.next && (along(c.next.p, c.next.cum, Math.min(c.next.len, 100), tc.Q), offLine(c.racerLine, tc.Q.x, tc.Q.z) < 60)
      if (c.next && left < 200 && !onLineFlag) {
        along(r.p, r.cum, r.len, tc.P); along(c.next.p, c.next.cum, 0, tc.Q)
        if (tc.P.tx * tc.Q.tx + tc.P.tz * tc.Q.tz < 0.8) {
          v0 = Math.min(v0, 45 * rf.cornerSpeedScale * Math.max(0.75, 1.12 - 0.14 * profile.caution))
        }
      }
      if (sy?.yielding) v0 = Math.min(v0, Math.max(6, tc.limit(r) * sy.speedCapScale))
      if (emergencyCaution) v0 = Math.min(v0, 46)
      if (c.overtake?.aroundBody) v0 = Math.min(v0, ROUND_BODY_V)

      let rtStuck = vehicleRtStuckOf(c.lifecycle)
      if (isRT) {
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (rtStuck ? Math.sin(nowDrive * 5.2 + c.seed) * 7.5 + 1.5 : 4.8)
        const dEye = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        const rtPos: [number, number, number] = [c.x, c.y + 11, c.z]
        if (rtStuck) {
          if (nowDrive >= rtStuck.until || tc.racing) {
            tc.vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
            rtStuck = undefined
            c.rtCool = nowDrive + 45
            if (dEye < 420) tc.o.onRobotaxiAudio?.({ kind: 'yield', at: rtPos })
          } else {
            if (dEye < 260) {
              const beat = Math.floor((nowDrive - rtStuck.at) * 2.2)
              if (beat >= 0 && beat % 2 === 0 && rtStuck.lastHazard !== beat) {
                rtStuck.lastHazard = beat
                tc.o.onRobotaxiAudio?.({ kind: 'hazard', at: rtPos })
              }
            }
            if (dEye < 420 && nowDrive >= (rtStuck.nextChime ?? rtStuck.at + 4.5)) {
              const step = rtStuck.chimeStep ?? 0
              rtStuck.chimeStep = step + 1
              rtStuck.nextChime = nowDrive + 6.5 + tc.random() * 3.5
              tc.o.onRobotaxiAudio?.({ kind: step % 2 === 0 ? 'support' : 'reverse', at: rtPos })
            }
            if (nowDrive >= rtStuck.stutter && gap > 14) {
              rtStuck.microEnd = nowDrive + 0.45
              rtStuck.stutter = nowDrive + 4.4 + tc.random() * 3.0
              if (dEye < 340) tc.o.onRobotaxiAudio?.({ kind: 'lidar', at: rtPos })
            }
            if (nowDrive < rtStuck.microEnd) {
              rtStuck.wasMicro = true
              v0 = 9
              gap = Math.min(gap, 14)
            } else {
              if (rtStuck.wasMicro) {
                rtStuck.wasMicro = false
                if (dEye < 340) tc.o.onRobotaxiAudio?.({ kind: 'brake', at: rtPos })
              }
              v0 = 0.01
              gap = 0
              why = 'robotaxi-stuck'
            }
          }
        } else if (!tc.racing && c.v > 2 && !c.overtake && !c.overtakeShift && dEye < 1300 && nowDrive > (c.rtCool ?? 0) && rtStuckCount < 2 && !tc.stuckRobotaxis.some((o2) => o2 !== c && Math.hypot(o2.x - c.x, o2.z - c.z) < 450)) {
          if (left > 14 && left < 78 && busyJunction(r.b) && c.rtNode !== r.b) {
            c.rtNode = r.b
            const nNear = tc.trafficGrid.queryRadius(c.x, c.z, 185, tc.trIdxScratch)
            let nearOtherRT = false
            for (let k = 0; k < nNear; k++) {
              const o2 = tc.vehicles.records[tc.trIdxScratch[k]]
              if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && o2.model.kind === 'robotaxi' && Math.hypot(o2.x - c.x, o2.z - c.z) < 180) { nearOtherRT = true; break }
            }
            if (tc.random() < (nearOtherRT ? 0.42 : 0.15)) {
              const st = { stuckKind: 'intersection' as const, at: nowDrive, until: nowDrive + 24 + tc.random() * 14, stutter: nowDrive + 3.2 + tc.random() * 2.4, microEnd: 0, nextChime: nowDrive + 5.2 }
              tc.vehicles.transition(c, { kind: 'robotaxi_stuck', stuck: st })
              rtStuck = st
              tc.stuckRobotaxis.push(c)
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) tc.o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
            }
          } else if ((r.lanes === 1 || (r.flags & 4) !== 0) && c.s! > 55 && left > 55 && c.rtRoadKey !== r.key) {
            c.rtRoadKey = r.key
            const nNear = tc.trafficGrid.queryRadius(c.x, c.z, 185, tc.trIdxScratch)
            let tight = false
            for (let k = 0; k < nNear; k++) {
              const o2 = tc.vehicles.records[tc.trIdxScratch[k]]
              if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && Math.hypot(o2.x - c.x, o2.z - c.z) < 180) { tight = true; break }
            }
            if (tc.random() < (tight ? 0.24 : 0.14)) {
              const st = { stuckKind: 'narrow' as const, at: nowDrive, until: nowDrive + 22 + tc.random() * 14, stutter: nowDrive + 3.6 + tc.random() * 2.6, microEnd: 0, nextChime: nowDrive + 5.2 }
              tc.vehicles.transition(c, { kind: 'robotaxi_stuck', stuck: st })
              rtStuck = st
              tc.stuckRobotaxis.push(c)
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) tc.o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
            }
          }
        }
      }

      if (nudged && !rtStuck && why !== 'lights' && gap > 6) v0 *= 1.18
      const effBrake = BRAKE / rf.brakeMult
      const effGather = (isRT ? GATHER * 0.86 : GATHER * (0.82 + 0.36 * profile.aggression)) * (c.racer !== undefined && c.emergency ? 2.5 : isEmergencyActive ? 1.25 : 1)
      const headway = (0.95 + 0.55 * profile.caution) * rf.gapMult
      const pullingOut = !rtStuck && !held && (why === 'car' || why === 'vehicle' || why === 'crater') && gap > 5 && (
        (c.overtake !== undefined && Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) > 3) ||
        Math.abs(c.laneShift ?? 0) > 3
      )
      const minGap = why === 'end' || why === 'stop sign'
        ? Math.min(profile.followGapCells, 16)
        // A stop is served from 15 cells off, and a bus keeps 30 from whatever it waits for: it would stand there for good.
        : why === 'bus stop' ? 8
        : pullingOut
          ? Math.min(profile.followGapCells * rf.gapMult, 5.0)
          : profile.followGapCells * rf.gapMult
      const effV0 = pullingOut ? Math.min(v0, 42) : v0
      const want = minGap + c.v * (pullingOut ? Math.min(headway, 0.35) : headway) + (c.v * (c.v - lead)) / (2 * Math.sqrt(effGather * effBrake))
      const acc = effGather * (1 - (c.v / Math.max(0.01, effV0)) ** 4 - (gap < Infinity ? (Math.max(0, want) / Math.max(1, gap)) ** 2 : 0))
      // A limit that falls takes the speed at once, but in a bend only as fast as the turn may slow with it: it would jerk round.
      const topV = c.bendRate ? Math.max(effV0 * 1.05, c.v - (YAW_SLOW * dt) / c.bendRate) : effV0 * 1.05
      c.v = Math.max(0, Math.min(topV, c.v + Math.max(-effBrake * 3, acc) * dt))
      if (pullingOut && gap > 6 && c.v < 16) {
        c.v = Math.min(16, effV0 * 1.05, c.v + effGather * 1.15 * dt)
      }
      if (nudged && !rtStuck && why !== 'lights' && gap > 8 && c.v < 18) c.v = Math.min(gap * 1.4, c.v + GATHER * 1.6 * dt)
      if (gap < 5) c.v = Math.min(c.v, Math.max(0, gap) * 2)
      if (why === 'oncoming' && left >= turnAt - 5 && left - c.v * dt < turnAt - 5) {
        c.v = Math.min(c.v, Math.max(0, (left - turnAt + 4.8) / Math.max(dt, 1e-3)))
      }
      // It takes a sharp bend slower: no faster than turns it at YAW_RATE_MAX, going by how much the bend turned it last frame.
      if (c.bendRate) {
        c.v = Math.min(c.v, Math.max(BEND_CREEP, YAW_RATE_MAX / c.bendRate))
      }
      const prevPose = tc.prevPoseScratch
      prevPose.x = c.x; prevPose.z = c.z; prevPose.y = c.y
      prevPose.heading = c.heading; prevPose.pitch = c.pitch; prevPose.roll = c.roll
      prevPose.s = c.s!; prevPose.road = c.road; prevPose.prev = c.prev; prevPose.next = c.next; prevPose.lane = c.lane; prevPose.fromLane = c.fromLane
      prevPose.passed = c.passed; prevPose.plan = c.plan
      prevPose.laneShift = c.laneShift ?? 0; prevPose.overtakeShift = c.overtakeShift ?? 0; prevPose.sirenYieldShift = c.sirenYieldShift ?? 0
      prevPose.laneShiftVel = c.laneShiftVel ?? 0; prevPose.overtakeShiftVel = c.overtakeShiftVel ?? 0; prevPose.sirenYieldVel = c.sirenYieldVel ?? 0; prevPose.steerYaw = c.steerYaw ?? 0
      if (c.route) {
        tc.prevRouteScratch.piece = c.route.piece; tc.prevRouteScratch.i = c.route.i
        tc.prevRouteScratch.served = c.route.served; tc.prevRouteScratch.dwell = c.route.dwell; tc.prevRouteScratch.past = c.route.past
        prevPose.route = tc.prevRouteScratch
      } else {
        prevPose.route = undefined
      }
      prevPose.overtake = c.overtake
      let planned = false
      const backs = (c.backing ?? 0) > 0, givesWay = !backs && (c.givesWay ?? 0) > simTime
      if (backs) {
        // Whoever steps behind it ends it there, and so does anything that stands there. Those of its own file back up with it.
        const ds = Math.min(c.backing!, BACK_SPEED * dt), near = nearTo(c, 24).filter((e) => !e.by?.backing)
        const pullBack = !c.overtake && !(c.road!.flags & 1) && (c.overtakeShift ?? 0) * tc.sideSign < -0.01
        const recenter = pullBack && imagine(c, () => { if (!stepBack(c, ds, true)) return false; tc.place(c); return !runsInto(c, near) })
        const clear = recenter || imagine(c, () => { if (!stepBack(c, ds)) return false; tc.place(c); return !runsInto(c, near) })
        c.v = 0; c.backing = clear && stepBack(c, ds, recenter) ? c.backing! - ds : 0
        if (c.backing! < 0.01) { c.backing = 0; c.givesWay = c.overtake || Math.abs(c.laneShift ?? 0) > 3 ? 0 : simTime + GIVES_WAY_S }
      } else if (givesWay) c.v = 0
      c.s! += c.v * dt
      if (leftTurnCheck && r.len - c.s! < turnAt - 5) {
        tc.leftTurns++
        if (tc.oncoming(c, r, leftTurnCheck.ax, leftTurnCheck.az, leftTurnCheck.jx, leftTurnCheck.jz)) tc.leftConflicts++
      }

      // Pedestrian near-miss emission (spatially queried via pedNearMissGrid)
      if (c.v >= 28 && nearMissPeds.length) {
        const nPed = tc.pedNearMissGrid.queryRadius(c.x, c.z, c.model.long * 0.5 + 65, tc.pedIdxScratch)
        if (nPed > 0) {
          tc.pedNearMissScratch.length = 0
          for (let k = 0; k < nPed; k++) tc.pedNearMissScratch.push(nearMissPeds[tc.pedIdxScratch[k]])
          const cues = detectPedestrianNearMiss(
            { id: c.id, x: c.x, z: c.z, hx, hz, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v },
            tc.pedNearMissScratch, simTime, tc.pedNearMissCool, () => tc.nextNearMissCueId++,
          )
          for (const cue of cues) {
            tc.nearMissCues.push(cue)
            if (tc.nearMissCues.length > 32) tc.nearMissCues.shift()
          }
        }
      }

      const prevStuck = c.stuck ?? 0
      const leadYielding = !!(leadCar && (isQueued(leadCar.lifecycle) || vehicleRtStuckOf(leadCar.lifecycle) || leadCar.wait === 'person' || leadCar.wait === 'blast'))
      // (Who drives by in front of two that stand in each other's way does not part them: they wait for each other all the same.)
      const still = why === 'car' && leadCar!.v >= 2 && c.v < 2 && c.waitsOn && c.waitsOn.v < 2 && c.waitsOn.road && !tc.standsAside(c.waitsOn)
      if (!still) c.waitsOn = why === 'car' ? leadCar : why === 'its turn' || why === 'oncoming' ? holder : why ? undefined : c.sweptCar
      const queued = held || backs || givesWay || why === 'bus stop' || why === 'lights' || why === 'stop sign' || why === 'oncoming' || why === 'its turn' || why === 'fast car' || (why === 'car' && leadYielding)
      tc.setDrivingFlags(c, c.v < 2 && queued)
      c.held = held && c.v < 2 ? (c.held ?? 0) + dt : 0
      const movingLat = Math.abs(c.laneShiftVel ?? 0) > 1.0 || Math.abs(c.overtakeShiftVel ?? 0) > 1.0
      c.stuck = c.v < 2 && !movingLat && !queued && !rtStuck ? prevStuck + dt : 0
      c.wait = c.v < 2 ? (why === 'car' && leadYielding ? 'queue' : why) : ''
      c.gridS = c.wait === 'queue' ? (c.gridS ?? 0) + dt : 0

      if (!rtStuck && why === 'person' && c.v < 8) {
        c.pedBlockedTime = (c.pedBlockedTime ?? 0) + dt
        if (c.pedBlockedTime > profile.hornImpatience && nowDrive - (c.honkedBack ?? -99) > 12.0 && nowDrive - tc.lastPedHorn > 4.5 && Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < 560) {
          c.honkedBack = nowDrive
          tc.lastPedHorn = nowDrive
          const heavy = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
          const pitch = heavy ? 235 + chance(c.seed, 47) * 65 : 350 + chance(c.seed, 47) * 140
          tc.hornQueue.push({ at: [c.x, c.y + 8, c.z], pitch, annoyed: profile.aggression > 0.55, when: nowDrive + 0.04 })
        }
      } else {
        c.pedBlockedTime = Math.max(0, (c.pedBlockedTime ?? 0) - dt * 1.5)
      }

      if (!rtStuck && c.v < 10 && tc.stuckRobotaxis.length > 0) {
        const blockedByRT = tc.stuckRobotaxis.some((sc) => {
          const st = vehicleRtStuckOf(sc.lifecycle)
          if (sc === c || !st || nowDrive - st.at < 0.9) return false
          const dx = sc.x - c.x, dz = sc.z - c.z, dd = Math.hypot(dx, dz)
          if (dd > 340) return false
          const ahead = (dx * hx + dz * hz) / Math.max(1, dd)
          return ahead > 0.15 || dd < 140
        })
        if (blockedByRT) {
          c.annoyedAt = (c.annoyedAt ?? 0) + dt
          if (c.annoyedAt > profile.hornImpatience && nowDrive - (c.honkedBack ?? -99) > 12.0 && nowDrive - tc.lastStuckHorn > 5.5 && Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < 560) {
            c.honkedBack = nowDrive
            tc.lastStuckHorn = nowDrive
            c.beamFlash = nowDrive + 0.65
            tc.stuckHonksStat++
            const heavy = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
            const pitch = heavy ? 235 + chance(c.seed, 47) * 65 : 350 + chance(c.seed, 47) * 140
            tc.hornQueue.push({ at: [c.x, c.y + 8, c.z], pitch, annoyed: true, when: nowDrive + 0.04 })
          }
        } else {
          c.annoyedAt = Math.max(0, (c.annoyedAt ?? 0) - dt * 0.5)
        }
      } else if (c.annoyedAt) {
        c.annoyedAt = Math.max(0, c.annoyedAt - dt)
      }

      // Returning city robotaxi turns into its charging station
      const homeDepot = isRT && !rtStuck && !backs && c.model.serviceId ? tc.depotByService.get(c.model.serviceId) : undefined
      if (homeDepot?.shown && Math.hypot(c.x - homeDepot.service.station.inRoad[0], c.z - homeDepot.service.station.inRoad[1]) < 95 && !tc.depotCars.some((dc) => { const d = vehicleDepotOf(dc.lifecycle); return d?.serviceId === homeDepot.service.id && d.phase === 'entering' })) {
        const sid = homeDepot.service.id, st = homeDepot.service.station
        const usedBays = new Set(tc.depotCars.filter((dc) => vehicleDepotOf(dc.lifecycle)?.serviceId === sid).map((dc) => vehicleDepotOf(dc.lifecycle)!.bay))
        const freeBay = st.bays.find((b) => !usedBays.has(b.id))
        if (freeBay) {
          const p = tc.enterPathFor(st, freeBay.id, c.x, c.z)
          tc.vehicles.transition(c, { kind: 'depot', depot: { serviceId: sid, phase: 'entering', bay: freeBay.id, until: nowDrive + 20, pts: p.pts, cum: p.cum, s: 0 } })
          c.road = undefined; c.prev = null; c.next = null; c.v = Math.min(c.v, 28)
          c.waitsOn = undefined; c.parting = undefined; c.givesWay = 0
          tc.letGo(c)
          tc.traffic.splice(i, 1)
          tc.depotCars.push(c)
          tc.syncVehicle(c)
          continue
        }
      }

      // ── Dynamic obstruction detection, lane-changing & single-lane overtaking ──
      const leadIsObstruction = !!(leadCar && (isRetiring(leadCar.lifecycle) || (leadCar.wait !== 'end' && leadCar.wait !== 'person' && leadCar.wait !== 'blast' && (vehicleRtStuckOf(leadCar.lifecycle) || isBlockedByObstruction(leadCar.lifecycle) || (leadCar.v < 2.5 && !isQueued(leadCar.lifecycle) && (leadCar.stuck ?? 0) > 1.8)))))
      const craterObstruction = (r.blocked && (hitCrater || c.v < 12 || gap < 150)) || (hitCrater && gap < 160)
      const livingObstruction = why === 'vehicle' && leadAlive && lead < 2.5 && c.v < 6 && gap < 85
      const laneObstructed = !rtStuck && !held && !syYielding && why !== 'lights' && why !== 'stop sign' && why !== 'bus stop' && why !== 'oncoming' && why !== 'its turn' && (
        craterObstruction ||
        (why === 'car' && leadIsObstruction && gap < 185) ||
        (why === 'vehicle' && lead < 2.5 && c.v < 6 && gap < 85)
      )
      tc.setDrivingFlags(c, isQueued(c.lifecycle), laneObstructed && (c.v < 16 || gap < 130))
      if (laneObstructed) c.blockedAheadTime = (c.blockedAheadTime ?? 0) + dt
      else c.blockedAheadTime = Math.max(0, (c.blockedAheadTime ?? 0) - dt * 1.5)
      if (c.v >= 2 || (!livingObstruction && !(why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass'))) {
        c.waitReason = undefined
      }

      const reactDelay = isEmergencyActive ? 0.2 : 0.25 + (1 - profile.laneChangeWillingness) * 0.95
      const inStartTurn = !!(c.prev && c.s! < LANE_SMOOTH && tc.turning(c.prev, r) !== 0)
      const inEndTurn = !!(c.next && left < LANE_SMOOTH && tc.turning(r, c.next) !== 0)
      const nearControlledStop = (busyJunction(r.b) && left < 40) || (last.ctl >= 2 && busyJunction(last.b) && toNode < stopAt + 35)
      const onStraightSegment = !inStartTurn && !inEndTurn && !nearControlledStop
      // In the bend between two roads a car is drawn between its lane on each, so it can change lanes there only where both have one.
      const bendFrom = c.prev && c.s! < LANE_SMOOTH ? c.prev : undefined
      const bendTo = c.next && left < LANE_SMOOTH ? c.next : undefined
      const fromLane = c.fromLane ?? c.lane!
      let triedBypass = false
      let shifted = false
      if (!rtStuck && !syYielding && onStraightSegment && Math.abs(c.laneShift ?? 0) < 2 && !c.overtake && (c.blockedAheadTime ?? 0) >= reactDelay && simTime >= (c.laneChangeCoolAt ?? 0)) {
        triedBypass = true
        if (r.lanes > 1) {
          const localObs = tc.queryLocalAiObstacles(c.x, c.z, 220)
          for (const delta of [-1, 1]) {
            const alt = c.lane! + delta
            if (alt < 0 || alt >= r.lanes) continue
            if ((bendFrom && (fromLane + delta < 0 || Math.max(fromLane, fromLane + delta) >= bendFrom.lanes)) || (bendTo && Math.max(c.lane!, alt) >= bendTo.lanes)) continue
            const deltaOff = laneOff(r, alt) - laneOff(r, c.lane!)
            if (isLaneClear({
              id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: deltaOff, margin: 4.5,
            }, localObs) && tc.isLateralPathClearOfWalls(r, c.lane!, c.s!, Math.max(55, c.model.long + 24), deltaOff, Math.max(9, c.model.wide * 0.45))) {
              c.lane = alt; c.fromLane = fromLane + delta; c.laneShift = (c.laneShift ?? 0) - deltaOff
              startFromDrawn(c, r, hx, hz, c.v * dt)
              c.blockedAheadTime = 0
              c.stuck = 0
              c.waitReason = undefined
              tc.setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
              c.laneChangeCoolAt = simTime + 1.3
              tc.aiStats.laneChanges++
              tc.letGo(c)
              lanePoint(r, alt, c.s!, tc.Q)
              tc.pushAiObstacle({ x: tc.Q.x, y: c.y, z: tc.Q.z, halfL: c.model.long / 2 + 4, halfW: c.model.wide / 2 + 1, v: c.v, hx: tc.Q.tx, hz: tc.Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
        if (!shifted && (r.lanes === 1 || (leadCar && vehicleRtStuckOf(leadCar.lifecycle)) || craterObstruction || why === 'vehicle')) {
          const obS = leadCar && leadCar.road === r ? (leadCar.s! + leadCar.model.long * 0.5) : (c.s! + Math.min(Math.max(gap, 25), 95) + 25)
          const passDist = Math.max(68, (obS - c.s!) + c.model.long + 26)
          // drivingSide-aware overtaking: pass into oncoming side first, then shoulder/kerb side
          const candShifts = !(r.flags & 1) ? [-33 * tc.sideSign, 26 * tc.sideSign] : [-28 * tc.sideSign, 28 * tc.sideSign]
          const localObs = tc.queryLocalAiObstacles(c.x, c.z, passDist + 140), from = alongLane(c, r, obS - c.s!)
          const hardBlocker = craterObstruction || why === 'vehicle' || Boolean(leadCar && (vehicleRtStuckOf(leadCar.lifecycle) || isRetiring(leadCar.lifecycle)))
          for (const shiftCand of candShifts) {
            const opposing = !(r.flags & 1) && (shiftCand * tc.sideSign < 0)
            // Do not pull into the oncoming exit lane of a busy junction to pass another traffic car waiting in the queue.
            if (opposing && !hardBlocker && (busyJunction(last.b) && toNode < stopAt + 180 || toNode < passDist + 30)) continue
            if (isLaneClear({
              id: c.id, x: from.x, y: c.y, z: from.z, hx: from.tx, hz: from.tz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: shiftCand - from.was, forwardClear: passDist, opposingLane: opposing, margin: 4,
            }, localObs) && tc.isLateralPathClearOfWalls(r, c.lane!, c.s!, passDist, shiftCand, Math.max(9, c.model.wide * 0.45))) {
              c.overtake = { shiftTarget: shiftCand, clearS: obS + c.model.long * 0.5 + 24, roadKey: r.key, aroundId: leadCar?.id, startedAt: simTime }
              c.blockedAheadTime = 0
              if (c.overtakeFailedAt === undefined || simTime - c.overtakeFailedAt > 5) c.stuck = 0
              c.waitReason = undefined
              tc.setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
              c.laneChangeCoolAt = simTime + 1.4
              tc.aiStats.laneChanges++
              lanePoint(r, c.lane!, c.s!, tc.Q)
              tc.pushAiObstacle({ x: tc.Q.x - tc.Q.tz * shiftCand, y: c.y, z: tc.Q.z + tc.Q.tx * shiftCand, halfL: c.model.long / 2 + 6, halfW: c.model.wide / 2 + 1, v: c.v, hx: tc.Q.tx, hz: tc.Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
      }
      if (why === 'person' && body && !shifted && !rtStuck && !held && !inEndTurn && !c.overtake && c.v < 2
        && body.stood! > ROUND_BODY_S && (c.pedBlockedTime ?? 0) > (body.stood! > ROUND_BODY_LONG ? 0.4 : profile.hornImpatience + ROUND_BODY_S) && simTime >= (c.laneChangeCoolAt ?? 0)) {
        c.laneChangeCoolAt = simTime + 1.4
        goRound(c, r, hx, hz, body)
      }
      if (!shifted && !c.overtake && c.v < 2) {
        if (livingObstruction && (c.blockedAheadTime ?? 0) >= reactDelay && (triedBypass || !onStraightSegment)) {
          c.waitReason = 'obstruction-no-bypass'
        } else if (why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass') {
          c.waitReason = 'obstruction-no-bypass'
        }
      }

      const ackermannRate = Math.min(18, Math.max(0, c.v) * 0.40)
      // Close behind who it goes round, it steers as hard as it can. From too near it backs up for that first.
      const swings = c.overtake ? Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) : Math.abs(c.laneShift ?? 0)
      const swingsOut = !rtStuck && !held && !backs && swings > 1 && (why === 'car' || why === 'vehicle' || why === 'crater')
      if (swingsOut && c.v < 2 && lead < 2 && ahead && !c.overtake?.aroundBody && simTime >= (c.swingAt ?? 0)) {
        c.swingAt = simTime + SWING_AGAIN_S
        makeRoomToSwing(c, hx, hz, ahead, gap, swings)
      }
      const bypassRate = c.overtake?.aroundBody || (swingsOut && c.v < SWING_V) ? Math.min(18, c.v * STEER_MOST) : ackermannRate
      let latVel = 0
      if (c.laneShift) {
        const laneRate = Math.abs(c.laneShift) > 1 ? bypassRate : ackermannRate
        const lsStep = steerAside(c.laneShift, 0, dt, laneRate, c.laneShiftVel ?? 0, 26, c.v, latVel)
        c.laneShift = lsStep.value
        c.laneShiftVel = lsStep.vel
        latVel += lsStep.vel
      } else {
        c.laneShiftVel = 0
      }
      if (c.overtake) {
        const overtakeAge = simTime - (c.overtake.startedAt ?? 0)
        const shiftingOut = Math.abs(c.overtakeShiftVel ?? 0) > 0.8 && Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) > 1
        const blockedOvertake = overtakeAge > 0.8 && !shiftingOut && c.v < 6 && (why === 'car' || why === 'vehicle' || (why === 'person' && c.overtake.aroundBody)) && (c.stuck ?? 0) > 0.6
        const aroundCar = c.overtake.aroundId !== undefined ? tc.vehicles.getById(c.overtake.aroundId) : null
        const aroundGone = c.overtake.aroundId !== undefined && (
          !aroundCar ||
          Math.hypot(aroundCar.x - c.x, aroundCar.z - c.z) > 190 ||
          ((aroundCar.x - c.x) * hx + (aroundCar.z - c.z) * hz) < -(c.model.long * 0.5 + aroundCar.model.long * 0.5 + 18)
        )
        const pastOb = c.overtake.roadKey !== r.key || c.s! >= c.overtake.clearS || blockedOvertake || aroundGone
        // Held up on its way round by the one it goes round: it stands, and looks for a way again from there.
        if (blockedOvertake && c.overtake.aroundBody && body && c.v < 2) c.overtake = undefined
        else if (pastOb) {
          const retShift = -(c.overtakeShift ?? 0)
          if (Math.abs(retShift) < 1 || !bodyBeside(c, hx, hz, retShift) && isLaneClear({
            id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
            halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
            lateralShift: retShift, forwardClear: 28, rearClear: 18, margin: 3.5,
          }, tc.queryLocalAiObstacles(c.x, c.z, 120))) {
            if (blockedOvertake) c.overtakeFailedAt = simTime
            c.overtake = undefined
          }
        }
      }
      if (c.overtakeShift || c.overtake) {
        const otOut = c.overtake !== undefined && Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) > 1
        // (It backs up straight, and swings out once it drives on.)
        const otRate = backs ? 0 : otOut ? bypassRate : ackermannRate
        const otStep = steerAside(c.overtakeShift ?? 0, c.overtake ? c.overtake.shiftTarget : 0, dt, otRate, c.overtakeShiftVel ?? 0, 26, c.v, latVel)
        c.overtakeShift = otStep.value
        c.overtakeShiftVel = otStep.vel
        latVel += otStep.vel
      } else {
        c.overtakeShiftVel = 0
      }
      if (c.sirenYieldShift || safeSirenTarget) {
        const syRate = Math.min(syYielding ? 18 : 12, Math.max(0, c.v) * 0.45)
        const syStep = steerAside(c.sirenYieldShift ?? 0, safeSirenTarget, dt, syRate, c.sirenYieldVel ?? 0, 24, c.v, latVel)
        c.sirenYieldShift = syStep.value
        c.sirenYieldVel = syStep.vel
        latVel += syStep.vel
      } else {
        c.sirenYieldVel = 0
      }
      c.latVel = latVel
      const closeSteerScale = gap < 7 ? Math.min(1, Math.max(0, gap - 1.5) / 5.5) : 1
      const targetSteerYaw = c.v > 1.5 && Math.abs(latVel) > 0.05
        ? Math.max(-0.28, Math.min(0.28, Math.atan2(latVel, Math.max(c.v, 18)) * closeSteerScale))
        : 0
      const curSteerYaw = c.steerYaw ?? 0
      // The wheel is turned, not set: the lean's own rate changes at STEER_ACC at most.
      // It leans only as it rolls: a car that stands does not turn on its spot, but keeps its lean until it drives on.
      const mostYawVel = Math.min(1, Math.max(0, c.v) / LEAN_ROLL)
      const wantYawVel = Math.max(-1, Math.min(1, (targetSteerYaw - curSteerYaw) * 5)), yawVel = c.steerYawVel ?? 0
      c.steerYawVel = Math.max(-mostYawVel, Math.min(mostYawVel, yawVel + Math.max(-STEER_ACC * dt, Math.min(STEER_ACC * dt, wantYawVel - yawVel))))
      const yawStep = c.steerYawVel * dt
      c.steerYaw = Math.abs(curSteerYaw + yawStep) < 1e-4 && targetSteerYaw === 0 && Math.abs(c.steerYawVel) < 1e-3 ? 0 : curSteerYaw + yawStep

      if (isResolvingBlock(c.lifecycle) && !isBlockedByObstruction(c.lifecycle) && c.v > 16 && Math.abs(c.laneShift ?? 0) < 4 && !c.overtake) {
        tc.setDrivingFlags(c, isQueued(c.lifecycle), undefined, false)
        tc.aiStats.deadlocksResolved++
      }

      if (r.blocked && ((c.stuck ?? 0) > 2.0 || (c.blockedAheadTime ?? 0) > 2.0) && leaveBlocked(c, i, r, view)) continue

      const endLeft = c.road!.len - c.s!
      const dNow = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      if (!c.next && (endLeft < 40 || (why === 'end' && c.v < 2))) {
        if (tc.isImmediateTunnelMouth(c.road!) && (endLeft < 14 || c.stuck! > 0.5)) {
          tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue
        }
        if ((c.road!.flags & 1) !== 0 && c.road!.next.length > 0 && c.stuck! > 1.8) {
          tc.retireOrRemove(c, i, view, dNow); continue
        }
        if (c.stuck! > 4) {
          const back = roads.get(`${c.road!.way}/${c.road!.b}/${c.road!.a}`)
          if (back && tc.open(back)) {
            const backLane = Math.min(c.lane!, back.lanes - 1)
            const ns = Math.max(0, Math.min(Math.max(0, back.len - 1), back.len - c.s!))
            lanePoint(back, backLane, ns, tc.Q)
            const bsg = tc.o.land.ground_at(Math.round(tc.Q.x), Math.round(tc.Q.z))
            const bby = bridgeSurfaceAt(back, tc.Q.x, tc.Q.z)
            const backY = bby > -1_000_000 ? bby : bsg + 1
            if (!tc.taken(tc.Q.x, tc.Q.z, tc.Q.tx, tc.Q.tz, c.model.long / 2 + 8, c.model.wide / 2 + 2, 2, true, backY, c)) {
              tc.startUTurn(c, back, backLane, ns, view)
              continue
            } else if (c.stuck! > 7) {
              tc.retireOrRemove(c, i, view, dNow); continue
            }
          } else if (c.stuck! > 6) {
            tc.retireOrRemove(c, i, view, dNow); continue
          }
        }
      }
      while (c.s! >= c.road!.len) {
        if (!c.next) break
        const prevLen = c.road!.len
        c.s! -= prevLen
        rememberPassed(c)
        c.fromLane = c.lane
        c.prev = c.road!; c.road = c.next; c.lane = tc.laneInto(c, c.road, c.lane!)
        if (c.overtake && c.overtake.roadKey !== c.road.key) {
          along(c.prev.p, c.prev.cum, c.prev.len, tc.P)
          along(c.road.p, c.road.cum, 0, tc.Q)
          if (tc.P.tx * tc.Q.tx + tc.P.tz * tc.Q.tz > 0.85) {
            c.overtake = { ...c.overtake, clearS: c.overtake.clearS - prevLen, roadKey: c.road.key }
          } else {
            c.overtake = undefined
          }
        }
        if (c.route) {
          const R = c.route, i = ++R.i, past = R.past
          R.served = !past || i > past.i ? -Infinity : i < past.i ? c.road.len : past.served
          R.dwell = undefined
          if (past && i >= past.i) R.past = undefined
        }
        if (c.macro && !planned) { planned = true; tc.streetMacro?.keep(c.macro) }
        c.next = tc.nextOf(c, c.road)
      }
      tc.settleAhead(c)
      letGoBehind(c)
      const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      const vehicleStall = !rtStuck && why === 'vehicle' && c.stuck! > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
      if (d > TRAFFIC_RETIRE || (!c.next && c.s! >= c.road!.len - 12 && tc.unseen(c.x, c.z, view)) || (c.stuck! > 10 && tc.unseen(c.x, c.z, view))) {
        tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue
      }
      if (tc.racing?.line && c.racer === undefined && !c.macro && (c.gridS ?? 0) > RACE_GRIDLOCK_S && tc.marshalled(c.x, c.z)) {
        tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue
      }
      if (vehicleStall) { tc.retireOrRemove(c, i, view, d); continue }
      if (c.stuck! > 6) tc.letGo(c)

      const movedPose = c.s !== prevPose.s || c.road !== prevPose.road || c.lane !== prevPose.lane
        || (c.laneShift ?? 0) !== prevPose.laneShift || (c.overtakeShift ?? 0) !== prevPose.overtakeShift
        || (c.sirenYieldShift ?? 0) !== prevPose.sirenYieldShift || (c.steerYaw ?? 0) !== prevPose.steerYaw
        || Math.abs(c.latVel ?? 0) >= 1e-4
        || c.y === 0 || c.y <= -25 || !tc.vehicles.hasFlag(c, VF_HAS_GROUND) || changedNear(c.x, c.z)
      if (movedPose) {
        const ds = c.v * dt, was = prevPose.heading - prevPose.steerYaw
        tc.pose(c)
        const turned = c.heading - (c.steerYaw ?? 0) - was
        if (ds > 0.05) c.bendRate = Math.abs(Math.atan2(Math.sin(turned), Math.cos(turned))) / ds
      }

      // Corner-sweep & lateral-shift OBB guard (spatially queried via liveVehicleGrid + solid world barriers)
      if (movedPose) {
        const latChanged = (c.laneShift ?? 0) !== prevPose.laneShift
          || (c.overtakeShift ?? 0) !== prevPose.overtakeShift
          || (c.sirenYieldShift ?? 0) !== prevPose.sirenYieldShift
        const checkBuildings = latChanged || Math.abs(c.laneShift ?? 0) > 1 || Math.abs(c.overtakeShift ?? 0) > 1 || Math.abs(c.sirenYieldShift ?? 0) > 1
        BOX_WAS.x = prevPose.x; BOX_WAS.z = prevPose.z; BOX_WAS.heading = prevPose.heading
        let swept = sweptInto(c, prevPose.y, checkBuildings)
        if (swept && latChanged) {
          const hitBarrier = swept.wait === 'blast'
          c.laneShift = prevPose.laneShift
          c.overtakeShift = prevPose.overtakeShift
          c.sirenYieldShift = prevPose.sirenYieldShift
          c.laneShiftVel = prevPose.laneShiftVel
          c.overtakeShiftVel = prevPose.overtakeShiftVel
          c.sirenYieldVel = prevPose.sirenYieldVel
          c.steerYaw = prevPose.steerYaw
          c.latVel = 0
          if (hitBarrier && c.overtake) c.overtake = undefined
          tc.pose(c)
          swept = sweptInto(c, prevPose.y, checkBuildings)
        }
        if (swept) {
          c.x = prevPose.x; c.z = prevPose.z; c.y = prevPose.y
          c.heading = prevPose.heading; c.pitch = prevPose.pitch; c.roll = prevPose.roll
          c.s = prevPose.s; c.road = prevPose.road; c.prev = prevPose.prev; c.next = prevPose.next; c.lane = prevPose.lane; c.fromLane = prevPose.fromLane
          c.passed = prevPose.passed; c.plan = prevPose.plan; c.steerYawVel = 0
          c.laneShift = prevPose.laneShift; c.overtakeShift = prevPose.overtakeShift; c.sirenYieldShift = prevPose.sirenYieldShift
          c.laneShiftVel = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = prevPose.steerYaw; c.latVel = 0
          if (prevPose.route) {
            if (!c.route) c.route = { ...prevPose.route }
            else Object.assign(c.route, prevPose.route)
          }
          c.overtake = prevPose.overtake
          if (planned && c.macro) tc.streetMacro?.undo(c.macro)
          const sweptQueued = !!(swept.car && (isQueued(swept.car.lifecycle) || vehicleRtStuckOf(swept.car.lifecycle) || swept.car.wait === 'person' || swept.car.wait === 'blast'))
          c.v = 0
          tc.setDrivingFlags(c, sweptQueued)
          c.wait = sweptQueued ? 'queue' : swept.wait
          c.sweptCar = swept.car
          c.waitsOn = swept.car
          if (swept.car?.waitReason === 'obstruction-no-bypass') c.waitReason = 'obstruction-no-bypass'
          c.stuck = sweptQueued || rtStuck ? 0 : prevStuck + dt
          tc.syncVehicle(c)
          const sweptVehicleStall = !rtStuck && c.wait === 'vehicle' && c.stuck > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
          if (c.stuck > 10 && tc.unseen(c.x, c.z, view)) { tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue }
          if (sweptVehicleStall) { tc.retireOrRemove(c, i, view, d); continue }
        } else if (c.v >= 2) {
          // (Two that scrape along each other are stopped at every other step: until one drives off, they wait for each other.)
          c.sweptCar = undefined
        }
      } else if (c.v >= 2) {
        c.sweptCar = undefined
      }

      // Persistent overlap recovery (spatially queried via liveVehicleGrid)
      if (c.v < 6) {
        const lies = overlapped(c), over = lies?.car
        if (lies) {
          c.overlapTime = (c.overlapTime ?? 0) + dt
          if (c.overlapTime >= 0.28) {
            if (d > TRAFFIC_RETIRE || tc.unseen(c.x, c.z, view)) { tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue }
            // Two of the street's own cars may come apart, and the guard above lets neither go deeper.
            if (over) { c.parting = { car: over, until: simTime + 12 }; c.overlapTime = 0; continue }
            if (c.s! > 2) { c.s = Math.max(0, c.s! - Math.min(18 * dt, 3)); tc.pose(c) }
            tc.retireOrRemove(c, i, view, d)
            continue
          }
        } else {
          c.overlapTime = 0
        }
      } else {
        c.overlapTime = 0
      }
    }

    // Judge standoffs once every car's final `waitsOn` and post-guard speed `v` are settled for this step:
    // checking mid-loop missed cycles whose `waitsOn` edge changed after `sweptInto`.
    for (let i = tc.traffic.length - 1; i >= 0; i--) {
      const c = tc.traffic[i]
      if (!c.road || isRetiring(c.lifecycle) || isEntryHeld(c.lifecycle) || vehicleDepotOf(c.lifecycle) || vehicleUTurnOf(c.lifecycle) || c.racer === 0) continue
      c.stood = c.v < 2 ? (c.stood ?? 0) + dt : 0
      // (Which of two that stand it is nearer to may change from step to step: the clock runs back then, it does not start anew.)
      c.standoff = c.v >= WAIT_OVER_V ? 0 : actsFor(c) === c ? (c.standoff ?? 0) + dt : Math.max(0, (c.standoff ?? 0) - dt / 2)
      const standoff = c.standoff > STANDOFF_S
      if ((c.stood > STOOD_S && c.racer === undefined && !c.macro && tc.unseen(c.x, c.z, view)) || (standoff && (tc.unseen(c.x, c.z, view) || racerWaits(c)))) {
        tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); continue
      }
      if (standoff) { c.standoff = 0; endStandoff(c, simTime) }
    }

    if (tc.o.onWaymoNear) {
      let best: { at: [number, number, number]; speed: number; stuck: boolean } | null = null
      let bestD = 420
      for (const c of tc.traffic) {
        if (c.model.kind !== 'robotaxi' || vehicleThingOf(c.lifecycle)) continue
        const isStuck = Boolean(vehicleRtStuckOf(c.lifecycle))
        if (c.v < 1 && !isStuck) continue
        const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [c.x, c.y + 8, c.z], speed: c.v, stuck: isStuck } }
      }
      for (const dc of tc.depotCars) {
        if (dc.model.kind !== 'robotaxi' || vehicleThingOf(dc.lifecycle) || vehicleDepotOf(dc.lifecycle)?.phase === 'charging') continue
        const d = Math.hypot(dc.x - view.eye[0], dc.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [dc.x, dc.y + 8, dc.z], speed: Math.max(12, dc.v), stuck: false } }
      }
      tc.o.onWaymoNear(best)
    }

    if (tc.o.onEmergencySiren) {
      let bestD = 2200
      let bx = 0, by = 0, bz = 0, byelp = false
      for (let i = 0; i < tc.traffic.length; i++) {
        const c = tc.traffic[i]
        if (!tc.hasSirenActive(c) || vehicleThingOf(c.lifecycle)) continue
        const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = c.x; by = c.y + 10; bz = c.z
          byelp = d < 450 || Math.abs(c.v) > 140
        }
      }
      for (const c of tc.living) {
        const thing = vehicleThingOf(c.lifecycle)
        if (!tc.hasSirenActive(c) || !thing?.alive || !thing.strobes || isLanding(c.lifecycle) || thing === tc.o.alive.riding) continue
        const w = tc.o.alive.where(thing)
        if (!w) continue
        const d = Math.hypot(w.at[0] - view.eye[0], w.at[1] - view.eye[1], w.at[2] - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = w.at[0]; by = w.at[1] + 10; bz = w.at[2]
          byelp = isDriven(c.lifecycle) || d < 450 || Math.abs(c.v) > 140
        }
      }
      if (bestD < 2200) {
        tc.o.onEmergencySiren({ at: [bx, by, bz], intensity: Math.max(0.18, Math.min(1, 1 - bestD / 2200)), yelp: byelp })
      } else {
        tc.o.onEmergencySiren(null)
      }
    }
  }
  return { drive }
}

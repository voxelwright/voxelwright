// Traffic routing, parking, waking/sleeping, spawning, oncoming, and bus spawning.
import type { View } from '../../../engine/page/march.ts'
import { chance } from '../../../engine/page/residents.ts'
import { hourly, lightFor } from '../../../engine/sf-walks.mjs'
import { ROBOTAXI_SERVICES, type RobotaxiService } from '../../../engine/page/robotaxi.ts'
import {
  driverProfile,
  EMERGENCY_SPAWN_SHARE,
  isClosedTunnelApproach,
  isDeadEndApproach,
  planLocalDetour,
  type DriverProfile,
  type EmergencyKind,
} from '../../../engine/page/traffic-ai.ts'
import type { RouterOptions } from '../../../engine/page/junction-graph.ts'
import {
  ASPHALT_TOP,
  PAVEMENT_TOP,
  AHEAD_APART,
  AHEAD_CLEAR,
  AHEAD_FAST,
  AHEAD_FROM,
  AHEAD_LANE_GAP,
  AHEAD_MOST,
  AHEAD_QUEUE,
  AHEAD_QUEUE_S,
  AHEAD_SHARE,
  AHEAD_SIDE_GAP,
  AHEAD_TO,
  BEHIND_FROM,
  BEHIND_TO,
  BROADWAY_BORE_WAY,
  CAR_DRAWN,
  FAST,
  FILL_CARS,
  FILL_TRIES,
  GRID,
  LANDING_OVER,
  LINE_LAYER,
  ORDINARY,
  PARKED,
  RACE_MARSHAL_REACH,
  RACE_ROAD_REACH,
  SLOW,
  TRAFFIC,
  TRAFFIC_DRIVEN,
  TRANSIT_DRAWN,
  TURN_IN,
  TURN_IN_FROM,
  TURN_IN_REACH,
  TURN_IN_TO,
  cellKeyOf,
  ease,
  type Car,
  type Model,
  type Road,
  type Slot,
} from './types.ts'
import {
  isEvicted,
  isFineGround,
  isWaking,
  unwrapLifecycle,
  vehicleThingOf,
} from './vehicles.ts'
import {
  StreetMacro,
  alignParkedSlot,
  along,
  isPlatformCell,
  offLine,
  onLine,
  onlyPolice,
  overlapsLiveVehicle,
  overlapsPlatformFootprint,
  pickCivilianPaint,
  raceLineNear,
  standsOverKerb,
} from './geometry.ts'
import { type TrafficShared } from './traffic-state.ts'
import { LANE_REACH, LANE_SMOOTH, smoothLanePose, type LanePose, type PathPiece } from './lane-path.ts'

/** The most pieces of road a bend is drawn over to either side: some of the map's are under a metre long. */
const MOST_PIECES = 32

/** The car a parking spot holds: the highest draw among those offered, so a spot keeps its car while that model stays in the cast. */
export function pickStable<T extends { readonly id: string }>(seed: number, cars: readonly T[]): T {
  let best = cars[0], top = -1
  for (const c of cars) {
    let h = seed | 0
    for (let i = 0; i < c.id.length; i++) h = Math.imul(h ^ c.id.charCodeAt(i), 16777619)
    const draw = chance(h, 4)
    if (draw > top) { top = draw; best = c }
  }
  return best
}

export function createTrafficSpawn(tc: TrafficShared) {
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
    drawable,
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
  // ── Parked slot release ──
  const releaseParkedSlot = (c: Car, permanent: boolean) => {
    if (permanent) markSlotTaken(c.slotKey)
    if (c.slot !== undefined) {
      tc.gone.add(c.slot)
      if (tc.parked.get(c.slot) === c) tc.parked.delete(c.slot)
      c.slot = undefined
    }
  }

  // ── Station & model helpers ──
  const stationFactorAt = (st: RobotaxiService['station'], x: number, z: number) => {
    const d = Math.hypot(x - st.cx, z - st.cz)
    if (d <= st.boostCore) return 1
    if (d >= st.boostOuter) return 0
    return 1 - ease((d - st.boostCore) / (st.boostOuter - st.boostCore))
  }
  const maxStationFactor = (x: number, z: number) => {
    let best = 0
    for (const svc of ROBOTAXI_SERVICES) best = Math.max(best, stationFactorAt(svc.station, x, z))
    return best
  }
  const carModels = () => {
    const only = tc.o.onlyModel ? drawable(ready.get(tc.o.onlyModel)) : undefined
    if (only) return [only]
    return tc.models.library
      .filter((c) => c.kind === 'car')
      .map((c) => ready.get(c.id))
      .filter((m): m is Model => Boolean(m && tc.models.inCast(m) && !onlyPolice(m)))
  }
  const mixOf = (r: Road, cars: Model[]): Model => {
    const only = tc.o.onlyModel ? drawable(ready.get(tc.o.onlyModel)) : undefined
    if (only) return only
    let totalW = 0
    const weights: [Model, number][] = []
    for (const svc of ROBOTAXI_SERVICES) {
      const m = robotaxiModels.get(svc.id)
      if (!m) continue
      const w = svc.share + svc.stationBoost * stationFactorAt(svc.station, r.mx, r.mz)
      if (w > 0) { weights.push([m, w]); totalW += w }
    }
    if (totalW > 0) {
      const capped = Math.min(0.86, totalW)
      const rollRT = tc.random()
      if (rollRT < capped) {
        let pick = (rollRT / capped) * totalW
        for (const [m, w] of weights) { pick -= w; if (pick <= 0) return m }
        return weights[weights.length - 1][0]
      }
    }
    const roll = tc.random(), get = (id: string) => drawable(ready.get(id))
    if (r.cls >= 1 && !(r.flags & 4)) {
      if (roll > 0.88 && get('van')) return get('van')!
      if (roll > 0.85 && get('truck')) return get('truck')!
    }
    return cars[Math.floor(tc.random() * cars.length)]
  }

  // ── Road clearance & routing ──
  const isSolidBuildingMat = (m: number) => m === 8 || m === 9 || m === 11 || m === 14
  // Solid materials that physically stop a kinematic vehicle (includes concrete Jersey barriers=7, steel=12,
  // wood=10, rock=2, and building mats 8/9/11/14; excludes air=0, water=5, asphalt=6, leaves=13).
  const isSolidBarrierMat = (m: number) => m === 2 || m === 7 || m === 8 || m === 9 || m === 10 || m === 11 || m === 12 || m === 14
  const isRoadBarrierMat = (m: number) => m === 2 || m === 7 || m === 10 || m === 12
  const isBarrierAt = (x: number, baseY: number, z: number, includeBuildings = true): boolean => {
    const ix = Math.floor(x), iz = Math.floor(z)
    const y4 = Math.floor(baseY + 4), y7 = Math.floor(baseY + 7)
    const pred = includeBuildings ? isSolidBarrierMat : isRoadBarrierMat
    const m4 = tc.o.land.world_kind(ix, y4, iz) & 15
    if (pred(m4) && (tc.o.land.world_kind(ix, y4 - 1, iz) & 15) !== 0) return true
    const m7 = tc.o.land.world_kind(ix, y7, iz) & 15
    return pred(m7) && (tc.o.land.world_kind(ix, y7 - 1, iz) & 15) !== 0
  }
  const isLateralPathClearOfWalls = (
    r: Road, lane: number, fromS: number, dist: number, shift: number, halfW: number,
  ): boolean => {
    let cur = r, curLane = lane, curS = fromS, remaining = Math.max(20, dist)
    const latLo = Math.min(0, shift) - halfW
    const latHi = Math.max(0, shift) + halfW
    const latSteps = Math.max(2, Math.ceil((latHi - latLo) / 4))
    for (let hop = 0; hop < 4 && remaining > 0; hop++) {
      const endS = Math.min(cur.len, curS + remaining)
      const segSpan = Math.max(0, endS - curS)
      const steps = Math.max(2, Math.ceil(segSpan / 18))
      for (let k = 0; k <= steps; k++) {
        const s = curS + (segSpan * k) / steps
        lanePoint(cur, curLane, s, tc.W)
        const laneSy = specialSurfaceAt(cur, tc.W.x, tc.W.z)
        const laneGy = laneSy > -1_000_000 ? laneSy : tc.o.land.ground_at(Math.round(tc.W.x), Math.round(tc.W.z))
        const cx = tc.W.x - tc.W.tz * shift, cz = tc.W.z + tc.W.tx * shift
        const sy = specialSurfaceAt(cur, cx, cz)
        const gy = sy > -1_000_000 ? sy : tc.o.land.ground_at(Math.round(cx), Math.round(cz))
        if (gy <= -25) return false
        if (sy <= -1_000_000 && tc.o.land.feet_at(Math.round(cx), Math.round(cz)) - gy > 30) return false
        const refY = sy > -1_000_000 ? sy : (laneGy > -25 ? Math.min(laneGy, gy) : gy)
        // Sweep the full lateral corridor from the current lane across `shift` so median barriers and raised transit platforms are never mounted.
        for (let li = 0; li <= latSteps; li++) {
          const side = latLo + ((latHi - latLo) * li) / latSteps
          const sx = tc.W.x - tc.W.tz * side, sz = tc.W.z + tc.W.tx * side
          if (isBarrierAt(sx, refY, sz) || (sy <= -1_000_000 && isPlatformCell(tc.o.land, sx, sz))) return false
        }
      }
      remaining -= segSpan
      if (remaining <= 0) break
      along(cur.p, cur.cum, cur.len, tc.P)
      let nextStraight: Road | undefined
      for (let ni = 0; ni < cur.next.length; ni++) {
        const cand = roads.get(cur.next[ni])
        if (!cand || !open(cand)) continue
        along(cand.p, cand.cum, 0, tc.Q)
        if (tc.P.tx * tc.Q.tx + tc.P.tz * tc.Q.tz > 0.85) { nextStraight = cand; break }
      }
      if (!nextStraight) break
      cur = nextStraight
      curLane = Math.min(curLane, cur.lanes - 1)
      curS = 0
    }
    return true
  }

  const open = (r: Road): boolean => {
    if (r.blocked || (!r.excavatedTunnel && (r.tunnel || r.layer < 0))) return false
    if (r.open !== null) return r.open
    if (tc.probes <= 0) return false
    tc.probes--
    const steps = Math.max(1, Math.ceil(r.len / 20))
    let sawBridge = r.hasBridge === true
    const checkSpot = (x: number, z: number, knownSy?: number): 'ok' | 'unloaded' | 'blocked' => {
      const ix = Math.round(x), iz = Math.round(z)
      const g = tc.o.land.ground_at(ix, iz)
      if (g <= -25) return 'unloaded'
      const ty = r.excavatedTunnel ? (knownSy !== undefined ? knownSy : tunnelSurfaceAt(r, x, z)) : -1_000_000_000
      if (ty > -1_000_000) {
        if (isSolidBuildingMat(tc.o.land.world_kind(Math.floor(x), ty + 8, Math.floor(z)) & 15)) return 'blocked'
        return 'ok'
      }
      const by = !r.excavatedTunnel && knownSy !== undefined ? knownSy : bridgeSurfaceAt(r, x, z)
      if (by > -1_000_000) {
        sawBridge = true
        if (isSolidBuildingMat(tc.o.land.world_kind(Math.floor(x), by + 8, Math.floor(z)) & 15)) return 'blocked'
        return 'ok'
      }
      if (tc.o.land.feet_at(ix, iz) - g > 30) return 'blocked'
      if (isSolidBuildingMat(tc.o.land.world_kind(Math.floor(x), g + 8, Math.floor(z)) & 15)) return 'blocked'
      return 'ok'
    }
    const stepLen = r.len / steps
    const checkCrossSlope = !r.bridge && !r.excavatedTunnel && (r.highway === 'motorway' || r.highway === 'motorway_link' || r.highway === 'primary' || r.highway === 'primary_link' || r.highway === 'secondary' || !r.highway)
    for (let attempt = 0; attempt < 4; attempt++) {
      let openLanes = r.lanes
      let prevCenterY: number | null = null
      for (let k = 0; k <= steps; k++) {
        const s = (r.len * k) / steps
        along(r.p, r.cum, s, tc.P)
        const sy = specialSurfaceAt(r, tc.P.x, tc.P.z)
        const centerState = checkSpot(tc.P.x, tc.P.z, sy)
        if (centerState === 'unloaded') return false
        if (centerState === 'blocked') { r.open = false; return false }
        const cy = sy > -1_000_000 ? sy : feetAt(tc.P.x, tc.P.z)
        if (prevCenterY !== null && stepLen >= 8 && Math.abs(cy - prevCenterY) / stepLen > 0.38) {
          r.open = false; return false
        }
        if (checkCrossSlope && sy <= -1_000_000) {
          const gl = tc.o.land.ground_at(Math.round(tc.P.x - tc.P.tz * 12), Math.round(tc.P.z + tc.P.tx * 12))
          const gr = tc.o.land.ground_at(Math.round(tc.P.x + tc.P.tz * 12), Math.round(tc.P.z - tc.P.tx * 12))
          if (gl > -25 && gr > -25 && Math.abs(gl - gr) > 10) {
            r.open = false; return false
          }
        }
        prevCenterY = cy
        for (let lane = 0; lane < openLanes; lane++) {
          lanePoint(r, lane, s, tc.P)
          const tx = tc.P.tx, tz = tc.P.tz, lx = tc.P.x, lz = tc.P.z
          let blocked = false
          for (const side of [0, -9, 9]) {
            const st = checkSpot(lx - tz * side, lz + tx * side)
            if (st === 'unloaded') return false
            if (st === 'blocked') { blocked = true; break }
          }
          if (blocked) { openLanes = lane; break }
        }
        if (openLanes <= 0) { r.open = false; return false }
      }
      if (openLanes === r.lanes) { r.hasBridge = sawBridge; r.open = true; return true }
      r.lanes = openLanes
      if (!(r.flags & 1)) { r.hasBridge = sawBridge; r.open = true; return true }
    }
    r.open = false
    return false
  }

  const ensureProfile = (c: Car): DriverProfile => (c.profile ??= driverProfile(c.seed, c.model.kind, c.emergency))
  const roadLookup = (k: string) => roads.get(k)
  const leadsToClosedTunnel = (r: Road, depth = 6) => isClosedTunnelApproach(r, roadLookup, depth)
  const leadsToDeadEnd = (r: Road, depth = 8) => isDeadEndApproach(r, roadLookup, depth)
  const isImmediateTunnelMouth = (r: Road) => r.next.some((k) => { const n = roads.get(k); return !!n && !n.excavatedTunnel && (n.tunnel || n.layer < 0) })

  // ── City-scale macro router ──
  const loadJunctions = (): Promise<'ready' | 'off' | 'failed'> => {
    if (tc.streetMacro) return Promise.resolve('ready')
    if (!tc.o.junctions) return Promise.resolve('off')
    if (tc.macroLoading) return tc.macroLoading
    const ask = tc.o.junctions
    tc.macroState = 'loading'
    const opts: RouterOptions = { openWays: tc.o.land.bay_tunnel_y ? [BROADWAY_BORE_WAY] : [] }
    tc.macroLoading = Promise.resolve().then(() => ask(opts)).then((router) => {
      tc.streetMacro = new StreetMacro(router, tc.detourGraph, tc.activeCongested, tc.detourCache)
      tc.macroState = 'ready'
      return 'ready' as const
    }).catch((e: unknown) => {
      console.warn('street: no city routing, so no rivals or police:', e instanceof Error ? e.message : e)
      tc.macroState = 'failed'
      return 'failed' as const
    }).finally(() => { tc.macroLoading = null })
    return tc.macroLoading
  }

  // ── Racing & held roads ──
  const raceWay = (r: Road): number => {
    if (!tc.racing?.line) return 0
    let w = tc.racing.ways.get(r.key)
    if (w !== undefined) return w
    const fr = r.len > 60 ? [0.25, 0.5, 0.75] : [0.5]
    let votes = 0
    for (const f of fr) {
      along(r.p, r.cum, r.len * f, tc.RS)
      if (raceLineNear(tc.racing.line, tc.RS.x, tc.RS.z, RACE_ROAD_REACH, tc.RN) && Math.abs(tc.RN.tx * tc.RS.tx + tc.RN.tz * tc.RS.tz) > 0.85) votes += Math.sign(tc.RN.tx * tc.RS.tx + tc.RN.tz * tc.RS.tz)
    }
    w = Math.abs(votes) * 2 > fr.length ? Math.sign(votes) : 0
    tc.racing.ways.set(r.key, w)
    return w
  }
  const raceNode = (node: number): boolean => {
    if (!tc.racing?.line) return false
    let on = tc.racing.nodes.get(node)
    if (on !== undefined) return on
    on = (roadsTo.get(node) ?? []).some((r) => raceWay(r) !== 0) || (roadsFrom.get(node) ?? []).some((r) => raceWay(r) !== 0)
    tc.racing.nodes.set(node, on)
    return on
  }
  const marshalled = (x: number, z: number) => {
    for (let i = 0; i + 1 < tc.racers.length; i += 2) {
      if (Math.abs(tc.racers[i] - x) < RACE_MARSHAL_REACH && Math.abs(tc.racers[i + 1] - z) < RACE_MARSHAL_REACH && Math.hypot(tc.racers[i] - x, tc.racers[i + 1] - z) < RACE_MARSHAL_REACH) return true
    }
    return false
  }
  const turning = (r: Road, n: Road) => {
    along(r.p, r.cum, r.len, tc.P); along(n.p, n.cum, 0, tc.Q)
    const cross = tc.P.tx * tc.Q.tz - tc.P.tz * tc.Q.tx, dot = tc.P.tx * tc.Q.tx + tc.P.tz * tc.Q.tz
    return dot > 0.8 ? 0 : cross < 0 ? 1 : -1
  }
  const raceMarshal = (c: Car, r: Road): '' | 'go' | 'hold' => {
    if (!raceNode(r.b)) return ''
    along(r.p, r.cum, r.len, tc.RS)
    if (!marshalled(tc.RS.x, tc.RS.z)) return ''
    const way = raceWay(r)
    if (way === 1) return 'go'
    if (way === -1) return r === c.road && c.next && turning(r, c.next) === tc.sideSign ? 'hold' : 'go'
    return 'hold'
  }
  const roadHeld = (key: string) => tc.heldRoads.has(key) || (tc.racing !== null && tc.racing.held.has(key))
  const civilHeld = (c: Car, r: Road | null | undefined) => !!r && roadHeld(r.key) && c.racer === undefined && !c.macro
  const asphaltAt = (x: number, z: number) => !tc.o.land.top_at || (tc.o.land.top_at(Math.round(x), Math.round(z)) & 15) === ASPHALT_TOP

  const choose = (r: Road, kind = 'car'): Road | null => {
    let anyBlocked = false
    // Congestion passes: a car whose only way on is congested queues for it. Told there is none, it would stand at a road's end for good.
    let congested: Road | null = null
    let total = 0
    const all: [Road, number, number][] = []
    const tunnelOnly: [Road, number, number][] = []
    for (const k of r.next) {
      const n = roads.get(k)
      if (!n) continue
      if (n.blocked || tc.activeCongested.has(n.key)) {
        anyBlocked = true
        if (!n.blocked && !roadHeld(n.key) && open(n)) congested ??= n
        continue
      }
      if (roadHeld(n.key) || !open(n)) continue
      along(r.p, r.cum, r.len, tc.P); along(n.p, n.cum, 0, tc.Q)
      const straight = tc.P.tx * tc.Q.tx + tc.P.tz * tc.Q.tz
      let like = (0.3 + Math.max(0, straight) * 2) * (n.flags & 4 ? 0.3 : 1) * n.lanes
      if (kind === 'trolley') like *= n.wired ? 50 : 0.02
      else if (kind === 'bus') like *= n.cls >= 3 ? 8 : n.cls === 2 ? 1 : 0.05
      else if (kind === 'truck') like *= n.cls >= 2 ? 3 : n.flags & 4 ? 0.02 : 0.5
      const deadNext = leadsToDeadEnd(n) || (n.next.length > 0 && n.next.every((nk) => { const nn = roads.get(nk); return !!nn && nn.open === false }))
      if (leadsToClosedTunnel(n) || deadNext) tunnelOnly.push([n, like, straight])
      else all.push([n, like, straight])
    }
    if (anyBlocked) {
      const detour = planLocalDetour(tc.detourGraph, r, tc.activeCongested, { kind, cache: tc.detourCache, blockedSignature: tc.activeBlockedSig })
      if (detour) {
        // A detour knows nothing of the roads a race holds.
        const picked = roads.get(detour.nextKey)
        if (picked && !roadHeld(picked.key)) { tc.aiStats.detours++; return picked }
      }
    }
    const pool = all.length ? all : tunnelOnly
    if (!pool.length) return congested
    const gentle = pool.filter(([, , straight]) => straight >= -0.42)
    const options = gentle.length ? gentle : pool
    for (const [, like] of options) total += like
    let pick = tc.random() * total
    for (const [n, like] of options) { pick -= like; if (pick <= 0) return n }
    return options[options.length - 1][0]
  }

  const alongLine = (r: Road, line: ArrayLike<number>): Road | null => {
    let best: Road | null = null, bestD = 150, bestScore = Infinity
    for (const k of r.next) {
      const n = roads.get(k)
      if (!n || n.blocked || !open(n)) continue
      let d = 0
      for (const at of [Math.min(n.len, 100), Math.min(n.len, 300)]) { along(n.p, n.cum, at, tc.Q); d = Math.max(d, offLine(line, tc.Q.x, tc.Q.z)) }
      const score = d + (tc.o.ignoreRacerLayers ? 0 : LINE_LAYER * Math.abs(n.layer - r.layer))
      if (d < bestD && score < bestScore) { bestScore = score; best = n }
    }
    return best
  }

  /** The way out of the crossing at the end of `r` that the car has settled on, while it may still be taken. */
  const exitOf = (c: Car, r: Road): Road | null => {
    const n = c.exit?.from === r.key ? roads.get(c.exit.to) : undefined
    return n && !n.blocked && !civilHeld(c, n) && open(n) ? n : null
  }

  /** The way on from `r` that the car settled on before it got there (`settleAhead`), while it may still be taken. */
  const plannedOf = (c: Car, r: Road): Road | null => {
    // A new list, never the old one changed: a step taken back puts the old one back.
    const at = c.plan?.findIndex((e) => e.from === r.key) ?? -1
    if (at < 0) return null
    const e = c.plan![at]
    c.plan = c.plan!.slice(at + 1)
    const n = roads.get(e.to)
    return n && n.a === r.b && !n.blocked && !civilHeld(c, n) && open(n) ? n : null
  }
  /**
   * A car settles on its way through the crossings ahead as far as the bend it is drawn on reaches (lane-path.ts), so that
   * the bend already turns where it will go: decided when it got there, a short road's way on would swing the car round
   * in a frame. Only for a car that picks its way as it goes; a plan, a race line or the junction graph decide for the rest.
   */
  const settleAhead = (c: Car) => {
    if (c.route || c.macro || c.racerLine || !c.next || !c.road) { c.plan = undefined; return }
    let reach = c.road.len - (c.s ?? 0) + c.next.len, at: Road | undefined = c.next
    if (reach >= LANE_REACH) return
    const known = c.plan?.findIndex((e) => e.from === at!.key) ?? -1
    const plan = c.plan = known > 0 ? c.plan!.slice(known) : known === 0 ? c.plan! : []
    for (let k = 0; reach < LANE_REACH && at && k < MOST_PIECES; k++) {
      let e = plan[k]
      if (!e || e.from !== at.key) {
        plan.length = k
        const n = exitOf(c, at) ?? choose(at, c.model.kind)
        if (!n) break
        plan.push(e = { from: at.key, to: n.key })
      }
      at = roads.get(e.to)
      reach += at?.len ?? Infinity
    }
  }

  const nextOf = (c: Car, r: Road): Road | null => {
    if (c.macro && tc.streetMacro) {
      tc.probes = Math.max(tc.probes, 2)
      const n = tc.streetMacro.next(c.macro, r, tc.simMs(), c.model.kind, tc.activeBlockedSig)
      if (n) return n as Road
    }
    if (c.racerLine) return alongLine(r, c.racerLine) ?? choose(r, c.model.kind)
    if (!c.route) return exitOf(c, r) ?? plannedOf(c, r) ?? choose(r, c.model.kind)
    const n = roads.get(c.route.piece.keys[c.route.i + 1] ?? '')
    // A race or a chase holds the road its line runs on: it drives another way and is no longer on the line.
    if (civilHeld(c, n)) { c.route = undefined; return exitOf(c, r) ?? choose(r, c.model.kind) }
    if (n && n.a === r.b && !n.blocked && !tc.activeCongested.has(n.key) && open(n)) return n
    if (n && (n.blocked || tc.activeCongested.has(n.key))) {
      const detour = planLocalDetour(tc.detourGraph, r, tc.activeCongested, { kind: c.model.kind, cache: tc.detourCache, blockedSignature: tc.activeBlockedSig })
      if (detour) {
        const alt = roads.get(detour.nextKey)
        if (alt && !civilHeld(c, alt)) { c.route = undefined; tc.aiStats.detours++; return alt }
      }
      if (n.a === r.b && !n.blocked && open(n)) return n
    }
    return null
  }

  /** The lane a car gets onto `to` in from `lane` of the road before: its own, as far as there is one, and a bus the one at the kerb. */
  const laneInto = (c: Car, to: Road, lane: number) => (c.route ? to.lanes - 1 : Math.min(lane, to.lanes - 1))

  const pathPieces: { p: ArrayLike<number>; cum: ArrayLike<number>; len: number; off: number }[] = []
  const pathPose: LanePose = { x: 0, z: 0, heading: 0, pace: 1 }
  const pathScratch: PathPiece[] = [], pathRoads: Road[] = [], pathLanes: number[] = []
  const endDir = (r: Road, atEnd: boolean) => { along(r.p, r.cum, atEnd ? r.len : 0, tc.Q); return tc.Q }
  /** The road on from `r` (or before it, `back`) that bends least: where a car will most likely go, or came from. */
  const straightest = (r: Road, back: boolean): Road | undefined => {
    const d = endDir(r, !back), tx = d.tx, tz = d.tz
    let best: Road | undefined, most = 0.3
    for (const n of (back ? roadsTo.get(r.a) : roadsFrom.get(r.b)) ?? []) {
      if (n === r || (back ? n.a === r.b || !n.next.includes(r.key) : n.b === r.a || !r.next.includes(n.key))) continue
      const e = endDir(n, back), dot = e.tx * tx + e.tz * tz
      if (dot > most) { most = dot; best = n }
    }
    return best
  }
  /** The road a car will take after `next`, as far as it is known before it gets there: its plan, its race line, the way out it
   * has settled on (`c.exit`, which `nextOf` then keeps to), or else the one that bends least. Reads; never chooses. */
  const peekAfter = (c: Car, next: Road): Road | undefined => {
    // In the order `nextOf` asks them. A car the junction graph steers (`macro`) is asked only when it gets there.
    let n: Road | null | undefined
    if (c.macro) n = undefined
    else if (c.racerLine) n = alongLine(next, c.racerLine)
    else if (c.route) { const keys = c.route.piece.keys, at = keys.indexOf(next.key, c.route.i); n = at >= 0 ? roads.get(keys[at + 1] ?? '') : undefined }
    else if (c.exit?.from === next.key) n = roads.get(c.exit.to)
    else n = roads.get(c.plan?.find((e) => e.from === next.key)?.to ?? '')
    return n && n.a === next.b ? n : straightest(next, false)
  }
  /** Where a car is drawn for the road, lane and place it is at. Only its position and heading: `pose` also settles it on the ground.
   * The roads behind, its own and the roads ahead, laid end to end and smoothed (lane-path.ts): the heading is the way the car's
   * point moves, and turns at an even rate through every bend and junction, never in a jump. */
  const place = (c: Car) => {
    const r = c.road!, s = c.s!, lane = c.lane!
    const totalShift = (c.laneShift ?? 0) + (c.overtakeShift ?? 0) + (c.sirenYieldShift ?? 0)
    const w = LANE_SMOOTH
    // Behind: as far as the window reaches back from `s`. The road before, then those the car remembers passing (`Car.passed`),
    // or else the ones that bend least into it.
    pathRoads.length = 0; pathLanes.length = 0
    let back = s, first = r, firstLane = lane, k = 0
    const passed = c.passed
    for (let guard = 0; back < LANE_REACH && guard < MOST_PIECES; guard++) {
      let before: Road | undefined, beforeLane = firstLane
      if (guard === 0 && c.prev) { before = c.prev; beforeLane = c.fromLane ?? lane }
      else if (guard > 0 && c.prev && passed && k < passed.length && passed[k].road.b === first.a) { before = passed[k].road; beforeLane = passed[k].lane; k++ }
      else if (guard > 0 || !c.prev) { before = straightest(first, true); k = Infinity }
      if (!before) break
      pathRoads.push(before); pathLanes.push(beforeLane)
      back += before.len; first = before; firstLane = beforeLane
    }
    pathScratch.length = 0
    const start = s - back
    for (let i = pathRoads.length - 1; i >= 0; i--) pathScratch.push(pieceOf(pathScratch.length, pathRoads[i], pathLanes[i]))
    pathScratch.push(pieceOf(pathScratch.length, r, lane))
    // Ahead: as far as the window reaches on from `s`. The next road, the one after it as far as it is known (`peekAfter`), then
    // the ones that bend least. Each is added only once the window reaches it, so adding one moves nothing.
    let ahead = r.len - s, on: Road | undefined = r, onLane = lane
    for (let guard = 0; ahead < LANE_REACH && on && guard < MOST_PIECES; guard++) {
      const n: Road | undefined = guard === 0 ? c.next ?? undefined : peekAfter(c, on)
      if (!n) break
      onLane = laneInto(c, n, onLane)
      pathScratch.push(pieceOf(pathScratch.length, n, onLane))
      ahead += n.len; on = n
    }
    pathPose.heading = c.heading
    smoothLanePose(pathScratch, start, s, w, pathPose)
    const h = pathPose.heading
    c.x = pathPose.x - Math.sin(h) * totalShift
    c.z = pathPose.z + Math.cos(h) * totalShift
    c.heading = h + (c.steerYaw ?? 0)
  }
  const pieceOf = (k: number, r: Road, lane: number): PathPiece => {
    const q = (pathPieces[k] ??= { p: r.p, cum: r.cum, len: r.len, off: 0 })
    q.p = r.p; q.cum = r.cum; q.len = r.len; q.off = laneOff(r, Math.min(lane, r.lanes - 1))
    return q
  }
  const pose = (c: Car, keepGridClean = false) => {
    place(c)
    settle(c)
    if (keepGridClean) tc.indexVehicleImmediate(c)
    else tc.syncVehicle(c)
  }

  const limit = (r: Road) => (r.highway === 'motorway' ? 240 : r.highway === 'motorway_link' ? 140 : r.flags & 4 ? SLOW : r.lanes >= 2 ? FAST : ORDINARY)

  const unseen = (x: number, z: number, view: View) => {
    const dx = x - view.eye[0], dz = z - view.eye[2], d = Math.hypot(dx, dz)
    if (d > 1500) return true
    const ahead = (dx * view.forward[0] + dz * view.forward[2]) / (Math.hypot(view.forward[0], view.forward[2]) || 1)
    return ahead < -60 || Math.abs(dx * view.forward[2] - dz * view.forward[0]) / (Math.hypot(view.forward[0], view.forward[2]) || 1) > ahead * view.tanHalf * 2 + 80
  }

  // ── OBB overlap helper ──
  const testAxis = (dx: number, dz: number, ux: number, uz: number, afx: number, afz: number, arx: number, arz: number, ahl: number, ahw: number, bfx: number, bfz: number, brx: number, brz: number, bhl: number, bhw: number) => {
    const d = dx * ux + dz * uz
    const pA = ahl * Math.abs(afx * ux + afz * uz) + ahw * Math.abs(arx * ux + arz * uz)
    const pB = bhl * Math.abs(bfx * ux + bfz * uz) + bhw * Math.abs(brx * ux + brz * uz)
    const g = Math.abs(d) - (pA + pB)
    if (g > tc.OBB.gap) { const s = d >= 0 ? 1 : -1; tc.OBB.gap = g; tc.OBB.nx = ux * s; tc.OBB.nz = uz * s }
  }
  const obbOverlap = (ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number, bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number) => {
    const arx = -afz, arz = afx, brx = -bfz, brz = bfx, dx = bx - ax, dz = bz - az
    tc.OBB.gap = -Infinity; tc.OBB.nx = 1; tc.OBB.nz = 0
    testAxis(dx, dz, afx, afz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, arx, arz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, bfx, bfz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, brx, brz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    return tc.OBB.gap
  }

  /** Spatial-grid-accelerated check for whether a vehicle footprint overlaps any active driving/depot/rail/waking/living vehicle. */
  const taken = (x: number, z: number, hx: number, hz: number, halfL: number, halfW: number, room: number, cars = true, y?: number, ignore?: Car) => {
    const far = halfL + 160
    const near = (cx: number, cy: number, cz: number, fx: number, fz: number, long: number, wide: number) =>
      (y === undefined || Math.abs(cy - y) <= 25) &&
      Math.abs(cx - x) < far &&
      Math.abs(cz - z) < far &&
      obbOverlap(x, z, hx, hz, halfL, halfW, cx, cz, fx, fz, long / 2, wide / 2) < room
    tc.ensureAllVehicleGrid()
    const count = tc.allVehicleGrid.queryRadius(x, z, far, tc.vehSlotScratch)
    for (let i = 0; i < count; i++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[i]]
      if (!c || c === ignore) continue
      const inner = unwrapLifecycle(c.lifecycle)
      if (inner.kind === 'evicted' || inner.kind === 'showcase') continue
      if (inner.kind === 'parked') continue
      if (!cars && inner.kind !== 'depot' && inner.kind !== 'rail' && inner.kind !== 'waking') continue
      if (inner.kind === 'living_idle' || inner.kind === 'thrown' || inner.kind === 'driven' || inner.kind === 'landing') {
        if (!tc.pending.has(c)) continue
      }
      if (near(c.x, c.y, c.z, tc.vehicles.cosH[c.slotIdx], tc.vehicles.sinH[c.slotIdx], c.model.long, c.model.wide)) return true
    }
    for (const t of tc.o.alive.things) {
      const w = tc.o.alive.where(t)
      if (w && near(w.at[0], w.at[1], w.at[2], w.front[0], w.front[2], Math.max(t.size[0], t.size[2]), Math.min(t.size[0], t.size[2]))) return true
    }
    return false
  }

  // ── Parked vehicles ──
  const parkedFill = (s: Slot, hour: number) => {
    const dens = tc.placeConfig.parkedVehicleDensity
    if (dens <= 0) return 0
    return Math.min(1, (s.mapped ? 0.8 : 0.6) * (hour < 7 || hour > 20 ? 1.15 : 1) * dens)
  }
  /** Whether a kerb's slot is on the pavement: a car stood in one across a shop's door, and nobody on foot got in past it (#1924). A mapped lot is laid in what it is laid in. */
  const paved = (x: number, z: number) => tc.o.land.top_at?.(x, z) === PAVEMENT_TOP
  const onPavement = (s: Slot) => !s.mapped && paved(Math.round(s.x), Math.round(s.z))
  const onPlatform = (x: number, z: number) => isPlatformCell(tc.o.land, x, z)
  const park = (eye: readonly number[], hour: number) => {
    const cars = carModels()
    if (!cars.length) return
    const now = tc.o.clock() * 1000
    if (tc.parkFilled && Math.hypot(eye[0] - tc.parkEyeX, eye[2] - tc.parkEyeZ) < 40 && now >= tc.parkAt && now - tc.parkAt < 250) return
    tc.parkAt = now; tc.parkEyeX = eye[0]; tc.parkEyeZ = eye[2]
    tc.parkLiveBoxes.length = 0
    for (const th of tc.o.alive.things) {
      if (!th.alive) continue
      const w = tc.o.alive.where(th)
      if (!w) continue
      const fl = Math.hypot(w.front[0], w.front[2]) || 1
      tc.parkLiveBoxes.push({
        x: w.at[0],
        z: w.at[2],
        fx: w.front[0] / fl,
        fz: w.front[2] / fl,
        halfL: Math.max(th.size[0], th.size[2]) * 0.5,
        halfW: Math.min(th.size[0], th.size[2]) * 0.5,
      })
    }
    tc.parkSeen.clear()
    const parkedKeep = PARKED + 300
    let fineSettleBudget = tc.parkFilled ? 12 : Infinity
    let spawnBudget = tc.parkFilled ? 6 : Infinity
    let spawnCapped = false
    if (tc.placeConfig.parkedVehicleDensity > 0) {
      for (let gx = Math.floor((eye[0] - parkedKeep) / GRID); gx <= Math.floor((eye[0] + parkedKeep) / GRID); gx++) {
        for (let gz = Math.floor((eye[2] - parkedKeep) / GRID); gz <= Math.floor((eye[2] + parkedKeep) / GRID); gz++) {
          for (const i of slotGrid.get(cellKeyOf(gx, gz)) ?? []) {
            const s = slots.get(i)
            if (!s || tc.gone.has(i) || takenSlots.has(s.key)) continue
            const existing = tc.parked.get(i)
            const dSlot = Math.hypot(s.x - eye[0], s.z - eye[2])
            if (dSlot > (existing ? parkedKeep : PARKED)) continue
            tc.parkSeen.add(i)
            const isFine = tc.o.fine ? tc.o.fine(s.x, s.z) : true
            if (existing) {
              const exThing = vehicleThingOf(existing.lifecycle)
              if (!isFineGround(existing.lifecycle) && !exThing && !isWaking(existing.lifecycle) && isFine && fineSettleBudget > 0) {
                fineSettleBudget--
                settle(existing, true)
                tc.syncVehicle(existing)
                const inner = unwrapLifecycle(existing.lifecycle)
                if (inner.kind === 'parked') inner.fineGround = true
                const eg = tc.o.land.ground_at(Math.round(s.x), Math.round(s.z))
                if (
                  eg <= -25
                  || Math.abs(existing.y + (existing.model.looks[0]?.low[1] ?? 0) - eg) > 8
                  || overlapsPlatformFootprint(onPlatform, s.x, s.z, s.yaw, existing.model.long, existing.model.wide)
                ) {
                  tc.parked.delete(i)
                  tc.freeVehicle(existing)
                  if (eg > -25) tc.gone.add(i)
                  continue
                }
              }
              continue
            }
            // (A kerb's waits for its ground to be known: from afar a pavement is not told from a road, and a car once seen there would have to go in sight.)
            if (!s.mapped) {
              if (!isFine) continue
              if (onPavement(s)) { tc.gone.add(i); continue }
            }
            if (spawnBudget <= 0) { spawnCapped = true; continue }
            if (chance(s.seed, 3) >= parkedFill(s, hour)) continue
            if (!s.aligned) {
              s.aligned = true
              const aligned = alignParkedSlot(s.x, s.z, s.yaw, s.mapped, roadsAroundSlot(s.x, s.z, 240), tc.placeConfig.drivingSide)
              if (!aligned.keep) { tc.gone.add(i); continue }
              s.yaw = aligned.yaw
            }
            const g = tc.o.land.ground_at(Math.round(s.x), Math.round(s.z))
            if (g <= -25) continue
            const van = tc.o.onlyModel ? undefined : drawable(ready.get('van'))
            const m = van && chance(s.seed, 8) < 0.08 ? van : pickStable(s.seed, cars)
            const paint = pickCivilianPaint(m, () => chance(s.seed, 5), () => chance(s.seed, 6))
            if (tc.parkLiveBoxes.length && overlapsLiveVehicle({ x: s.x, z: s.z, yaw: s.yaw, long: m.long, wide: m.wide }, tc.parkLiveBoxes)) continue
            if (inLane(s.x, s.z, m.wide / 2) || carInTrack(s.x, s.z, s.yaw, m.long, m.wide)) { tc.gone.add(i); tc.inLanes++; continue }
            // (Its middle is on the road. Where the pavement comes out into the place, a side of it may not be: it stood there on two wheels.)
            if (!s.mapped && standsOverKerb(paved, s.x, s.z, s.yaw, m.long, m.wide)) { tc.gone.add(i); continue }
            // Never place a parked car (mapped or curbside) on or clipping a raised transit boarding platform (#3193).
            if (overlapsPlatformFootprint(onPlatform, s.x, s.z, s.yaw, m.long, m.wide)) { tc.gone.add(i); continue }
            spawnBudget--
            const c = tc.vehicles.alloc({
              id: tc.ids++, model: m, paint, kind: 'parked', seed: s.seed,
              lifecycle: { kind: 'parked', slot: i, slotKey: s.key, fineGround: isFine },
              occupant: 'none',
              x: s.x, y: 0, z: s.z, heading: s.yaw, pitch: 0, roll: 0, v: 0,
            })
            c.slot = i
            c.slotKey = s.key
            c.square = s.square
            settle(c, true)
            if (Math.abs(c.y + (m.looks[0]?.low[1] ?? 0) - g) > 8 || Math.abs(c.pitch) > 0.25 || Math.abs(c.roll ?? 0) > 0.22) {
              tc.freeVehicle(c)
              if (isFine) tc.gone.add(i)
              continue
            }
            tc.indexVehicleImmediate(c)
            tc.parked.set(i, c)
          }
        }
      }
    }
    if (spawnCapped) tc.parkAt = -Infinity
    if (tc.parkedTrackGen !== tc.world.trackGen) {
      tc.parkedTrackGen = tc.world.trackGen
      for (const [i, c] of tc.parked) {
        if (!vehicleThingOf(c.lifecycle) && !isWaking(c.lifecycle) && carInTrack(c.x, c.z, c.heading, c.model.long, c.model.wide)) {
          tc.parked.delete(i)
          tc.freeVehicle(c)
          tc.gone.add(i)
          tc.inLanes++
        }
      }
    }
    for (const [i, c] of tc.parked) {
      if (!tc.parkSeen.has(i) && !vehicleThingOf(c.lifecycle)) {
        tc.pending.delete(c)
        tc.parked.delete(i)
        tc.freeVehicle(c)
      }
    }
  }

  // ── The player's street ──
  /** The roads of the street the player looks along, by whether they lead the way the player looks (`away`) or back to them, and
   * how many cars each way is short of. `speed` is the player's own along it, from where they were a look ago. */
  const mine = { away: new Map<Road, boolean>(), lists: [[], []] as [Road[], Road[]], lens: [0, 0], short: [0, 0], x: 0, z: 0, fx: 0, fz: 0, at: -Infinity, speed: 0, landing: false, fed: false, about: new Set<Road>(), sx: 1, sz: 0 }
  /** How far on along the way the player looks a place is. */
  const onward = (x: number, z: number) => (x - mine.x) * mine.fx + (z - mine.z) * mine.fz
  /**
   * The stretch each way is kept supplied over. Who drives towards the player comes from past where cars are drawn. Who drives
   * their way has to come by them from behind, or a street that leads away runs empty; only a player as fast as the traffic
   * never sees those, and comes up to them from behind instead. Before they have landed it is not known which way they will
   * look: both ways are supplied to both sides.
   */
  const kept = (away: boolean, on: number) => (mine.landing || (away && mine.speed < AHEAD_FAST) ? on > -BEHIND_TO && on < CAR_DRAWN : on > 0 && on < AHEAD_TO)
  const isKept = (c: Car) => {
    const away = c.road ? mine.away.get(c.road) : undefined
    return away !== undefined && kept(away, onward(c.x, c.z))
  }
  /** Works out `mine`: from the road about the player that runs their way, on over each crossing by the road that bends least,
   * both ways along it, with the other carriageway of a divided street. Empty where they look along none. While the eye is still coming down to them
   * (`landing`) it is the street they stand on, whichever way the eye looks; at a crossing `cross` is the other one. */
  const lookAlong = (view: View, landing: boolean, cross = false) => {
    const { away, lists } = mine, eye = view.eye, now = tc.o.clock()
    away.clear(); lists[0].length = lists[1].length = 0; mine.lens[0] = mine.lens[1] = 0
    const fl = Math.hypot(view.forward[0], view.forward[2])
    if (fl < 0.2 && !landing) { mine.at = -Infinity; return }
    const fx = view.forward[0] / (fl || 1), fz = view.forward[2] / (fl || 1), since = now - mine.at
    const v = since > 0 && since < 2 ? ((eye[0] - mine.x) * fx + (eye[2] - mine.z) * fz) / since : 0
    if (since > 0) mine.speed = since < 2 && Math.abs(v) < 1500 ? mine.speed + (v - mine.speed) * Math.min(1, since * 2) : 0
    mine.x = eye[0]; mine.z = eye[2]; mine.fx = fx; mine.fz = fz; mine.at = now; mine.landing = landing
    let first: Road | undefined, way = 1, best = Infinity
    const tx = mine.sx, tz = mine.sz
    for (const r of roadsNearPoint(eye[0], eye[2], 200)) {
      if (r.tunnel || r.layer < 0 || r.blocked) continue
      const at = onLine(r, eye[0], eye[2]), dot = at.tx * fx + at.tz * fz
      const score = at.d + (landing ? 0 : (1 - Math.abs(dot)) * 200)
      if (cross && Math.abs(at.tx * tx + at.tz * tz) > 0.5) continue
      if (at.d < 150 && (landing || Math.abs(dot) > 0.8) && score < best) { best = score; first = r; way = Math.sign(dot) || 1 }
    }
    if (!first) return
    if (landing) { const at = onLine(first, eye[0], eye[2]); mine.fx = at.tx * way; mine.fz = at.tz * way; if (!cross) { mine.sx = at.tx; mine.sz = at.tz } }
    const add = (r: Road, leads: boolean) => { if (!away.has(r)) { away.set(r, leads); mine.about.add(r); lists[leads ? 1 : 0].push(r); mine.lens[leads ? 1 : 0] += r.len } }
    const chain: [Road, boolean][] = [[first, way > 0]]
    // On ahead, then back behind the player (`side` -1), where only what leads to them matters.
    for (const side of [1, -1]) {
      const w0 = way * side
      let from = w0 > 0 ? first.a : first.b, node = w0 > 0 ? first.b : first.a, gone = 0
      along(first.p, first.cum, w0 > 0 ? first.len : 0, tc.Q)
      let dx = tc.Q.tx * w0, dz = tc.Q.tz * w0
      for (let hop = 0; hop < 80 && gone < (side > 0 ? AHEAD_TO : BEHIND_TO + 500); hop++) {
        let next: Road | undefined, nextWay = 1, most = 0.75
        for (const w of [1, -1]) for (const n of (w > 0 ? roadsFrom : roadsTo).get(node) ?? []) {
          if ((w > 0 ? n.b : n.a) === from || n.tunnel || n.layer < 0 || n.blocked) continue
          along(n.p, n.cum, w > 0 ? 0 : n.len, tc.Q)
          const dot = (tc.Q.tx * dx + tc.Q.tz * dz) * w
          if (dot > most) { most = dot; next = n; nextWay = w }
        }
        if (!next) break
        along(next.p, next.cum, nextWay > 0 ? next.len : 0, tc.Q)
        dx = tc.Q.tx * nextWay; dz = tc.Q.tz * nextWay
        chain.push([next, nextWay * side > 0]); gone += next.len
        from = node; node = nextWay > 0 ? next.b : next.a
      }
    }
    for (const [r, leads] of chain) {
      add(r, leads)
      for (const q of roadsNearPoint(r.mx, r.mz, 250)) {
        if (away.has(q) || q.tunnel || q.layer !== r.layer || q.cls !== r.cls) continue
        const at = onLine(r, q.mx, q.mz)
        along(q.p, q.cum, q.len / 2, tc.Q)
        if (at.d < 200 && tc.Q.tx * at.tx + tc.Q.tz * at.tz < -0.9) add(q, !leads)
      }
    }
  }
  /** How many cars each way of the player's street is short of. A two-way street gets its cars at the first fill, and then only
   * those that a driving player comes up to: kept topped up, its crossings locked up between two that turn across each other. */
  const countShort = (want: number, any: boolean) => {
    const twoWay = mine.lists[0].length > 0 && mine.lists[1].length > 0
    const busy = hourly(TRAFFIC, tc.o.hour()) * tc.placeConfig.trafficDensity
    // Later cars of the ordinary spread keep the same room on it, but not where none are sent.
    mine.fed = !twoWay || mine.speed >= AHEAD_FAST
    for (const k of [0, 1]) {
      mine.short[k] = 0
      if (twoWay && !any && (k === 0 || !mine.fed)) continue
      let lanes = 0, standing = 0, here = 0
      for (const r of mine.lists[k]) if (kept(k === 1, onward(r.mx, r.mz))) lanes += r.len * r.lanes * (AHEAD_SHARE[r.cls] ?? 0.5)
      for (const c of tc.traffic) {
        if (!c.road || mine.away.get(c.road) !== (k === 1) || !isKept(c)) continue
        here++
        if ((c.stood ?? 0) > AHEAD_QUEUE_S) standing++
      }
      mine.short[k] = standing >= AHEAD_QUEUE ? 0 : Math.max(0, Math.min(AHEAD_MOST, want, Math.round(lanes / AHEAD_APART * busy)) - here)
    }
  }
  /**
   * A place for a car that turns into the player's street behind them, while it runs empty: a one-way street that leads away gets
   * nobody for as long as the light behind them is red for it, half of every minute, and that is when the street across it has
   * green. It starts out of sight up that street, and has settled on the turn (`exit`).
   */
  const sideStreet = (view: View): { r: Road; s: number; exit: { from: string; to: string } } | undefined => {
    if (!mine.fed || mine.lists[0].length || mine.speed >= AHEAD_FAST) return undefined
    // The crossing behind the player, and the streets that turn into theirs at it.
    const ways: [Road, Road][] = []
    let from = -Infinity
    for (const to of mine.lists[1]) {
      along(to.p, to.cum, 0, tc.Q)
      const on = onward(tc.Q.x, tc.Q.z)
      if (on > -50 || on < -BEHIND_FROM || on < from) continue
      const into = (roadsTo.get(to.a) ?? []).filter((n) => !mine.away.has(n) && !n.tunnel && !n.blocked && n.layer === to.layer && n.next.includes(to.key))
      if (into.length) { from = on; ways.length = 0; for (const n of into) ways.push([n, to]) }
    }
    if (!ways.length) return undefined
    // Only while the light is against the street: with green, or none, it has its own cars.
    const node = ways[0][1].a, j = junctionOf(node), now = tc.o.clock()
    const red = (roadsTo.get(node) ?? []).some((n) => { if (n.ctl < 2 || mine.away.get(n) !== true) return false; along(n.p, n.cum, n.len, tc.Q); return lightFor(j, tc.Q.tx, tc.Q.tz, now) !== 'green' })
    if (!red) return undefined
    // Who is still short of the crossing does not count: the light may hold them there.
    let running = 0, standing = 0
    for (const c of tc.traffic) {
      if (!c.road) continue
      const on = onward(c.x, c.z)
      if (mine.away.get(c.road) === true) {
        if (on < from || on > TURN_IN_REACH) continue
        running++
        if ((c.stood ?? 0) > AHEAD_QUEUE_S) standing++
      } else if (c.exit && Math.abs(on - from) < TURN_IN_FROM) {
        // (A car keeps its `exit` after the turn: one that has left the street again is elsewhere.)
        const to = roads.get(c.exit.to)
        if (to && mine.away.get(to) === true) running++
      }
    }
    if (running >= TURN_IN || standing >= AHEAD_QUEUE) return undefined
    const [last, to] = ways[Math.floor(tc.random() * ways.length)]
    // Up the side street from the crossing, over the pieces that its crosswalks cut it into.
    let at = last, back = TURN_IN_FROM + tc.random() * (TURN_IN_TO - TURN_IN_FROM)
    for (let hop = 0; back > at.len && hop < MOST_PIECES; hop++) {
      back -= at.len
      along(at.p, at.cum, 0, tc.Q)
      const { tx, tz } = tc.Q
      const before = (roadsTo.get(at.a) ?? []).find((n) => { along(n.p, n.cum, n.len, tc.Q); return !n.tunnel && !n.blocked && !mine.away.has(n) && tc.Q.tx * tx + tc.Q.tz * tz > 0.9 })
      if (!before) return undefined
      at = before
    }
    return back > at.len ? undefined : { r: at, s: at.len - back, exit: { from: last.key, to: to.key } }
  }
  /** Whether a car may join the player's street here: at the first fill anywhere on it but right before them, later only out of sight. */
  const mayJoin = (away: boolean, x: number, z: number, d: number, view: View, any: boolean): boolean => {
    const on = onward(x, z)
    if (!kept(away, on)) return false
    if (any) return d > AHEAD_CLEAR
    return on > 0 ? d > AHEAD_FROM && d < AHEAD_TO : d > BEHIND_FROM && unseen(x, z, view)
  }
  /** Whether a car put here leaves the cars already on the street the room to be steered between. */
  const roomAmong = (r: Road, lane: number, x: number, z: number, tx: number, tz: number): boolean => {
    for (const c of tc.traffic) {
      const dx = c.x - x, dz = c.z - z
      if (Math.abs(dx) > AHEAD_LANE_GAP || Math.abs(dz) > AHEAD_LANE_GAP || !c.road || !mine.away.has(c.road)) continue
      const by = Math.abs(dx * tx + dz * tz), off = Math.abs(dz * tx - dx * tz)
      const same = c.road === r ? c.lane === lane : off < 20
      if (by < (same ? AHEAD_LANE_GAP : Math.cos(c.heading) * tx + Math.sin(c.heading) * tz > 0 ? AHEAD_SIDE_GAP : 0)) return false
    }
    return true
  }
  /** Takes away the furthest car that nobody can see and the player's street is not kept by, for one that joins it: the count stays what it was. */
  const giveUpOne = (view: View) => {
    let worst = -1, far = 0
    for (let i = 0; i < tc.traffic.length; i++) {
      const c = tc.traffic[i]
      if (c.racer !== undefined || c.macro || c.route || c.emergency || c.model.kind === 'robotaxi' || c.lifecycle.kind !== 'driving' || tc.pending.has(c) || isKept(c)) continue
      const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      if (d > far && (d > AHEAD_FROM + 100 || (d > 1200 && unseen(c.x, c.z, view)))) { far = d; worst = i }
    }
    if (worst < 0) return false
    const c = tc.traffic[worst]
    tc.letGo(c); tc.traffic.splice(worst, 1); tc.freeVehicle(c)
    return true
  }

  // ── Waking, landing, living, sleeping ──
  /** How far the first fill has got: the tries made for each street of the player's, and for the others. */
  const fill = [0, 0, 0]
  /** Whether something put here would appear before an eye that comes down to the player, or has just come down: `drawn` is how far off it is drawn. */
  const wouldAppear = (x: number, y: number, z: number, drawn: number): boolean => {
    const real = tc.lastView
    if (!tc.arriving || !real || Math.hypot(x - real.eye[0], y - real.eye[1], z - real.eye[2]) > drawn) return false
    const feet = tc.o.feet()
    if (!feet || real.eye[1] - feet[1] > LANDING_OVER) return true
    // (`unseen` takes all past 150 m for out of sight, and cars are drawn further than that.)
    return !unseen(x, z, real) || Math.hypot(x - real.eye[0], z - real.eye[2]) > 1500
  }
  /** Puts cars on the streets. With `any`, the first fill, it is called frame after frame until it says that it is done. */
  const spawn = (view: View, any: boolean, landing = false): boolean => {
    if (tc.placeConfig.trafficDensity <= 0) return true
    if (any && !tc.traffic.some((c) => !c.route)) fill.fill(0)
    const eye = view.eye
    const nowSpawn = tc.o.clock() * 1000
    if (!any && Math.hypot(eye[0] - tc.spawnEyeX, eye[2] - tc.spawnEyeZ) < 100 && nowSpawn >= tc.spawnAt && nowSpawn - tc.spawnAt < 200) return true
    tc.spawnAt = nowSpawn; tc.spawnEyeX = eye[0]; tc.spawnEyeZ = eye[2]
    tc.spawnNear.length = 0; tc.spawnSeen.clear(); tc.spawnShares.length = 0
    const near = tc.spawnNear, seen = tc.spawnSeen, shares = tc.spawnShares
    for (let gx = Math.floor((eye[0] - TRAFFIC_DRIVEN) / GRID); gx <= Math.floor((eye[0] + TRAFFIC_DRIVEN) / GRID); gx++) {
      for (let gz = Math.floor((eye[2] - TRAFFIC_DRIVEN) / GRID); gz <= Math.floor((eye[2] + TRAFFIC_DRIVEN) / GRID); gz++) {
        for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) if (!seen.has(r)) { seen.add(r); near.push(r) }
      }
    }
    let want = 0
    for (const r of near) { const w = Math.hypot(r.mx - eye[0], r.mz - eye[2]) < TRAFFIC_DRIVEN ? r.len * r.weight : 0; want += w; shares.push(want) }
    const total = want
    const stationBoost = maxStationFactor(eye[0], eye[2])
    const dens = tc.placeConfig.trafficDensity
    const cap = Math.max(1, Math.round((70 + 18 * stationBoost) * dens))
    want = Math.min(cap, Math.round(want * (1 + 0.35 * stationBoost) * hourly(TRAFFIC, tc.o.hour()) * dens))
    if (tc.racing) want = Math.round(want * tc.racing.density)
    const cars = carModels()
    const firstRobotaxi = ROBOTAXI_SERVICES.length ? robotaxiModels.get(ROBOTAXI_SERVICES[0].id) : undefined
    if ((!cars.length && !firstRobotaxi) || !total || want <= 0) return true
    // The first buses are there before the first cars, and do not take their places.
    if (any) for (const c of tc.traffic) if (c.route) want++
    const hasEscapeRoad = near.some((cand) => cand.open !== false && !cand.blocked && !cand.tunnel && cand.layer >= 0 && !leadsToDeadEnd(cand))
    let activeEmergencyCount = 0
    for (let i = 0; i < tc.traffic.length; i++) if (tc.traffic[i].emergency) activeEmergencyCount++
    const policeScale = tc.placeConfig.policePresence
    const maxAmbientEmergency = Math.max(1, Math.round(3 * Math.max(0.5, policeScale)))
    const policeShare = 0.58 * policeScale
    const ambShare = 0.42
    const emergencyShare = EMERGENCY_SPAWN_SHARE * (policeShare + ambShare)

    // The player's street is seen to first: spread evenly over every street in reach, it had one or two cars.
    const { short } = mine
    short[0] = short[1] = 0
    mine.about.clear()
    let made = 0, tried = 0
    tc.ensureAllVehicleGrid()
    // Before they have landed at a crossing either street may be the one they will look along: both are supplied.
    const streets = tc.racing ? 0 : landing ? 2 : 1
    for (let pass = 0; pass <= streets; pass++) {
      const joins = pass < streets
      if (joins) { lookAlong(view, landing, pass === 1); countShort(want, any) }
      const kind = joins ? pass : 2
      for (let tries = any ? fill[kind] : 0; tries < (any ? (joins ? 160 : 300) : joins ? 12 : 6); tries++) {
        if (any && tried++ >= FILL_TRIES) return false
        if (any) fill[kind] = tries + 1
        const turn = joins && !any && tries === 0 ? sideStreet(view) : undefined
        if (!turn && (joins ? short[0] + short[1] <= 0 : tc.traffic.length >= want)) break
        let r: Road | undefined = turn?.r
        const k = joins && tc.random() * (short[0] + short[1]) < short[0] ? 0 : 1
        if (turn) { /* It has its road. */ } else if (joins) {
          let pick = tc.random() * mine.lens[k]
          for (const q of mine.lists[k]) { r = q; pick -= q.len; if (pick <= 0) break }
        } else {
          const pick = tc.random() * total
          let lo = 0, hi = shares.length - 1
          while (lo < hi) { const m = (lo + hi) >> 1; if (shares[m] < pick) lo = m + 1; else hi = m }
          r = near[lo]
        }
        if (!r || roadHeld(r.key) || !open(r) || leadsToClosedTunnel(r, 2) || (hasEscapeRoad && leadsToDeadEnd(r))) continue
        const s = turn ? turn.s : tc.random() * r.len, lane = Math.floor(tc.random() * r.lanes)
        lanePoint(r, lane, s, tc.P)
        const sg = tc.o.land.ground_at(Math.round(tc.P.x), Math.round(tc.P.z))
        const by = bridgeSurfaceAt(r, tc.P.x, tc.P.z)
        if (sg <= -25 || (by <= -1_000_000 && tc.o.land.feet_at(Math.round(tc.P.x), Math.round(tc.P.z)) - sg > 30)) continue
        const spawnY = by > -1_000_000 ? by : sg + 1
        const d = Math.hypot(tc.P.x - eye[0], tc.P.z - eye[2])
        if (turn) {
          if (d < TURN_IN_FROM || !unseen(tc.P.x, tc.P.z, view)) continue
        } else if (joins) {
          if (!mayJoin(k === 1, tc.P.x, tc.P.z, d, view, any) || !roomAmong(r, lane, tc.P.x, tc.P.z, tc.P.tx, tc.P.tz)) continue
        } else if (d > TRAFFIC_DRIVEN || (!any && (d < 1200 || !unseen(tc.P.x, tc.P.z, view)))) continue
        else if (mine.about.has(r) && (d < AHEAD_CLEAR || (!any && mine.fed && !roomAmong(r, lane, tc.P.x, tc.P.z, tc.P.tx, tc.P.tz)))) continue
        if (any && wouldAppear(tc.P.x, spawnY, tc.P.z, CAR_DRAWN)) continue
        const nearSlots = tc.allVehicleGrid.queryRadius(tc.P.x, tc.P.z, 150, tc.vehSlotScratch)
        let laneCrowd = false
        for (let k = 0; k < nearSlots; k++) {
          const oc = tc.vehicles.records[tc.vehSlotScratch[k]]
          if (oc && oc.kind === 'traffic' && oc.road === r && oc.lane === lane && Math.abs(oc.s! - s) < 120) { laneCrowd = true; break }
        }
        if (laneCrowd) continue
        const m0 = cars.length ? mixOf(r, cars) : firstRobotaxi!
        let emergency: EmergencyKind | undefined
        let m = m0
        if (m.kind !== 'robotaxi' && m.kind !== 'truck' && emergencyShare > 0 && tc.random() < emergencyShare && activeEmergencyCount < maxAmbientEmergency) {
          const isPolice = policeScale > 0 && tc.random() < policeShare / (policeShare + ambShare)
          emergency = isPolice ? 'police' : 'ambulance'
          if (emergency === 'ambulance') m = drawable(ready.get('van')) ?? m
          else if (emergency === 'police') m = patrolCar() ?? m
          activeEmergencyCount++
        }
        const paint = emergency ? -1 : pickCivilianPaint(m, tc.random, tc.random)
        if (taken(tc.P.x, tc.P.z, tc.P.tx, tc.P.tz, m.long / 2 + 40, m.wide / 2, 2, true, spawnY)) continue
        // The cap, for a car that turns in (`turn`) as for every other that joins: at `want` it takes another's place, or is not made.
        if (joins && tc.traffic.length >= want && !giveUpOne(view)) break
        const seedId = tc.ids + 1
        const prof = driverProfile(seedId, m.kind, emergency)
        const c = tc.vehicles.alloc({
          id: tc.ids++, model: m, paint, kind: 'traffic', seed: seedId,
          lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
          occupant: m.kind === 'robotaxi' ? 'none' : 'seated',
          x: tc.P.x, y: 0, z: tc.P.z, heading: 0, pitch: 0, v: limit(r) * prof.speedBias * (0.5 + tc.random() * 0.4),
        })
        c.road = r; c.prev = null; c.next = null; c.lane = lane; c.s = s
        c.hold = null; c.stuck = 0; c.lidarAngle = tc.random() * Math.PI * 2
        c.profile = prof; c.emergency = emergency
        tc.setSirenFlag(c, emergency === 'ambulance')
        c.exit = turn?.exit
        c.next = exitOf(c, r) ?? choose(r, m.kind)
        pose(c, true)
        tc.traffic.push(c)
        if (joins && !turn) short[k]--
        if (any && ++made >= FILL_CARS) return false
      }
    }
    if (any) fill.fill(0)
    return true
  }

  /** A car that backs up to end a standoff, or stands aside after it: nobody gives way to it. */
  const standsAside = (c: Car) => (c.backing ?? 0) > 0 || (c.givesWay ?? 0) > tc.simTimeNow()

  /** Whether a standing car stands there because of `c`, down the file of cars it waits for: `c` would wait for it for good. */
  const standsFor = (o: Car, c: Car): boolean => {
    if (o.v >= 2) return false
    for (let w = o.waitsOn, n = 0; w && n < 64; w = w.waitsOn, n++) if (w === c) return true
    return false
  }

  // ── Who comes against a car that turns across (drivingSide-aware & spatially indexed via trafficGrid) ──
  const oncoming = (c: Car, r: Road, ax: number, az: number, jx: number, jz: number): Car | undefined => {
    const checkCandidate = (oCar: Car | null | undefined): boolean => {
      if (!oCar || oCar === c || isEvicted(oCar.lifecycle) || oCar.kind !== 'traffic' || !oCar.road) return false
      if (standsAside(oCar)) return false
      const or = oCar.road
      if (or.b === r.b && or !== r) {
        along(or.p, or.cum, or.len, tc.Q)
        if (tc.Q.tx * ax + tc.Q.tz * az > -0.7) return false
        const left = or.len - oCar.s!
        if (left > 60 + oCar.v * 4 || (oCar.v < 2 && (left > 25 || (oCar.stood ?? 0) > 8))) return false
        if (oCar.next && turning(or, oCar.next) === tc.sideSign) return false
        return !standsFor(oCar, c)
      }
      if (oCar.prev && oCar.prev.b === r.b && oCar.s! < 70 && (oCar.v >= 2 || oCar.s! <= oCar.model.long / 2)) {
        along(oCar.prev.p, oCar.prev.cum, oCar.prev.len, tc.Q)
        if (tc.Q.tx * ax + tc.Q.tz * az > -0.7 || turning(oCar.prev, or) === tc.sideSign) return false
        return !standsFor(oCar, c)
      }
      return false
    }
    const oncomingRange = Math.max(450, 60 + tc.maxTrafficSpeed * 4 + 160)
    if (oncomingRange > 2400) {
      for (let i = 0; i < tc.traffic.length; i++) {
        if (checkCandidate(tc.traffic[i])) return tc.traffic[i]
      }
      return undefined
    }
    const count = tc.trafficGrid.queryRadius(jx, jz, oncomingRange, tc.trIdxScratch)
    for (let k = 0; k < count; k++) {
      const oCar = tc.vehicles.records[tc.trIdxScratch[k]]
      if (oCar && checkCandidate(oCar)) return oCar
    }
    return undefined
  }

  // ── Scheduled buses & trolleybuses ──
  const busSpawn = (view: View, any: boolean, t: number) => {
    if (tc.placeConfig.trafficDensity <= 0) return
    if (!any && Math.abs(t - tc.busLooked) < 0.5) return
    tc.busLooked = t
    const hour = ((tc.o.hour() % 24) + 24) % 24, eye = view.eye
    for (const p of busPieces) {
      const [from, to] = p.hours
      if (!((hour >= from && hour < to) || (hour + 24 >= from && hour + 24 < to))) continue
      const m = ready.get(p.kind)
      if (!m) continue
      const { here, end: s0 } = busRoutes.of(p)
      if (!here.length) continue
      const offset = chance(p.seed, 1) * p.apart, moved = (t * 70 + offset) % p.apart
      let onAt = 0
      for (let at = moved; at < s0; at += p.apart) {
        while (onAt + 1 < here.length && here[onAt + 1].s0 <= at) onAt++
        const on = here[onAt].s0 <= at ? here[onAt] : null
        if (!on || at - on.s0 > on.r.len || roadHeld(on.r.key)) continue
        const s = at - on.s0, lane = on.r.lanes - 1
        lanePoint(on.r, lane, s, tc.P)
        const d = Math.hypot(tc.P.x - eye[0], tc.P.z - eye[2])
        if (d > TRAFFIC_DRIVEN || (!any && (d < 1200 || !unseen(tc.P.x, tc.P.z, view)))) continue
        if (!open(on.r)) continue
        if (tc.traffic.some((c) => c.route?.piece === p && Math.hypot(c.x - tc.P.x, c.z - tc.P.z) < p.apart / 2)) continue
        if (tc.traffic.some((c) => c.road === on.r && c.lane === lane && Math.abs(c.s! - s) < 150)) continue
        const bsg = tc.o.land.ground_at(Math.round(tc.P.x), Math.round(tc.P.z))
        const bby = bridgeSurfaceAt(on.r, tc.P.x, tc.P.z)
        if (bby <= -1_000_000 && bsg <= -25) continue
        const busY = bby > -1_000_000 ? bby : bsg + 1
        if (taken(tc.P.x, tc.P.z, tc.P.tx, tc.P.tz, m.long / 2 + 40, m.wide / 2, 2, true, busY) || (any && wouldAppear(tc.P.x, busY, tc.P.z, TRANSIT_DRAWN))) continue
        const id = tc.ids++
        const c = tc.vehicles.alloc({
          id, model: m, paint: -1, kind: 'traffic', seed: tc.ids,
          lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
          occupant: 'seated',
          x: tc.P.x, y: 0, z: tc.P.z, heading: 0, pitch: 0, v: limit(on.r) * 0.5,
        })
        c.road = on.r; c.prev = null; c.next = null; c.lane = lane; c.s = s
        c.hold = null; c.stuck = 0; c.route = { piece: p, i: on.i, served: s }
        c.next = nextOf(c, on.r)
        pose(c, true)
        tc.traffic.push(c)
      }
    }
  }

  // ── Multi-service robotaxi charging depots ──
  return {
    releaseParkedSlot, stationFactorAt, maxStationFactor, carModels, mixOf,
    isSolidBuildingMat, isBarrierAt, isLateralPathClearOfWalls, open, ensureProfile,
    roadLookup, leadsToClosedTunnel, leadsToDeadEnd, isImmediateTunnelMouth,
    loadJunctions, raceWay, raceNode, marshalled, turning, raceMarshal,
    roadHeld, civilHeld, asphaltAt, choose, alongLine, exitOf, nextOf, settleAhead, place, pose,
    limit, unseen, testAxis, obbOverlap, taken, parkedFill, park,
    spawn, laneInto, standsAside, standsFor, oncoming, busSpawn,
  }
}

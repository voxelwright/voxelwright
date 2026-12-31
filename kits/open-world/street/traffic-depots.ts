// Robotaxi depot orchestration, AI obstacle queries, road placement, retirement, and U-turns.
import type { View } from '../../../engine/page/march.ts'
import type { Piece } from '../../../engine/page/pieces.ts'
import { nearestRoads } from '../../../engine/page/nearest-roads.ts'
import { buildStationBorns, type RobotaxiService } from '../../../engine/page/robotaxi.ts'
import { driverProfile, type EmergencyKind, type ObstacleBox } from '../../../engine/page/traffic-ai.ts'
import { BODY_SPAWN, mark } from '../../../engine/page/pace-probe.ts'
import {
  BRAKE,
  GATHER,
  GRID,
  TRAFFIC_RETIRE,
  cellKeyOf,
  type Car,
  type Model,
  type Road,
} from './types.ts'
import { YAW_RATE_MAX, turnAboutAngle } from './lane-path.ts'
import { isEntryHeld, isEvicted, vehicleDepotOf } from './vehicles.ts'
import { mulQ, turnOf } from './models-render.ts'
import { HEAD_FRONT, PUT_RINGS, type DepotState, type TrafficShared } from './traffic-state.ts'

export function createTrafficDepots(tc: TrafficShared) {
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
  const onRobotaxiModelReady = (built: Model) => {
    const depot = tc.depotByService.get(built.id)
    if (depot) depot.model = built
  }

  const smoothWaypoints = (ctrl: [number, number][]): { pts: [number, number][]; cum: number[] } => {
    const pts: [number, number][] = []
    if (ctrl.length < 2) return { pts: ctrl, cum: [0] }
    pts.push(ctrl[0])
    for (let i = 1; i < ctrl.length - 1; i++) {
      const a = ctrl[i - 1], b = ctrl[i], c = ctrl[i + 1]
      const p0: [number, number] = [a[0] + (b[0] - a[0]) * 0.65, a[1] + (b[1] - a[1]) * 0.65]
      const p2: [number, number] = [b[0] + (c[0] - b[0]) * 0.35, b[1] + (c[1] - b[1]) * 0.35]
      for (let k = 0; k <= 5; k++) {
        const t = k / 5, u = 1 - t
        pts.push([u * u * p0[0] + 2 * u * t * b[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * b[1] + t * t * p2[1]])
      }
    }
    pts.push(ctrl[ctrl.length - 1])
    const cum: number[] = [0]
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    return { pts, cum }
  }
  const sampleDepotPath = (pts: [number, number][], cum: number[], s: number): { x: number; z: number; heading: number } => {
    const total = cum[cum.length - 1] || 1
    const sc = Math.max(0, Math.min(total, s))
    let lo = 0, hi = cum.length - 1
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= sc) lo = m; else hi = m }
    const segLen = Math.max(1e-4, cum[hi] - cum[lo]), f = (sc - cum[lo]) / segLen
    const x = pts[lo][0] + (pts[hi][0] - pts[lo][0]) * f, z = pts[lo][1] + (pts[hi][1] - pts[lo][1]) * f
    const ptAt = (at: number): [number, number] => {
      const a = Math.max(0, Math.min(total, at))
      let i0 = 0, i1 = cum.length - 1
      while (i1 - i0 > 1) { const m = (i0 + i1) >> 1; if (cum[m] <= a) i0 = m; else i1 = m }
      const fl = (a - cum[i0]) / Math.max(1e-4, cum[i1] - cum[i0])
      return [pts[i0][0] + (pts[i1][0] - pts[i0][0]) * fl, pts[i0][1] + (pts[i1][1] - pts[i0][1]) * fl]
    }
    const pA = ptAt(sc - 8), pB = ptAt(sc + 8)
    const heading = Math.atan2(pB[1] - pA[1], pB[0] - pA[0])
    return { x, z, heading }
  }
  const exitPathFor = (st: RobotaxiService['station'], bayIdx: number) => {
    const b = st.bays[bayIdx], tw = st.toWorld
    const ctrl: [number, number][] = [
      tw(b.u, b.w), tw(b.u * 0.45, b.w - 4.6), tw(3.2, Math.min(b.w - 6.8, -10.5)),
      tw(4.6, -13.5), tw(4.6, -18.5), tw(4.9, -24.5), tw(5.4, -29.5),
    ]
    return smoothWaypoints(ctrl)
  }
  const enterPathFor = (st: RobotaxiService['station'], bayIdx: number, fromX?: number, fromZ?: number) => {
    const b = st.bays[bayIdx], tw = st.toWorld
    const turnW = b.w + 5.8
    const ctrl: [number, number][] = [
      fromX !== undefined && fromZ !== undefined ? [fromX, fromZ] : tw(-5.0, -29.5),
      tw(-4.8, -24.5), tw(-4.6, -18.5), tw(-3.6, -11.5),
      tw(-1.2, Math.min(turnW, 14.5)), tw(b.u * 0.72, Math.min(turnW, 15.2)),
      tw(b.u, b.w + 3.2), tw(b.u, b.w),
    ]
    return smoothWaypoints(ctrl)
  }
  const attachToCityRoad = (c: Car): boolean => {
    let bestR: Road | null = null, bestS = 0, bestLane = 0, bestD = 260
    const fx = Math.cos(c.heading), fz = Math.sin(c.heading)
    for (let gx = Math.floor((c.x - 300) / GRID); gx <= Math.floor((c.x + 300) / GRID); gx++) {
      for (let gz = Math.floor((c.z - 300) / GRID); gz <= Math.floor((c.z + 300) / GRID); gz++) {
        for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) {
          if (!tc.open(r) || r.len < 60) continue
          for (let lane = 0; lane < r.lanes; lane++) {
            for (let s = 20; s <= r.len - 25; s += 20) {
              lanePoint(r, lane, s, tc.P)
              const d = Math.hypot(tc.P.x - c.x, tc.P.z - c.z)
              const alignPenalty = (tc.P.tx * fx + tc.P.tz * fz) < -0.5 ? 65 : 0
              if (d + alignPenalty < bestD) { bestD = d + alignPenalty; bestR = r; bestS = s; bestLane = lane }
            }
          }
        }
      }
    }
    if (!bestR) return false
    c.road = bestR; c.s = bestS; c.lane = bestLane; c.prev = null; c.next = tc.choose(bestR, c.model.kind)
    c.kind = 'traffic'; c.stuck = 0; c.held = 0; c.v = Math.max(c.v, 22)
    tc.vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
    tc.pose(c)
    tc.traffic.push(c)
    return true
  }
  const spawnDepotRobotaxi = (depot: DepotState, bayIdx: number, phase: 'charging' | 'exiting' | 'entering', now: number, progress = 0): Car => {
    const st = depot.service.station
    const b = st.bays[bayIdx]
    const [bx, bz] = st.toWorld(b.u, b.w)
    const path = phase === 'exiting' ? exitPathFor(st, bayIdx) : phase === 'entering' ? enterPathFor(st, bayIdx) : { pts: [[bx, bz] as [number, number]], cum: [0] }
    const total = path.cum[path.cum.length - 1] || 0
    const s = total * progress
    let x = bx, z = bz, heading = b.heading
    if (phase !== 'charging') {
      const sp = sampleDepotPath(path.pts, path.cum, s)
      x = sp.x; z = sp.z; heading = sp.heading
    }
    const id = tc.ids++
    const c = tc.vehicles.alloc({
      id, model: depot.model!, paint: -1, kind: phase === 'charging' ? 'parked' : 'traffic', seed: tc.ids,
      lifecycle: { kind: 'depot', depot: { serviceId: depot.service.id, phase, bay: bayIdx, until: now + 9 + tc.random() * 18, pts: path.pts, cum: path.cum, s } },
      occupant: 'none',
      x, y: 0, z, heading, pitch: 0, v: phase === 'charging' ? 0 : 28,
    })
    c.lidarAngle = tc.random() * Math.PI * 2
    settle(c)
    tc.indexVehicleImmediate(c)
    tc.depotCars.push(c)
    return c
  }
  const hideDepot = (depot: DepotState) => {
    const sp = depot.pieces
    if (!depot.shown && !sp.gantry) return
    depot.shown = false
    sp.gantry?.destroy(); sp.gantry = null
    sp.mascot?.destroy(); sp.mascot = null
    sp.northCanopy?.destroy(); sp.northCanopy = null
    sp.southCanopy?.destroy(); sp.southCanopy = null
    sp.pavilion?.destroy(); sp.pavilion = null
    sp.inGate?.destroy(); sp.inGate = null
    sp.outGate?.destroy(); sp.outGate = null
    sp.inGatePosts?.destroy(); sp.inGatePosts = null
    sp.outGatePosts?.destroy(); sp.outGatePosts = null
    for (let i = 0; i < sp.chargers.length; i++) { sp.chargers[i]?.destroy(); sp.chargers[i] = null; sp.chargerActive[i] = false }
    for (const b of sp.bollards) b.destroy()
    sp.bollards.length = 0
  }
  const hideStations = () => { for (const depot of tc.depots) hideDepot(depot) }

  // ── Shared obstacle & scratch buffers for drive() / depotStep() / tramsDrive() ──
  const pushPedPt = (x: number, z: number, idx: number) => {
    let pt = tc.pedPtPool[idx]
    if (!pt) { pt = [x, z]; tc.pedPtPool[idx] = pt }
    else { pt[0] = x; pt[1] = z }
    tc.pedPts.push(pt)
  }
  const isOffLane = (c: Car) => !!(c.overtake || Math.abs(c.overtakeShift ?? 0) > 4 || Math.abs(c.laneShift ?? 0) > 4)

  const queryLocalAiObstacles = (x: number, z: number, radius: number): ObstacleBox[] => {
    const n = tc.aiObstacleGrid.queryRadius(x, z, radius, tc.aiObIdxScratch)
    tc.aiObScratch.length = 0
    for (let k = 0; k < n; k++) tc.aiObScratch.push(tc.aiObstacles[tc.aiObIdxScratch[k]])
    return tc.aiObScratch
  }

  const pushAiObstacle = (ob: ObstacleBox) => {
    const idx = tc.aiObstacles.length
    tc.aiObstacles.push(ob)
    const r = Math.max(ob.halfL, ob.halfW) + 8
    tc.aiObstacleGrid.insertCircle(idx, ob.x, ob.z, r)
  }

  const depotStep = (dt: number, view: View) => {
    if (dt <= 0) return
    const now = tc.simTimeNow()
    for (const depot of tc.depots) {
      if (!depot.model) continue
      const st = depot.service.station, sid = depot.service.id
      const dist = Math.hypot(view.eye[0] - st.cx, view.eye[2] - st.cz)
      if (dist > st.drawReach) {
        for (let i = tc.depotCars.length - 1; i >= 0; i--) {
          if (vehicleDepotOf(tc.depotCars[i].lifecycle)?.serviceId === sid) {
            const dc = tc.depotCars[i]
            tc.depotCars.splice(i, 1)
            tc.freeVehicle(dc)
          }
        }
        continue
      }
      if (tc.placeConfig.trafficDensity <= 0) continue
      const own = tc.depotCars.filter((c) => vehicleDepotOf(c.lifecycle)?.serviceId === sid)
      if (!own.length) {
        spawnDepotRobotaxi(depot, 0, 'charging', now + 12)
        spawnDepotRobotaxi(depot, 1, 'charging', now + 24)
        spawnDepotRobotaxi(depot, 3, 'charging', now + 18)
        spawnDepotRobotaxi(depot, 5, 'charging', now + 30)
        spawnDepotRobotaxi(depot, 4, 'exiting', now, 0.28)
        spawnDepotRobotaxi(depot, 2, 'entering', now, 0.16)
        depot.lastSpawn = now
      }
      const ownNow = tc.depotCars.filter((c) => vehicleDepotOf(c.lifecycle)?.serviceId === sid)
      const occupiedBays = new Set(ownNow.map((c) => vehicleDepotOf(c.lifecycle)!.bay))
      const hasExiting = ownNow.some((c) => vehicleDepotOf(c.lifecycle)!.phase === 'exiting')
      const hasEntering = ownNow.some((c) => vehicleDepotOf(c.lifecycle)!.phase === 'entering')
      if (!hasEntering && occupiedBays.size < Math.max(1, st.bays.length - 1) && now - depot.lastSpawn > 8) {
        const freeBays = st.bays.filter((b) => !occupiedBays.has(b.id))
        const [ix, iz] = st.inRoad
        const nOb = tc.obstacleGrid.queryRadius(ix, iz, 80, tc.obIdxScratch)
        let clear = true
        for (let k = 0; k < nOb; k++) {
          const ob = tc.obstacles[tc.obIdxScratch[k]]
          if (Math.hypot(ob.x - ix, ob.z - iz) < 65) { clear = false; break }
        }
        if (freeBays.length && clear) {
          const pickBay = freeBays[Math.floor(tc.random() * freeBays.length)]
          spawnDepotRobotaxi(depot, pickBay.id, 'entering', now, 0)
          occupiedBays.add(pickBay.id)
          depot.lastSpawn = now
        }
      }
      for (let i = tc.depotCars.length - 1; i >= 0; i--) {
        const c = tc.depotCars[i], d = vehicleDepotOf(c.lifecycle)
        if (!d || d.serviceId !== sid) continue
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (d.phase === 'charging' ? 1.2 : 4.6)
        if (isEntryHeld(c.lifecycle)) { c.v = 0; tc.syncVehicle(c); continue }
        if (d.phase === 'charging') {
          c.v = 0
          if (now >= d.until && !hasExiting && !tc.depotCars.some((o2) => o2 !== c && vehicleDepotOf(o2.lifecycle)?.serviceId === sid && vehicleDepotOf(o2.lifecycle)?.phase === 'exiting')) {
            const p = exitPathFor(st, d.bay)
            d.phase = 'exiting'; d.pts = p.pts; d.cum = p.cum; d.s = 0; c.kind = 'traffic'
          }
          continue
        }
        const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        let gap = Infinity
        const nOb = tc.obstacleGrid.queryRadius(c.x, c.z, 170, tc.obIdxScratch)
        for (let k = 0; k < nOb; k++) {
          const ob = tc.obstacles[tc.obIdxScratch[k]]
          if (ob.car === c) continue
          const dx = ob.x - c.x, dz = ob.z - c.z
          if (Math.abs(dx) > 160 || Math.abs(dz) > 160) continue
          const ahead = dx * hx + dz * hz, across = Math.abs(dx * hz - dz * hx)
          if (ahead <= 0 || ahead > 150 || across > c.model.wide * 0.55 + ob.wide + 3) continue
          const g = ahead - c.model.long / 2 - ob.long
          if (g < gap) gap = g
        }
        const total = d.cum[d.cum.length - 1] || 1
        const remain = total - d.s
        const cruise = d.phase === 'entering' && remain < 45 ? Math.max(14, remain * 0.65) : 34
        const vWant = gap < 14 ? 0 : gap < 45 ? cruise * ((gap - 14) / 31) : cruise
        c.v += Math.max(-BRAKE * 1.4, Math.min(GATHER * 0.9, (vWant - c.v) * 2.4)) * dt
        c.v = Math.max(0, c.v)
        d.s += c.v * dt
        if (d.s >= total) {
          if (d.phase === 'entering') {
            const b = st.bays[d.bay]
            const [bx, bz] = st.toWorld(b.u, b.w)
            c.x = bx; c.z = bz; c.heading = b.heading; c.v = 0; c.kind = 'parked'
            d.phase = 'charging'; d.until = now + 12 + tc.random() * 16
            depot.arrivals++
            settle(c)
            tc.syncVehicle(c)
          } else {
            const [x, z] = d.pts[d.pts.length - 1]
            c.x = x; c.z = z; c.v = 0; d.s = total
            if (now >= (d.retryRoadAt ?? 0)) {
              if (attachToCityRoad(c)) { tc.depotCars.splice(i, 1); depot.departures++ }
              else { d.retryRoadAt = now + 0.5; settle(c); tc.syncVehicle(c) }
            }
          }
          continue
        }
        const sp = sampleDepotPath(d.pts, d.cum, d.s)
        c.x = sp.x; c.z = sp.z; c.heading = sp.heading
        settle(c)
        tc.syncVehicle(c)
      }
    }
  }

  const showStations = (view: View, dt: number) => {
    for (const depot of tc.depots) {
      if (!depot.model) continue
      const st = depot.service.station, sid = depot.service.id, sp = depot.pieces
      const dist = Math.hypot(view.eye[0] - st.cx, view.eye[2] - st.cz)
      if (dist > st.drawReach) { hideDepot(depot); continue }
      const B = (depot.borns ??= buildStationBorns(depot.service))
      const eastQ = turnOf(HEAD_FRONT, st.eastHeading, 0)
      const westQ = turnOf(HEAD_FRONT, st.eastHeading + Math.PI, 0)
      const placeStatic = (cur: Piece | null, born: import('../../../engine/page/told.ts').Born, uM: number, wM: number, q: [number, number, number, number], cellSize: number, yAdd = -0.2): Piece => {
        const p = cur ?? tc.o.pieces.add(born, true)
        const [wx, wz] = st.toWorld(uM, wM)
        p.pos = [wx, feetAt(wx, wz) + yAdd, wz]
        p.rot = q
        p.cell = cellSize
        return p
      }
      const [gx, gz] = st.toWorld(0, -18.5)
      const gy = feetAt(gx, gz) - 0.2
      sp.gantry = placeStatic(sp.gantry, B.gantry, 0, -18.5, eastQ, 1)
      depot.mascotAngle = (depot.mascotAngle + dt * 1.15) % (Math.PI * 2)
      if (!sp.mascot) sp.mascot = tc.o.pieces.add(B.mascot, true)
      sp.mascot.pos = [gx, gy + 65.5, gz]
      sp.mascot.rot = mulQ(eastQ, [0, Math.sin(depot.mascotAngle / 2), 0, Math.cos(depot.mascotAngle / 2)])
      sp.mascot.cell = 0.5
      sp.northCanopy = placeStatic(sp.northCanopy, B.canopy, -12.4, 2.0, eastQ, 1)
      sp.southCanopy = placeStatic(sp.southCanopy, B.canopy, 12.4, 2.0, westQ, 1)
      sp.pavilion = placeStatic(sp.pavilion, B.pavilion, 0, 23.5, eastQ, 1)
      for (let i = 0; i < st.bays.length; i++) {
        const b = st.bays[i]
        const active = tc.depotCars.some((c) => { const d = vehicleDepotOf(c.lifecycle); return d?.serviceId === sid && d.bay === b.id && d.phase === 'charging' })
        if (!sp.chargers[i] || sp.chargerActive[i] !== active) {
          sp.chargers[i]?.destroy()
          sp.chargers[i] = tc.o.pieces.add(active ? B.chargerActive : B.chargerIdle, true)
          sp.chargerActive[i] = active
        }
        placeStatic(sp.chargers[i], active ? B.chargerActive : B.chargerIdle, b.row === 'north' ? -13.9 : 13.9, b.w, b.row === 'north' ? eastQ : westQ, 0.5)
      }
      const inGatePt = st.toWorld(-4.6, -15.8)
      const outGatePt = st.toWorld(4.6, -15.8)
      const nearGate = (pt: readonly [number, number]) => {
        for (const c of tc.depotCars) if (vehicleDepotOf(c.lifecycle)?.phase !== 'charging' && Math.hypot(c.x - pt[0], c.z - pt[1]) < 95) return true
        const nTr = tc.trafficGrid.queryRadius(pt[0], pt[1], 80, tc.trIdxScratch)
        for (let k = 0; k < nTr; k++) { const c = tc.vehicles.records[tc.trIdxScratch[k]]; if (c && c.kind === 'traffic' && !isEvicted(c.lifecycle) && Math.hypot(c.x - pt[0], c.z - pt[1]) < 75) return true }
        const f = tc.o.feet()
        if (f && Math.hypot(f[0] - pt[0], f[2] - pt[1]) < 65) return true
        for (const t of tc.o.alive.things) { const w = tc.o.alive.where(t); if (w && Math.hypot(w.at[0] - pt[0], w.at[2] - pt[1]) < 85) return true }
        return false
      }
      const liftK = 1 - Math.exp(-dt * 5.2)
      depot.inGateLift += ((nearGate(inGatePt) ? 1.35 : 0) - depot.inGateLift) * liftK
      depot.outGateLift += ((nearGate(outGatePt) ? 1.35 : 0) - depot.outGateLift) * liftK
      sp.inGatePosts = placeStatic(sp.inGatePosts, B.gatePosts, -1.65, -15.8, westQ, 0.5)
      sp.outGatePosts = placeStatic(sp.outGatePosts, B.gatePosts, 1.65, -15.8, eastQ, 0.5)
      if (!sp.inGate) sp.inGate = tc.o.pieces.add(B.gateArm, true)
      const [igx, igz] = st.toWorld(-1.85, -15.8)
      const igy = feetAt(igx, igz) - 0.2
      sp.inGate.pos = [igx, igy + 10.6, igz]
      sp.inGate.rot = mulQ(westQ, [-Math.sin(depot.inGateLift / 2), 0, 0, Math.cos(depot.inGateLift / 2)])
      sp.inGate.cell = 0.5
      if (!sp.outGate) sp.outGate = tc.o.pieces.add(B.gateArm, true)
      const [ogx, ogz] = st.toWorld(1.85, -15.8)
      const ogy = feetAt(ogx, ogz) - 0.2
      sp.outGate.pos = [ogx, ogy + 10.6, ogz]
      sp.outGate.rot = mulQ(eastQ, [-Math.sin(depot.outGateLift / 2), 0, 0, Math.cos(depot.outGateLift / 2)])
      sp.outGate.cell = 0.5
      const bollardPts: [number, number][] = [[-14.5, -18.5], [14.5, -18.5], [-16.5, -9.5], [16.5, -9.5], [-16.5, 16.5], [16.5, 16.5], [-13.5, 22.0], [13.5, 22.0]]
      while (sp.bollards.length < bollardPts.length) sp.bollards.push(tc.o.pieces.add(B.bollard, true))
      for (let i = 0; i < bollardPts.length; i++) placeStatic(sp.bollards[i], B.bollard, bollardPts[i][0], bollardPts[i][1], eastQ, 0.5)
      depot.shown = true
    }
  }

  // ── Placing a vehicle on a road (spawnEmergency, spawnRacer) ──
  const putOnRoad = (
    m: Model,
    opts: { at?: readonly [number, number]; roadKey?: string; lane?: number; s?: number; hidden?: boolean; minDist?: number },
    role: EmergencyKind | undefined,
    dress: (c: Car) => void,
  ): Car | null => {
    const refX = opts.at ? opts.at[0] : (tc.lastEye ? tc.lastEye[0] : 0)
    const refZ = opts.at ? opts.at[1] : (tc.lastEye ? tc.lastEye[2] : 0)
    const wantHidden = Boolean(opts.hidden)
    const minDist = opts.minDist ?? 600
    const riding = wantHidden && tc.o.alive.riding ? tc.o.alive.where(tc.o.alive.riding) : null
    const feet = wantHidden && !riding ? tc.o.feet() : null
    const playerX = riding ? riding.at[0] : feet ? feet[0] : tc.lastEye ? tc.lastEye[0] : refX
    const playerZ = riding ? riding.at[2] : feet ? feet[2] : tc.lastEye ? tc.lastEye[2] : refZ
    const hasPlayerPos = wantHidden && Boolean(riding || feet || tc.lastEye)

    const candidates: Road[] = []
    if (opts.roadKey) {
      const exactRoad = roads.get(opts.roadKey)
      if (!exactRoad) return null
      candidates.push(exactRoad)
    } else {
      nearestRoads({
        k: 48, x: refX, z: refZ, grid: GRID, maxRing: PUT_RINGS, bucket: (gx, gz) => roadGrid.get(cellKeyOf(gx, gz)), all: () => roads.values(),
        ok: (cand) => !(cand.len < 60 || cand.blocked || (cand.tunnel && !cand.excavatedTunnel) || cand.layer < 0 || cand.open === false) &&
          !(wantHidden && tc.roadHeld(cand.key)) && roads.get(cand.key) === cand,
      }, candidates)
    }

    let r: Road | null = null
    let lane = 0
    let s = 0
    const sTries = [0, 0, 0, 0, 0, 0]
    const slotOk = (cand: Road, x: number, z: number, tx: number, tz: number) => {
      if (tc.taken(x, z, tx, tz, m.long / 2 + 10, m.wide / 2 + 1, 2)) return false
      if (!wantHidden) return true
      if (hasPlayerPos && Math.hypot(x - playerX, z - playerZ) < minDist) return false
      if (tc.lastView && !tc.unseen(x, z, tc.lastView)) return false
      if (cand.open === null && tc.o.land.ground_at(Math.round(x), Math.round(z)) <= -25) return false
      return true
    }

    outer: for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci]
      if (!opts.roadKey) {
        tc.probes = Math.max(tc.probes, 2)
        if (!tc.open(cand)) continue
      }
      const baseLane = Math.max(0, Math.min(opts.lane ?? 0, cand.lanes - 1))
      const laneCount = opts.lane !== undefined ? 1 : cand.lanes
      for (let li = 0; li < laneCount; li++) {
        const tryLane = opts.lane !== undefined ? baseLane : (baseLane + li) % cand.lanes
        const s0 = opts.s !== undefined ? Math.max(5, Math.min(cand.len - 10, opts.s)) : Math.min(cand.len * 0.25, 60)
        sTries[0] = s0
        sTries[1] = Math.max(10, s0 - 75)
        sTries[2] = Math.min(cand.len - 20, s0 + 75)
        sTries[3] = cand.len * 0.5
        sTries[4] = Math.max(10, cand.len * 0.15)
        sTries[5] = Math.min(cand.len - 20, cand.len * 0.85)
        for (let si = 0; si < sTries.length; si++) {
          const tryS = Math.max(5, Math.min(cand.len - 10, sTries[si]))
          if (si > 0 && tryS === sTries[0]) continue
          lanePoint(cand, tryLane, tryS, tc.P)
          if (slotOk(cand, tc.P.x, tc.P.z, tc.P.tx, tc.P.tz)) {
            r = cand
            lane = tryLane
            s = tryS
            break outer
          }
        }
      }
    }
    if (!r) return null
    const seedId = tc.ids + 1
    const prof = driverProfile(seedId, m.kind, role)
    const c = tc.vehicles.alloc({
      id: tc.ids++, model: m, paint: -1, kind: 'traffic', seed: seedId,
      lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
      occupant: m.kind === 'robotaxi' ? 'none' : 'seated',
      x: tc.P.x, y: 0, z: tc.P.z, heading: 0, pitch: 0,
      v: tc.limit(r) * prof.speedBias * 0.75,
    })
    c.road = r; c.prev = null; c.next = null; c.lane = lane; c.s = s
    c.hold = null; c.stuck = 0; c.profile = prof
    dress(c)
    c.next = tc.nextOf(c, r)
    tc.pose(c, true)
    tc.traffic.push(c)
    if (c.racer !== undefined || c.emergency) mark(BODY_SPAWN)
    return c
  }

  const retireOrRemove = (c: Car, i: number, view: View, d: number): boolean => {
    if (d > TRAFFIC_RETIRE || tc.unseen(c.x, c.z, view)) {
      tc.letGo(c); tc.traffic.splice(i, 1); tc.freeVehicle(c); return true
    }
    if (c.racer !== undefined) return false
    tc.letGo(c)
    tc.vehicles.transition(c, { kind: 'retiring' })
    c.v = 0
    c.stuck = 0
    c.holdStall = 0
    c.wait = 'queue'
    c.waitReason = undefined
    c.retireClearS = 0
    c.overlapTime = 0
    tc.syncVehicle(c)
    return false
  }

  const startUTurn = (c: Car, back: Road, backLane: number, ns: number, view: View) => {
    const fromX = c.x, fromZ = c.z, fromHeading = c.heading
    c.prev = null; c.road = back; c.s = ns; c.v = 0; c.lane = backLane
    c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0; c.route = undefined
    if (c.macro && tc.streetMacro) tc.streetMacro.detoured(c.macro)
    c.next = c.macro ? tc.nextOf(c, back) : tc.choose(back, c.model.kind)
    c.stuck = 0; c.holdStall = 0; c.blockedAheadTime = 0
    tc.letGo(c)
    // Where it joins the other side is where it is drawn once it drives there: the turn ends in that pose, not beside it.
    c.passed = undefined; c.plan = undefined; c.bendRate = 0; c.steerYawVel = 0
    tc.settleAhead(c)
    tc.place(c)
    const toX = c.x, toZ = c.z, toHeading = c.heading
    if (tc.unseen(fromX, fromZ, view) && tc.unseen(toX, toZ, view)) {
      tc.vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
      tc.pose(c)
    } else {
      const uturn = { fromX, fromZ, fromHeading, toX, toZ, toHeading, t: 0, dur: 1.8 }
      // The heading eases in and out, so it turns at most half as fast again as on average.
      uturn.dur = Math.max(1.8, 1.5 * Math.abs(turnAboutAngle(uturn)) / YAW_RATE_MAX)
      tc.vehicles.transition(c, { kind: 'uturn', uturn })
      c.x = fromX; c.z = fromZ; c.heading = fromHeading
      c.wait = 'queue'
      tc.syncVehicle(c)
    }
  }

  // ── Main traffic simulation step (O(N) via SpatialHashGrid) ──
  return {
    onRobotaxiModelReady, smoothWaypoints, sampleDepotPath, exitPathFor,
    enterPathFor, attachToCityRoad, spawnDepotRobotaxi, hideDepot,
    hideStations, pushPedPt, isOffLane, queryLocalAiObstacles,
    pushAiObstacle, depotStep, showStations, putOnRoad, retireOrRemove,
    startUTurn,
  }
}

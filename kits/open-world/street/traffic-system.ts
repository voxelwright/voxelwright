// Data-Oriented Traffic, Parked, Depot, Rail, Wake/Crash & Entry Simulation System (#1497 Unit 2).
import { createCarsBetween } from './between-steps.ts'
import type { View } from '../../../engine/page/march.ts'
import type { LocalLightSink } from '../../../engine/page/lights.ts'
import type { Thing } from '../../../engine/page/living.ts'
import { type Footprint } from '../../../engine/page/hud-enter.ts'
import { huskStreet } from '../../../engine/page/husk-car.ts'
import { chance, type Shock } from '../../../engine/page/residents.ts'
import { cycleAt, lightFor } from '../../../engine/sf-walks.mjs'
import { ROBOTAXI_SERVICES } from '../../../engine/page/robotaxi.ts'
import {
  createDetourCache,
  driverProfile,
  MARKED_PATROL,
  emitEmergencyFlashers,
  type DetourGraph,
  type EmergencyEmitter,
  type EmergencyKind,
  type ObstacleBox,
  type PedestrianNearMissCue,
  type TrafficAiStats,
} from '../../../engine/page/traffic-ai.ts'
import type { MacroArchetype } from '../../../engine/page/junction-graph.ts'
import { BODY_SPAWN, mark } from '../../../engine/page/pace-probe.ts'
import {
  CABLE_SPEED,
  CYCLE,
  GRID,
  HOLD_SEEN,
  LANE_CELLS,
  TRAFFIC_DRIVEN,
  TRAFFIC_RETIRE,
  CAR_DRAWN,
  FILL_WAIT_MS,
  LANDING_OVER,
  LANDING_SIDE,
  ROUTE_KEYS,
  carName,
  cellKeyOf,
  type BusPiece,
  type Car,
  type EjectedDriver,
  type GridSlot,
  type Line,
  type Model,
  type NearMiss,
  type Road,
  type SignalledLine,
  type Street,
  type StreetMacroStats,
  type StreetOptions,
  type StreetPlaceConfig,
  type TrafficObstacle,
  type TramLine,
  type VehicleHoldableLifecycle,
  type Waking,
} from './types.ts'
import {
  VF_SIREN_ACTIVE,
  isDriven,
  isThrown,
  isEntryHeld,
  isEvicted,
  isLanding,
  isWaking,
  unwrapLifecycle,
  vehicleDepotOf,
  vehicleRtStuckOf,
  vehicleThingOf,
  vehicleToDriveOf,
  type VehicleTable,
} from './vehicles.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import {
  along,
  clearOfSlots,
  footprintOn,
  laneGrid,
  lifeSquareBox,
  onLine,
  raceLineIndex,
  roadBefore,
  roadUnder,
} from './geometry.ts'
import type { SquareRecord, StreetWorldGraph } from './world-graph.ts'
import { type StreetModelsRender } from './models-render.ts'
import {
  createTrafficShared, RACE_BORE_REACH, STEP, type TrafficSystemHooks,
} from './traffic-state.ts'
export type { TrafficSystemHooks } from './traffic-state.ts'
import { createTrafficSpawn } from './traffic-spawn.ts'
import { createTrafficWake } from './traffic-wake.ts'
import { createCarsToStrike, createDrawnCars } from './drawn-cars.ts'
import { createTrafficDepots } from './traffic-depots.ts'
import { createTrafficDrive } from './traffic-drive.ts'
import { createTrafficTransit } from './traffic-transit.ts'
import { createTrafficReactive } from './traffic-reactive.ts'

const MOUTH = 22, MOUTH_EASE = 120
/**
 * How far a car is under the roof of a tunnel (0 to 1), for its low beams (lights.ts `beamUnderSky`, #3120). Only a road
 * marked `excavatedTunnel` has a roof traffic drives under, and its line is the bore itself, ending within 2.2 m of each
 * mouth; the open approaches are other roads. It comes in over 12 m from there, a second's drive, so no beam pops.
 */
function tunnelCover(c: Car): number {
  if (!c.road?.excavatedTunnel) return 0
  const s = c.s ?? 0, t = Math.max(0, Math.min(1, (Math.min(s, c.road.len - s) - MOUTH) / MOUTH_EASE))
  return t * t * (3 - 2 * t)
}

export function createTrafficSystem(
  o: StreetOptions,
  placeConfig: StreetPlaceConfig,
  vehicles: VehicleTable,
  world: StreetWorldGraph,
  models: StreetModelsRender,
  hooks: TrafficSystemHooks,
) {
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
  } = world
  const {
    ready,
    drawable,
    patrolCar,
    strobesOn,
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
  } = models

  const tc = createTrafficShared(o, placeConfig, vehicles, world, models, hooks)
  const {
    parked, gone, living, pending, carByThing, coarseCars,
    traffic, depotCars, cables, trams, showcase, ejectedDrivers,
    allVehicleGrid, trafficGrid, obstacleGrid, aiObstacleGrid, liveVehicleGrid, pedNearMissGrid,
    aiStats, nearMissCues, pedNearMissCool, craters, looks, crashShocks, hornQueue,
    nearMissAt, wakeLags, holds, P, Q, W,
    heldRoads, racers, depots, depotByService, obstacles, aiObstacles, emitters,
    stalledPerRoad, aliveBoxes, liveEntries, timetables, lightsDone, lightsSeen, cableLive,
    activeCongested, detourCache,
  } = tc

  const simTimeNow = () => hooks.getSimTime()
  const simMs = () => simTimeNow() * 1000
  const random = () => { tc.rng ^= tc.rng << 13; tc.rng ^= tc.rng >>> 17; tc.rng ^= tc.rng << 5; return (tc.rng >>> 0) / 4294967296 }

  // ── Helper to sync pose & free vehicles cleanly through VehicleTable ──
  const syncVehicle = (c: Car) => {
    vehicles.syncPose(c)
    tc.vehicleGridDirty = true
  }
  const indexVehicleImmediate = (c: Car) => {
    vehicles.syncPose(c)
    if (!tc.vehicleGridDirty) {
      const r = Math.max(c.model.long, c.model.wide) * 0.5 + 16
      allVehicleGrid.insertCircle(c.slotIdx, c.x, c.z, r)
    }
  }
  const ensureAllVehicleGrid = () => {
    if (!tc.vehicleGridDirty) return
    allVehicleGrid.clear()
    const count = vehicles.activeCount
    const slotsArr = vehicles.activeSlots
    const xs = vehicles.x
    const zs = vehicles.z
    const hls = vehicles.halfL
    const hws = vehicles.halfW
    for (let i = 0; i < count; i++) {
      const slot = slotsArr[i]
      const r = (hls[slot] > hws[slot] ? hls[slot] : hws[slot]) + 16
      allVehicleGrid.insertCircle(slot, xs[slot], zs[slot], r)
    }
    tc.vehicleGridDirty = false
  }
  const freeVehicle = (c: Car) => {
    const toDriveCb = vehicleToDriveOf(c.lifecycle) ?? pending.get(c)?.toDrive
    pending.delete(c)
    hide(c)
    vehicles.free(c.handle)
    tc.vehicleGridDirty = true
    toDriveCb?.(null)
  }
  const setSirenFlag = (c: Car, active: boolean) => {
    vehicles.setFlag(c, VF_SIREN_ACTIVE, active)
  }
  const hasSirenActive = (c: Car): boolean => Boolean(c.emergency && vehicles.hasFlag(c, VF_SIREN_ACTIVE))

  // ── Lifecycle mutation helpers ──
  const setDrivingFlags = (c: Car, queued: boolean, blockedByObstruction?: boolean, resolvingBlock?: boolean) => {
    const inner = unwrapLifecycle(c.lifecycle)
    if (inner.kind === 'driving') {
      inner.queued = queued
      if (blockedByObstruction !== undefined) inner.blockedByObstruction = blockedByObstruction
      if (resolvingBlock !== undefined) inner.resolvingBlock = resolvingBlock
    }
  }
  const wrapEntryHold = (c: Car, hold: boolean) => {
    if (c.lifecycle.kind === 'evicted') return
    if (hold) {
      if (c.lifecycle.kind !== 'entry_hold') {
        vehicles.transition(c, { kind: 'entry_hold', prev: c.lifecycle })
      }
    } else if (c.lifecycle.kind === 'entry_hold') {
      vehicles.transition(c, c.lifecycle.prev)
    }
  }
  const letGo = (c: Car) => { for (const [n, h] of holds) { h.delete(c); if (!h.size) holds.delete(n) } }
  tc.simTimeNow = simTimeNow; tc.simMs = simMs; tc.random = random
  tc.syncVehicle = syncVehicle; tc.indexVehicleImmediate = indexVehicleImmediate
  tc.ensureAllVehicleGrid = ensureAllVehicleGrid; tc.freeVehicle = freeVehicle
  tc.setSirenFlag = setSirenFlag; tc.hasSirenActive = hasSirenActive
  tc.setDrivingFlags = setDrivingFlags; tc.wrapEntryHold = wrapEntryHold; tc.letGo = letGo

  Object.assign(tc, createTrafficSpawn(tc))
  Object.assign(tc, createTrafficWake(tc))
  Object.assign(tc, createTrafficDepots(tc))
  Object.assign(tc, createTrafficDrive(tc))
  Object.assign(tc, createTrafficTransit(tc))
  Object.assign(tc, createTrafficReactive(tc))

  const onEvictSquare = (name: string, rec: SquareRecord, bounds: [number, number, number, number]) => {
    const [sx0, sz0, sx1, sz1] = bounds
    if (craters.length) {
      let cw = 0
      for (let i = 0; i < craters.length; i++) {
        const cr = craters[i]
        if (cr.x >= sx0 && cr.x <= sx1 && cr.z >= sz0 && cr.z <= sz1) continue
        craters[cw++] = cr
      }
      craters.length = cw
    }
    for (const idx of rec.slotIdxs) {
      const pc = parked.get(idx)
      if (pc) {
        const th = vehicleThingOf(pc.lifecycle)
        if (th && th === o.alive.riding) {
          markSlotTaken(pc.slotKey)
          pc.slot = undefined
          parked.delete(idx)
        } else {
          pending.delete(pc)
          if (th) tc.sleep(pc)
          parked.delete(idx)
          if (!isEvicted(pc.lifecycle)) freeVehicle(pc)
        }
      }
      gone.delete(idx)
    }
    for (const c of [...pending.keys()]) {
      if (c.square === name) {
        pending.delete(c)
        freeVehicle(c)
      }
    }
    timetables.clear(); tc.cableBases.clear()
    detourCache.map.clear(); activeCongested.clear(); tc.activeBlockedSig = ''
    pedNearMissCool.clear()
    models.trimFaces()
    models.trimEvictedFineKept()
  }

  const onGraphChanged = () => {
    tc.cableBases.clear()
    timetables.clear()
    tc.cableDirty = true
    tc.cableWarmIdx = 0
    tc.cableWarmLeft = 0
  }

  // ── Per-frame orchestrator called from Street.frame ──
  const policeCarsPool: { id: number; x: number; y: number; z: number; heading: number; v: number }[] = []

  /** Whether the eye is still so high over the ground that no car is drawn: an arrival comes down from over the city. */
  const aloft = (eye: readonly number[]) => {
    // (Ground that is not in yet is taken for the lowest there is.)
    return eye[1] - Math.max(0, o.land.ground_at(Math.round(eye[0]), Math.round(eye[2]))) > CAR_DRAWN
  }
  /** Where the first cars are put about: the player's body when the eye is still on its way down to it, else the eye. */
  const landingView = (view: View): View => {
    const feet = o.feet(), eye = view.eye
    if (!feet || eye[1] - feet[1] < LANDING_OVER || Math.hypot(feet[0] - eye[0], feet[2] - eye[2]) > LANDING_SIDE) return view
    return { ...view, eye: [feet[0], feet[1], feet[2]] }
  }

  /** The traffic's steps and the frames between them: how long ago the last one was, seconds. */
  const between = createCarsBetween(syncVehicle)
  let sinceDrive = 0

  /** One frame. `drives`: it is the traffic's turn to be stepped; in the others it goes on as it went (between-steps.ts). */
  const stepFrame = (simDt: number, view: View, lap: (name: string) => void, solverPending: boolean, drives = true) => {
    const eye = view.eye
    tc.probes = tc.parkFilled ? 8 : 48
    if (tc.filled) tc.fillAsked = -Infinity
    if (tc.lastEye && Math.hypot(eye[0] - tc.lastEye[0], eye[2] - tc.lastEye[2]) > 1500) {
      const kept = traffic.filter((c) => (c.racer !== undefined || c.macro !== undefined) && Math.hypot(c.x - eye[0], c.z - eye[2]) < TRAFFIC_DRIVEN)
      const keptSet = new Set(kept)
      for (const c of traffic) if (!keptSet.has(c)) freeVehicle(c)
      for (const c of depotCars) freeVehicle(c)
      traffic.length = 0; depotCars.length = 0; traffic.push(...kept)
      tc.forgetTrams(); holds.clear(); tc.filled = tc.parkFilled = tc.arriving = tc.busesIn = tc.carsIn = false; tc.parkAt = -Infinity; tc.spawnAt = -Infinity; world.wantedAt = -Infinity
    }
    tc.lastEye = [eye[0], eye[1], eye[2]]
    tc.lastView = view
    tc.park(eye, o.hour())
    lap('park')
    // The first cars may stand in view, the later ones may not: they wait for the streets about the player, not for the first of them.
    // Somebody who comes down from over the city gets them while the eye is still too high for one to be drawn, about their body.
    const from = tc.filled && !tc.arriving ? view : landingView(view), landing = from !== view
    if (tc.filled && !landing) tc.arriving = false
    if (!tc.filled && roads.size && ready.size && tc.fillAsked === -Infinity && (landing || !aloft(eye))) tc.fillAsked = performance.now()
    const known = tc.filled || world.settledAbout(from.eye[0], from.eye[2], TRAFFIC_DRIVEN) || performance.now() - tc.fillAsked > FILL_WAIT_MS
    const routesLaid = tc.world.layRoutes(ROUTE_KEYS)
    if (roads.size && ready.size) tc.parkFilled = true
    if (roads.size && ready.size && known && (tc.filled ? simDt > 0 && !landing : landing || !aloft(eye))) {
      if (tc.filled) { tc.spawn(view, false); if (routesLaid) tc.busSpawn(view, false, o.clock()) } else {
        tc.probes = 400
        if (landing) tc.arriving = true
        // The buses first, if their lines are laid: they are drawn from further up. The cars come over some frames, and wait for no bus.
        if (!tc.busesIn && routesLaid) { tc.busSpawn(from, true, o.clock()); tc.busesIn = true }
        tc.carsIn ||= tc.spawn(from, true, landing)
        tc.filled = tc.carsIn && tc.busesIn
      }
    }
    lap('spawn')
    // (Until the eye is down, who is out of reach is judged from the player it comes down to.)
    sinceDrive += simDt
    if (drives) {
      between.before(traffic)
      tc.drive(sinceDrive, tc.arriving ? from : view, o.clock())
      between.after(traffic, sinceDrive)
      sinceDrive = 0
    } else between.goOn(traffic, sinceDrive)
    lap('drive')
    tc.depotStep(simDt, view)
    lap('depot')
    tc.tramsDrive(simDt, view, o.clock(), !trams.length)
    lap('trams')
    tc.cableCars(simDt, o.clock(), view)
    lap('cables')
    tc.stepEjectedDrivers(simDt)
    const feet = o.feet()
    if (o.onPass) {
      const listener = feet ?? eye
      const listen = Boolean(feet) && simDt > 0
      for (const car of traffic) tc.passBy(car, listener, listen && !vehicleThingOf(car.lifecycle)?.alive)
      for (const tram of trams) tc.passBy(tram, listener, listen)
      for (const cable of cables) tc.passBy(cable, listener, listen)
    }
    lap('feet')
    tc.shaken(view)
    lap('shaken')
    tc.reactiveDrive(simDt, solverPending)
    lap('reactive')
    tc.probe()
    lap('probe')
    for (const [c, how] of pending) void tc.wake(c, how)
    lap('wake')
    tc.reachable(feet)
    lap('reachable')
    tc.offer(feet, view.forward, simDt)
    lap('offer')
    models.stepAutoLamps(performance.now())
    const nowShow = simTimeNow()
    for (const c of parked.values()) show(c, view, nowShow)
    lap('showParked')
    for (const c of traffic) show(c, view, nowShow)
    lap('showTraffic')
    for (const c of depotCars) show(c, view, nowShow)
    lap('showDepot')
    tc.showStations(view, simDt)
    lap('showStation')
    for (const c of cables) show(c, view, nowShow)
    lap('showCables')
    for (const c of trams) show(c, view, nowShow)
    lap('showTrams')
    for (const c of showcase) show(c, view, nowShow)
    lap('showcase')
    for (const c of pending.keys()) show(c, view, nowShow)
    tc.landed(view)
    lap('showPending')
  }

  const hideAllWhenDisabled = () => {
    for (const c of [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams]) hide(c)
    tc.hideStations()
  }

  const reset = () => {
    models.resetAutoLamps()
    for (const c of [...traffic, ...depotCars, ...parked.values(), ...cables, ...pending.keys(), ...showcase, ...models.drawn, ...living]) hide(c)
    showcase.length = 0
    tc.hideStations()
    for (const k of blockedRoads) { const r = roads.get(k); if (r) r.blocked = false }
    blockedRoads.clear()
    craters.length = 0; looks.length = 0; tc.cutsHeard = o.cuts?.length ?? 0
    crashShocks.length = 0; tc.hornPulse = null; hornQueue.length = 0; nearMissAt.clear()
    tc.prevRideId = 0; tc.rideMotion = undefined
    tc.hornWas = false; tc.lastHornPulse = -99; tc.lastTrafficHorn = -99
    tc.stuckHonksStat = 0; tc.lastStuckHorn = -99; tc.lastPedHorn = -99
    aiStats.laneChanges = 0; aiStats.detours = 0; aiStats.sirenYields = 0; aiStats.activeEmergency = 0; aiStats.deadlocksResolved = 0
    detourCache.map.clear(); nearMissCues.length = 0; pedNearMissCool.clear(); activeCongested.clear(); tc.activeBlockedSig = ''
    for (const depot of depots) { depot.inGateLift = 0; depot.outGateLift = 0; depot.lastSpawn = -99; depot.arrivals = 0; depot.departures = 0 }
    tc.crashCountStat = 0; tc.nearMissCountStat = 0; tc.hornResponsesStat = 0; tc.sentAwayStat = 0; tc.brokeStat = 0
    const pendingResolvers: ((t: Thing | null) => void)[] = []
    for (let i = 0; i < vehicles.activeSlots.length; i++) {
      const rec = vehicles.records[vehicles.activeSlots[i]]
      const cb = rec ? vehicleToDriveOf(rec.lifecycle) : undefined
      if (cb) pendingResolvers.push(cb)
    }
    for (const how of pending.values()) {
      if (how.toDrive) pendingResolvers.push(how.toDrive)
    }
    traffic.length = 0; depotCars.length = 0; tc.forgetTrams(); parked.clear(); gone.clear(); takenSlots.clear()
    holds.clear(); living.clear(); cables.length = 0; pending.clear(); ejectedDrivers.length = 0
    tc.heard = o.shocks.length
    vehicles.clear()
    for (const resolve of pendingResolvers) resolve(null)
    obstacleGrid.clear(); aiObstacleGrid.clear(); trafficGrid.clear(); liveVehicleGrid.clear(); pedNearMissGrid.clear(); allVehicleGrid.clear()
    tc.maxTrafficSpeed = 0
    tc.vehicleGridDirty = true
    tc.dropCue()
    o.onEmergencySiren?.(null); o.onWaymoNear?.(null)
    tc.rng = 0x2545f491; tc.filled = tc.parkFilled = tc.arriving = tc.busesIn = tc.carsIn = false; tc.parkAt = -Infinity; tc.spawnAt = -Infinity; world.wantedAt = -Infinity
  }

  // ── Public Street methods backed by TrafficSystem ──

  /** Adds to `into` the roads a line runs along, the way it goes and on its deck where `layers` says. */
  const roadsAlong = (line: ArrayLike<number>, layers: ArrayLike<number> | undefined, into: Set<string>): Set<string> => {
    for (let i = 2; i + 1 < line.length; i += 2) {
      const x0 = line[i - 2], z0 = line[i - 1], len = Math.hypot(line[i] - x0, line[i + 1] - z0) || 1, dx = (line[i] - x0) / len, dz = (line[i + 1] - z0) / len
      const layer = layers ? layers[i / 2 - 1] : undefined
      for (let t = 0; t < len; t += 100) {
        const x = x0 + dx * t, z = z0 + dz * t
        for (const r of roadsNearPoint(x, z, 200)) {
          if (layer !== undefined && r.layer !== layer) continue
          const at = onLine(r, x, z)
          if (at.d > r.lanes * LANE_CELLS * 0.5 + 40 || at.tx * dx + at.tz * dz < 0.7) continue
          into.add(r.key)
        }
      }
    }
    return into
  }

  return {
    parked,
    living,
    pending,
    traffic,
    depotCars,
    cables,
    trams,
    showcase,
    ejectedDrivers,
    crashShocks,
    nearMissCues,
    open: tc.open,
    grantProbes: (minProbes: number) => { tc.probes = Math.max(tc.probes, minProbes) },
    onEvictSquare,
    onGraphChanged,
    onRobotaxiModelReady: tc.onRobotaxiModelReady,
    stepFrame,
    hideAllWhenDisabled,
    dropCue: tc.dropCue,
    reset,
    getHornPulse: () => tc.hornPulse,
    clearHornPulse: () => { tc.hornPulse = null },
    get rng() { return tc.rng },
    set rng(v: number) { if (Number.isInteger(v) && v !== 0) tc.rng = v | 0 },
    get onNearMiss() { return tc.nearMissCb },
    set onNearMiss(fn: ((info: NearMiss) => void) | undefined) { tc.nearMissCb = fn },
    rules: {
      get yieldLeft() { return tc.yieldLeft }, set yieldLeft(v: boolean) { tc.yieldLeft = v },
      get cableLights() { return tc.cableLights }, set cableLights(v: boolean) { tc.cableLights = v; timetables.clear(); tc.cableBases.clear() },
    },
    macro: {
      get ready() { return tc.streetMacro !== null },
      load: tc.loadJunctions,
      route(carId: number, toX: number, toZ: number, archetype?: MacroArchetype) {
        const c = tc.streetMacro ? vehicles.getById(carId) : null
        if (!tc.streetMacro || !c || !c.road || !traffic.includes(c)) return false
        const m = tc.streetMacro.plan(c.macro, carId, c.road, toX, toZ, archetype ?? (c.emergency ? 'emergency' : 'commuter'), simMs())
        c.macro = m ?? undefined
        if (m && c.road.len - (c.s ?? 0) > 60) c.next = null
        return m !== null
      },
      clear(carId: number) {
        const c = vehicles.getById(carId)
        if (c) c.macro = undefined
      },
      get router() { return tc.streetMacro?.router ?? null },
      stats(): StreetMacroStats {
        let routed = 0
        for (const c of traffic) if (c.macro) routed++
        const z = { routes: 0, replans: 0, stranded: 0, handoffs: 0, escapes: 0, fallbacks: 0, arrivals: 0, craters: 0, congestedEdges: 0 }
        return { state: tc.macroState, routed, ...(tc.streetMacro?.stats ?? z) }
      },
    },
    trafficAiStats(): TrafficAiStats {
      let activeEm = 0
      for (let i = 0; i < traffic.length; i++) if (hasSirenActive(traffic[i])) activeEm++
      return {
        laneChanges: aiStats.laneChanges,
        detours: aiStats.detours,
        sirenYields: aiStats.sirenYields,
        activeEmergency: activeEm,
        deadlocksResolved: aiStats.deadlocksResolved,
      }
    },
    spawnEmergency(opts: Parameters<Street['spawnEmergency']>[0] = {}) {
      const kind: EmergencyKind = opts.kind ?? 'police'
      const sirenActive = opts.siren ?? true
      const cars = tc.carModels()
      const m = (kind === 'ambulance' ? drawable(ready.get('van')) : patrolCar()) ?? cars[0] ?? robotaxiModels.values().next().value
      if (!m) return null
      const c = tc.putOnRoad(m, opts, kind, (car) => { car.emergency = kind; setSirenFlag(car, sirenActive) })
      if (!c) return null
      aiStats.activeEmergency = traffic.filter((t2) => hasSirenActive(t2)).length
      return { id: c.id, kind, x: c.x, y: c.y, z: c.z, heading: c.heading, road: c.road!.key, sirenActive }
    },
    spawnRacer(opts: Parameters<Street['spawnRacer']>[0]) {
      const cars = tc.carModels()
      const m = opts.model ? drawable(ready.get(opts.model)) : drawable(ready.get('coupe')) ?? drawable(ready.get('saloon')) ?? cars[0]
      if (!m) return null
      const [x, z] = opts.at
      if (opts.hidden && tc.lastEye && Math.hypot(x - tc.lastEye[0], z - tc.lastEye[2]) > TRAFFIC_DRIVEN) return null
      if (opts.hidden && tc.lastView && !tc.unseen(x, z, tc.lastView)) return null
      const given = opts.road ? roads.get(opts.road) : undefined
      const near = roadsNearPoint(x, z, 300)
      const onLayer = opts.layer !== undefined && !tc.o.ignoreRacerLayers ? near.filter((r) => r.layer === opts.layer) : near
      const under = given
        ? { road: given, s: opts.s ?? onLine(given, x, z).s, right: onLine(given, x, z).right, against: false }
        : roadUnder(onLayer.length ? onLayer : near, x, z, Math.cos(opts.heading), Math.sin(opts.heading), laneOff)
      if (!under || under.against) return null
      const r = under.road
      tc.probes = Math.max(tc.probes, 2)
      if (!tc.open(r)) return null
      let lane = opts.lane ?? 0
      if (opts.lane === undefined) { let best = Infinity; for (let l = 0; l < r.lanes; l++) { const d = Math.abs(laneOff(r, l) - under.right); if (d < best) { best = d; lane = l } } }
      lane = Math.max(0, Math.min(lane, r.lanes - 1))
      const s = Math.max(5, Math.min(r.len - 10, under.s))
      lanePoint(r, lane, s, P)
      if (opts.hidden && tc.taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 10, m.wide / 2 + 1, 2)) return null
      const named = opts.variant !== undefined ? m.variants.findIndex((v) => v.name === opts.variant) : -1
      const paint = named >= 0 ? named : opts.paint !== undefined && opts.paint >= 0 && opts.paint < m.variants.length ? opts.paint : -1
      const c = tc.putOnRoad(m, { roadKey: r.key, lane, s }, opts.emergency, (car) => {
        const v = Math.max(0, opts.speed ?? 0)
        car.racer = v; car.v = v; car.paint = paint
        if (v > tc.maxTrafficSpeed) tc.maxTrafficSpeed = v
        if (opts.emergency) { car.emergency = opts.emergency; setSirenFlag(car, true) }
        if (opts.line && opts.line.length >= 4) car.racerLine = opts.line
      })
      return c ? { id: c.id, x: c.x, y: c.y, z: c.z, heading: c.heading, road: c.road!.key, paints: m.variants.length } : null
    },
    racerGrid(at: readonly [number, number], heading: number, n: number): { slots: GridSlot[]; against: boolean } | null {
      const idx = world.index
      if (!idx) return null
      for (const name of Object.keys(idx.life)) {
        const b = lifeSquareBox(name)
        if (at[0] < b[0] - 400 || at[0] > b[2] + 400 || at[1] < b[1] - 400 || at[1] > b[3] + 400) continue
        const heldSq = squares.get(name)
        if (heldSq !== 'held' && heldSq !== 'failed') return null
      }
      const near = roadsNearPoint(at[0], at[1], 400)
      if (!near.length) return null
      const under = roadUnder(near.filter((r) => !r.blocked && !(r.tunnel && !r.excavatedTunnel) && r.layer >= 0), at[0], at[1], Math.cos(heading), Math.sin(heading), laneOff)
      if (!under) return null
      const before = (r: Road) => roadBefore(r, (under.against ? roadsFrom.get(r.b) : roadsTo.get(r.a)) ?? [], under.against)
      let unmade = false
      const road = (x: number, z: number) => { if (o.land.ground_at(Math.round(x), Math.round(z)) <= -25) unmade = true; return tc.asphaltAt(x, z) }
      const parkedNear = (x: number, z: number) => {
        const out: { x: number; z: number; yaw: number }[] = []
        for (let gx = Math.floor((x - 60) / GRID); gx <= Math.floor((x + 60) / GRID); gx++) {
          for (let gz = Math.floor((z - 60) / GRID); gz <= Math.floor((z + 60) / GRID); gz++) {
            for (const i of slotGrid.get(cellKeyOf(gx, gz)) ?? []) { const p = slots.get(i); if (p) out.push(p) }
          }
        }
        return out
      }
      const gridSlots = laneGrid(under.road, under.s, n, laneOff, before, under.against, (x, z, h) => footprintOn(x, z, h, road) && clearOfSlots(x, z, h, parkedNear(x, z)))
      return gridSlots.length && !unmade ? { slots: gridSlots, against: under.against } : null
    },
    holdGrid(grid: Parameters<Street['holdGrid']>[0]): readonly string[] {
      heldRoads.clear()
      if (!grid || !grid.slots.length) return []
      const front = grid.slots[0]
      for (const g of grid.slots) heldRoads.add(g.road)
      let r = roads.get(front.road), left = grid.ahead - (r ? (grid.against ? front.s : r.len - front.s) : 0)
      const nodes = new Set<number>()
      while (r) {
        heldRoads.add(r.key)
        nodes.add(grid.against ? r.a : r.b)
        if (left <= 0) break
        const on: Road | null = roadBefore(r, (grid.against ? roadsTo.get(r.a) : roadsFrom.get(r.b)) ?? [], !grid.against)
        if (!on || heldRoads.has(on.key)) break
        r = on
        left -= r.len
      }
      for (const g of grid.slots) { const gr = roads.get(g.road); if (gr) nodes.add(grid.against ? gr.a : gr.b) }
      for (const node of nodes) for (const out of roadsFrom.get(node) ?? []) heldRoads.add(out.key)
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.macro || !c.road || !heldRoads.has(c.road.key)) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
      }
      return [...heldRoads]
    },
    holdLine(line: ArrayLike<number> | null, layers?: ArrayLike<number>): readonly string[] {
      heldRoads.clear()
      if (!line || line.length < 4) return []
      roadsAlong(line, layers, heldRoads)
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || !c.road || !heldRoads.has(c.road.key)) continue
        if (tc.lastView && tc.lastEye && !tc.unseen(c.x, c.z, tc.lastView) && Math.hypot(c.x - tc.lastEye[0], c.z - tc.lastEye[2]) < HOLD_SEEN) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
      }
      return [...heldRoads]
    },
    restage(line: ArrayLike<number> | null, layers?: ArrayLike<number>): number {
      let gone = 0
      for (const c of [...living]) {
        const thing = vehicleThingOf(c.lifecycle)
        if (!thing || !isThrown(c.lifecycle) || o.alive.riding === thing) continue
        tc.sleep(c)
        gone++
      }
      // Struck a moment ago, its body still being made: freed now, `wake` puts the body away when it comes.
      for (const [c, how] of [...pending]) {
        if (!how.push || how.toDrive || vehicleToDriveOf(c.lifecycle) || isEntryHeld(c.lifecycle)) continue
        freeVehicle(c)
        gone++
      }
      if (!line || line.length < 4) return gone
      const along = roadsAlong(line, layers, new Set<string>())
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.emergency || !c.road || !along.has(c.road.key)) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
        gone++
      }
      return gone
    },
    raceTraffic(race: Parameters<Street['raceTraffic']>[0]): readonly string[] {
      if (!race) { tc.racing = null; return [] }
      const held = new Set<string>()
      const line = race.line
      if (line) {
        for (let i = 0; i + 1 < line.length; i += 2) {
          const x0 = line[i], z0 = line[i + 1], x1 = i + 3 < line.length ? line[i + 2] : x0, z1 = i + 3 < line.length ? line[i + 3] : z0
          const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 100))
          for (let k = 0; k < steps; k++) {
            const x = x0 + ((x1 - x0) * k) / steps, z = z0 + ((z1 - z0) * k) / steps
            for (const r of roadsNearPoint(x, z, RACE_BORE_REACH)) if (r.tunnel || r.excavatedTunnel || r.layer < 0) held.add(r.key)
          }
        }
        for (let pass = 0, grew = held.size > 0; grew && pass < 4; pass++) {
          grew = false
          for (const r of roads.values()) if (!held.has(r.key) && r.next.length > 0 && r.next.every((k) => held.has(k))) { held.add(r.key); grew = true }
        }
      }
      tc.racing = { density: Math.max(0, Math.min(1, race.density)), held, line: line && line.length >= 4 ? raceLineIndex(line) : null, ways: new Map(), nodes: new Map() }
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.macro || !c.road || !held.has(c.road.key) || (tc.lastView && !tc.unseen(c.x, c.z, tc.lastView))) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
      }
      return [...held]
    },
    pace(carId: number, cellsPerSecond: number | null) {
      const c = vehicles.getById(carId)
      if (!c || !traffic.includes(c) || (c.racer === undefined && !c.emergency)) return false
      c.racer = cellsPerSecond === null ? undefined : Number.isFinite(cellsPerSecond) ? Math.max(0, cellsPerSecond) : 0
      if (c.racer !== undefined && c.racer > tc.maxTrafficSpeed) tc.maxTrafficSpeed = c.racer
      syncVehicle(c)
      return true
    },
    setSiren(carId: number, active: boolean) {
      const c = vehicles.getById(carId)
      if (!c) return false
      setSirenFlag(c, active)
      const th = vehicleThingOf(c.lifecycle)
      if (th) th.strobes = active
      if (c.emergency) aiStats.activeEmergency = traffic.filter((t2) => hasSirenActive(t2)).length
      return true
    },
    where(carId: number, out: Float64Array) {
      const c = vehicles.getById(carId)
      if (!c) return false
      if (traffic.includes(c)) {
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.v
        return true
      }
      if (isDriven(c.lifecycle)) {
        const th = vehicleThingOf(c.lifecycle)
        const w = th?.alive ? o.alive.where(th) : null
        if (th && w) {
          out[0] = w.at[0]; out[1] = w.at[1]; out[2] = w.at[2]; out[3] = Math.atan2(w.front[2], w.front[0]); out[4] = Math.abs(th.state?.speed ?? 0)
          return true
        }
      }
      if (pending.has(c) && vehicleToDriveOf(c.lifecycle) && !c.road) {
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.v
        return true
      }
      return false
    },
    drive(carId: number) {
      const c = vehicles.getById(carId)
      if (!c || !traffic.includes(c) || c.racer === undefined || !c.model.motor || vehicleToDriveOf(c.lifecycle) || vehicleThingOf(c.lifecycle)) return Promise.resolve(null)
      return new Promise<Thing | null>((done) => {
        const how: Waking = {
          inside: false,
          push: [Math.cos(c.heading) * c.v, 0, Math.sin(c.heading) * c.v],
          asked: performance.now() / 1000,
          then: (thing) => done(thing),
          toDrive: done,
        }
        pending.set(c, how)
        void tc.wake(c, how)
      })
    },
    spawnDriven(opts: Parameters<Street['spawnDriven']>[0]) {
      const m = drawable(ready.get(opts.model))
      if (!m?.motor) return null
      const [x, y, z] = opts.at
      if (opts.hidden && tc.lastView && !tc.unseen(x, z, tc.lastView)) return null
      const named = opts.variant !== undefined ? m.variants.findIndex((v) => v.name === opts.variant) : -1
      const seed = tc.ids + 1, v = Math.max(0, opts.speed ?? 0)
      const c = vehicles.alloc({
        id: tc.ids++, model: m, paint: named, kind: 'parked', seed,
        lifecycle: { kind: 'parked', slot: -1, fineGround: true },
        occupant: m.kind === 'robotaxi' ? 'none' : 'seated',
        x, y, z, heading: opts.heading, pitch: 0, v,
      })
      c.racer = v
      c.profile = driverProfile(seed, m.kind, opts.emergency)
      if (opts.emergency) { c.emergency = opts.emergency; setSirenFlag(c, true) }
      indexVehicleImmediate(c)
      mark(BODY_SPAWN)
      const body = new Promise<Thing | null>((done) => {
        const how: Waking = {
          inside: false,
          push: [Math.cos(c.heading) * v, 0, Math.sin(c.heading) * v],
          asked: performance.now() / 1000,
          then: (thing) => done(thing),
          toDrive: done,
        }
        pending.set(c, how)
        void tc.wake(c, how)
      })
      return { id: c.id, body }
    },
    release(carId: number) {
      const c = tc.drivenCar(carId)
      if (!c) return false
      const th = vehicleThingOf(c.lifecycle)
      if (!th) return false
      const inner = unwrapLifecycle(c.lifecycle)
      const next: VehicleHoldableLifecycle = inner.kind === 'landing'
        ? { ...inner, forDrive: false, thrown: true, crashedAt: inner.crashedAt ?? simTimeNow() }
        : { kind: 'thrown', thing: th, crashedAt: simTimeNow() }
      vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
      c.going = undefined
      th.parked = true; th.strobes = false
      return true
    },
    remove(carId: number) {
      const c = vehicles.getById(carId)
      if (!c) return false
      const ti = traffic.indexOf(c)
      if (ti < 0) {
        const d = tc.drivenCar(carId) ?? (pending.has(c) && vehicleToDriveOf(c.lifecycle) ? c : undefined)
        if (!d) return false
        const toDriveCb = vehicleToDriveOf(d.lifecycle)
        if (!isDriven(d.lifecycle)) {
          pending.delete(d)
          toDriveCb?.(null)
          freeVehicle(d)
          return true
        }
        const th = vehicleThingOf(d.lifecycle)
        if (th) { carByThing.delete(th); o.alive.vanish(th) }
        living.delete(d)
        freeVehicle(d)
        toDriveCb?.(null)
        return true
      }
      const toDriveCb = vehicleToDriveOf(c.lifecycle)
      if (toDriveCb) { pending.delete(c); toDriveCb(null) }
      letGo(c); traffic.splice(ti, 1); freeVehicle(c)
      if (c.emergency) aiStats.activeEmergency = traffic.filter((t2) => hasSirenActive(t2)).length
      return true
    },
    carOf(thing: Thing) {
      const c = carByThing.get(thing)
      if (!c || vehicleThingOf(c.lifecycle) !== thing) return null
      const roles = c.model.looks[0]?.roles, palette = c.model.looks.length ? paletteOf(c.model, c.paint >= 0 && c.paint < c.model.variants.length ? c.paint : -1, 0) : []
      const at = roles ? roles.indexOf('paint') : -1, coat = at >= 0 ? palette[at] : undefined
      return { model: c.model.id, paint: c.paint >= 0 && c.paint < c.model.variants.length ? c.paint : -1, name: carName(c.model, c.paint).slice(0, 128), ...(coat !== undefined && Number.isInteger(coat) && coat >= 0 ? { coat } : {}), ...(c.emergency ? { emergency: c.emergency } : {}) }
    },
    carOfThing(thingId: number) {
      for (const c of living) if (vehicleThingOf(c.lifecycle)?.id === thingId) return { id: c.id, kind: c.kind, ...(c.emergency ? { emergency: c.emergency } : {}) }
      return null
    },
    entryTargetForThing(thing: Thing) {
      const c = carByThing.get(thing)
      if (!c || vehicleThingOf(c.lifecycle) !== thing) return null
      return tc.makeEntryTarget(c, isDriven(c.lifecycle) || c.occupant === 'seated' ? 'traffic' : 'parked')
    },
    cars(x: number, z: number, r: number) {
      return [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams]
        .filter((c) => Math.hypot(c.x - x, c.z - z) < r)
        .map((c) => ({ id: c.id, kind: c.kind, model: c.model.kind, service: c.model.serviceId ?? '', x: c.x, y: c.y, z: c.z, heading: c.heading, name: carName(c.model, c.paint), v: c.v, living: !!vehicleThingOf(c.lifecycle), wait: c.wait ?? '', stuck: c.stuck ?? 0 }))
    },
    snapshot(x: number, z: number, r: number, distance?: 'extent') {
      const out: ReturnType<Street['snapshot']> = []
      const push = (c: Car) => {
        const th = vehicleThingOf(c.lifecycle)
        const w = isDriven(c.lifecycle) && th?.alive ? o.alive.where(th) : null
        const cx = w ? w.at[0] : c.x, cy = w ? w.at[1] - c.model.size[1] * 0.5 : c.y, cz = w ? w.at[2] : c.z
        const reach = distance === 'extent' ? r + Math.hypot(c.model.long, c.model.wide) / 2 : r
        if (Math.hypot(cx - x, cz - z) >= reach) return
        out.push({
          id: c.id, kind: c.kind, model: c.model.kind, modelId: c.model.id, name: carName(c.model, c.paint),
          x: Math.round(cx * 10) / 10, y: Math.round(cy * 10) / 10, z: Math.round(cz * 10) / 10,
          heading: Math.round((w ? Math.atan2(w.front[2], w.front[0]) : c.heading) * 1000) / 1000,
          v: Math.round((w ? Math.abs(th!.state?.speed ?? 0) : c.v) * 10) / 10,
          long: c.model.long, wide: c.model.wide,
          road: c.road?.key ?? '', lane: c.lane ?? 0, s: Math.round((c.s ?? 0) * 10) / 10,
          wait: c.wait ?? '', ...(c.waitReason ? { waitReason: c.waitReason } : {}), stuck: Math.round((c.stuck ?? 0) * 10) / 10,
          blocked: !!c.road?.blocked, living: !!th,
          emergency: c.emergency,
          ...(c.racer !== undefined ? { racer: true } : {}),
          archetype: c.profile?.archetype,
          laneShift: c.laneShift ? Math.round(c.laneShift * 10) / 10 : undefined,
          sirenYieldShift: c.sirenYieldShift ? Math.round(c.sirenYieldShift * 10) / 10 : undefined,
        })
      }
      for (const c of parked.values()) push(c)
      for (const c of traffic) push(c)
      for (const c of depotCars) push(c)
      for (const c of cables) push(c)
      for (const c of trams) push(c)
      for (const c of living) if (isDriven(c.lifecycle)) push(c)
      return out
    },
    policeCars(x: number, z: number, r: number, out?: { id: number; x: number; y: number; z: number; heading: number; v: number }[]) {
      const dst = out ?? []
      dst.length = 0
      const r2 = r * r
      let poolIdx = 0
      for (let i = 0; i < traffic.length; i++) {
        const c = traffic[i]
        if (c.emergency !== 'police') continue
        const dx = c.x - x, dz = c.z - z
        if (dx * dx + dz * dz >= r2) continue
        let item = policeCarsPool[poolIdx]
        if (!item) { item = { id: 0, x: 0, y: 0, z: 0, heading: 0, v: 0 }; policeCarsPool[poolIdx] = item }
        poolIdx++
        item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading; item.v = c.v
        dst.push(item)
      }
      return dst
    },
    carsToStrike: createCarsToStrike(tc),
    startle(carId: number) {
      const c = vehicles.getById(carId)
      if (!c || c.kind !== 'traffic' || c.racer !== undefined) return false
      // (A shaken car stands for five seconds, traffic-drive.ts: half of them are over.)
      c.shaken = Math.max(c.shaken ?? -Infinity, simTimeNow() - 2.5)
      return true
    },
    pushOutFoot: tc.pushOutFoot,
    raycast: tc.raycast,
    ...createDrawnCars(tc),
    hitCar: tc.hitCar,
    glassAt: tc.glassAt,
    lights(sink: LocalLightSink) {
      if (!hooks.isEnabled()) return
      const nowSec = simTimeNow()
      const husk = huskStreet()
      const emitList = (list: readonly Car[]) => {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]
          if (vehicleThingOf(c.lifecycle) && !isLanding(c.lifecycle)) continue
          if (strobesOn(c)) {
            emitEmergencyFlashers(sink, {
              x: c.x, y: c.y, z: c.z, heading: c.heading, height: c.model.size[1],
              emergency: c.emergency!, sirenActive: true, seed: c.seed,
            }, nowSec)
          }
          const ls = carLampState(c, nowSec)
          if (ls.head <= 0.01 && ls.brake <= 0.04 && ls.hazard <= 0.05) continue
          const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
          const cp = Math.cos(c.pitch), sp = Math.sin(c.pitch)
          sink.addVehicle(
            c.x, c.y, c.z,
            ch * cp, sp, sh * cp,
            -sh, 0, ch,
            -ch * sp, cp, -sh * sp,
            c.model.long * 0.5, c.model.wide * 0.5, c.model.size[1],
            ls.head, ls.brake, 0, ls.hazard, 0, false,
            undefined, husk?.lampAtFor(c.model.id) ?? null, undefined, tunnelCover(c),
          )
        }
      }
      for (const c of living) {
        const th = vehicleThingOf(c.lifecycle)
        // A marked car's lenses flash whoever has it, and its light goes with them. Another police car in the player's hands is lit by living/frame.ts.
        const marked = c.model.id === MARKED_PATROL
        if (!th?.alive || isLanding(c.lifecycle) || !(marked || c.emergency && isDriven(c.lifecycle)) || !strobesOn(c)) continue
        const w = o.alive.where(th)
        if (!w) continue
        emitEmergencyFlashers(sink, { x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], heading: Math.atan2(w.front[2], w.front[0]), height: c.model.size[1], emergency: marked ? 'police' : c.emergency!, sirenActive: true, seed: c.seed }, nowSec, c.emergency === 'police' && th !== o.alive.riding)
      }
      emitList(traffic)
      emitList(depotCars)
      emitList(trams)
      emitList(cables)
    },
    lineup(at: readonly [number, number] | null, heading = 0, gap = 22) {
      for (const c of showcase) freeVehicle(c)
      showcase.length = 0
      if (!at) return []
      let alongDist = 0
      const fx = Math.cos(heading), fz = Math.sin(heading), lx = fz, lz = -fx
      for (const m of models.library.map((c) => drawable(ready.get(c.id))).filter((m): m is Model => !!m)) {
        const id = tc.ids++
        const c = vehicles.alloc({
          id, model: m, paint: -1, kind: 'parked', seed: tc.ids,
          lifecycle: { kind: 'showcase' },
          occupant: 'none',
          x: at[0] + lx * (alongDist + m.wide / 2) - fx * m.long / 2,
          y: 0,
          z: at[1] + lz * (alongDist + m.wide / 2) - fz * m.long / 2,
          heading, pitch: 0, v: 0,
        })
        settle(c)
        indexVehicleImmediate(c)
        showcase.push(c)
        alongDist += m.wide + gap
      }
      return showcase.map((c) => c.model.name)
    },
    cable(x: number, z: number) {
      let best: { in: number; near: number } | null = null
      const t = o.clock()
      for (const l of lines) {
        let at = 0, near = Infinity
        for (let s = 0; s <= l.len; s += 20) { along(l.p, l.cum, s, P); const d = Math.hypot(P.x - x, P.z - z); if (d < near) { near = d; at = s } }
        tc.freshLights(l)
        const { every, base } = tc.departures(l), most = (2 * l.len) / CABLE_SPEED + 300
        for (let n = Math.ceil((t - most - base) / every); n <= Math.floor((t + most - base) / every); n++) {
          const t0 = base + n * every, tt = tc.timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE)
          let lo = 0, hi = tt.length - 1
          if (tt[hi] < at) continue
          while (lo < hi) { const m = (lo + hi) >> 1; if (tt[m] < at) lo = m + 1; else hi = m }
          const wait = t0 + lo * STEP - t
          if (wait < 0) continue
          if (!best || near < best.near - 50 || (Math.abs(near - best.near) <= 50 && wait < best.in)) best = { in: wait, near }
        }
      }
      return best
    },
    audit(seconds: number) {
      const t = o.clock()
      let crossings = 0, red = 0, amber = 0
      const redAt: object[] = []
      for (const l of lines) {
        tc.freshLights(l)
        const { every, base } = tc.departures(l), lights = tc.cableLights ? tc.lightsOf(l as SignalledLine) : tc.lightsOf({ ...l, lights: [] } as SignalledLine)
        for (let n = Math.ceil((t - base) / every); n <= Math.floor((t + seconds - base) / every); n++) {
          const t0 = base + n * every, tt = tc.timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE)
          for (const L of lights) {
            let lo = 0, hi = tt.length - 1
            if (tt[hi] <= L.s) continue
            while (lo < hi) { const m = (lo + hi) >> 1; if (tt[m] <= L.s) lo = m + 1; else hi = m }
            const light = lightFor(junctionOf(L.node), L.dx, L.dz, t0 + lo * STEP)
            crossings++
            if (light === 'red') {
              red++
              if (redAt.length < 4) {
                redAt.push({
                  s: Math.round(L.s), len: Math.round(l.len), left: ((t0 % CYCLE) + CYCLE) % CYCLE, at: lo * STEP, u: Math.round(cycleAt(junctionOf(L.node), t0 + lo * STEP)),
                  before: Array.from(tt.slice(Math.max(0, lo - 12), lo + 2)).map((v) => Math.round(v)), done: lightsDone.has(l),
                  fresh: (() => { const kept = timetables.get(l)?.get(((t0 % CYCLE) + CYCLE) % CYCLE); timetables.get(l)?.delete(((t0 % CYCLE) + CYCLE) % CYCLE); const f = tc.timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE); if (kept) timetables.get(l)!.set(((t0 % CYCLE) + CYCLE) % CYCLE, kept); let i = 0; while (i < f.length - 1 && f[i] <= L.s) i++; return lightFor(junctionOf(L.node), L.dx, L.dz, t0 + i * STEP) })(),
                  lights: lights.filter((M) => Math.abs(M.s - L.s) < 500).map((M) => Math.round(M.s)),
                })
              }
            }
            if (light === 'amber') amber++
          }
        }
      }
      const buses = traffic.filter((c) => c.model.kind === 'bus' || c.model.kind === 'trolley')
      return {
        cable: { lines: lines.length, crossings, red, amber, redAt },
        left: { turns: tc.leftTurns, conflicts: tc.leftConflicts },
        buses: { driving: buses.length, onRoute: buses.filter((c) => c.route && c.route.piece.keys[c.route.i] === c.road!.key).length, trolleys: buses.filter((c) => c.model.kind === 'trolley').length, trolleysWired: buses.filter((c) => c.model.kind === 'trolley' && c.road!.wired).length, stops: tc.busStops, pieces: busPieces.length },
      }
    },
    getRobotaxis() {
      const now = simTimeNow()
      const crowdReact = hooks.getCrowdReactions()
      const shownPeople = hooks.getShownPeople()
      return {
        services: ROBOTAXI_SERVICES.map((s) => ({ id: s.id, name: s.name, badge: s.badge, station: s.station.name })),
        stations: depots.map((depot) => {
          const st = depot.service.station, sid = depot.service.id
          return {
            serviceId: sid, serviceName: depot.service.name, name: st.name,
            cx: st.cx, cz: st.cz, visit: st.visit, bays: st.bays.length,
            occupied: depotCars.filter((c) => { const d = vehicleDepotOf(c.lifecycle); return d?.serviceId === sid && d.phase === 'charging' }).length,
            exiting: depotCars.filter((c) => { const d = vehicleDepotOf(c.lifecycle); return d?.serviceId === sid && d.phase === 'exiting' }).length,
            entering: depotCars.filter((c) => { const d = vehicleDepotOf(c.lifecycle); return d?.serviceId === sid && d.phase === 'entering' }).length,
            arrivals: depot.arrivals, departures: depot.departures, shown: depot.shown,
          }
        }),
        stuck: traffic.filter((c) => Boolean(vehicleRtStuckOf(c.lifecycle))).map((c) => {
          const svc = serviceOf(c)
          const st = vehicleRtStuckOf(c.lifecycle)!
          const hazardPhase = ((now - st.at) * 2.2) % 1
          return { id: c.id, serviceId: svc.id, serviceName: svc.name, kind: st.stuckKind, x: c.x, y: c.y, z: c.z, heading: c.heading, pitch: c.pitch, age: Math.round((now - st.at) * 10) / 10, hazardOn: hazardPhase < 0.65, hazardPhase }
        }),
        reactions: { honks: tc.stuckHonksStat, shouts: crowdReact.shouts, filmers: crowdReact.filmers, yellers: crowdReact.yellers },
        triggerStuck(kind: 'intersection' | 'narrow' = 'intersection', serviceId?: string) {
          const svc = serviceId === undefined ? ROBOTAXI_SERVICES[0] : serviceById.get(serviceId)
          if (!svc) return null
          const svcModel = robotaxiModels.get(svc.id)
          if (!svcModel) return null
          const eye = tc.lastEye ?? [svc.station.cx, 50, svc.station.cz]
          const nowT = simTimeNow()
          const crowdNear = (x: number, y: number, z: number) => {
            let film = 0, yell = 0, filmN = 0, yellN = 0
            for (const p of shownPeople) {
              const q = p as { crossing?: boolean; lod?: number }
              if (p.inCar || p.down || p.flinch || q.crossing || (q.lod ?? 1) > 2 || Math.abs(p.at[1] - y) >= 40) continue
              const dist = Math.hypot(p.at[0] - x, p.at[2] - z)
              if (dist >= 155) continue
              const w = (1 - dist / 155) * (dist < 95 ? 1.8 : 0.85)
              if (chance(p.seed, 71) < 0.54) { film += w; filmN++ }
              else { yell += w; yellN++ }
            }
            const base = Math.min(5, film) + Math.min(5, yell) + 4 * Math.min(3, film, yell)
            return filmN >= 1 && filmN + yellN >= 3 ? base : filmN >= 1 && filmN + yellN >= 2 ? base * 0.6 : base * 0.25
          }
          const slopePenalty = (grade: number) => (kind === 'intersection' ? Math.max(0, Math.abs(grade) - 0.08) * 18000 : 0)
          let target: Car | null = null, bestD = Infinity, bestCrowd = 0
          for (const c of traffic) {
            if (c.model.kind !== 'robotaxi' || !c.road || (c.s ?? 0) < 75) continue
            if (serviceId && c.model.serviceId !== serviceId) continue
            if (kind === 'intersection' && (c.lane ?? 0) !== 0) continue
            const ok = kind === 'intersection' ? busyJunction(c.road.b) && c.road.len - c.s! < 120 : (c.road.lanes === 1 || (c.road.flags & 4) !== 0)
            const d = Math.hypot(c.x - eye[0], c.z - eye[2])
            if (!ok || vehicleRtStuckOf(c.lifecycle) || d >= 850) continue
            const crowd = crowdNear(c.x, c.y, c.z), rank = d * 0.35 + 3600 / (1 + crowd) + slopePenalty(c.pitch)
            if (rank < bestD) { bestD = rank; bestCrowd = crowd; target = c }
          }
          if (!target || bestCrowd < 9) {
            let bestR: Road | null = null, bestS = 0, bestRd = bestD
            for (let gx = Math.floor((eye[0] - 950) / GRID); gx <= Math.floor((eye[0] + 950) / GRID); gx++) {
              for (let gz = Math.floor((eye[2] - 950) / GRID); gz <= Math.floor((eye[2] + 950) / GRID); gz++) {
                for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) {
                  tc.probes = Math.max(tc.probes, 2)
                  if (!tc.open(r) || r.len < 130) continue
                  const match = kind === 'intersection' ? busyJunction(r.b) : (r.lanes === 1 || (r.flags & 4) !== 0)
                  if (!match) continue
                  const sOpts = kind === 'intersection'
                    ? [Math.max(85, r.len - 45), Math.max(85, r.len - 75), Math.max(60, r.len - 24)]
                    : [r.len * 0.5, r.len * 0.35, r.len * 0.65]
                  let chosenS = -1
                  for (let si = 0; si < sOpts.length; si++) {
                    const sCand = sOpts[si]
                    lanePoint(r, 0, sCand, P)
                    const d = Math.hypot(P.x - eye[0], P.z - eye[2])
                    if (d >= 950 || traffic.some((c) => Math.hypot(P.x - c.x, P.z - c.z) < (svcModel.long + c.model.long) / 2 + 4)) continue
                    chosenS = sCand; break
                  }
                  if (chosenS < 0) continue
                  const d = Math.hypot(P.x - eye[0], P.z - eye[2])
                  const py = feetAt(P.x, P.z)
                  const grade = (feetAt(P.x + P.tx * 35, P.z + P.tz * 35) - feetAt(P.x - P.tx * 35, P.z - P.tz * 35)) / 70
                  const rank = d * 0.35 + 3600 / (1 + crowdNear(P.x, py, P.z)) + slopePenalty(grade) + 60
                  if (rank < bestRd) { bestRd = rank; bestR = r; bestS = chosenS }
                }
              }
            }
            if (bestR) {
              const id = tc.ids++
              target = vehicles.alloc({
                id, model: svcModel, paint: -1, kind: 'traffic', seed: tc.ids,
                lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
                occupant: 'none',
                x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
              })
              target.road = bestR; target.prev = null; target.next = tc.choose(bestR, 'robotaxi'); target.lane = 0; target.s = bestS; target.hold = null; target.stuck = 0; target.lidarAngle = 0
              tc.pose(target)
              indexVehicleImmediate(target)
              traffic.push(target)
            }
          }
          if (!target) return null
          const tr = target.road!, ts = target.s!, tl = target.lane ?? 0
          const cars = tc.carModels()
          const sleekCars = cars.filter((m) => m.id !== 'suv')
          const pool = sleekCars.length ? sleekCars : cars
          for (const backOff of [68, 138]) {
            if (!pool.length || ts <= backOff + 6) continue
            const sFollow = ts - backOff
            const takenSpot = traffic.some((c) => c !== target && c.road === tr && c.lane === tl && Math.abs(c.s! - sFollow) < 52)
            if (takenSpot) continue
            const followerM = pool[Math.floor(random() * pool.length)]
            const fid = tc.ids++
            const follower = vehicles.alloc({
              id: fid, model: followerM, paint: followerM.variants.length ? Math.floor(random() * followerM.variants.length) : -1,
              kind: 'traffic', seed: tc.ids,
              lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
              occupant: 'seated',
              x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
            })
            follower.road = tr; follower.prev = null; follower.next = tc.choose(tr, followerM.kind); follower.lane = tl; follower.s = sFollow
            follower.hold = null; follower.stuck = 0; follower.annoyedAt = 2.2; follower.laneChangeCoolAt = nowT + 4.8
            tc.pose(follower)
            indexVehicleImmediate(follower)
            traffic.push(follower)
          }
          const actualSvc = serviceOf(target)
          for (const other of traffic) {
            if (other !== target && vehicleRtStuckOf(other.lifecycle) && Math.hypot(other.x - target.x, other.z - target.z) < 450) {
              vehicles.transition(other, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
              other.rtCool = nowT + 25
            }
          }
          target.v = 0
          vehicles.transition(target, { kind: 'robotaxi_stuck', stuck: { stuckKind: kind, at: nowT - 1.2, until: nowT + 35, stutter: nowT + 3.5, microEnd: 0, nextChime: nowT + 4.8 } })
          target.rtCool = 0
          syncVehicle(target)
          o.onRobotaxiAudio?.({ kind: 'stuck', at: [target.x, target.y + 11, target.z] })
          return { id: target.id, serviceId: actualSvc.id, serviceName: actualSvc.name, kind, x: target.x, y: target.y, z: target.z, heading: target.heading }
        },
      }
    },
    getStatsForCount() {
      return {
        craters: craters.length,
        inLanes: tc.inLanes,
        signStops: tc.signStops,
      }
    },
    getDebugInfo(laps: Record<string, number>) {
      const tracked = new Set<Car>([...parked.values(), ...traffic, ...depotCars, ...cables, ...trams, ...pending.keys(), ...showcase, ...living])
      let orphanedDrawn = 0
      for (const c of models.drawn) if (!tracked.has(c)) orphanedDrawn++
      return {
        laps: Object.fromEntries(Object.entries(laps).map(([k, v]) => [k, Math.round(v * 100) / 100])),
        pending: [...pending.keys()].map((c) => ({ name: carName(c.model, c.paint), waking: isWaking(c.lifecycle), thing: Boolean(vehicleThingOf(c.lifecycle)) })),
        living: living.size,
        parked: parked.size,
        drawn: models.drawn.size,
        orphanedDrawn,
        takenSlots: takenSlots.size,
        heldSquares: [...world.squareRecords.keys()],
        wakeLag: tc.wakeLag,
        soaVehicles: vehicles.activeCount,
        reactive: { sentAway: tc.sentAwayStat, raceWrecks: tc.raceWrecksStat, raceWreckShoves: tc.raceWreckShoves, raceWrecksCleared: tc.raceWrecksCleared, broke: tc.brokeStat, crashes: tc.crashCountStat, nearMisses: tc.nearMissCountStat, hornResponses: tc.hornResponsesStat, crashLiving: tc.activeCrashLiving() },
        faces: [...models.faces.entries()].map(([k, v]) => `${k}:${v === 'asked' ? 'asked' : 'made'}`),
        asking: models.asking,
        busRoadsLaid: world.busRoutes.count.lookups,
      }
    },
  }
}

export type TrafficSystem = ReturnType<typeof createTrafficSystem>

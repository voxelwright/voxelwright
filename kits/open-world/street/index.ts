// Data-oriented Street simulation orchestrator and public entry point (#1497 Unit 2).
// Connects `VehicleTable`, `PedTable`, `SpatialHashGrid`, `createWorldGraph`,
// `createModelsRender`, `createPedSystem`, and `createTrafficSystem`, driven by
// `PlaceManifest` / `StreetPlaceConfig`.
import { cycleAt, lightFor, phaseOf } from '../../../engine/sf-walks.mjs'
import { LINE_CLEAR, resolveStreetPlaceConfig, type Street, type StreetOptions } from './types.ts'
import { VehicleTable, vehicleRtStuckOf } from './vehicles.ts'
import { along } from './geometry.ts'
import { createWorldGraph } from './world-graph.ts'
import { createModelsRender, rotate, turnOf } from './models-render.ts'
import { createPedSystem, type PedSystem } from './ped-system.ts'
import { createTrafficSystem, type TrafficSystem } from './traffic-system.ts'
import { createTurns } from '../../../engine/page/turns.ts'

export {
  // Generational entity handles
  HANDLE_GEN_SHIFT,
  HANDLE_INDEX_MASK,
  HANDLE_MAX_GEN,
  INVALID_PED_HANDLE,
  INVALID_VEHICLE_HANDLE,
  makePedHandle,
  makeVehicleHandle,
  pedHandleGen,
  pedHandleIndex,
  vehicleHandleGen,
  vehicleHandleIndex,
  type PedHandle,
  type VehicleHandle,
  // PlaceManifest config resolution & scaling
  DEFAULT_STREET_PLACE_CONFIG,
  resolveStreetPlaceConfig,
  scaledRingCaps,
  speedInPlaceUnit,
  speedKmhFromCells,
  type StreetPlaceConfig,
  type StreetPlaceInput,
  type StreetPlaceOverrides,
  // Vehicle lifecycle union & types
  VEHICLE_LIFECYCLE_TAG,
  type Car,
  type CrowdAiStats,
  type CrowdShout,
  type DepotRouteState,
  type GridSlot,
  type Ground,
  type LaneRoad,
  type MacroCar,
  type NearMiss,
  type ParkSlotRoad,
  type RaceLine,
  type RobotaxiStuckState,
  type Street,
  type StreetCarHit,
  type StreetCrash,
  type StreetMacroStats,
  type StreetOptions,
  type StreetStreamBudget,
  type TrafficDriverCabin,
  type TrafficDriverModel,
  type TrafficHorn,
  type UTurnState,
  type VehicleCategory,
  type VehicleHoldableLifecycle,
  type VehicleLifecycle,
  type VehicleLifecycleKind,
  type VehicleOccupantState,
  // Constants
  ASPHALT_TOP,
  BROADWAY_BORE_WAY,
  CABLE_TRACK_HALF,
  CAR_DRAWN,
  FOOT_PARKED_CAP,
  FOOT_PARKED_EVICT_MARGIN,
  FOOT_PARKED_EVICT_MIN_DIST,
  FOOT_PARKED_WAKE_RADIUS,
  FOOT_PARKED_WAKE_Y,
  GRID_END,
  GRID_HALF_L,
  GRID_HALF_W,
  GRID_ROW,
  LANE_CELLS,
  RACE_GRIDLOCK_S,
  RACE_MARSHAL_REACH,
  RACE_MARSHAL_WAIT_S,
  RACE_ROAD_REACH,
  RACE_WRECK_CLEAR,
  RACE_WRECK_LINE,
  RACE_WRECK_REST,
  RACE_WRECK_SHOVE,
  TRAFFIC_DRAWN,
  TRAFFIC_DRIVEN,
  TRAM_TRACK_HALF,
  TRANSIT_DRAWN,
} from './types.ts'

export { SpatialHashGrid } from './spatial-grid.ts'

export {
  OCCUPANT_TAG,
  VF_DMG_HIT,
  VF_EMERGENCY,
  VF_GROUND_KNOWN,
  VF_HAS_GROUND,
  VF_PASS_HEARD,
  VF_PLACED,
  VF_RACER,
  VF_ROBOTAXI,
  VF_SIREN_ACTIVE,
  VF_SIREN_YIELDING,
  VehicleTable,
  canTransitionVehicleLifecycle,
  isBlockedByObstruction,
  isDriven,
  isEntryHeld,
  isEvicted,
  isFineGround,
  isLanding,
  isQueued,
  isResolvingBlock,
  isRetiring,
  isThrown,
  isWaking,
  unwrapLifecycle,
  vehicleCrashedAtOf,
  vehicleDepotOf,
  vehicleRtStuckOf,
  vehicleSlotKeyOf,
  vehicleSlotOf,
  vehicleThenOf,
  vehicleThingOf,
  vehicleToDriveOf,
  vehicleUTurnOf,
  type VehicleSpawnInit,
} from './vehicles.ts'

export {
  PED_MODE_TAG,
  PF_CROUCHED,
  PF_HAS_PANIC_AT,
  PF_HAS_YIELD_UNTIL,
  PedTable,
  type PedColdState,
  type PedMode,
} from './peds.ts'

export {
  StreetMacro,
  acceptMacroRoad,
  alignParkedSlot,
  boxGap,
  clearOfSlots,
  coordinateCablePhases,
  farSquaresToEvict,
  footprintOn,
  inTrackEnvelope,
  laneGrid,
  laneOffset,
  lifeLine,
  lifeSquareBox,
  offLine,
  onLine,
  onlyPolice,
  overlapsLiveVehicle,
  pickCivilianPaint,
  planParkedWakes,
  policeLiveryName,
  raceLineIndex,
  raceLineNear,
  raceWreckRule,
  RAIL_HALF_BASE,
  railPose,
  railShiftFor,
  roadBefore,
  roadUnder,
  slotKey,
  stepDeepensOverlap,
  streamSquareDistance,
  streetSquaresToEvict,
  streetSquaresToLoad,
  sweptPathNear,
  trafficDriverCabin,
  trafficDriverSeed,
  trafficObstacleGap,
  withoutSpurs,
} from './geometry.ts'

/**
 * Creates a data-oriented street simulation backed by SoA vehicle/pedestrian tables,
 * spatial hash grids, and `PlaceManifest`-driven density, speed unit, and driving side.
 */
export function street(o: StreetOptions): Street {
  const placeConfig = resolveStreetPlaceConfig(o.place)
  const vehicles = new VehicleTable(256)

  let simTime = 0
  /** Over 72 frames a second the traffic and the walkers are stepped by turns (engine/page/turns.ts). */
  const turns = createTurns()
  let ms = 0
  let on = true
  const laps: Record<string, number> = {}

  let pedSys!: PedSystem
  let trafficSys!: TrafficSystem

  const world = createWorldGraph(o, placeConfig, {
    onEvictSquare: (name, rec, bounds) => {
      trafficSys.onEvictSquare(name, rec, bounds)
      pedSys.onSquareEvicted()
    },
    onGraphChanged: () => {
      trafficSys?.onGraphChanged()
    },
    isRoadOpen: (r) => trafficSys.open(r),
    grantProbes: (minProbes) => trafficSys.grantProbes(minProbes),
    turnOfHead: (m, heading, pitch) => turnOf(m, heading, pitch),
    rotateVec: (q, v) => rotate(q, v),
  })

  const models = createModelsRender(o, vehicles, world, {
    getSimTime: () => simTime,
    getPendingCars: () => trafficSys.pending.keys(),
    getParkedCars: () => trafficSys.parked.values(),
    getTrafficCars: () => trafficSys.traffic,
    getLivingCars: () => trafficSys.living,
    onRobotaxiModelReady: (built) => {
      trafficSys?.onRobotaxiModelReady(built)
    },
  })

  const begin = () => {
    world.askLife()
    models.askCars()
  }

  pedSys = createPedSystem(o, placeConfig, vehicles, world, models, {
    isEnabled: () => on,
    begin,
    getSimTime: () => simTime,
    getTraffic: () => trafficSys.traffic,
    getDepotCars: () => trafficSys.depotCars,
    getTrams: () => trafficSys.trams,
    getCables: () => trafficSys.cables,
    getParked: () => trafficSys.parked.values(),
    getLiving: () => trafficSys.living,
    getEjectedDrivers: () => trafficSys.ejectedDrivers,
    getCrashShocks: () => trafficSys.crashShocks,
    getHornPulse: () => trafficSys.getHornPulse(),
    clearHornPulse: () => trafficSys.clearHornPulse(),
    getNearMissCues: () => trafficSys.nearMissCues,
    walkersStep: () => turns.second,
  })

  trafficSys = createTrafficSystem(o, placeConfig, vehicles, world, models, {
    isEnabled: () => on,
    getSimTime: () => simTime,
    getCrossing: () => pedSys.crossing,
    getNearPeds: () => pedSys.nearPeds,
    getShownPeople: () => pedSys.shown,
    getPedCarBoxes: () => pedSys.pedCarBoxes,
    driverCabinOf: (m) => pedSys.driverCabinOf(m),
    getCrowdReactions: () => pedSys.reactions,
  })

  const self: Street = {
    folk: pedSys.folk,
    get people() { return pedSys.shown },
    get placeConfig() { return placeConfig },
    meshFrame: models.meshFrame,
    meshWheels: models.meshWheels,
    meshShades: models.meshShades,
    huskCars: models.huskCars,
    huskNeeds: models.huskNeeds,
    nearCars: models.nearCars,
    frame(dt, view, solverPending = false) {
      if (!on) {
        trafficSys.hideAllWhenDisabled()
        world.clearHeads()
        return
      }
      begin()
      const t0 = performance.now(), eye = view.eye
      world.lastFrameIngestAt = t0
      if (world.hasPendingIngest()) world.stepIngest(3.5)
      world.wanted(eye)
      models.warmKits(eye)
      let tl = performance.now()
      const lap = (n: string) => { const now = performance.now(); laps[n] = (laps[n] ?? 0) + ((now - tl) - (laps[n] ?? 0)) * 0.1; tl = now }
      const simDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.1, dt) : 0
      simTime += simDt
      turns.next(simDt * 1000)
      trafficSys.stepFrame(simDt, view, lap, solverPending, turns.first)
      world.showHeads(view, o.clock())
      lap('heads')
      models.maybeTrimPhoneFineKept(t0)
      ms += (performance.now() - t0 - ms) * 0.1
    },
    reset() {
      simTime = 0
      world.clearHeads()
      pedSys.reset()
      trafficSys.reset()
    },
    count(view, r = 1500) {
      const eye = view.eye
      const seen = (x: number, y: number, z: number) => {
        const dx = x - eye[0], dy = y - eye[1], dz = z - eye[2]
        const ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
        if (ahead <= 0) return false
        const right = dx * view.right[0] + dy * view.right[1] + dz * view.right[2]
        const up = dx * view.up[0] + dy * view.up[1] + dz * view.up[2]
        return Math.abs(up) < ahead * view.tanHalf && Math.abs(right) < ahead * view.tanHalf * (16 / 9)
      }
      const within = (x: number, z: number) => Math.hypot(x - eye[0], z - eye[2]) < r
      const shown = pedSys.shown
      const people = shown.filter((p) => within(p.at[0], p.at[2]))
      const v = [...trafficSys.parked.values(), ...trafficSys.traffic, ...trafficSys.depotCars, ...trafficSys.cables, ...trafficSys.trams].filter((c) => within(c.x, c.z))
      const stats = trafficSys.getStatsForCount()
      return {
        people: people.length,
        peopleSeen: people.filter((p) => seen(p.at[0], p.at[1] + 9, p.at[2])).length,
        parked: v.filter((c) => c.kind === 'parked').length,
        traffic: v.filter((c) => c.kind === 'traffic').length,
        cable: v.filter((c) => c.kind === 'cable').length,
        tram: v.filter((c) => c.kind === 'tram').length,
        bus: v.filter((c) => c.model.kind === 'bus').length,
        trolley: v.filter((c) => c.model.kind === 'trolley').length,
        van: v.filter((c) => c.model.kind === 'van').length,
        truck: v.filter((c) => c.model.kind === 'truck').length,
        robotaxi: v.filter((c) => c.model.kind === 'robotaxi').length,
        robotaxiStuck: v.filter((c) => c.model.kind === 'robotaxi' && Boolean(vehicleRtStuckOf(c.lifecycle))).length,
        waiting: shown.filter((p) => within(p.at[0], p.at[2]) && (p as { waiting?: boolean }).waiting).length,
        crossingRed: shown.filter((p) => { const q = p as { sig?: number; cdx?: number; cdz?: number }; if (!q.sig || !within(p.at[0], p.at[2])) return false; const j = world.junctionOf(q.sig); return lightFor(j, q.cdx!, q.cdz!, o.clock()) === 'red' }).length,
        crossingLights: shown.filter((p) => within(p.at[0], p.at[2]) && (p as { sig?: number }).sig).length,
        craters: stats.craters,
        blockedRoads: world.blockedRoads.size,
        parkedInLane: stats.inLanes,
        signStops: stats.signStops,
        parkedInLaneNow: [...trafficSys.parked.values()].filter((c) => c.lifecycle.kind === 'parked' && world.inLane(c.x, c.z, c.model.wide / 2)).length,
        vehiclesSeen: v.filter((c) => seen(c.x, c.y + 7, c.z)).length,
        living: trafficSys.living.size,
        heads: world.heads.length,
        headsShown: [...world.headsShown].filter((h) => within(h.x, h.z)).length,
        headsLit: [...world.headsShown].filter((h) => within(h.x, h.z)).reduce((n: Record<string, number>, h) => { n[h.shown] = (n[h.shown] ?? 0) + 1; return n }, {}),
      }
    },
    get robotaxis() { return trafficSys.getRobotaxis() },
    inTrack: (x, z, half = 10) => world.inTrack(x, z, half),
    roads: (x, z, r, probeBudget = Infinity) => world.queryRoads(x, z, r, probeBudget),
    signalsShown(x, z, r) {
      const out: ReturnType<Street['signalsShown']> = [], end = { x: 0, z: 0, tx: 0, tz: 0 }
      for (const h of world.headsShown) {
        const road = world.roads.get(h.key)
        if (!road) continue
        along(road.p, road.cum, road.len, end)
        if (Math.hypot(end.x - x, end.z - z) >= r) continue
        // As a car of the street's own length stops (traffic-drive.ts), measured to its nose.
        const mouth = Math.max(...Array.from({ length: road.lanes }, (_, lane) => world.mouthOf(road, lane)))
        out.push({ x: end.x, z: end.z, dx: end.tx, dz: end.tz, shown: h.shown, line: Math.max(11, Math.min(mouth + LINE_CLEAR, world.runInto(road) - 48)) })
      }
      return out
    },
    get roadAsk() { return world.roadAsk },
    carOf: trafficSys.carOf,
    cars: trafficSys.cars,
    parkedCars: trafficSys.parked,
    snapshot: trafficSys.snapshot,
    policeCars: trafficSys.policeCars,
    carsToStrike: trafficSys.carsToStrike,
    startle: trafficSys.startle,
    pushOutFoot: trafficSys.pushOutFoot,
    carAt: pedSys.carAt,
    macro: trafficSys.macro,
    trafficAiStats: trafficSys.trafficAiStats,
    crowdAiStats: pedSys.crowdAiStats,
    spawnEmergency: trafficSys.spawnEmergency,
    spawnRacer: trafficSys.spawnRacer,
    racerGrid: trafficSys.racerGrid,
    holdGrid: trafficSys.holdGrid,
    holdLine: trafficSys.holdLine,
    restage: trafficSys.restage,
    raceTraffic: trafficSys.raceTraffic,
    pinCast: models.pinCast,
    hasModel: models.hasModel,
    policeModel: models.policeModel,
    pace: trafficSys.pace,
    setSiren: trafficSys.setSiren,
    where: trafficSys.where,
    drive: trafficSys.drive,
    spawnDriven: trafficSys.spawnDriven,
    release: trafficSys.release,
    remove: trafficSys.remove,
    get nearMissCues() { return trafficSys.nearMissCues },
    get rng() { return trafficSys.rng },
    set rng(v: number) { trafficSys.rng = v },
    cable: trafficSys.cable,
    get debug() { return trafficSys.getDebugInfo(laps) },
    get red() {
      return pedSys.shown
        .filter((p) => { const q = p as { sig?: number; cdx?: number; cdz?: number }; return q.sig && lightFor(world.junctionOf(q.sig), q.cdx!, q.cdz!, o.clock()) === 'red' })
        .map((p) => {
          const q = p as { sig?: number; cdx?: number; cdz?: number }, j = world.junctionOf(q.sig!)
          return { seed: p.seed, node: q.sig, u: Math.round(cycleAt(j, o.clock())), phase: phaseOf(j, q.cdx!, q.cdz!), axis: [j.ax, j.az].map((v) => Math.round(v * 100) / 100), dir: [q.cdx!, q.cdz!].map((v) => Math.round(v * 100) / 100), at: [Math.round(p.at[0]), Math.round(p.at[2])], jat: [Math.round(j.x), Math.round(j.z)] }
        })
    },
    lineup: trafficSys.lineup,
    get pictured() {
      const carry = [...models.ready.values()].filter((m) => m.detail)
      return { carry: carry.map((m) => m.id), held: carry.filter((m) => m.detailId).map((m) => m.id) }
    },
    get lod() { return pedSys.lod },
    trace(seed: number, times: number[]) {
      return world.walkGraph.trace(seed, times, o.hour(), o.rain())
    },
    audit: trafficSys.audit,
    rules: trafficSys.rules,
    get onNearMiss() { return trafficSys.onNearMiss },
    set onNearMiss(fn) { trafficSys.onNearMiss = fn },
    get enabled() { return on },
    set enabled(v: boolean) {
      on = v
      if (v) begin()
      else { trafficSys.dropCue(); o.onEmergencySiren?.(null); o.onWaymoNear?.(null) }
    },
    prewarm() { begin(); models.prewarm() },
    warmAt(x: number, z: number) {
      world.pendingWarm = [x, 0, z]
      begin()
      world.wanted(world.pendingWarm)
    },
    lights: trafficSys.lights,
    get ms() { return ms + pedSys.peopleMs },
    get ingestErrors() { return world.ingestErrors },
    get squares() { return world.squareRecords.size },
    get ready() { return world.roads.size > 0 && models.ready.size > 0 },
    get progress() { return world.roads.size + models.ready.size + models.robotaxiModels.size },
    carOfThing: trafficSys.carOfThing,
    entryTargetForThing: trafficSys.entryTargetForThing,
    raycast: trafficSys.raycast,
    drawnCars: trafficSys.drawnCars,
    decks: trafficSys.decks,
    hitCar: trafficSys.hitCar,
    glassAt: trafficSys.glassAt,
  }

  return self
}

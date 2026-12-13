// Data-Oriented Traffic, Parked, Depot, Rail, Wake/Crash & Entry Simulation System (#1497 Unit 2).
// Backed by `VehicleTable` SoA storage, explicit `VehicleLifecycle` discriminated union,
// `SpatialHashGrid` proximity queries (zero O(N^2) scans), and `PlaceManifest` scaling
// (`trafficDensity`, `parkedVehicleDensity`, `policePresence`, `drivingSide`, `speedUnit`).
import { BUDGET, DEVICE } from '../bay.ts'
import { actions } from '../actions.ts'
import type { View } from '../march.ts'
import type { LocalLightSink } from '../lights.ts'
import type { Piece } from '../pieces.ts'
import type { Fine, Making, Thing } from '../living.ts'
import type { CarEntryTarget, CarEntryTargetPose, DriverPull } from '../car-entry.ts'
import { DRIVER_RECOVERY_SECONDS, DRIVER_RISE_SECONDS, DRIVER_STUMBLE_SECONDS, driverSlide, stumbleDistance } from '../car-entry.ts'
import { enterGap, offerEnter, type Footprint } from '../hud-enter.ts'
import { vehicleHero, type VehicleHero } from '../hero-vehicle.ts'
import { huskStreet } from '../husk-car.ts'
import { intersectRayObb, MAT, obbFromBottomCenter, type StreetCarHit } from '../ray-hit.ts'
import { nearestRoads } from '../nearest-roads.ts'
import { unrun } from '../runs.ts'
import { kitStats } from '../look-kit.ts'
import { chance, type Shock } from '../residents.ts'
import { SF_SPECIALIST_SKINS } from '../sf-resident-roster.ts'
import { cycleAt, hourly, lightFor, phaseOf, phaseTiming } from '../../sf-walks.mjs'
import { buildStationBorns, ROBOTAXI_SERVICES, type RobotaxiService, type StationBorns } from '../robotaxi.ts'
import {
  blockedSetKey,
  createDetourCache,
  crosswalkYieldBuffer,
  detectPedestrianNearMiss,
  driverProfile,
  EMERGENCY_SPAWN_SHARE,
  emitEmergencyFlashers,
  evaluateSirenYield,
  isClosedTunnelApproach,
  isDeadEndApproach,
  isLaneClear,
  planLocalDetour,
  rainDrivingFactors,
  stepLateralShift,
  type DetourGraph,
  type DriverProfile,
  type EmergencyEmitter,
  type EmergencyKind,
  type ObstacleBox,
  type PedestrianNearMissCue,
  type TrafficAiStats,
} from '../traffic-ai.ts'
import type { MacroArchetype, RouterOptions } from '../junction-graph.ts'
import { BODY_SPAWN, mark } from '../pace-probe.ts'
import { introPlant } from '../intro/plant.ts'
import {
  AMBER,
  ASPHALT_TOP,
  BRAKE,
  BROADWAY_BORE_WAY,
  CABLE_EVERY,
  CABLE_SPEED,
  CRASH_SCAN,
  CURVE,
  CYCLE,
  DRAWN,
  DRIVEN,
  FAST,
  FOOT_PARKED_CAP,
  FOOT_PARKED_WAKE_RADIUS,
  FOOT_PARKED_WAKE_Y,
  GATHER,
  GRID,
  HOLD_SEEN,
  HORN_CAR_REACH,
  LANE_CELLS,
  LINE_LAYER,
  MAX_CRASH_LIVING,
  NEAR_MISS_COOL,
  NEAR_MISS_MAX_GAP,
  NEAR_MISS_MIN_KMH,
  ORDINARY,
  PARKED,
  RACE_GRIDLOCK_S,
  RACE_MARSHAL_REACH,
  RACE_MARSHAL_WAIT_S,
  RACE_ROAD_REACH,
  RACE_WRECK_LINE,
  RACE_WRECK_SHOVE,
  ROLLS,
  SKY,
  SLOW,
  TRAFFIC,
  TRAFFIC_DRAWN,
  TRAFFIC_DRIVEN,
  TRAFFIC_RETIRE,
  carName,
  cellKeyOf,
  ease,
  speedInPlaceUnit,
  speedKmhFromCells,
  type BusPiece,
  type Car,
  type EjectedDriver,
  type GridSlot,
  type Line,
  type Look,
  type Model,
  type NearMiss,
  type PedCarBox,
  type RaceLine,
  type Road,
  type SignalledLine,
  type Slot,
  type Street,
  type StreetMacroStats,
  type StreetOptions,
  type StreetPlaceConfig,
  type TrafficDriverCabin,
  type TrafficObstacle,
  type TramLine,
  type VehicleHoldableLifecycle,
  type Waking,
} from './types.ts'
import {
  VF_DMG_HIT,
  VF_HAS_GROUND,
  VF_PASS_HEARD,
  VF_SIREN_ACTIVE,
  VF_SIREN_YIELDING,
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
  vehicleThenOf,
  vehicleThingOf,
  vehicleToDriveOf,
  vehicleUTurnOf,
  type VehicleTable,
} from './vehicles.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import {
  StreetMacro,
  alignParkedSlot,
  along,
  boxGap,
  coordinateCablePhases,
  footprintOn,
  laneGrid,
  lifeSquareBox,
  offLine,
  onLine,
  overlapsLiveVehicle,
  pickCivilianPaint,
  planParkedWakes,
  policeLiveryName,
  raceLineIndex,
  raceLineNear,
  raceWreckRule,
  roadBefore,
  roadUnder,
  stepDeepensOverlap,
  trafficDriverSeed,
  trafficObstacleGap,
} from './geometry.ts'
import type { SquareRecord, StreetWorldGraph } from './world-graph.ts'
import { mulQ, rotate, turnOf, type FineCells, type StreetModelsRender } from './models-render.ts'
import { pedCarBoxPen } from './ped-system.ts'

export interface TrafficSystemHooks {
  isEnabled: () => boolean
  getSimTime: () => number
  getCrossing: () => readonly [number, number, number][]
  getNearPeds: () => readonly [number, number][]
  getShownPeople: () => readonly import('../people.ts').Person[]
  getPedCarBoxes: () => readonly PedCarBox[]
  driverCabinOf: (m: Model) => TrafficDriverCabin | null
  getCrowdReactions: () => { shouts: number; filmers: number; yellers: number }
}

const HEAD_FRONT = { front: 0 } as const
const RACE_WRECK_GONE = 1.0
const RACE_BORE_REACH = 60
const PUT_RINGS = 24
const STEP = 0.25
const CABLE_GATHER = 9
const CABLE_BRAKE = 14
const TRAM_SPEED = 100
const TRAM_EVERY = 12 * 60
const TRAM_APART = TRAM_EVERY * 30
const RAIL_STEP = 12
const RAIL_AHEAD = 400

interface DepotState {
  service: RobotaxiService
  model: Model | null
  borns: StationBorns | null
  shown: boolean
  mascotAngle: number
  inGateLift: number
  outGateLift: number
  lastSpawn: number
  arrivals: number
  departures: number
  pieces: {
    gantry: Piece | null; mascot: Piece | null; northCanopy: Piece | null; southCanopy: Piece | null
    pavilion: Piece | null; inGate: Piece | null; outGate: Piece | null; inGatePosts: Piece | null; outGatePosts: Piece | null
    chargers: (Piece | null)[]; chargerActive: boolean[]; bollards: Piece[]
  }
}

interface Mover {
  thing: Thing | null
  car: Car | null
  how: Waking | null
  ridden: boolean
  x: number; y: number; z: number
  fx: number; fz: number
  halfL: number; halfW: number
  vx: number; vz: number
  mass: number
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
    streetMesh,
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

  const sideSign = placeConfig.drivingSign
  const simTimeNow = () => hooks.getSimTime()
  const simMs = () => simTimeNow() * 1000

  // ── Core vehicle collections ──
  const parked = new Map<number, Car>()
  const gone = new Set<number>()
  const living = new Set<Car>()
  const pending = new Map<Car, Waking>()
  const carByThing = new WeakMap<Thing, Car>()
  const coarseCars = new WeakSet<Thing>()
  const traffic: Car[] = []
  const depotCars: Car[] = []
  const cables: Car[] = []
  const trams: (Car & { track: TramLine; trip: number; s: number })[] = []
  const showcase: Car[] = []
  const ejectedDrivers: EjectedDriver[] = []

  // ── Spatial Hash Grids (zero O(N^2) scans) ──
  const obstacleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)
  const aiObstacleGrid = new SpatialHashGrid(160, 4096, 1024, 1024)
  const trafficGrid = new SpatialHashGrid(160, 2048, 512, 512)
  let maxTrafficSpeed = 0
  const liveVehicleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)
  const pedNearMissGrid = new SpatialHashGrid(64, 2048, 512, 512)
  const allVehicleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)
  let vehicleGridDirty = true

  // Reusable zero-allocation query scratch arrays
  const obIdxScratch: number[] = []
  const aiObIdxScratch: number[] = []
  const aiObScratch: ObstacleBox[] = []
  const trIdxScratch: number[] = []
  const lvIdxScratch: number[] = []
  const pedIdxScratch: number[] = []
  const pedNearMissScratch: [number, number][] = []
  const vehSlotScratch: number[] = []
  const stuckRobotaxis: Car[] = []

  // ── Entity ID & deterministic PRNG ──
  let ids = 1
  let rng = 0x2545f491
  const random = () => { rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5; return (rng >>> 0) / 4294967296 }

  // ── Helper to sync pose & free vehicles cleanly through VehicleTable ──
  const syncVehicle = (c: Car) => {
    vehicles.syncPose(c)
    vehicleGridDirty = true
  }
  const indexVehicleImmediate = (c: Car) => {
    vehicles.syncPose(c)
    if (!vehicleGridDirty) {
      const r = Math.max(c.model.long, c.model.wide) * 0.5 + 16
      allVehicleGrid.insertCircle(c.slotIdx, c.x, c.z, r)
    }
  }
  const ensureAllVehicleGrid = () => {
    if (!vehicleGridDirty) return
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
    vehicleGridDirty = false
  }
  const freeVehicle = (c: Car) => {
    const toDriveCb = vehicleToDriveOf(c.lifecycle) ?? pending.get(c)?.toDrive
    pending.delete(c)
    hide(c)
    vehicles.free(c.handle)
    vehicleGridDirty = true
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

  // ── Detour, macro, stats, & shocks state ──
  const detourCache = createDetourCache(128)
  const activeCongested = new Set<string>()
  let activeBlockedSig = ''
  const aiStats: TrafficAiStats = { laneChanges: 0, detours: 0, sirenYields: 0, activeEmergency: 0, deadlocksResolved: 0 }
  const nearMissCues: PedestrianNearMissCue[] = []
  const pedNearMissCool = new Map<string, number>()
  let nextNearMissCueId = 1

  const craters: { x: number; z: number; r: number }[] = []
  const looks: { at: readonly [number, number, number]; radius: number; when: number; retries?: number }[] = []
  const crashShocks: Shock[] = []
  let hornPulse: { x: number; y: number; z: number; fx: number; fz: number; t: number } | null = null
  const hornQueue: { at: [number, number, number]; pitch: number; annoyed: boolean; when: number }[] = []

  let inLanes = 0, signStops = 0
  let leftTurns = 0, leftConflicts = 0, yieldLeft = true, cableLights = true
  let busStops = 0, busLooked = -Infinity
  let stuckHonksStat = 0, lastStuckHorn = -99, lastPedHorn = -99
  let raceWrecksStat = 0, raceWreckShoves = 0, raceWrecksCleared = 0
  let crashCountStat = 0, nearMissCountStat = 0, hornResponsesStat = 0, sentAwayStat = 0, brokeStat = 0
  let filled = false, lastEye: number[] | null = null
  let lastView: View | null = null
  let probes = 0

  let nearMissCb = o.onNearMiss
  let prevRideId = 0, prevRideAt: [number, number, number] | null = null, rideDt = 0
  const rideVel: [number, number, number] = [0, 0, 0]
  let hornWas = false, lastHornPulse = -99, lastTrafficHorn = -99
  const nearMissAt = new Map<number, number>()
  let wakeLag = 0.05
  const wakeLags: number[] = []
  let heard = o.shocks.length
  let cutsHeard = o.cuts?.length ?? 0

  const holds = new Map<number, Map<Car, { ax: number; az: number; straight: boolean }>>()
  const letGo = (c: Car) => { for (const [n, h] of holds) { h.delete(c); if (!h.size) holds.delete(n) } }
  const P = { x: 0, z: 0, tx: 0, tz: 0 }, Q = { x: 0, z: 0, tx: 0, tz: 0 }
  const W = { x: 0, z: 0, tx: 1, tz: 0 }

  // ── Parked slot release ──
  const releaseParkedSlot = (c: Car, permanent: boolean) => {
    if (permanent) markSlotTaken(c.slotKey)
    if (c.slot !== undefined) {
      gone.add(c.slot)
      if (parked.get(c.slot) === c) parked.delete(c.slot)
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
    const only = o.onlyModel ? ready.get(o.onlyModel) : undefined
    if (only) return [only]
    return models.library
      .filter((c) => c.kind === 'car')
      .map((c) => ready.get(c.id))
      .filter((m): m is Model => {
        if (!m) return false
        const livery = policeLiveryName(m)
        return !livery || m.variants.some((v) => v.name !== livery)
      })
  }
  const mixOf = (r: Road, cars: Model[]): Model => {
    const only = o.onlyModel ? ready.get(o.onlyModel) : undefined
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
      const rollRT = random()
      if (rollRT < capped) {
        let pick = (rollRT / capped) * totalW
        for (const [m, w] of weights) { pick -= w; if (pick <= 0) return m }
        return weights[weights.length - 1][0]
      }
    }
    const roll = random(), get = (id: string) => ready.get(id)
    if (r.cls >= 1 && !(r.flags & 4)) {
      if (roll > 0.88 && get('van')) return get('van')!
      if (roll > 0.85 && get('truck')) return get('truck')!
    }
    return cars[Math.floor(random() * cars.length)]
  }

  // ── Road clearance & routing ──
  const isSolidBuildingMat = (m: number) => m === 8 || m === 9 || m === 11 || m === 14
  const isLateralPathClearOfWalls = (
    r: Road, lane: number, fromS: number, dist: number, shift: number, halfW: number,
  ): boolean => {
    let cur = r, curLane = lane, curS = fromS, remaining = Math.max(20, dist)
    for (let hop = 0; hop < 4 && remaining > 0; hop++) {
      const endS = Math.min(cur.len, curS + remaining)
      const segSpan = Math.max(0, endS - curS)
      const steps = Math.max(2, Math.ceil(segSpan / 18))
      for (let k = 0; k <= steps; k++) {
        const s = curS + (segSpan * k) / steps
        lanePoint(cur, curLane, s, W)
        const cx = W.x - W.tz * shift, cz = W.z + W.tx * shift
        const sy = specialSurfaceAt(cur, cx, cz)
        const gy = sy > -1_000_000 ? sy : o.land.ground_at(Math.round(cx), Math.round(cz))
        if (gy <= -25) return false
        if (sy <= -1_000_000 && o.land.feet_at(Math.round(cx), Math.round(cz)) - gy > 30) return false
        const wy = Math.floor(gy + 8)
        for (const side of [0, -halfW, halfW]) {
          const sx = cx - W.tz * side, sz = cz + W.tx * side
          if (isSolidBuildingMat(o.land.world_kind(Math.floor(sx), wy, Math.floor(sz)) & 15)) return false
        }
      }
      remaining -= segSpan
      if (remaining <= 0) break
      along(cur.p, cur.cum, cur.len, P)
      let nextStraight: Road | undefined
      for (let ni = 0; ni < cur.next.length; ni++) {
        const cand = roads.get(cur.next[ni])
        if (!cand || !open(cand)) continue
        along(cand.p, cand.cum, 0, Q)
        if (P.tx * Q.tx + P.tz * Q.tz > 0.85) { nextStraight = cand; break }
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
    if (probes <= 0) return false
    probes--
    const steps = Math.max(1, Math.ceil(r.len / 20))
    let sawBridge = r.hasBridge === true
    const checkSpot = (x: number, z: number, knownSy?: number): 'ok' | 'unloaded' | 'blocked' => {
      const ix = Math.round(x), iz = Math.round(z)
      const g = o.land.ground_at(ix, iz)
      if (g <= -25) return 'unloaded'
      const ty = r.excavatedTunnel ? (knownSy !== undefined ? knownSy : tunnelSurfaceAt(r, x, z)) : -1_000_000_000
      if (ty > -1_000_000) {
        if (isSolidBuildingMat(o.land.world_kind(Math.floor(x), ty + 8, Math.floor(z)) & 15)) return 'blocked'
        return 'ok'
      }
      const by = !r.excavatedTunnel && knownSy !== undefined ? knownSy : bridgeSurfaceAt(r, x, z)
      if (by > -1_000_000) {
        sawBridge = true
        if (isSolidBuildingMat(o.land.world_kind(Math.floor(x), by + 8, Math.floor(z)) & 15)) return 'blocked'
        return 'ok'
      }
      if (o.land.feet_at(ix, iz) - g > 30) return 'blocked'
      if (isSolidBuildingMat(o.land.world_kind(Math.floor(x), g + 8, Math.floor(z)) & 15)) return 'blocked'
      return 'ok'
    }
    const stepLen = r.len / steps
    const checkCrossSlope = !r.bridge && !r.excavatedTunnel && (r.highway === 'motorway' || r.highway === 'motorway_link' || r.highway === 'primary' || r.highway === 'primary_link' || r.highway === 'secondary' || !r.highway)
    for (let attempt = 0; attempt < 4; attempt++) {
      let openLanes = r.lanes
      let prevCenterY: number | null = null
      for (let k = 0; k <= steps; k++) {
        const s = (r.len * k) / steps
        along(r.p, r.cum, s, P)
        const sy = specialSurfaceAt(r, P.x, P.z)
        const centerState = checkSpot(P.x, P.z, sy)
        if (centerState === 'unloaded') return false
        if (centerState === 'blocked') { r.open = false; return false }
        const cy = sy > -1_000_000 ? sy : feetAt(P.x, P.z)
        if (prevCenterY !== null && stepLen >= 8 && Math.abs(cy - prevCenterY) / stepLen > 0.38) {
          r.open = false; return false
        }
        if (checkCrossSlope && sy <= -1_000_000) {
          const gl = o.land.ground_at(Math.round(P.x - P.tz * 12), Math.round(P.z + P.tx * 12))
          const gr = o.land.ground_at(Math.round(P.x + P.tz * 12), Math.round(P.z - P.tx * 12))
          if (gl > -25 && gr > -25 && Math.abs(gl - gr) > 10) {
            r.open = false; return false
          }
        }
        prevCenterY = cy
        for (let lane = 0; lane < openLanes; lane++) {
          lanePoint(r, lane, s, P)
          const tx = P.tx, tz = P.tz, lx = P.x, lz = P.z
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
  const detourGraph: DetourGraph = {
    getRoad: (k) => roads.get(k),
    isOpen: (r) => open(r as Road),
    tangentAt: (r, atEnd) => {
      const rr = r as Road
      const tmp = { x: 0, z: 0, tx: 1, tz: 0 }
      along(rr.p, rr.cum, atEnd ? rr.len : 0, tmp)
      return { tx: tmp.tx, tz: tmp.tz }
    },
  }
  const roadLookup = (k: string) => roads.get(k)
  const leadsToClosedTunnel = (r: Road, depth = 6) => isClosedTunnelApproach(r, roadLookup, depth)
  const leadsToDeadEnd = (r: Road, depth = 8) => isDeadEndApproach(r, roadLookup, depth)
  const isImmediateTunnelMouth = (r: Road) => r.next.some((k) => { const n = roads.get(k); return !!n && !n.excavatedTunnel && (n.tunnel || n.layer < 0) })

  // ── City-scale macro router ──
  let streetMacro: StreetMacro | null = null
  let macroState: StreetMacroStats['state'] = o.junctions ? 'idle' : 'off'
  let macroLoading: Promise<'ready' | 'off' | 'failed'> | null = null
  const loadJunctions = (): Promise<'ready' | 'off' | 'failed'> => {
    if (streetMacro) return Promise.resolve('ready')
    if (!o.junctions) return Promise.resolve('off')
    if (macroLoading) return macroLoading
    const ask = o.junctions
    macroState = 'loading'
    const opts: RouterOptions = { openWays: o.land.bay_tunnel_y ? [BROADWAY_BORE_WAY] : [] }
    macroLoading = Promise.resolve().then(() => ask(opts)).then((router) => {
      streetMacro = new StreetMacro(router, detourGraph, activeCongested, detourCache)
      macroState = 'ready'
      return 'ready' as const
    }).catch((e: unknown) => {
      console.warn('street: no city routing, so no rivals or police:', e instanceof Error ? e.message : e)
      macroState = 'failed'
      return 'failed' as const
    }).finally(() => { macroLoading = null })
    return macroLoading
  }

  // ── Racing & held roads ──
  const heldRoads = new Set<string>()
  let racing: { density: number; held: Set<string>; line: RaceLine | null; ways: Map<string, number>; nodes: Map<number, boolean> } | null = null
  const racers: number[] = []
  const RS = { x: 0, z: 0, tx: 0, tz: 0 }, RN = { d: 0, side: 0, tx: 0, tz: 0 }
  const raceWay = (r: Road): number => {
    if (!racing?.line) return 0
    let w = racing.ways.get(r.key)
    if (w !== undefined) return w
    const fr = r.len > 60 ? [0.25, 0.5, 0.75] : [0.5]
    let votes = 0
    for (const f of fr) {
      along(r.p, r.cum, r.len * f, RS)
      if (raceLineNear(racing.line, RS.x, RS.z, RACE_ROAD_REACH, RN) && Math.abs(RN.tx * RS.tx + RN.tz * RS.tz) > 0.85) votes += Math.sign(RN.tx * RS.tx + RN.tz * RS.tz)
    }
    w = Math.abs(votes) * 2 > fr.length ? Math.sign(votes) : 0
    racing.ways.set(r.key, w)
    return w
  }
  const raceNode = (node: number): boolean => {
    if (!racing?.line) return false
    let on = racing.nodes.get(node)
    if (on !== undefined) return on
    on = (roadsTo.get(node) ?? []).some((r) => raceWay(r) !== 0) || (roadsFrom.get(node) ?? []).some((r) => raceWay(r) !== 0)
    racing.nodes.set(node, on)
    return on
  }
  const marshalled = (x: number, z: number) => {
    for (let i = 0; i + 1 < racers.length; i += 2) {
      if (Math.abs(racers[i] - x) < RACE_MARSHAL_REACH && Math.abs(racers[i + 1] - z) < RACE_MARSHAL_REACH && Math.hypot(racers[i] - x, racers[i + 1] - z) < RACE_MARSHAL_REACH) return true
    }
    return false
  }
  const turning = (r: Road, n: Road) => {
    along(r.p, r.cum, r.len, P); along(n.p, n.cum, 0, Q)
    const cross = P.tx * Q.tz - P.tz * Q.tx, dot = P.tx * Q.tx + P.tz * Q.tz
    return dot > 0.8 ? 0 : cross < 0 ? 1 : -1
  }
  const raceMarshal = (c: Car, r: Road): '' | 'go' | 'hold' => {
    if (!raceNode(r.b)) return ''
    along(r.p, r.cum, r.len, RS)
    if (!marshalled(RS.x, RS.z)) return ''
    const way = raceWay(r)
    if (way === 1) return 'go'
    if (way === -1) return c.next && turning(r, c.next) === sideSign ? 'hold' : 'go'
    return 'hold'
  }
  const roadHeld = (key: string) => heldRoads.has(key) || (racing !== null && racing.held.has(key))
  const civilHeld = (c: Car, r: Road | null | undefined) => !!r && roadHeld(r.key) && c.racer === undefined && !c.macro
  const asphaltAt = (x: number, z: number) => !o.land.top_at || (o.land.top_at(Math.round(x), Math.round(z)) & 15) === ASPHALT_TOP

  const choose = (r: Road, kind = 'car'): Road | null => {
    let anyBlocked = false
    let total = 0
    const all: [Road, number, number][] = []
    const tunnelOnly: [Road, number, number][] = []
    for (const k of r.next) {
      const n = roads.get(k)
      if (!n) continue
      if (n.blocked || activeCongested.has(n.key)) { anyBlocked = true; continue }
      if (roadHeld(n.key) || !open(n)) continue
      along(r.p, r.cum, r.len, P); along(n.p, n.cum, 0, Q)
      const straight = P.tx * Q.tx + P.tz * Q.tz
      let like = (0.3 + Math.max(0, straight) * 2) * (n.flags & 4 ? 0.3 : 1) * n.lanes
      if (kind === 'trolley') like *= n.wired ? 50 : 0.02
      else if (kind === 'bus') like *= n.cls >= 3 ? 8 : n.cls === 2 ? 1 : 0.05
      else if (kind === 'truck') like *= n.cls >= 2 ? 3 : n.flags & 4 ? 0.02 : 0.5
      const deadNext = leadsToDeadEnd(n) || (n.next.length > 0 && n.next.every((nk) => { const nn = roads.get(nk); return !!nn && nn.open === false }))
      if (leadsToClosedTunnel(n) || deadNext) tunnelOnly.push([n, like, straight])
      else all.push([n, like, straight])
    }
    if (anyBlocked) {
      const detour = planLocalDetour(detourGraph, r, activeCongested, { kind, cache: detourCache, blockedSignature: activeBlockedSig })
      if (detour) {
        const picked = roads.get(detour.nextKey)
        if (picked) { aiStats.detours++; return picked }
      }
    }
    const pool = all.length ? all : tunnelOnly
    if (!pool.length) return null
    const gentle = pool.filter(([, , straight]) => straight >= -0.42)
    const options = gentle.length ? gentle : pool
    for (const [, like] of options) total += like
    let pick = random() * total
    for (const [n, like] of options) { pick -= like; if (pick <= 0) return n }
    return options[options.length - 1][0]
  }

  const alongLine = (r: Road, line: ArrayLike<number>): Road | null => {
    let best: Road | null = null, bestD = 150, bestScore = Infinity
    for (const k of r.next) {
      const n = roads.get(k)
      if (!n || n.blocked || !open(n)) continue
      let d = 0
      for (const at of [Math.min(n.len, 100), Math.min(n.len, 300)]) { along(n.p, n.cum, at, Q); d = Math.max(d, offLine(line, Q.x, Q.z)) }
      const score = d + (introPlant('layerblind') ? 0 : LINE_LAYER * Math.abs(n.layer - r.layer))
      if (d < bestD && score < bestScore) { bestScore = score; best = n }
    }
    return best
  }

  const nextOf = (c: Car, r: Road): Road | null => {
    if (c.macro && streetMacro) {
      probes = Math.max(probes, 2)
      const n = streetMacro.next(c.macro, r, simMs(), c.model.kind, activeBlockedSig)
      if (n) return n as Road
    }
    if (c.racerLine) return alongLine(r, c.racerLine) ?? choose(r, c.model.kind)
    if (!c.route) return choose(r, c.model.kind)
    const n = roads.get(c.route.piece.keys[c.route.i + 1] ?? '')
    if (n && n.a === r.b && !n.blocked && !activeCongested.has(n.key) && open(n)) return n
    if (n && (n.blocked || activeCongested.has(n.key))) {
      const detour = planLocalDetour(detourGraph, r, activeCongested, { kind: c.model.kind, cache: detourCache, blockedSignature: activeBlockedSig })
      if (detour) {
        const alt = roads.get(detour.nextKey)
        if (alt) { c.route = undefined; aiStats.detours++; return alt }
      }
    }
    return null
  }

  const pose = (c: Car, keepGridClean = false) => {
    const r = c.road!, s = c.s!, lane = c.lane!
    const totalShift = (c.laneShift ?? 0) + (c.overtakeShift ?? 0) + (c.sirenYieldShift ?? 0)
    const steerYaw = c.steerYaw ?? 0
    const bend = (from: Road, to: Road, u: number) => {
      const lf = Math.min(lane, from.lanes - 1), lt = Math.min(lane, to.lanes - 1), cf = Math.min(CURVE, from.len / 2), ct = Math.min(CURVE, to.len / 2)
      lanePoint(from, lf, from.len - cf, P); const ax = P.x, az = P.z
      lanePoint(from, lf, from.len, P); const ex = P.x, ez = P.z, ftx = P.tx, ftz = P.tz
      lanePoint(to, lt, 0, Q); const sx = Q.x, sz = Q.z, ttx = Q.tx, ttz = Q.tz
      lanePoint(to, lt, ct, Q); const bx = Q.x, bz = Q.z
      let cx = (ex + sx) / 2, cz = (ez + sz) / 2
      const det = ftx * ttz - ftz * ttx
      if (Math.abs(det) > 0.35) {
        const ti = ((sx - ex) * ttz - (sz - ez) * ttx) / det
        const ix = ex + ftx * ti, iz = ez + ftz * ti
        if (Math.hypot(ix - cx, iz - cz) < 90 && (ix - ax) * ftx + (iz - az) * ftz >= -5 && (bx - ix) * ttx + (bz - iz) * ttz >= -5) {
          cx = ix; cz = iz
        }
      }
      const v = 1 - u
      c.x = v * v * ax + 2 * u * v * cx + u * u * bx; c.z = v * v * az + 2 * u * v * cz + u * u * bz
      const dx = 2 * v * (cx - ax) + 2 * u * (bx - cx), dz = 2 * v * (cz - az) + 2 * u * (bz - cz)
      if (Math.hypot(dx, dz) > 1e-3) c.heading = Math.atan2(dz, dx)
      if (totalShift !== 0) {
        const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
        c.x += -sh * totalShift
        c.z += ch * totalShift
      }
      if (steerYaw) c.heading += steerYaw * 0.5
    }
    const cf = Math.min(CURVE, r.len / 2)
    if (c.next && s > r.len - cf) bend(r, c.next, (s - (r.len - cf)) / (cf + Math.min(CURVE, c.next.len / 2)))
    else if (c.prev && s < Math.min(CURVE, r.len / 2)) { const cp = Math.min(CURVE, c.prev.len / 2), cr = Math.min(CURVE, r.len / 2); bend(c.prev, r, (cp + s) / (cp + cr)) }
    else {
      lanePoint(r, lane, s, P)
      c.x = P.x - P.tz * totalShift
      c.z = P.z + P.tx * totalShift
      c.heading = Math.atan2(P.tz, P.tx) + steerYaw
    }
    settle(c)
    if (keepGridClean) indexVehicleImmediate(c)
    else syncVehicle(c)
  }

  const limit = (r: Road) => (r.highway === 'motorway' ? 240 : r.highway === 'motorway_link' ? 140 : r.flags & 4 ? SLOW : r.lanes >= 2 ? FAST : ORDINARY)

  const unseen = (x: number, z: number, view: View) => {
    const dx = x - view.eye[0], dz = z - view.eye[2], d = Math.hypot(dx, dz)
    if (d > 1500) return true
    const ahead = (dx * view.forward[0] + dz * view.forward[2]) / (Math.hypot(view.forward[0], view.forward[2]) || 1)
    return ahead < -60 || Math.abs(dx * view.forward[2] - dz * view.forward[0]) / (Math.hypot(view.forward[0], view.forward[2]) || 1) > ahead * view.tanHalf * 2 + 80
  }

  // ── OBB overlap helper ──
  const OBB = { gap: 0, nx: 1, nz: 0 }
  const testAxis = (dx: number, dz: number, ux: number, uz: number, afx: number, afz: number, arx: number, arz: number, ahl: number, ahw: number, bfx: number, bfz: number, brx: number, brz: number, bhl: number, bhw: number) => {
    const d = dx * ux + dz * uz
    const pA = ahl * Math.abs(afx * ux + afz * uz) + ahw * Math.abs(arx * ux + arz * uz)
    const pB = bhl * Math.abs(bfx * ux + bfz * uz) + bhw * Math.abs(brx * ux + brz * uz)
    const g = Math.abs(d) - (pA + pB)
    if (g > OBB.gap) { const s = d >= 0 ? 1 : -1; OBB.gap = g; OBB.nx = ux * s; OBB.nz = uz * s }
  }
  const obbOverlap = (ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number, bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number) => {
    const arx = -afz, arz = afx, brx = -bfz, brz = bfx, dx = bx - ax, dz = bz - az
    OBB.gap = -Infinity; OBB.nx = 1; OBB.nz = 0
    testAxis(dx, dz, afx, afz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, arx, arz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, bfx, bfz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    testAxis(dx, dz, brx, brz, afx, afz, arx, arz, ahl, ahw, bfx, bfz, brx, brz, bhl, bhw)
    return OBB.gap
  }

  /** Spatial-grid-accelerated check for whether a vehicle footprint overlaps any active driving/depot/rail/waking/living vehicle. */
  const taken = (x: number, z: number, hx: number, hz: number, halfL: number, halfW: number, room: number, cars = true, y?: number, ignore?: Car) => {
    const far = halfL + 160
    const near = (cx: number, cy: number, cz: number, fx: number, fz: number, long: number, wide: number) =>
      (y === undefined || Math.abs(cy - y) <= 25) &&
      Math.abs(cx - x) < far &&
      Math.abs(cz - z) < far &&
      obbOverlap(x, z, hx, hz, halfL, halfW, cx, cz, fx, fz, long / 2, wide / 2) < room
    ensureAllVehicleGrid()
    const count = allVehicleGrid.queryRadius(x, z, far, vehSlotScratch)
    for (let i = 0; i < count; i++) {
      const c = vehicles.records[vehSlotScratch[i]]
      if (!c || c === ignore) continue
      const inner = unwrapLifecycle(c.lifecycle)
      if (inner.kind === 'evicted' || inner.kind === 'showcase') continue
      if (inner.kind === 'parked') continue
      if (!cars && inner.kind !== 'depot' && inner.kind !== 'rail' && inner.kind !== 'waking') continue
      if (inner.kind === 'living_idle' || inner.kind === 'thrown' || inner.kind === 'driven' || inner.kind === 'landing') {
        if (!pending.has(c)) continue
      }
      if (near(c.x, c.y, c.z, vehicles.cosH[c.slotIdx], vehicles.sinH[c.slotIdx], c.model.long, c.model.wide)) return true
    }
    for (const t of o.alive.things) {
      const w = o.alive.where(t)
      if (w && near(w.at[0], w.at[1], w.at[2], w.front[0], w.front[2], Math.max(t.size[0], t.size[2]), Math.min(t.size[0], t.size[2]))) return true
    }
    return false
  }

  // ── Parked vehicles ──
  const parkedFill = (s: Slot, hour: number) => {
    const dens = placeConfig.parkedVehicleDensity
    if (dens <= 0) return 0
    return Math.min(1, (s.mapped ? 0.8 : 0.6) * (hour < 7 || hour > 20 ? 1.15 : 1) * dens)
  }
  let parkAt = -Infinity, parkEyeX = 0, parkEyeZ = 0, parkedTrackGen = -1
  const parkLiveBoxes: { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[] = []
  const parkSeen = new Set<number>()
  const park = (eye: readonly number[], hour: number) => {
    const cars = carModels()
    if (!cars.length) return
    const now = o.clock() * 1000
    if (filled && Math.hypot(eye[0] - parkEyeX, eye[2] - parkEyeZ) < 40 && now >= parkAt && now - parkAt < 250) return
    parkAt = now; parkEyeX = eye[0]; parkEyeZ = eye[2]
    parkLiveBoxes.length = 0
    for (const th of o.alive.things) {
      if (!th.alive) continue
      const w = o.alive.where(th)
      if (!w) continue
      const fl = Math.hypot(w.front[0], w.front[2]) || 1
      parkLiveBoxes.push({
        x: w.at[0],
        z: w.at[2],
        fx: w.front[0] / fl,
        fz: w.front[2] / fl,
        halfL: Math.max(th.size[0], th.size[2]) * 0.5,
        halfW: Math.min(th.size[0], th.size[2]) * 0.5,
      })
    }
    parkSeen.clear()
    const parkedKeep = PARKED + 300
    let fineSettleBudget = filled ? 12 : Infinity
    let spawnBudget = filled ? 6 : Infinity
    let spawnCapped = false
    if (placeConfig.parkedVehicleDensity > 0) {
      for (let gx = Math.floor((eye[0] - parkedKeep) / GRID); gx <= Math.floor((eye[0] + parkedKeep) / GRID); gx++) {
        for (let gz = Math.floor((eye[2] - parkedKeep) / GRID); gz <= Math.floor((eye[2] + parkedKeep) / GRID); gz++) {
          for (const i of slotGrid.get(cellKeyOf(gx, gz)) ?? []) {
            const s = slots.get(i)
            if (!s || gone.has(i) || takenSlots.has(s.key)) continue
            const existing = parked.get(i)
            const dSlot = Math.hypot(s.x - eye[0], s.z - eye[2])
            if (dSlot > (existing ? parkedKeep : PARKED)) continue
            parkSeen.add(i)
            const isFine = o.fine ? o.fine(s.x, s.z) : true
            if (existing) {
              const exThing = vehicleThingOf(existing.lifecycle)
              if (!isFineGround(existing.lifecycle) && !exThing && !isWaking(existing.lifecycle) && isFine && fineSettleBudget > 0) {
                fineSettleBudget--
                settle(existing, true)
                syncVehicle(existing)
                const inner = unwrapLifecycle(existing.lifecycle)
                if (inner.kind === 'parked') inner.fineGround = true
                const eg = o.land.ground_at(Math.round(s.x), Math.round(s.z))
                if (eg <= -25 || Math.abs(existing.y + (existing.model.looks[0]?.low[1] ?? 0) - eg) > 8) {
                  parked.delete(i)
                  freeVehicle(existing)
                  if (eg > -25) gone.add(i)
                  continue
                }
              }
              continue
            }
            if (spawnBudget <= 0) { spawnCapped = true; continue }
            if (chance(s.seed, 3) >= parkedFill(s, hour)) continue
            if (!s.aligned) {
              s.aligned = true
              const aligned = alignParkedSlot(s.x, s.z, s.yaw, s.mapped, roadsAroundSlot(s.x, s.z, 240), placeConfig.drivingSide)
              if (!aligned.keep) { gone.add(i); continue }
              s.yaw = aligned.yaw
            }
            const g = o.land.ground_at(Math.round(s.x), Math.round(s.z))
            if (g <= -25) continue
            const van = o.onlyModel ? undefined : ready.get('van')
            const m = van && chance(s.seed, 8) < 0.08 ? van : cars[Math.floor(chance(s.seed, 4) * cars.length)]
            const paint = pickCivilianPaint(m, () => chance(s.seed, 5), () => chance(s.seed, 6))
            if (parkLiveBoxes.length && overlapsLiveVehicle({ x: s.x, z: s.z, yaw: s.yaw, long: m.long, wide: m.wide }, parkLiveBoxes)) continue
            if (inLane(s.x, s.z, m.wide / 2) || carInTrack(s.x, s.z, s.yaw, m.long, m.wide)) { gone.add(i); inLanes++; continue }
            spawnBudget--
            const c = vehicles.alloc({
              id: ids++, model: m, paint, kind: 'parked', seed: s.seed,
              lifecycle: { kind: 'parked', slot: i, slotKey: s.key, fineGround: isFine },
              occupant: 'none',
              x: s.x, y: 0, z: s.z, heading: s.yaw, pitch: 0, roll: 0, v: 0,
            })
            c.slot = i
            c.slotKey = s.key
            c.square = s.square
            settle(c, true)
            if (Math.abs(c.y + (m.looks[0]?.low[1] ?? 0) - g) > 8 || Math.abs(c.pitch) > 0.25 || Math.abs(c.roll ?? 0) > 0.22) {
              freeVehicle(c)
              if (isFine) gone.add(i)
              continue
            }
            indexVehicleImmediate(c)
            parked.set(i, c)
          }
        }
      }
    }
    if (spawnCapped) parkAt = -Infinity
    if (parkedTrackGen !== world.trackGen) {
      parkedTrackGen = world.trackGen
      for (const [i, c] of parked) {
        if (!vehicleThingOf(c.lifecycle) && !isWaking(c.lifecycle) && carInTrack(c.x, c.z, c.heading, c.model.long, c.model.wide)) {
          parked.delete(i)
          freeVehicle(c)
          gone.add(i)
          inLanes++
        }
      }
    }
    for (const [i, c] of parked) {
      if (!parkSeen.has(i) && !vehicleThingOf(c.lifecycle)) {
        pending.delete(c)
        parked.delete(i)
        freeVehicle(c)
      }
    }
  }

  // ── Waking, landing, living, sleeping ──
  const drivenCar = (id: number): Car | undefined => {
    const c = vehicles.getById(id)
    if (c && living.has(c) && isDriven(c.lifecycle)) return c
    return undefined
  }

  const wakeReady = (c: Car, inside: boolean): boolean => {
    if (!c.model.motor) return false
    if (wakesCoarseHero(c.model)) return true
    const parts = wakeParts(c.model, inside)
    return parts.every(({ i }) => bornOf(c.model, c.paint, i, true) !== null)
  }

  const buildFineParts = (m: Model, paint: number, parts: readonly { l: Look; i: number }[], looksArr: readonly FineCells[], outside: ReadonlySet<number>): Fine[] => {
    return parts.map(({ l, i }, k) => {
      const got = looksArr[k]
      const pre = bornOf(m, paint, i, true)
      let carvedFallback: Uint16Array | undefined
      if (pre) {
        if (got.wheelProfile && carvedProfiles.has(`${m.id}/${paint}/${i}`)) {
          o.faces?.(got.cells, l.size, pre)
        } else if (got.wheelProfile) {
          let preKey = preFallbackKeys.get(pre)
          if (!preKey) {
            preKey = new Uint16Array(0)
            preFallbackKeys.set(pre, preKey)
            o.faces?.(preKey, l.size, pre)
          }
          carvedFallback = preKey
        } else {
          o.faces?.(got.cells, l.size, pre)
        }
      }
      const surface = got.wheelProfile ? got.carvedSurface : l.surface
      return {
        size: l.size, per: l.per, low: l.low, cells: got.cells,
        ...(m.detailId && outside.has(i) ? { detail: m.detailId } : {}),
        ...(surface ? { surface } : {}),
        ...(got.wheelProfile ? { wheelProfile: got.wheelProfile } : {}),
        ...(carvedFallback ? { carvedFallback } : {}),
        ...(got.kit ? { kit: got.kit } : {}),
      }
    })
  }

  const wake = async (c: Car, o2: Waking): Promise<boolean> => {
    const motor = c.model.motor
    const curThing = vehicleThingOf(c.lifecycle)
    if (isEvicted(c.lifecycle) || curThing || isWaking(c.lifecycle) || !motor) return !!curThing
    const prevInner = unwrapLifecycle(c.lifecycle)
    const wasEntryHeld = isEntryHeld(c.lifecycle)
    const prevToDrive = o2.toDrive ?? vehicleToDriveOf(c.lifecycle)
    const prevCrashedAt = o2.crashedAt ?? vehicleCrashedAtOf(c.lifecycle)
    const prevThen = o2.then ?? vehicleThenOf(c.lifecycle)
    const forDrive = Boolean(prevToDrive || isDriven(c.lifecycle))
    const wakingLc: VehicleHoldableLifecycle = {
      kind: 'waking',
      inside: o2.inside,
      forDrive,
      ...(prevCrashedAt !== undefined ? { crashedAt: prevCrashedAt } : {}),
      ...(prevThen ? { then: prevThen } : {}),
      ...(prevToDrive ? { toDrive: prevToDrive } : {}),
    }
    vehicles.transition(c, wasEntryHeld ? { kind: 'entry_hold', prev: wakingLc } : wakingLc)
    try {
      const m = c.model
      const kinds = c.paint >= 0 ? m.variants[c.paint].body : m.body.palette
      const body = unrun(m.body.runs, m.size[0] * m.size[1] * m.size[2], kinds)
      const low: [number, number, number] = [Math.round(c.x - m.size[0] / 2), Math.round(c.y) + SKY, Math.round(c.z - m.size[2] / 2)]
      const paintOpt = c.paint >= 0 ? { variant: m.variants[c.paint].name } : undefined
      let hero: VehicleHero | undefined
      let coarseMesh: Making['coarseMesh']
      let fine: Fine[] | undefined
      let finePending: Promise<Fine[]> | undefined
      const huskModel = isHuskModel(m.id)
      if (!huskModel && m.heroMesh) {
        try {
          const paintBody = m.body.roles ? unrun(m.body.runs, m.size[0] * m.size[1] * m.size[2], bodyPaletteOf(m, c.paint)) : body
          hero = vehicleHero(m, new URL(`${m.id}.json`, o.cars).href, paintOpt, paintBody)
          if (hero && !hero.restBox) {
            const primaryMeta = wakeParts(m, false)[0]?.l
            if (primaryMeta) {
              hero.restBox = { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
            }
          }
        } catch (error) { console.warn(`${m.id}: ${String(error)}`) }
      } else if (wakesCoarseHero(m)) {
        const primaryMeta = m.heroRestBox ?? wakeParts(m, false)[0]?.l
        coarseMesh = primaryMeta
          ? { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
          : { size: [m.size[0] * 4, m.size[1] * 4, m.size[2] * 4], per: 4, low: [0, 0, 0] }
      }
      if (!hero && !coarseMesh) {
        const parts = wakeParts(m, o2.inside)
        for (let k = 0; k < parts.length; k++) bornOf(m, c.paint, parts[k].i, true)
        const outside = new Set(lods(m).map((x) => x.i))
        const syncLooks = parts.length ? parts.map(({ i }) => fineKeptSync.get(`${m.id}/${c.paint}/${i}`)) : []
        if (KITS_ON) for (const { i } of parts) {
          const key = `${m.id}/${c.paint}/${i}`
          kitStats.woke[fineKeptSync.get(key)?.kit ? 'kept' : fineKept.has(key) ? 'owed' : askedAhead.has(key) ? 'dropped' : 'unasked']++
        }
        const allSyncReady = parts.length === 0 || syncLooks.every((x) => x !== undefined)
        fine = allSyncReady && parts.length
          ? buildFineParts(m, c.paint, parts, syncLooks as FineCells[], outside)
          : undefined
        finePending = !allSyncReady && parts.length
          ? Promise.all(parts.map(({ i }) => fineCells(m, c.paint, i))).then((looksArr) => {
              if (isEvicted(c.lifecycle)) return []
              return buildFineParts(m, c.paint, parts, looksArr, outside)
            })
          : undefined
      }
      const curToDrive = vehicleToDriveOf(c.lifecycle)
      const isParked = c.kind === 'parked' && !curToDrive
      const wakeWheels = ownWheelsOf(m) ?? (huskModel ? huskWheelsOf(m) : undefined)
      const thing = await o.alive.spawn({
        hero, ...(coarseMesh ? { coarseMesh } : {}), name: carName(m, c.paint), modelId: m.id, powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
        cells: Int32Array.from(body), size: m.size, low, motor, controls: m.controls ?? 'drive',
        seats: m.seats, eye: m.eye,
        ...(fine ? { fine } : {}),
        ...(finePending ? { finePending } : {}),
        ambient: !curToDrive, parked: isParked, strobes: hasSirenActive(c),
        ...(wakeWheels ? { ownWheels: wakeWheels } : {}),
      })
      const postToDrive = vehicleToDriveOf(c.lifecycle)
      if (isEvicted(c.lifecycle) || !thing.alive) {
        if (thing.alive) o.alive.vanish(thing)
        if (postToDrive) postToDrive(null)
        if (isEvicted(c.lifecycle)) {
          hide(c)
        } else if (prevInner.kind !== 'evicted' && (c.slot !== undefined || traffic.includes(c) || depotCars.includes(c))) {
          vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: prevInner } : prevInner)
        } else {
          freeVehicle(c)
        }
        return false
      }
      const at = o.alive.where(thing), com = at ? [at.at[0] - low[0], at.at[1] - low[1], at.at[2] - low[2]] : [m.size[0] / 2, m.size[1] / 3, m.size[2] / 2]
      const q = turnOf(m, c.heading, c.pitch, c.roll ?? 0), off = rotate(q, [com[0] - m.size[0] / 2, com[1], com[2] - m.size[2] / 2])
      o.alive.place(thing, [c.x + off[0], c.y + off[1], c.z + off[2]], q)
      let thrownNow = false
      if (o2.push) {
        o.alive.kick(thing, o2.push)
        thrownNow = true
        c.going = { x: NaN, z: NaN, vx: o2.push[0], vz: o2.push[2], dt: 0 }
      }
      if (o2.asked !== undefined) {
        wakeLags.push(Math.min(0.25, Math.max(0.02, performance.now() / 1000 - o2.asked)))
        if (wakeLags.length > 8) wakeLags.shift()
        const sorted = [...wakeLags].sort((a, b) => a - b)
        wakeLag = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75))]
      }
      if ((c.meshDrawn || c.piece?.meshDrawn) && !o2.push) thing.lookHeld = true
      carByThing.set(thing, c)
      let drivenNow = forDrive
      if (postToDrive) {
        const idx = traffic.indexOf(c)
        if (idx >= 0) traffic.splice(idx, 1)
        letGo(c)
        drivenNow = true
        thrownNow = false
        c.going = undefined
      }
      const crashedAtNow = vehicleCrashedAtOf(c.lifecycle)
      const thenCb = o2.then ?? vehicleThenOf(c.lifecycle)
      const landingLc: VehicleHoldableLifecycle = {
        kind: 'landing',
        thing,
        forDrive: drivenNow,
        thrown: thrownNow,
        ...(crashedAtNow !== undefined ? { crashedAt: crashedAtNow } : {}),
        ...(thenCb ? { then: thenCb } : {}),
        ...(postToDrive ? { toDrive: postToDrive } : {}),
      }
      vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: landingLc } : landingLc)
      living.add(c)
      return true
    } catch {
      const postToDrive = vehicleToDriveOf(c.lifecycle)
      if (postToDrive) postToDrive(null)
      if (isEvicted(c.lifecycle)) {
        hide(c)
      } else if (prevInner.kind !== 'evicted' && (c.slot !== undefined || traffic.includes(c) || depotCars.includes(c))) {
        vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: prevInner } : prevInner)
      } else {
        hide(c)
        freeVehicle(c)
      }
      return false
    } finally {
      pending.delete(c)
    }
  }

  const sleep = (c: Car) => {
    const thing = vehicleThingOf(c.lifecycle)
    if (!thing) return
    o.alive.vanish(thing)
    const wasLanding = isLanding(c.lifecycle)
    const toDriveCb = wasLanding ? vehicleToDriveOf(c.lifecycle) : undefined
    living.delete(c)
    if (wasLanding || c.slot === undefined || isEvicted(c.lifecycle) || parked.get(c.slot) !== c) {
      if (c.slot !== undefined && parked.get(c.slot) === c) { parked.delete(c.slot); c.slot = undefined }
      freeVehicle(c)
      toDriveCb?.(null)
    } else {
      vehicles.transition(c, { kind: 'parked', slot: c.slot, slotKey: c.slotKey, fineGround: true })
    }
    trimIdleFineKept()
  }

  const landed = (view: View) => {
    const simTime = simTimeNow()
    for (const c of living) {
      const inner = unwrapLifecycle(c.lifecycle)
      if (inner.kind !== 'landing') continue
      const thing = inner.thing
      const w = thing.alive ? o.alive.where(thing) : null
      if (w && w.at[1] - c.y > SKY / 2) { show(c, view); continue }
      if (thing.lookHeld) {
        const status = o.alive.heroStatus(thing).status
        inner.heldSince ??= simTime
        if (status !== 'ready' && status !== 'failed' && status !== 'legacy' && simTime - inner.heldSince < 1.5) { show(c, view); continue }
        thing.lookHeld = false
        show(c, view)
        continue
      }
      const thenCb = inner.then
      const toDriveCb = inner.toDrive
      const nextInner: VehicleHoldableLifecycle = inner.forDrive
        ? { kind: 'driven', thing }
        : inner.thrown
          ? { kind: 'thrown', thing, ...(inner.crashedAt !== undefined ? { crashedAt: inner.crashedAt } : {}) }
          : { kind: 'living_idle', thing }
      vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: nextInner } : nextInner)
      hide(c)
      if (w) thenCb?.(thing)
      else toDriveCb?.(null)
    }
    for (const c of living) {
      const t = vehicleThingOf(c.lifecycle)
      if (isLanding(c.lifecycle) || !t?.alive || !t.finePending || o.alive.carved(t)) continue
      kitStats.coarseFrames++
      if (!coarseCars.has(t)) { coarseCars.add(t); kitStats.coarseCars++ }
    }
  }

  const activeFootScratch: { car: Car; x: number; z: number }[] = []
  const nearbyUnwokenScratch: Car[] = []
  const reachable = (feet: readonly number[] | null) => {
    const simTime = simTimeNow()
    for (const c of living) {
      const thing = vehicleThingOf(c.lifecycle)
      if (!thing) { living.delete(c); continue }
      const w = thing.alive ? o.alive.where(thing) : null
      if (!w) {
        const retiredUnmoved = Boolean(thing.retired && !isThrown(c.lifecycle))
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (!retiredUnmoved && crashedAt !== undefined) brokeStat++
        const wasLanding = isLanding(c.lifecycle)
        const toDriveCb = wasLanding ? vehicleToDriveOf(c.lifecycle) : undefined
        living.delete(c)
        if (!retiredUnmoved) releaseParkedSlot(c, true)
        if (wasLanding || !retiredUnmoved || c.slot === undefined || isEvicted(c.lifecycle) || parked.get(c.slot) !== c) {
          if (c.slot !== undefined && parked.get(c.slot) === c) { parked.delete(c.slot); c.slot = undefined }
          freeVehicle(c)
          toDriveCb?.(null)
        } else {
          vehicles.transition(c, { kind: 'parked', slot: c.slot, slotKey: c.slotKey, fineGround: true })
        }
        continue
      }
      if (isDriven(c.lifecycle)) continue
      if (isThrown(c.lifecycle)) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (racing && crashedAt !== undefined && lastView) {
          if (c.seenAt === undefined || !unseen(w.at[0], w.at[2], lastView)) c.seenAt = simTime
          else if (simTime - c.seenAt > RACE_WRECK_GONE) { sleep(c); raceWrecksStat++; continue }
          if (racing.line) {
            if (!c.raceRest || Math.hypot(w.at[0] - c.raceRest.x, w.at[2] - c.raceRest.z) > 3) c.raceRest = { x: w.at[0], z: w.at[2], at: simTime }
            const inWay = raceLineNear(racing.line, w.at[0], w.at[2], RACE_WRECK_LINE, RN)
            const act = raceWreckRule(simTime - c.raceRest.at, c.raceAside === undefined ? null : simTime - c.raceAside, inWay)
            if (act === 'aside') {
              c.raceAside = simTime
              const k = RN.side >= 0 ? 1 : -1
              o.alive.kick(thing, [-RN.tz * k * RACE_WRECK_SHOVE, 12, RN.tx * k * RACE_WRECK_SHOVE])
              raceWreckShoves++
            } else if (act === 'clear') { sleep(c); raceWrecksStat++; raceWrecksCleared++; continue }
          }
        }
        if (lastEye && Math.hypot(w.at[0] - lastEye[0], w.at[2] - lastEye[2]) > (crashedAt !== undefined ? 1800 : DRIVEN * 1.5)) sleep(c)
        continue
      }
      const moved = Math.hypot(w.at[0] - c.x, w.at[2] - c.z) > 25 || o.alive.carved(thing)
      if (moved || o.alive.riding === thing) {
        releaseParkedSlot(c, true)
        if (o.alive.riding !== thing) {
          const ref = feet ?? lastEye
          const retireDist = Number.isFinite(BUDGET.maxLiving) ? DRIVEN : DRAWN * 1.5
          if (ref && Math.hypot(w.at[0] - ref[0], w.at[2] - ref[2]) > retireDist) sleep(c)
        }
        continue
      }
      if (!feet || Math.hypot(w.at[0] - feet[0], w.at[2] - feet[2]) > 260) sleep(c)
    }
    const thrownList = [...living].filter((l) => {
      const th = vehicleThingOf(l.lifecycle)
      return isThrown(l.lifecycle) && th !== null && th !== o.alive.riding
    })
    const maxThrown = DEVICE === 'phone' ? 3 : (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0 ? 4 : 6)
    if (thrownList.length > maxThrown && lastEye) {
      thrownList.sort((a, b) => {
        const wa = o.alive.where(vehicleThingOf(a.lifecycle)!), wb = o.alive.where(vehicleThingOf(b.lifecycle)!)
        const da = wa ? Math.hypot(wa.at[0] - lastEye![0], wa.at[2] - lastEye![2]) : Infinity
        const db = wb ? Math.hypot(wb.at[0] - lastEye![0], wb.at[2] - lastEye![2]) : Infinity
        return db - da
      })
      for (let k = 0; k < thrownList.length - maxThrown; k++) sleep(thrownList[k])
    }
    if (!feet || o.alive.riding) return
    activeFootScratch.length = 0
    for (const l of living) {
      const lt = vehicleThingOf(l.lifecycle)
      if (l.kind !== 'parked' || isThrown(l.lifecycle) || l.slot === undefined || !lt || lt === o.alive.riding) continue
      const lw = o.alive.where(lt)
      activeFootScratch.push({ car: l, x: lw ? lw.at[0] : l.x, z: lw ? lw.at[2] : l.z })
    }
    let wakingFoot = 0
    nearbyUnwokenScratch.length = 0
    ensureAllVehicleGrid()
    const nearSlots = allVehicleGrid.queryRadius(feet[0], feet[2], FOOT_PARKED_WAKE_RADIUS + 40, vehSlotScratch)
    for (let k = 0; k < nearSlots; k++) {
      const c = vehicles.records[vehSlotScratch[k]]
      if (!c || c.slot === undefined || parked.get(c.slot) !== c) continue
      if (isWaking(c.lifecycle) && !isThrown(c.lifecycle)) wakingFoot++
      if (vehicleThingOf(c.lifecycle) || isWaking(c.lifecycle) || pending.has(c) || !c.model.motor) continue
      if (Math.abs(c.y - feet[1]) >= FOOT_PARKED_WAKE_Y) continue
      const dx = c.x - feet[0], dz = c.z - feet[2]
      if (Math.abs(dx) >= FOOT_PARKED_WAKE_RADIUS || Math.abs(dz) >= FOOT_PARKED_WAKE_RADIUS) continue
      if (dx * dx + dz * dz < FOOT_PARKED_WAKE_RADIUS * FOOT_PARKED_WAKE_RADIUS) nearbyUnwokenScratch.push(c)
    }
    nearbyUnwokenScratch.sort((a, b) => ((a.x - feet[0]) ** 2 + (a.z - feet[2]) ** 2) - ((b.x - feet[0]) ** 2 + (b.z - feet[2]) ** 2))
    if (nearbyUnwokenScratch.length > FOOT_PARKED_CAP) nearbyUnwokenScratch.length = FOOT_PARKED_CAP
    for (let k = 0; k < nearbyUnwokenScratch.length; k++) wakeReady(nearbyUnwokenScratch[k], true)
    const plan = planParkedWakes(feet, activeFootScratch, nearbyUnwokenScratch, wakingFoot)
    for (const c of plan.evict) sleep(c)
    for (const c of plan.wake) void wake(c, { inside: true })
  }

  // ── Pass-by sound ──
  const passKind = (car: Car, kmh: number): 'car' | 'truck' | 'tram' | 'train' => {
    if (car.kind === 'tram') return kmh >= 32 ? 'train' : 'tram'
    if (car.kind === 'cable' || car.model.kind === 'trolley') return 'tram'
    if (car.model.kind === 'truck' || car.model.kind === 'bus') return 'truck'
    return 'car'
  }
  const passBy = (car: Car, eye: readonly number[], listen: boolean) => {
    const d2 = (car.x - eye[0]) ** 2 + (car.z - eye[2]) ** 2
    const prior = car.passDistance
    car.passDistance = d2
    const kmh = speedKmhFromCells(car.v, placeConfig.cellSizeM)
    const minKmh = car.kind === 'tram' || car.kind === 'cable' ? 12 : 20
    if (!listen || d2 > 200 ** 2) vehicles.setFlag(car, VF_PASS_HEARD, false)
    else if (prior !== undefined && d2 > prior && prior < 125 ** 2 &&
             !vehicles.hasFlag(car, VF_PASS_HEARD) && kmh >= minKmh && Math.abs(car.y - eye[1]) < 45) {
      vehicles.setFlag(car, VF_PASS_HEARD, true)
      o.onPass?.([car.x, car.y + 8, car.z], kmh, passKind(car, kmh))
    }
  }

  // ── Traffic spawning (PlaceManifest density + policePresence scaling) ──
  let spawnAt = -Infinity, spawnEyeX = Infinity, spawnEyeZ = Infinity
  const spawnNear: Road[] = [], spawnSeen = new Set<Road>(), spawnShares: number[] = []
  const spawn = (view: View, any: boolean) => {
    if (placeConfig.trafficDensity <= 0) return
    const eye = view.eye
    const nowSpawn = o.clock() * 1000
    if (!any && Math.hypot(eye[0] - spawnEyeX, eye[2] - spawnEyeZ) < 100 && nowSpawn >= spawnAt && nowSpawn - spawnAt < 200) return
    spawnAt = nowSpawn; spawnEyeX = eye[0]; spawnEyeZ = eye[2]
    spawnNear.length = 0; spawnSeen.clear(); spawnShares.length = 0
    const near = spawnNear, seen = spawnSeen, shares = spawnShares
    for (let gx = Math.floor((eye[0] - TRAFFIC_DRIVEN) / GRID); gx <= Math.floor((eye[0] + TRAFFIC_DRIVEN) / GRID); gx++) {
      for (let gz = Math.floor((eye[2] - TRAFFIC_DRIVEN) / GRID); gz <= Math.floor((eye[2] + TRAFFIC_DRIVEN) / GRID); gz++) {
        for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) if (!seen.has(r)) { seen.add(r); near.push(r) }
      }
    }
    let want = 0
    for (const r of near) { const w = Math.hypot(r.mx - eye[0], r.mz - eye[2]) < TRAFFIC_DRIVEN ? r.len * r.weight : 0; want += w; shares.push(want) }
    const total = want
    const stationBoost = maxStationFactor(eye[0], eye[2])
    const dens = placeConfig.trafficDensity
    const cap = Math.max(1, Math.round((70 + 18 * stationBoost) * dens))
    want = Math.min(cap, Math.round(want * (1 + 0.35 * stationBoost) * hourly(TRAFFIC, o.hour()) * dens))
    if (racing) want = Math.round(want * racing.density)
    const cars = carModels()
    const firstRobotaxi = ROBOTAXI_SERVICES.length ? robotaxiModels.get(ROBOTAXI_SERVICES[0].id) : undefined
    if ((!cars.length && !firstRobotaxi) || !total || want <= 0) return
    const hasEscapeRoad = near.some((cand) => cand.open !== false && !cand.blocked && !cand.tunnel && cand.layer >= 0 && !leadsToDeadEnd(cand))
    let activeEmergencyCount = 0
    for (let i = 0; i < traffic.length; i++) if (traffic[i].emergency) activeEmergencyCount++
    const policeScale = placeConfig.policePresence
    const maxAmbientEmergency = Math.max(1, Math.round(3 * Math.max(0.5, policeScale)))
    const policeShare = 0.58 * policeScale
    const ambShare = 0.42
    const emergencyShare = EMERGENCY_SPAWN_SHARE * (policeShare + ambShare)

    ensureAllVehicleGrid()
    for (let tries = 0; tries < (any ? 300 : 6) && traffic.length < want; tries++) {
      const pick = random() * total
      let lo = 0, hi = shares.length - 1
      while (lo < hi) { const m = (lo + hi) >> 1; if (shares[m] < pick) lo = m + 1; else hi = m }
      const r = near[lo]
      if (!r || roadHeld(r.key) || !open(r) || leadsToClosedTunnel(r, 2) || (hasEscapeRoad && leadsToDeadEnd(r))) continue
      const s = random() * r.len, lane = Math.floor(random() * r.lanes)
      lanePoint(r, lane, s, P)
      const sg = o.land.ground_at(Math.round(P.x), Math.round(P.z))
      const by = bridgeSurfaceAt(r, P.x, P.z)
      if (sg <= -25 || (by <= -1_000_000 && o.land.feet_at(Math.round(P.x), Math.round(P.z)) - sg > 30)) continue
      const spawnY = by > -1_000_000 ? by : sg + 1
      const d = Math.hypot(P.x - eye[0], P.z - eye[2])
      if (d > TRAFFIC_DRIVEN || (!any && (d < 1200 || !unseen(P.x, P.z, view)))) continue
      const nearSlots = allVehicleGrid.queryRadius(P.x, P.z, 150, vehSlotScratch)
      let laneCrowd = false
      for (let k = 0; k < nearSlots; k++) {
        const oc = vehicles.records[vehSlotScratch[k]]
        if (oc && oc.kind === 'traffic' && oc.road === r && oc.lane === lane && Math.abs(oc.s! - s) < 120) { laneCrowd = true; break }
      }
      if (laneCrowd) continue
      const m0 = cars.length ? mixOf(r, cars) : firstRobotaxi!
      let emergency: EmergencyKind | undefined
      let m = m0
      if (m.kind !== 'robotaxi' && m.kind !== 'truck' && emergencyShare > 0 && random() < emergencyShare && activeEmergencyCount < maxAmbientEmergency) {
        const isPolice = policeScale > 0 && random() < policeShare / (policeShare + ambShare)
        emergency = isPolice ? 'police' : 'ambulance'
        if (emergency === 'ambulance' && ready.get('van')) m = ready.get('van')!
        else if (emergency === 'police') m = patrolCar() ?? m
        activeEmergencyCount++
      }
      const paint = emergency ? -1 : pickCivilianPaint(m, random, random)
      if (taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 40, m.wide / 2, 2, true, spawnY)) continue
      const seedId = ids + 1
      const prof = driverProfile(seedId, m.kind, emergency)
      const c = vehicles.alloc({
        id: ids++, model: m, paint, kind: 'traffic', seed: seedId,
        lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
        occupant: m.kind === 'robotaxi' ? 'none' : 'seated',
        x: P.x, y: 0, z: P.z, heading: 0, pitch: 0, v: limit(r) * prof.speedBias * (0.5 + random() * 0.4),
      })
      c.road = r; c.prev = null; c.next = null; c.lane = lane; c.s = s
      c.hold = null; c.stuck = 0; c.lidarAngle = random() * Math.PI * 2
      c.profile = prof; c.emergency = emergency
      setSirenFlag(c, emergency === 'ambulance')
      c.next = choose(r, m.kind)
      pose(c, true)
      traffic.push(c)
    }
  }

  // ── Oncoming traffic check (drivingSide-aware & spatially indexed via trafficGrid) ──
  const oncoming = (c: Car, r: Road, ax: number, az: number, jx: number, jz: number) => {
    const checkCandidate = (oCar: Car | null | undefined): boolean => {
      if (!oCar || oCar === c || isEvicted(oCar.lifecycle) || oCar.kind !== 'traffic' || !oCar.road) return false
      const or = oCar.road
      if (or.b === r.b && or !== r) {
        along(or.p, or.cum, or.len, Q)
        if (Q.tx * ax + Q.tz * az > -0.7) return false
        const left = or.len - oCar.s!
        if (left > 60 + oCar.v * 4 || (oCar.v < 2 && left > 25)) return false
        if (oCar.next && turning(or, oCar.next) === sideSign) return false
        return true
      }
      if (oCar.prev && oCar.prev.b === r.b && oCar.s! < 70) {
        along(oCar.prev.p, oCar.prev.cum, oCar.prev.len, Q)
        if (Q.tx * ax + Q.tz * az > -0.7 || turning(oCar.prev, or) === sideSign) return false
        return true
      }
      return false
    }
    const oncomingRange = Math.max(450, 60 + maxTrafficSpeed * 4 + 160)
    if (oncomingRange > 2400) {
      for (let i = 0; i < traffic.length; i++) {
        if (checkCandidate(traffic[i])) return true
      }
      return false
    }
    const count = trafficGrid.queryRadius(jx, jz, oncomingRange, trIdxScratch)
    for (let k = 0; k < count; k++) {
      if (checkCandidate(vehicles.records[trIdxScratch[k]])) return true
    }
    return false
  }

  // ── Scheduled buses & trolleybuses ──
  const busSpawn = (view: View, any: boolean, t: number) => {
    if (placeConfig.trafficDensity <= 0) return
    if (!any && Math.abs(t - busLooked) < 0.5) return
    busLooked = t
    const hour = ((o.hour() % 24) + 24) % 24, eye = view.eye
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
        lanePoint(on.r, lane, s, P)
        const d = Math.hypot(P.x - eye[0], P.z - eye[2])
        if (d > TRAFFIC_DRIVEN || (!any && (d < 1200 || !unseen(P.x, P.z, view)))) continue
        if (!open(on.r)) continue
        if (traffic.some((c) => c.route?.piece === p && Math.hypot(c.x - P.x, c.z - P.z) < p.apart / 2)) continue
        if (traffic.some((c) => c.road === on.r && Math.abs(c.s! - s) < 150)) continue
        const bsg = o.land.ground_at(Math.round(P.x), Math.round(P.z))
        const bby = bridgeSurfaceAt(on.r, P.x, P.z)
        if (bby <= -1_000_000 && bsg <= -25) continue
        const busY = bby > -1_000_000 ? bby : bsg + 1
        if (taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 40, m.wide / 2, 2, true, busY)) continue
        const id = ids++
        const c = vehicles.alloc({
          id, model: m, paint: -1, kind: 'traffic', seed: ids,
          lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
          occupant: 'seated',
          x: P.x, y: 0, z: P.z, heading: 0, pitch: 0, v: limit(on.r) * 0.5,
        })
        c.road = on.r; c.prev = null; c.next = null; c.lane = lane; c.s = s
        c.hold = null; c.stuck = 0; c.route = { piece: p, i: on.i, served: s }
        c.next = nextOf(c, on.r)
        pose(c, true)
        traffic.push(c)
      }
    }
  }

  // ── Multi-service robotaxi charging depots ──
  const depots: DepotState[] = ROBOTAXI_SERVICES.map((service) => ({
    service,
    model: robotaxiModels.get(service.id) ?? null,
    borns: null,
    shown: false,
    mascotAngle: 0,
    inGateLift: 0,
    outGateLift: 0,
    lastSpawn: -99,
    arrivals: 0,
    departures: 0,
    pieces: {
      gantry: null, mascot: null, northCanopy: null, southCanopy: null, pavilion: null,
      inGate: null, outGate: null, inGatePosts: null, outGatePosts: null,
      chargers: service.station.bays.map(() => null),
      chargerActive: service.station.bays.map(() => false),
      bollards: [],
    },
  }))
  const depotByService = new Map<string, DepotState>(depots.map((d) => [d.service.id, d]))
  const onRobotaxiModelReady = (built: Model) => {
    const depot = depotByService.get(built.id)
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
          if (!open(r) || r.len < 60) continue
          for (let lane = 0; lane < r.lanes; lane++) {
            for (let s = 20; s <= r.len - 25; s += 20) {
              lanePoint(r, lane, s, P)
              const d = Math.hypot(P.x - c.x, P.z - c.z)
              const alignPenalty = (P.tx * fx + P.tz * fz) < -0.5 ? 65 : 0
              if (d + alignPenalty < bestD) { bestD = d + alignPenalty; bestR = r; bestS = s; bestLane = lane }
            }
          }
        }
      }
    }
    if (!bestR) return false
    c.road = bestR; c.s = bestS; c.lane = bestLane; c.prev = null; c.next = choose(bestR, c.model.kind)
    c.kind = 'traffic'; c.stuck = 0; c.held = 0; c.v = Math.max(c.v, 22)
    vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
    pose(c)
    traffic.push(c)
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
    const id = ids++
    const c = vehicles.alloc({
      id, model: depot.model!, paint: -1, kind: phase === 'charging' ? 'parked' : 'traffic', seed: ids,
      lifecycle: { kind: 'depot', depot: { serviceId: depot.service.id, phase, bay: bayIdx, until: now + 9 + random() * 18, pts: path.pts, cum: path.cum, s } },
      occupant: 'none',
      x, y: 0, z, heading, pitch: 0, v: phase === 'charging' ? 0 : 28,
    })
    c.lidarAngle = random() * Math.PI * 2
    settle(c)
    indexVehicleImmediate(c)
    depotCars.push(c)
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
  const hideStations = () => { for (const depot of depots) hideDepot(depot) }

  // ── Shared obstacle & scratch buffers for drive() / depotStep() / tramsDrive() ──
  const obstacles: TrafficObstacle[] = []
  const aiObstacles: ObstacleBox[] = []
  const emitters: EmergencyEmitter[] = []
  const pedPts: [number, number][] = []
  const pedPtPool: [number, number][] = []
  const nearMissPedsScratch: [number, number][] = []
  const stalledPerRoad = new Map<string, number>()
  const prevRouteScratch = { piece: null as unknown as BusPiece, i: 0, served: 0, dwell: undefined as number | undefined }
  const prevPoseScratch = {
    x: 0, z: 0, y: 0, heading: 0, pitch: 0, roll: 0 as number | undefined,
    s: 0, road: undefined as Road | undefined, prev: null as Road | null | undefined, next: null as Road | null | undefined, lane: 0 as number | undefined,
    laneShift: 0, overtakeShift: 0, sirenYieldShift: 0,
    laneShiftVel: 0, overtakeShiftVel: 0, sirenYieldVel: 0, steerYaw: 0,
    route: undefined as Car['route'] | undefined,
  }
  const pushPedPt = (x: number, z: number, idx: number) => {
    let pt = pedPtPool[idx]
    if (!pt) { pt = [x, z]; pedPtPool[idx] = pt }
    else { pt[0] = x; pt[1] = z }
    pedPts.push(pt)
  }
  const aliveBoxes: { x: number; y: number; z: number; heading: number; halfL: number; halfW: number }[] = []
  const liveEntries: { x: number; y: number; z: number; heading: number; hx: number; hz: number; halfL: number; halfW: number; v: number; car?: Car }[] = []
  const meCarScratch = { x: 0, y: 0, z: 0, hx: 0, hz: 0, halfL: 0, halfW: 0, v: 0, id: 0, offLane: false }
  const isOffLane = (c: Car) => !!(c.overtake || Math.abs(c.overtakeShift ?? 0) > 4 || Math.abs(c.laneShift ?? 0) > 4)

  const queryLocalAiObstacles = (x: number, z: number, radius: number): ObstacleBox[] => {
    const n = aiObstacleGrid.queryRadius(x, z, radius, aiObIdxScratch)
    aiObScratch.length = 0
    for (let k = 0; k < n; k++) aiObScratch.push(aiObstacles[aiObIdxScratch[k]])
    return aiObScratch
  }

  const pushAiObstacle = (ob: ObstacleBox) => {
    const idx = aiObstacles.length
    aiObstacles.push(ob)
    const r = Math.max(ob.halfL, ob.halfW) + 8
    aiObstacleGrid.insertCircle(idx, ob.x, ob.z, r)
  }

  const depotStep = (dt: number, view: View) => {
    if (dt <= 0) return
    const now = simTimeNow()
    for (const depot of depots) {
      if (!depot.model) continue
      const st = depot.service.station, sid = depot.service.id
      const dist = Math.hypot(view.eye[0] - st.cx, view.eye[2] - st.cz)
      if (dist > st.drawReach) {
        for (let i = depotCars.length - 1; i >= 0; i--) {
          if (vehicleDepotOf(depotCars[i].lifecycle)?.serviceId === sid) {
            const dc = depotCars[i]
            depotCars.splice(i, 1)
            freeVehicle(dc)
          }
        }
        continue
      }
      if (placeConfig.trafficDensity <= 0) continue
      const own = depotCars.filter((c) => vehicleDepotOf(c.lifecycle)?.serviceId === sid)
      if (!own.length) {
        spawnDepotRobotaxi(depot, 0, 'charging', now + 12)
        spawnDepotRobotaxi(depot, 1, 'charging', now + 24)
        spawnDepotRobotaxi(depot, 3, 'charging', now + 18)
        spawnDepotRobotaxi(depot, 5, 'charging', now + 30)
        spawnDepotRobotaxi(depot, 4, 'exiting', now, 0.28)
        spawnDepotRobotaxi(depot, 2, 'entering', now, 0.16)
        depot.lastSpawn = now
      }
      const ownNow = depotCars.filter((c) => vehicleDepotOf(c.lifecycle)?.serviceId === sid)
      const occupiedBays = new Set(ownNow.map((c) => vehicleDepotOf(c.lifecycle)!.bay))
      const hasExiting = ownNow.some((c) => vehicleDepotOf(c.lifecycle)!.phase === 'exiting')
      const hasEntering = ownNow.some((c) => vehicleDepotOf(c.lifecycle)!.phase === 'entering')
      if (!hasEntering && occupiedBays.size < Math.max(1, st.bays.length - 1) && now - depot.lastSpawn > 8) {
        const freeBays = st.bays.filter((b) => !occupiedBays.has(b.id))
        const [ix, iz] = st.inRoad
        const nOb = obstacleGrid.queryRadius(ix, iz, 80, obIdxScratch)
        let clear = true
        for (let k = 0; k < nOb; k++) {
          const ob = obstacles[obIdxScratch[k]]
          if (Math.hypot(ob.x - ix, ob.z - iz) < 65) { clear = false; break }
        }
        if (freeBays.length && clear) {
          const pickBay = freeBays[Math.floor(random() * freeBays.length)]
          spawnDepotRobotaxi(depot, pickBay.id, 'entering', now, 0)
          occupiedBays.add(pickBay.id)
          depot.lastSpawn = now
        }
      }
      for (let i = depotCars.length - 1; i >= 0; i--) {
        const c = depotCars[i], d = vehicleDepotOf(c.lifecycle)
        if (!d || d.serviceId !== sid) continue
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (d.phase === 'charging' ? 1.2 : 4.6)
        if (isEntryHeld(c.lifecycle)) { c.v = 0; syncVehicle(c); continue }
        if (d.phase === 'charging') {
          c.v = 0
          if (now >= d.until && !hasExiting && !depotCars.some((o2) => o2 !== c && vehicleDepotOf(o2.lifecycle)?.serviceId === sid && vehicleDepotOf(o2.lifecycle)?.phase === 'exiting')) {
            const p = exitPathFor(st, d.bay)
            d.phase = 'exiting'; d.pts = p.pts; d.cum = p.cum; d.s = 0; c.kind = 'traffic'
          }
          continue
        }
        const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        let gap = Infinity
        const nOb = obstacleGrid.queryRadius(c.x, c.z, 170, obIdxScratch)
        for (let k = 0; k < nOb; k++) {
          const ob = obstacles[obIdxScratch[k]]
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
            d.phase = 'charging'; d.until = now + 12 + random() * 16
            depot.arrivals++
            settle(c)
            syncVehicle(c)
          } else {
            const [x, z] = d.pts[d.pts.length - 1]
            c.x = x; c.z = z; c.v = 0; d.s = total
            if (now >= (d.retryRoadAt ?? 0)) {
              if (attachToCityRoad(c)) { depotCars.splice(i, 1); depot.departures++ }
              else { d.retryRoadAt = now + 0.5; settle(c); syncVehicle(c) }
            }
          }
          continue
        }
        const sp = sampleDepotPath(d.pts, d.cum, d.s)
        c.x = sp.x; c.z = sp.z; c.heading = sp.heading
        settle(c)
        syncVehicle(c)
      }
    }
  }

  const showStations = (view: View, dt: number) => {
    for (const depot of depots) {
      if (!depot.model) continue
      const st = depot.service.station, sid = depot.service.id, sp = depot.pieces
      const dist = Math.hypot(view.eye[0] - st.cx, view.eye[2] - st.cz)
      if (dist > st.drawReach) { hideDepot(depot); continue }
      const B = (depot.borns ??= buildStationBorns(depot.service))
      const eastQ = turnOf(HEAD_FRONT, st.eastHeading, 0)
      const westQ = turnOf(HEAD_FRONT, st.eastHeading + Math.PI, 0)
      const placeStatic = (cur: Piece | null, born: import('../told.ts').Born, uM: number, wM: number, q: [number, number, number, number], cellSize: number, yAdd = -0.2): Piece => {
        const p = cur ?? o.pieces.add(born, true)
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
      if (!sp.mascot) sp.mascot = o.pieces.add(B.mascot, true)
      sp.mascot.pos = [gx, gy + 65.5, gz]
      sp.mascot.rot = mulQ(eastQ, [0, Math.sin(depot.mascotAngle / 2), 0, Math.cos(depot.mascotAngle / 2)])
      sp.mascot.cell = 0.5
      sp.northCanopy = placeStatic(sp.northCanopy, B.canopy, -12.4, 2.0, eastQ, 1)
      sp.southCanopy = placeStatic(sp.southCanopy, B.canopy, 12.4, 2.0, westQ, 1)
      sp.pavilion = placeStatic(sp.pavilion, B.pavilion, 0, 23.5, eastQ, 1)
      for (let i = 0; i < st.bays.length; i++) {
        const b = st.bays[i]
        const active = depotCars.some((c) => { const d = vehicleDepotOf(c.lifecycle); return d?.serviceId === sid && d.bay === b.id && d.phase === 'charging' })
        if (!sp.chargers[i] || sp.chargerActive[i] !== active) {
          sp.chargers[i]?.destroy()
          sp.chargers[i] = o.pieces.add(active ? B.chargerActive : B.chargerIdle, true)
          sp.chargerActive[i] = active
        }
        placeStatic(sp.chargers[i], active ? B.chargerActive : B.chargerIdle, b.row === 'north' ? -13.9 : 13.9, b.w, b.row === 'north' ? eastQ : westQ, 0.5)
      }
      const inGatePt = st.toWorld(-4.6, -15.8)
      const outGatePt = st.toWorld(4.6, -15.8)
      const nearGate = (pt: readonly [number, number]) => {
        for (const c of depotCars) if (vehicleDepotOf(c.lifecycle)?.phase !== 'charging' && Math.hypot(c.x - pt[0], c.z - pt[1]) < 95) return true
        const nTr = trafficGrid.queryRadius(pt[0], pt[1], 80, trIdxScratch)
        for (let k = 0; k < nTr; k++) { const c = vehicles.records[trIdxScratch[k]]; if (c && c.kind === 'traffic' && !isEvicted(c.lifecycle) && Math.hypot(c.x - pt[0], c.z - pt[1]) < 75) return true }
        const f = o.feet()
        if (f && Math.hypot(f[0] - pt[0], f[2] - pt[1]) < 65) return true
        for (const t of o.alive.things) { const w = o.alive.where(t); if (w && Math.hypot(w.at[0] - pt[0], w.at[2] - pt[1]) < 85) return true }
        return false
      }
      const liftK = 1 - Math.exp(-dt * 5.2)
      depot.inGateLift += ((nearGate(inGatePt) ? 1.35 : 0) - depot.inGateLift) * liftK
      depot.outGateLift += ((nearGate(outGatePt) ? 1.35 : 0) - depot.outGateLift) * liftK
      sp.inGatePosts = placeStatic(sp.inGatePosts, B.gatePosts, -1.65, -15.8, westQ, 0.5)
      sp.outGatePosts = placeStatic(sp.outGatePosts, B.gatePosts, 1.65, -15.8, eastQ, 0.5)
      if (!sp.inGate) sp.inGate = o.pieces.add(B.gateArm, true)
      const [igx, igz] = st.toWorld(-1.85, -15.8)
      const igy = feetAt(igx, igz) - 0.2
      sp.inGate.pos = [igx, igy + 10.6, igz]
      sp.inGate.rot = mulQ(westQ, [-Math.sin(depot.inGateLift / 2), 0, 0, Math.cos(depot.inGateLift / 2)])
      sp.inGate.cell = 0.5
      if (!sp.outGate) sp.outGate = o.pieces.add(B.gateArm, true)
      const [ogx, ogz] = st.toWorld(1.85, -15.8)
      const ogy = feetAt(ogx, ogz) - 0.2
      sp.outGate.pos = [ogx, ogy + 10.6, ogz]
      sp.outGate.rot = mulQ(eastQ, [-Math.sin(depot.outGateLift / 2), 0, 0, Math.cos(depot.outGateLift / 2)])
      sp.outGate.cell = 0.5
      const bollardPts: [number, number][] = [[-14.5, -18.5], [14.5, -18.5], [-16.5, -9.5], [16.5, -9.5], [-16.5, 16.5], [16.5, 16.5], [-13.5, 22.0], [13.5, 22.0]]
      while (sp.bollards.length < bollardPts.length) sp.bollards.push(o.pieces.add(B.bollard, true))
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
    const refX = opts.at ? opts.at[0] : (lastEye ? lastEye[0] : 0)
    const refZ = opts.at ? opts.at[1] : (lastEye ? lastEye[2] : 0)
    const wantHidden = Boolean(opts.hidden)
    const minDist = opts.minDist ?? 600
    const riding = wantHidden && o.alive.riding ? o.alive.where(o.alive.riding) : null
    const feet = wantHidden && !riding ? o.feet() : null
    const playerX = riding ? riding.at[0] : feet ? feet[0] : lastEye ? lastEye[0] : refX
    const playerZ = riding ? riding.at[2] : feet ? feet[2] : lastEye ? lastEye[2] : refZ
    const hasPlayerPos = wantHidden && Boolean(riding || feet || lastEye)

    const candidates: Road[] = []
    if (opts.roadKey) {
      const exactRoad = roads.get(opts.roadKey)
      if (!exactRoad) return null
      candidates.push(exactRoad)
    } else {
      nearestRoads({
        k: 48, x: refX, z: refZ, grid: GRID, maxRing: PUT_RINGS, bucket: (gx, gz) => roadGrid.get(cellKeyOf(gx, gz)), all: () => roads.values(),
        ok: (cand) => !(cand.len < 60 || cand.blocked || (cand.tunnel && !cand.excavatedTunnel) || cand.layer < 0 || cand.open === false) &&
          !(wantHidden && roadHeld(cand.key)) && roads.get(cand.key) === cand,
      }, candidates)
    }

    let r: Road | null = null
    let lane = 0
    let s = 0
    const sTries = [0, 0, 0, 0, 0, 0]
    const slotOk = (cand: Road, x: number, z: number, tx: number, tz: number) => {
      if (taken(x, z, tx, tz, m.long / 2 + 10, m.wide / 2 + 1, 2)) return false
      if (!wantHidden) return true
      if (hasPlayerPos && Math.hypot(x - playerX, z - playerZ) < minDist) return false
      if (lastView && !unseen(x, z, lastView)) return false
      if (cand.open === null && o.land.ground_at(Math.round(x), Math.round(z)) <= -25) return false
      return true
    }

    outer: for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci]
      if (!opts.roadKey) {
        probes = Math.max(probes, 2)
        if (!open(cand)) continue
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
          lanePoint(cand, tryLane, tryS, P)
          if (slotOk(cand, P.x, P.z, P.tx, P.tz)) {
            r = cand
            lane = tryLane
            s = tryS
            break outer
          }
        }
      }
    }
    if (!r) return null
    const seedId = ids + 1
    const prof = driverProfile(seedId, m.kind, role)
    const c = vehicles.alloc({
      id: ids++, model: m, paint: -1, kind: 'traffic', seed: seedId,
      lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
      occupant: m.kind === 'robotaxi' ? 'none' : 'seated',
      x: P.x, y: 0, z: P.z, heading: 0, pitch: 0,
      v: limit(r) * prof.speedBias * 0.75,
    })
    c.road = r; c.prev = null; c.next = null; c.lane = lane; c.s = s
    c.hold = null; c.stuck = 0; c.profile = prof
    dress(c)
    c.next = nextOf(c, r)
    pose(c, true)
    traffic.push(c)
    if (c.racer !== undefined || c.emergency) mark(BODY_SPAWN)
    return c
  }

  const retireOrRemove = (c: Car, i: number, view: View, d: number): boolean => {
    if (d > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) {
      letGo(c); traffic.splice(i, 1); freeVehicle(c); return true
    }
    if (c.racer !== undefined) return false
    letGo(c)
    vehicles.transition(c, { kind: 'retiring' })
    c.v = 0
    c.stuck = 0
    c.holdStall = 0
    c.wait = 'queue'
    c.waitReason = undefined
    c.overlapTime = 0
    syncVehicle(c)
    return false
  }

  const startUTurn = (c: Car, back: Road, backLane: number, ns: number, view: View) => {
    const fromX = c.x, fromZ = c.z, fromHeading = c.heading
    c.prev = null; c.road = back; c.s = ns; c.v = 0; c.lane = backLane
    c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0; c.route = undefined
    c.next = choose(back, c.model.kind); c.stuck = 0; c.holdStall = 0; c.blockedAheadTime = 0
    letGo(c)
    lanePoint(back, backLane, ns, Q)
    const toX = Q.x, toZ = Q.z, toHeading = Math.atan2(Q.tz, Q.tx)
    if (unseen(fromX, fromZ, view) && unseen(toX, toZ, view)) {
      vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
      pose(c)
    } else {
      vehicles.transition(c, { kind: 'uturn', uturn: { fromX, fromZ, fromHeading, toX, toZ, toHeading, t: 0, dur: 1.8 } })
      c.x = fromX; c.z = fromZ; c.heading = fromHeading
      c.wait = 'queue'
      syncVehicle(c)
    }
  }

  // ── Main traffic simulation step (O(N) via SpatialHashGrid) ──
  const drive = (dt: number, view: View, t: number) => {
    if (dt <= 0) return
    const simTime = simTimeNow()
    for (let k = nearMissCues.length - 1; k >= 0; k--) {
      if (simTime - nearMissCues[k].at > 2.4) nearMissCues.splice(k, 1)
    }
    const rainNow = o.rain()
    obstacles.length = 0
    aiObstacles.length = 0
    emitters.length = 0
    pedPts.length = 0
    stalledPerRoad.clear()
    activeCongested.clear()
    stuckRobotaxis.length = 0
    obstacleGrid.clear()
    aiObstacleGrid.clear()
    trafficGrid.clear()
    maxTrafficSpeed = 0
    liveVehicleGrid.clear()
    pedNearMissGrid.clear()
    liveEntries.length = 0
    for (const k of blockedRoads) activeCongested.add(k)

    const pushObstacle = (ob: TrafficObstacle) => {
      const idx = obstacles.length
      obstacles.push(ob)
      const r = Math.max(ob.long, ob.wide) + 8
      obstacleGrid.insertCircle(idx, ob.x, ob.z, r)
    }
    const pushLiveEntry = (x: number, y: number, z: number, heading: number, hx: number, hz: number, halfL: number, halfW: number, v: number, car?: Car) => {
      const idx = liveEntries.length
      liveEntries.push({ x, y, z, heading, hx, hz, halfL, halfW, v, car })
      const r = Math.max(halfL, halfW) + 32
      liveVehicleGrid.insertCircle(idx, x, z, r)
    }

    for (let ti = 0; ti < traffic.length; ti++) {
      const c = traffic[ti]
      const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      const rtStuck = vehicleRtStuckOf(c.lifecycle)
      if (rtStuck) stuckRobotaxis.push(c)
      const stalled = Boolean(rtStuck || isRetiring(c.lifecycle) || (c.v < 2 && !isQueued(c.lifecycle) && (c.stuck ?? 0) > 1.2))
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c, stalled, offLane: isOffLane(c) })
      pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id, stalled })
      trafficGrid.insertPoint(c.slotIdx, c.x, c.z)
      if (c.v > maxTrafficSpeed) maxTrafficSpeed = c.v
      if (c.racer !== undefined && c.racer > maxTrafficSpeed) maxTrafficSpeed = c.racer
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
      if (c.road && (Math.abs(c.laneShift ?? 0) > 2 || c.overtake)) {
        lanePoint(c.road, c.lane!, c.s!, P)
        const targetSh = c.overtake ? c.overtake.shiftTarget : 0
        pushAiObstacle({
          x: P.x - P.tz * targetSh, y: c.y, z: P.z + P.tx * targetSh,
          halfL: hl + 4, halfW: hw + 1,
          v: c.v, hx: P.tx, hz: P.tz, id: c.id,
        })
      }
      if (hasSirenActive(c)) {
        emitters.push({ id: c.id, kind: c.emergency!, x: c.x, y: c.y, z: c.z, hx: ch, hz: sh, v: c.v, active: true })
      }
      if (c.road) {
        if (rtStuck) {
          if (c.road.lanes === 1) activeCongested.add(c.road.key)
          else stalledPerRoad.set(c.road.key, (stalledPerRoad.get(c.road.key) ?? 0) + 2)
        } else if (isBlockedByObstruction(c.lifecycle) && c.v < 4) {
          stalledPerRoad.set(c.road.key, (stalledPerRoad.get(c.road.key) ?? 0) + 1)
        }
      }
    }
    for (const [rKey, cnt] of stalledPerRoad) {
      if (cnt >= 3) activeCongested.add(rKey)
    }
    activeBlockedSig = blockedSetKey(activeCongested)
    aiStats.activeEmergency = emitters.length
    streetMacro?.tick(simMs(), rainNow, craters)

    for (const c of depotCars) {
      const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
    }
    for (const c of parked.values()) if (!vehicleThingOf(c.lifecycle)) {
      const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: 0, hx: ch, hz: sh })
      pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: 0, hx: ch, hz: sh })
    }
    for (const h of craters) {
      pushObstacle({ x: h.x, z: h.z, long: h.r, wide: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
      pushAiObstacle({ x: h.x, z: h.z, halfL: h.r, halfW: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
    }
    for (let j = 0; j < cables.length; j++) {
      const c = cables[j], ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
    }
    for (let j = 0; j < trams.length; j++) {
      const c = trams[j], ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      const hl = c.model.long / 2, hw = c.model.wide / 2
      pushObstacle({ x: c.x, y: c.y, z: c.z, long: hl, wide: hw, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      pushAiObstacle({ x: c.x, y: c.y, z: c.z, halfL: hl, halfW: hw, v: c.v, hx: ch, hz: sh, id: c.id })
      pushLiveEntry(c.x, c.y, c.z, c.heading, ch, sh, hl, hw, c.v, c)
    }
    aliveBoxes.length = 0
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (w) {
        const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
        const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
        const hdg = Math.atan2(w.front[2], w.front[0])
        pushObstacle({ x: w.at[0], y: w.at[1], z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], alive: true, stalled: v < 2.5 })
        pushAiObstacle({ x: w.at[0], y: w.at[1], z: w.at[2], halfL: hl, halfW: hw, v, hx: w.front[0], hz: w.front[2], stalled: v < 2.5 })
        aliveBoxes.push({ x: w.at[0], y: w.at[1], z: w.at[2], heading: hdg, halfL: hl, halfW: hw })
        pushLiveEntry(w.at[0], w.at[1], w.at[2], hdg, w.front[0], w.front[2], hl, hw, v)
      }
    }
    let pedPtIdx = 0
    for (const [x, y, z] of hooks.getCrossing()) {
      pushObstacle({ x, y, z, long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true })
      pushPedPt(x, z, pedPtIdx++)
    }
    for (const b of o.bodies()) {
      pushObstacle({ x: b[0], y: b[1], z: b[2], long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true })
      pushPedPt(b[0], b[2], pedPtIdx++)
    }
    const nearPeds = hooks.getNearPeds()
    let nearMissPeds = pedPts
    if (nearPeds.length) {
      nearMissPedsScratch.length = 0
      for (let k = 0; k < pedPts.length; k++) nearMissPedsScratch.push(pedPts[k])
      for (let k = 0; k < nearPeds.length; k++) nearMissPedsScratch.push(nearPeds[k])
      nearMissPeds = nearMissPedsScratch
    }
    for (let k = 0; k < nearMissPeds.length; k++) {
      pedNearMissGrid.insertPoint(k, nearMissPeds[k][0], nearMissPeds[k][1])
    }

    racers.length = 0
    if (racing?.line) {
      const me = o.alive.riding ? o.alive.where(o.alive.riding) : null
      if (me) racers.push(me.at[0], me.at[2])
      else racers.push(view.eye[0], view.eye[2])
      for (const tc of traffic) if (tc.racer !== undefined) racers.push(tc.x, tc.z)
    }

    let rtStuckCount = stuckRobotaxis.length

    for (let i = traffic.length - 1; i >= 0; i--) {
      const c = traffic[i], r = c.road!
      if (isRetiring(c.lifecycle)) {
        const dRet = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (dRet > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
        c.gridS = (c.gridS ?? 0) + dt
        if (racing?.line && c.racer === undefined && !c.macro && c.gridS > RACE_GRIDLOCK_S && marshalled(c.x, c.z)) {
          letGo(c); traffic.splice(i, 1); freeVehicle(c); continue
        }
        c.v = 0; c.stuck = 0; c.wait = 'queue'
        syncVehicle(c)
        continue
      }
      if (c.racer === 0) {
        c.v = 0; c.stuck = 0; c.wait = 'queue'; setDrivingFlags(c, true)
        c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0
        syncVehicle(c)
        continue
      }
      if (isEntryHeld(c.lifecycle)) {
        c.v = 0; c.stuck = 0; c.wait = 'entry'
        syncVehicle(c)
        continue
      }
      const uturn = vehicleUTurnOf(c.lifecycle)
      if (uturn) {
        uturn.t += dt
        const f = Math.min(1, uturn.t / uturn.dur)
        const e = f * f * (3 - 2 * f)
        let dH = uturn.toHeading - uturn.fromHeading
        while (dH > Math.PI) dH -= Math.PI * 2
        while (dH < -Math.PI) dH += Math.PI * 2
        c.x = uturn.fromX + (uturn.toX - uturn.fromX) * e
        c.z = uturn.fromZ + (uturn.toZ - uturn.fromZ) * e
        c.heading = uturn.fromHeading + dH * e
        c.v = 0; c.stuck = 0; c.wait = 'queue'
        settle(c)
        syncVehicle(c)
        if (f >= 1) {
          vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
          pose(c)
        }
        continue
      }

      const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      const profile = ensureProfile(c)
      const rf = rainDrivingFactors(profile, rainNow)
      const pedYieldBuf = crosswalkYieldBuffer(profile, c.v, rainNow)
      let gap = Infinity, lead = 0, why = '', leadCar: Car | undefined, leadAlive = false, hitCrater = false
      meCarScratch.x = c.x; meCarScratch.y = c.y; meCarScratch.z = c.z; meCarScratch.hx = hx; meCarScratch.hz = hz
      meCarScratch.halfL = c.model.long / 2; meCarScratch.halfW = c.model.wide / 2; meCarScratch.v = c.v; meCarScratch.id = c.id; meCarScratch.offLane = isOffLane(c)

      const obCount = obstacleGrid.queryRadius(c.x, c.z, 450, obIdxScratch)
      for (let oi = 0; oi < obCount; oi++) {
        const ob = obstacles[obIdxScratch[oi]]
        if (ob.car === c) continue
        if (Math.abs(ob.x - c.x) > 450 || Math.abs(ob.z - c.z) > 450) continue
        let g = trafficObstacleGap(meCarScratch, ob)
        if (g === Infinity) continue
        if (ob.isPedestrian && g > 4) g = Math.max(0.5, g - pedYieldBuf)
        if (g < gap) {
          gap = g
          lead = ob.v * (ob.hx * hx + ob.hz * hz)
          why = ob.car ? 'car' : ob.isPedestrian ? 'person' : ob.isCrater ? 'crater' : 'vehicle'
          leadCar = ob.car
          leadAlive = !!ob.alive
          hitCrater = !!ob.isCrater
        }
      }
      if (!r.bridge && !(r.layer > 0) && !r.excavatedTunnel) {
        const needCheck = c.dmgAt === undefined || simTime - c.dmgAt >= 0.12 || Math.hypot(c.x - (c.dmgX ?? 0), c.z - (c.dmgZ ?? 0)) >= 10
        if (needCheck) {
          c.dmgAt = simTime
          c.dmgX = c.x
          c.dmgZ = c.z
          let dmgHit = false
          const d1 = c.model.long * 0.5 + 4
          const d2 = c.model.long * 0.5 + 14
          for (let di = 0; di < 2; di++) {
            const dProbe = di === 0 ? d1 : d2
            const px = c.x + hx * dProbe, pz = c.z + hz * dProbe
            const pg = o.land.ground_at(Math.round(px), Math.round(pz))
            const wy = Math.floor(Math.max(c.y, pg > -25 ? pg : c.y) + 8)
            if (isSolidBuildingMat(o.land.world_kind(Math.floor(px), wy, Math.floor(pz)) & 15)) {
              dmgHit = true
              if (!craters.some((h) => Math.hypot(h.x - px, h.z - pz) < 24)) craters.push({ x: px, z: pz, r: 24 })
              break
            }
          }
          vehicles.setFlag(c, VF_DMG_HIT, dmgHit)
        }
        if (vehicles.hasFlag(c, VF_DMG_HIT)) {
          gap = 0; lead = 0; why = 'blast'; hitCrater = true; r.blocked = true; blockedRoads.add(r.key)
        }
      }

      // Emergency acoustic siren yielding (drivingSide-aware: right kerb in RHD, left kerb in LHD)
      const sy = emitters.length ? evaluateSirenYield({ id: c.id, x: c.x, y: c.y, z: c.z, hx, hz, lane: c.lane, lanes: r.lanes, emergency: c.emergency }, emitters) : null
      const syYielding = sy?.yielding ?? false
      const wasSyYielding = vehicles.hasFlag(c, VF_SIREN_YIELDING)
      if (syYielding && !wasSyYielding) {
        vehicles.setFlag(c, VF_SIREN_YIELDING, true)
        aiStats.sirenYields++
      } else if (!syYielding && wasSyYielding) {
        vehicles.setFlag(c, VF_SIREN_YIELDING, false)
      }
      let safeSirenTarget = sy ? sy.targetShift * sideSign : 0
      if (Math.abs(safeSirenTarget) > 0.5) {
        const curSy = c.sirenYieldShift ?? 0
        const deltaNeed = safeSirenTarget - curSy
        if (Math.abs(deltaNeed) > 0.5 && !isLaneClear({
          id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
          halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
          lateralShift: deltaNeed, forwardClear: 12, rearClear: 8, margin: 2,
        }, queryLocalAiObstacles(c.x, c.z, 120))) {
          safeSirenTarget = sideSign > 0 ? Math.max(curSy, safeSirenTarget * 0.45) : Math.min(curSy, safeSirenTarget * 0.45)
        }
        if (Math.abs(safeSirenTarget) > 0.5 && !isLateralPathClearOfWalls(r, c.lane!, c.s!, 40, safeSirenTarget, Math.max(9, c.model.wide * 0.45))) {
          safeSirenTarget = 0
        }
      }

      const isEmergencyActive = hasSirenActive(c) || c.racer !== undefined
      const left = r.len - c.s!
      let held = false
      let emergencyCaution = false
      let leftTurnCheck: { ax: number; az: number; jx: number; jz: number } | null = null
      const line = (at: number, because: string) => { if (left - at < gap) { gap = left - at; lead = 0; why = because } held = true }

      let marshal = left < 150 && racing?.line && !isEmergencyActive && busyJunction(r.b) ? raceMarshal(c, r) : ''
      if (marshal === 'hold' && (c.held ?? 0) > RACE_MARSHAL_WAIT_S) marshal = ''
      if (marshal === 'hold' && left > 25) line(30, 'marshal')
      if (left < 150 && busyJunction(r.b) && !marshal) {
        const j = junctionOf(r.b)
        along(r.p, r.cum, r.len, P)
        const ax = P.tx, az = P.tz
        if (r.ctl >= 2) {
          const light = lightFor(j, ax, az, t)
          const effBrakeStop = (BRAKE / rf.brakeMult) * 0.8
          if (isEmergencyActive) {
            if (light === 'red' && left < 95 && left > 12) emergencyCaution = true
          } else if (light === 'red' || (light === 'amber' && left - 35 > (c.v * c.v) / (2 * effBrakeStop))) {
            line(35, 'lights')
          } else if ((light === 'green' || light === 'amber') && yieldLeft && left > 29.5 && c.next && turning(r, c.next) === sideSign && (c.held ?? 0) < 90 && oncoming(c, r, ax, az, j.x, j.z)) {
            line(35, 'oncoming')
          }
          if (!isEmergencyActive && light !== 'red' && left >= 30 && c.next && turning(r, c.next) === sideSign) {
            leftTurnCheck = { ax, az, jx: j.x, jz: j.z }
          }
        } else {
          if (r.ctl === 1 && c.stopped !== r.b) {
            if (isEmergencyActive) {
              if (left < 60 && left > 10) emergencyCaution = true
              c.stopped = r.b
            } else {
              if (c.v < 1.5 && left < 60) { c.stopped = r.b; signStops++ }
              else line(30, 'stop sign')
            }
          }
          if (!held && !isEmergencyActive) {
            let h = holds.get(r.b)
            if (!h) holds.set(r.b, h = new Map())
            if (h.has(c)) {
              if (c.v < 2 && left > 40) {
                c.holdStall = (c.holdStall ?? 0) + dt
                if (c.holdStall > 2) { letGo(c); c.holdStall = 0 }
              } else {
                c.holdStall = 0
              }
            } else if (gap > left - 35 || left <= 40) {
              let straight = true
              if (c.next) { along(c.next.p, c.next.cum, 0, Q); straight = ax * Q.tx + az * Q.tz > 0.8 }
              for (const k of h.keys()) if (!vehicles.isValid(k.handle) || isEvicted(k.lifecycle)) h.delete(k)
              const priority = j.stops && r.ctl === 0
              const clear = priority || [...h.values()].every((o2) => straight && o2.straight && Math.abs(o2.ax * ax + o2.az * az) > 0.8)
              let yielding = false
              if (!priority && j.stops && !j.allway) {
                const nNear = trafficGrid.queryRadius(j.x, j.z, 260, trIdxScratch)
                for (let k = 0; k < nNear; k++) {
                  const o2 = vehicles.records[trIdxScratch[k]]
                  if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && o2.road && o2.road.b === r.b && o2.road.ctl === 0 && o2.road.len - o2.s! < 200 && o2.v > 5) {
                    yielding = true; break
                  }
                }
              }
              if ((clear && !yielding) || (c.held ?? 0) > 25) { h.set(c, { ax, az, straight }); c.holdStall = 0 }
              else line(30, 'its turn')
            }
          }
        }
      }
      if (c.route && !(racing?.line && raceWay(r) === 1)) {
        const R = c.route
        for (const [ri, at] of R.piece.stops) {
          if (ri !== R.i || at <= R.served) continue
          const ahead = at - c.s!
          if (ahead < -15) { R.served = at; continue }
          if (ahead > 300) break
          if (ahead < 15 && c.v < 3) {
            R.dwell ??= t + 10 + 12 * chance(c.seed, Math.round(at))
            if (t >= R.dwell) { R.served = at; R.dwell = undefined; busStops++; continue }
          }
          if (Math.max(0, ahead) < gap) { gap = Math.max(0, ahead); lead = 0; why = 'bus stop' }
          break
        }
      }
      if (c.next && left > 14 && left < 240 && (c.next.blocked || activeCongested.has(c.next.key))) {
        const detour = planLocalDetour(detourGraph, r, activeCongested, { kind: c.model.kind, cache: detourCache, blockedSignature: activeBlockedSig })
        if (detour) {
          const alt = roads.get(detour.nextKey)
          if (alt && alt !== c.next) {
            c.next = alt
            if (c.route) c.route = undefined
            if (c.macro && streetMacro) streetMacro.detoured(c.macro)
            setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
            aiStats.detours++
          }
        }
      }
      if (civilHeld(c, c.next)) c.next = choose(r, c.model.kind)
      if (!c.next && left < 220) {
        if (c.route && c.route.i + 1 >= c.route.piece.keys.length) c.route = undefined
        c.next = nextOf(c, r)
        if (!c.next && !isImmediateTunnelMouth(r) && left - 10 < gap) { gap = left - 10; lead = 0; why = 'end' }
      }

      let v0 = c.racer ?? limit(r) * profile.speedBias * rf.topSpeedScale
      const nowDrive = simTime
      const isRT = c.model.kind === 'robotaxi'
      const nudged = !!c.honked && nowDrive - c.honked < 2.5
      if (nudged && c.shaken !== undefined) c.shaken = undefined
      if (c.shaken !== undefined && simTime - c.shaken < 5) { v0 = 0.01; gap = Math.min(gap, 1); why = why || 'blast' }
      const onLineFlag = !!c.racerLine && !!c.next && (along(c.next.p, c.next.cum, Math.min(c.next.len, 100), Q), offLine(c.racerLine, Q.x, Q.z) < 60)
      if (c.next && left < 200 && !onLineFlag) {
        along(r.p, r.cum, r.len, P); along(c.next.p, c.next.cum, 0, Q)
        if (P.tx * Q.tx + P.tz * Q.tz < 0.8) {
          v0 = Math.min(v0, 45 * rf.cornerSpeedScale * Math.max(0.75, 1.12 - 0.14 * profile.caution))
        }
      }
      if (sy?.yielding) v0 = Math.min(v0, Math.max(6, limit(r) * sy.speedCapScale))
      if (emergencyCaution) v0 = Math.min(v0, 46)

      let rtStuck = vehicleRtStuckOf(c.lifecycle)
      if (isRT) {
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (rtStuck ? Math.sin(nowDrive * 5.2 + c.seed) * 7.5 + 1.5 : 4.8)
        const dEye = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        const rtPos: [number, number, number] = [c.x, c.y + 11, c.z]
        if (rtStuck) {
          if (nowDrive >= rtStuck.until || racing) {
            vehicles.transition(c, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false })
            rtStuck = undefined
            c.rtCool = nowDrive + 45
            if (dEye < 420) o.onRobotaxiAudio?.({ kind: 'yield', at: rtPos })
          } else {
            if (dEye < 260) {
              const beat = Math.floor((nowDrive - rtStuck.at) * 2.2)
              if (beat >= 0 && beat % 2 === 0 && rtStuck.lastHazard !== beat) {
                rtStuck.lastHazard = beat
                o.onRobotaxiAudio?.({ kind: 'hazard', at: rtPos })
              }
            }
            if (dEye < 420 && nowDrive >= (rtStuck.nextChime ?? rtStuck.at + 4.5)) {
              const step = rtStuck.chimeStep ?? 0
              rtStuck.chimeStep = step + 1
              rtStuck.nextChime = nowDrive + 6.5 + random() * 3.5
              o.onRobotaxiAudio?.({ kind: step % 2 === 0 ? 'support' : 'reverse', at: rtPos })
            }
            if (nowDrive >= rtStuck.stutter && gap > 14) {
              rtStuck.microEnd = nowDrive + 0.45
              rtStuck.stutter = nowDrive + 4.4 + random() * 3.0
              if (dEye < 340) o.onRobotaxiAudio?.({ kind: 'lidar', at: rtPos })
            }
            if (nowDrive < rtStuck.microEnd) {
              rtStuck.wasMicro = true
              v0 = 9
              gap = Math.min(gap, 14)
            } else {
              if (rtStuck.wasMicro) {
                rtStuck.wasMicro = false
                if (dEye < 340) o.onRobotaxiAudio?.({ kind: 'brake', at: rtPos })
              }
              v0 = 0.01
              gap = 0
              why = 'robotaxi-stuck'
            }
          }
        } else if (!racing && dEye < 1300 && nowDrive > (c.rtCool ?? 0) && rtStuckCount < 2 && !stuckRobotaxis.some((o2) => o2 !== c && Math.hypot(o2.x - c.x, o2.z - c.z) < 450)) {
          if (left > 14 && left < 78 && busyJunction(r.b) && c.rtNode !== r.b) {
            c.rtNode = r.b
            const nNear = trafficGrid.queryRadius(c.x, c.z, 185, trIdxScratch)
            let nearOtherRT = false
            for (let k = 0; k < nNear; k++) {
              const o2 = vehicles.records[trIdxScratch[k]]
              if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && o2.model.kind === 'robotaxi' && Math.hypot(o2.x - c.x, o2.z - c.z) < 180) { nearOtherRT = true; break }
            }
            if (random() < (nearOtherRT ? 0.42 : 0.15)) {
              const st = { stuckKind: 'intersection' as const, at: nowDrive, until: nowDrive + 24 + random() * 14, stutter: nowDrive + 3.2 + random() * 2.4, microEnd: 0, nextChime: nowDrive + 5.2 }
              vehicles.transition(c, { kind: 'robotaxi_stuck', stuck: st })
              rtStuck = st
              stuckRobotaxis.push(c)
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
            }
          } else if ((r.lanes === 1 || (r.flags & 4) !== 0) && c.s! > 55 && left > 55 && c.rtRoadKey !== r.key) {
            c.rtRoadKey = r.key
            const nNear = trafficGrid.queryRadius(c.x, c.z, 185, trIdxScratch)
            let tight = false
            for (let k = 0; k < nNear; k++) {
              const o2 = vehicles.records[trIdxScratch[k]]
              if (o2 && o2 !== c && o2.kind === 'traffic' && !isEvicted(o2.lifecycle) && Math.hypot(o2.x - c.x, o2.z - c.z) < 180) { tight = true; break }
            }
            if (random() < (tight ? 0.24 : 0.14)) {
              const st = { stuckKind: 'narrow' as const, at: nowDrive, until: nowDrive + 22 + random() * 14, stutter: nowDrive + 3.6 + random() * 2.6, microEnd: 0, nextChime: nowDrive + 5.2 }
              vehicles.transition(c, { kind: 'robotaxi_stuck', stuck: st })
              rtStuck = st
              stuckRobotaxis.push(c)
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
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
        : pullingOut
          ? Math.min(profile.followGapCells * rf.gapMult, 5.0)
          : profile.followGapCells * rf.gapMult
      const effV0 = pullingOut ? Math.min(v0, 42) : v0
      const want = minGap + c.v * (pullingOut ? Math.min(headway, 0.35) : headway) + (c.v * (c.v - lead)) / (2 * Math.sqrt(effGather * effBrake))
      const acc = effGather * (1 - (c.v / Math.max(0.01, effV0)) ** 4 - (gap < Infinity ? (Math.max(0, want) / Math.max(1, gap)) ** 2 : 0))
      c.v = Math.max(0, Math.min(effV0 * 1.05, c.v + Math.max(-effBrake * 3, acc) * dt))
      if (pullingOut && gap > 6 && c.v < 16) {
        c.v = Math.min(16, effV0 * 1.05, c.v + effGather * 1.15 * dt)
      }
      if (nudged && !rtStuck && why !== 'lights' && gap > 8 && c.v < 18) c.v = Math.min(gap * 1.4, c.v + GATHER * 1.6 * dt)
      if (gap < 5) c.v = Math.min(c.v, Math.max(0, gap) * 2)
      if (why === 'oncoming' && left >= 30 && left - c.v * dt < 30) {
        c.v = Math.min(c.v, Math.max(0, (left - 30.2) / Math.max(dt, 1e-3)))
      }
      const prevPose = prevPoseScratch
      prevPose.x = c.x; prevPose.z = c.z; prevPose.y = c.y
      prevPose.heading = c.heading; prevPose.pitch = c.pitch; prevPose.roll = c.roll
      prevPose.s = c.s!; prevPose.road = c.road; prevPose.prev = c.prev; prevPose.next = c.next; prevPose.lane = c.lane
      prevPose.laneShift = c.laneShift ?? 0; prevPose.overtakeShift = c.overtakeShift ?? 0; prevPose.sirenYieldShift = c.sirenYieldShift ?? 0
      prevPose.laneShiftVel = c.laneShiftVel ?? 0; prevPose.overtakeShiftVel = c.overtakeShiftVel ?? 0; prevPose.sirenYieldVel = c.sirenYieldVel ?? 0; prevPose.steerYaw = c.steerYaw ?? 0
      if (c.route) {
        prevRouteScratch.piece = c.route.piece; prevRouteScratch.i = c.route.i
        prevRouteScratch.served = c.route.served; prevRouteScratch.dwell = c.route.dwell
        prevPose.route = prevRouteScratch
      } else {
        prevPose.route = undefined
      }
      c.s! += c.v * dt
      if (leftTurnCheck && r.len - c.s! < 30) {
        leftTurns++
        if (oncoming(c, r, leftTurnCheck.ax, leftTurnCheck.az, leftTurnCheck.jx, leftTurnCheck.jz)) leftConflicts++
      }

      // Pedestrian near-miss emission (spatially queried via pedNearMissGrid)
      if (c.v >= 28 && nearMissPeds.length) {
        const nPed = pedNearMissGrid.queryRadius(c.x, c.z, c.model.long * 0.5 + 65, pedIdxScratch)
        if (nPed > 0) {
          pedNearMissScratch.length = 0
          for (let k = 0; k < nPed; k++) pedNearMissScratch.push(nearMissPeds[pedIdxScratch[k]])
          const cues = detectPedestrianNearMiss(
            { id: c.id, x: c.x, z: c.z, hx, hz, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v },
            pedNearMissScratch, simTime, pedNearMissCool, () => nextNearMissCueId++,
          )
          for (const cue of cues) {
            nearMissCues.push(cue)
            if (nearMissCues.length > 32) nearMissCues.shift()
          }
        }
      }

      const prevStuck = c.stuck ?? 0
      const leadYielding = !!(leadCar && (isQueued(leadCar.lifecycle) || vehicleRtStuckOf(leadCar.lifecycle) || leadCar.wait === 'person' || leadCar.wait === 'blast'))
      const queued = held || why === 'bus stop' || why === 'lights' || why === 'stop sign' || why === 'oncoming' || why === 'its turn' || (why === 'car' && leadYielding)
      setDrivingFlags(c, c.v < 2 && queued)
      c.held = held && c.v < 2 ? (c.held ?? 0) + dt : 0
      const movingLat = Math.abs(c.laneShiftVel ?? 0) > 1.0 || Math.abs(c.overtakeShiftVel ?? 0) > 1.0
      c.stuck = c.v < 2 && !movingLat && !queued && !rtStuck ? prevStuck + dt : 0
      c.wait = c.v < 2 ? (why === 'car' && leadYielding ? 'queue' : why) : ''
      c.gridS = c.wait === 'queue' ? (c.gridS ?? 0) + dt : 0

      if (!rtStuck && why === 'person' && c.v < 8) {
        c.pedBlockedTime = (c.pedBlockedTime ?? 0) + dt
        if (c.pedBlockedTime > profile.hornImpatience && nowDrive - (c.honkedBack ?? -99) > 12.0 && nowDrive - lastPedHorn > 4.5 && Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < 560) {
          c.honkedBack = nowDrive
          lastPedHorn = nowDrive
          const heavy = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
          const pitch = heavy ? 235 + chance(c.seed, 47) * 65 : 350 + chance(c.seed, 47) * 140
          hornQueue.push({ at: [c.x, c.y + 8, c.z], pitch, annoyed: profile.aggression > 0.55, when: nowDrive + 0.04 })
        }
      } else {
        c.pedBlockedTime = Math.max(0, (c.pedBlockedTime ?? 0) - dt * 1.5)
      }

      if (!rtStuck && c.v < 10 && stuckRobotaxis.length > 0) {
        const blockedByRT = stuckRobotaxis.some((sc) => {
          const st = vehicleRtStuckOf(sc.lifecycle)
          if (sc === c || !st || nowDrive - st.at < 0.9) return false
          const dx = sc.x - c.x, dz = sc.z - c.z, dd = Math.hypot(dx, dz)
          if (dd > 340) return false
          const ahead = (dx * hx + dz * hz) / Math.max(1, dd)
          return ahead > 0.15 || dd < 140
        })
        if (blockedByRT) {
          c.annoyedAt = (c.annoyedAt ?? 0) + dt
          if (c.annoyedAt > profile.hornImpatience && nowDrive - (c.honkedBack ?? -99) > 12.0 && nowDrive - lastStuckHorn > 5.5 && Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < 560) {
            c.honkedBack = nowDrive
            lastStuckHorn = nowDrive
            c.beamFlash = nowDrive + 0.65
            stuckHonksStat++
            const heavy = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
            const pitch = heavy ? 235 + chance(c.seed, 47) * 65 : 350 + chance(c.seed, 47) * 140
            hornQueue.push({ at: [c.x, c.y + 8, c.z], pitch, annoyed: true, when: nowDrive + 0.04 })
          }
        } else {
          c.annoyedAt = Math.max(0, (c.annoyedAt ?? 0) - dt * 0.5)
        }
      } else if (c.annoyedAt) {
        c.annoyedAt = Math.max(0, c.annoyedAt - dt)
      }

      // Returning city robotaxi turns into its charging station
      const homeDepot = isRT && !rtStuck && c.model.serviceId ? depotByService.get(c.model.serviceId) : undefined
      if (homeDepot?.shown && Math.hypot(c.x - homeDepot.service.station.inRoad[0], c.z - homeDepot.service.station.inRoad[1]) < 95 && !depotCars.some((dc) => { const d = vehicleDepotOf(dc.lifecycle); return d?.serviceId === homeDepot.service.id && d.phase === 'entering' })) {
        const sid = homeDepot.service.id, st = homeDepot.service.station
        const usedBays = new Set(depotCars.filter((dc) => vehicleDepotOf(dc.lifecycle)?.serviceId === sid).map((dc) => vehicleDepotOf(dc.lifecycle)!.bay))
        const freeBay = st.bays.find((b) => !usedBays.has(b.id))
        if (freeBay) {
          const p = enterPathFor(st, freeBay.id, c.x, c.z)
          vehicles.transition(c, { kind: 'depot', depot: { serviceId: sid, phase: 'entering', bay: freeBay.id, until: nowDrive + 20, pts: p.pts, cum: p.cum, s: 0 } })
          c.road = undefined; c.prev = null; c.next = null; c.v = Math.min(c.v, 28)
          letGo(c)
          traffic.splice(i, 1)
          depotCars.push(c)
          syncVehicle(c)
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
      setDrivingFlags(c, isQueued(c.lifecycle), laneObstructed && (c.v < 16 || gap < 130))
      if (laneObstructed) c.blockedAheadTime = (c.blockedAheadTime ?? 0) + dt
      else c.blockedAheadTime = Math.max(0, (c.blockedAheadTime ?? 0) - dt * 1.5)
      if (c.v >= 2 || (!livingObstruction && !(why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass'))) {
        c.waitReason = undefined
      }

      const reactDelay = isEmergencyActive ? 0.2 : 0.25 + (1 - profile.laneChangeWillingness) * 0.95
      const inStartTurn = !!(c.prev && c.s! < Math.min(CURVE, r.len / 2) && turning(c.prev, r) !== 0)
      const inEndTurn = !!(c.next && left < Math.min(CURVE, r.len / 2) && turning(r, c.next) !== 0)
      const nearControlledStop = busyJunction(r.b) && left < 40
      const onStraightSegment = !inStartTurn && !inEndTurn && !nearControlledStop
      let triedBypass = false
      let shifted = false
      if (!rtStuck && !syYielding && onStraightSegment && Math.abs(c.laneShift ?? 0) < 2 && !c.overtake && (c.blockedAheadTime ?? 0) >= reactDelay && simTime >= (c.laneChangeCoolAt ?? 0)) {
        triedBypass = true
        if (r.lanes > 1) {
          const localObs = queryLocalAiObstacles(c.x, c.z, 220)
          for (const delta of [-1, 1]) {
            const alt = c.lane! + delta
            if (alt < 0 || alt >= r.lanes) continue
            const deltaOff = laneOff(r, alt) - laneOff(r, c.lane!)
            if (isLaneClear({
              id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: deltaOff, margin: 4.5,
            }, localObs)) {
              c.lane = alt
              c.laneShift = (c.laneShift ?? 0) - deltaOff
              c.blockedAheadTime = 0
              c.stuck = 0
              c.waitReason = undefined
              setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
              c.laneChangeCoolAt = simTime + 1.3
              aiStats.laneChanges++
              letGo(c)
              lanePoint(r, alt, c.s!, Q)
              pushAiObstacle({ x: Q.x, y: c.y, z: Q.z, halfL: c.model.long / 2 + 4, halfW: c.model.wide / 2 + 1, v: c.v, hx: Q.tx, hz: Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
        if (!shifted && (r.lanes === 1 || (leadCar && vehicleRtStuckOf(leadCar.lifecycle)) || craterObstruction || why === 'vehicle')) {
          const obS = leadCar && leadCar.road === r ? (leadCar.s! + leadCar.model.long * 0.5) : (c.s! + Math.min(Math.max(gap, 25), 95) + 25)
          const passDist = Math.max(68, (obS - c.s!) + c.model.long + 26)
          // drivingSide-aware overtaking: pass into oncoming side first, then shoulder/kerb side
          const candShifts = !(r.flags & 1) ? [-33 * sideSign, 26 * sideSign] : [-28 * sideSign, 28 * sideSign]
          const localObs = queryLocalAiObstacles(c.x, c.z, passDist + 140)
          for (const shiftCand of candShifts) {
            const opposing = !(r.flags & 1) && (shiftCand * sideSign < 0)
            if (isLaneClear({
              id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: shiftCand, forwardClear: passDist, opposingLane: opposing, margin: 4,
            }, localObs) && isLateralPathClearOfWalls(r, c.lane!, c.s!, passDist, shiftCand, Math.max(9, c.model.wide * 0.45))) {
              c.overtake = { shiftTarget: shiftCand, clearS: obS + c.model.long * 0.5 + 24, roadKey: r.key, aroundId: leadCar?.id, startedAt: simTime }
              c.blockedAheadTime = 0
              if (c.overtakeFailedAt === undefined || simTime - c.overtakeFailedAt > 5) c.stuck = 0
              c.waitReason = undefined
              setDrivingFlags(c, isQueued(c.lifecycle), undefined, true)
              c.laneChangeCoolAt = simTime + 1.4
              aiStats.laneChanges++
              lanePoint(r, c.lane!, c.s!, Q)
              pushAiObstacle({ x: Q.x - Q.tz * shiftCand, y: c.y, z: Q.z + Q.tx * shiftCand, halfL: c.model.long / 2 + 6, halfW: c.model.wide / 2 + 1, v: c.v, hx: Q.tx, hz: Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
      }
      if (!shifted && !c.overtake && c.v < 2) {
        if (livingObstruction && (c.blockedAheadTime ?? 0) >= reactDelay && (triedBypass || !onStraightSegment)) {
          c.waitReason = 'obstruction-no-bypass'
        } else if (why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass') {
          c.waitReason = 'obstruction-no-bypass'
        }
      }

      const ackermannRate = Math.min(18, Math.max(0, c.v) * 0.40)
      const closeBypassActive = !rtStuck && !held && (why === 'car' || why === 'vehicle' || why === 'crater') && gap <= 6 && c.v < 6
      const bypassRate = closeBypassActive ? Math.max(ackermannRate, 6.0) : ackermannRate
      let latVel = 0
      if (c.laneShift) {
        const laneRate = Math.abs(c.laneShift) > 1 ? bypassRate : ackermannRate
        const lsStep = stepLateralShift(c.laneShift, 0, dt, laneRate, c.laneShiftVel ?? 0, 26)
        c.laneShift = lsStep.value
        c.laneShiftVel = lsStep.vel
        latVel += lsStep.vel
      } else {
        c.laneShiftVel = 0
      }
      if (c.overtake) {
        const overtakeAge = simTime - (c.overtake.startedAt ?? 0)
        const shiftingOut = Math.abs(c.overtakeShiftVel ?? 0) > 0.8 && Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) > 1
        const blockedOvertake = overtakeAge > 0.8 && !shiftingOut && c.v < 6 && (why === 'car' || why === 'vehicle') && (c.stuck ?? 0) > 0.6
        const aroundCar = c.overtake.aroundId !== undefined ? vehicles.getById(c.overtake.aroundId) : null
        const aroundGone = c.overtake.aroundId !== undefined && (
          !aroundCar ||
          Math.hypot(aroundCar.x - c.x, aroundCar.z - c.z) > 190 ||
          ((aroundCar.x - c.x) * hx + (aroundCar.z - c.z) * hz) < -(c.model.long * 0.5 + aroundCar.model.long * 0.5 + 18)
        )
        const pastOb = c.overtake.roadKey !== r.key || c.s! >= c.overtake.clearS || blockedOvertake || aroundGone
        if (pastOb) {
          const retShift = -(c.overtakeShift ?? 0)
          if (Math.abs(retShift) < 1 || isLaneClear({
            id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
            halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
            lateralShift: retShift, forwardClear: 28, rearClear: 18, margin: 3.5,
          }, queryLocalAiObstacles(c.x, c.z, 120))) {
            if (blockedOvertake) c.overtakeFailedAt = simTime
            c.overtake = undefined
          }
        }
      }
      if (c.overtakeShift || c.overtake) {
        const otOut = c.overtake !== undefined && Math.abs((c.overtakeShift ?? 0) - c.overtake.shiftTarget) > 1
        const otRate = otOut ? bypassRate : ackermannRate
        const otStep = stepLateralShift(c.overtakeShift ?? 0, c.overtake ? c.overtake.shiftTarget : 0, dt, otRate, c.overtakeShiftVel ?? 0, 26)
        c.overtakeShift = otStep.value
        c.overtakeShiftVel = otStep.vel
        latVel += otStep.vel
      } else {
        c.overtakeShiftVel = 0
      }
      if (c.sirenYieldShift || safeSirenTarget) {
        const syRate = Math.min(syYielding ? 18 : 12, Math.max(0, c.v) * 0.45)
        const syStep = stepLateralShift(c.sirenYieldShift ?? 0, safeSirenTarget, dt, syRate, c.sirenYieldVel ?? 0, 24)
        c.sirenYieldShift = syStep.value
        c.sirenYieldVel = syStep.vel
        latVel += syStep.vel
      } else {
        c.sirenYieldVel = 0
      }
      c.latVel = latVel
      const closeSteerScale = gap < 7 ? Math.min(1, Math.max(0, gap - 1.5) / 5.5) : 1
      const targetSteerYaw = (c.v > 1.5 || closeBypassActive) && Math.abs(latVel) > 0.05
        ? Math.max(-0.28, Math.min(0.28, Math.atan2(latVel, Math.max(c.v, 18)) * closeSteerScale))
        : 0
      const curSteerYaw = c.steerYaw ?? 0
      const maxYawDelta = 1.8 * dt
      const yawStep = Math.max(-maxYawDelta, Math.min(maxYawDelta, (targetSteerYaw - curSteerYaw) * Math.min(1, dt * 7.5)))
      c.steerYaw = Math.abs(curSteerYaw + yawStep) < 1e-4 && targetSteerYaw === 0 ? 0 : curSteerYaw + yawStep

      if (isResolvingBlock(c.lifecycle) && !isBlockedByObstruction(c.lifecycle) && c.v > 16 && Math.abs(c.laneShift ?? 0) < 4 && !c.overtake) {
        setDrivingFlags(c, isQueued(c.lifecycle), undefined, false)
        aiStats.deadlocksResolved++
      }

      if (r.blocked && ((c.stuck ?? 0) > 2.0 || (c.blockedAheadTime ?? 0) > 2.0)) {
        const back = roads.get(`${r.way}/${r.b}/${r.a}`)
        if (back) {
          const ns = Math.max(0, back.len - c.s!)
          let backClearOfCraters = !back.blocked
          if (!backClearOfCraters) {
            backClearOfCraters = true
            for (let ds = ns + 15; ds <= back.len; ds += 25) {
              lanePoint(back, 0, ds, Q)
              if (craters.some((h) => Math.hypot(Q.x - h.x, Q.z - h.z) < h.r + 14)) { backClearOfCraters = false; break }
            }
          }
          if (backClearOfCraters) {
            lanePoint(back, 0, ns, Q)
            if (!taken(Q.x, Q.z, Q.tx, Q.tz, c.model.long / 2 + 8, c.model.wide / 2 + 2, 2)) {
              aiStats.detours++; aiStats.deadlocksResolved++
              startUTurn(c, back, 0, ns, view)
              continue
            }
          } else if (unseen(c.x, c.z, view)) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
        } else if (unseen(c.x, c.z, view)) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
      }

      const endLeft = c.road!.len - c.s!
      const dNow = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      if (!c.next && (endLeft < 40 || (why === 'end' && c.v < 2))) {
        if (isImmediateTunnelMouth(c.road!) && (endLeft < 14 || c.stuck! > 0.5)) {
          letGo(c); traffic.splice(i, 1); freeVehicle(c); continue
        }
        if ((c.road!.flags & 1) !== 0 && c.road!.next.length > 0 && c.stuck! > 1.8) {
          retireOrRemove(c, i, view, dNow); continue
        }
        if (c.stuck! > 4) {
          const back = roads.get(`${c.road!.way}/${c.road!.b}/${c.road!.a}`)
          if (back && open(back)) {
            const backLane = Math.min(c.lane!, back.lanes - 1)
            const ns = Math.max(0, Math.min(Math.max(0, back.len - 1), back.len - c.s!))
            lanePoint(back, backLane, ns, Q)
            const bsg = o.land.ground_at(Math.round(Q.x), Math.round(Q.z))
            const bby = bridgeSurfaceAt(back, Q.x, Q.z)
            const backY = bby > -1_000_000 ? bby : bsg + 1
            if (!taken(Q.x, Q.z, Q.tx, Q.tz, c.model.long / 2 + 8, c.model.wide / 2 + 2, 2, true, backY, c)) {
              startUTurn(c, back, backLane, ns, view)
              continue
            } else if (c.stuck! > 7) {
              retireOrRemove(c, i, view, dNow); continue
            }
          } else if (c.stuck! > 6) {
            retireOrRemove(c, i, view, dNow); continue
          }
        }
      }
      while (c.s! >= c.road!.len) {
        if (!c.next) break
        const prevLen = c.road!.len
        c.s! -= prevLen
        c.prev = c.road!; c.road = c.next; c.lane = Math.min(c.lane!, c.road.lanes - 1)
        if (c.overtake && c.overtake.roadKey !== c.road.key) {
          along(c.prev.p, c.prev.cum, c.prev.len, P)
          along(c.road.p, c.road.cum, 0, Q)
          if (P.tx * Q.tx + P.tz * Q.tz > 0.85) {
            c.overtake.clearS -= prevLen
            c.overtake.roadKey = c.road.key
          } else {
            c.overtake = undefined
          }
        }
        if (c.route) { c.route.i++; c.route.served = -Infinity; c.route.dwell = undefined; c.lane = c.road.lanes - 1 }
        c.next = nextOf(c, c.road)
      }
      if (c.prev && c.s! > 80) { const h = holds.get(c.prev.b); if (h?.delete(c) && !h.size) holds.delete(c.prev.b) }
      const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      const deadCar = why === 'car' ? leadCar : c.sweptCar
      const mutualDeadlock = c.stuck! > 9.5 && !!deadCar && deadCar.v < 2 && !isQueued(deadCar.lifecycle) && !vehicleRtStuckOf(deadCar.lifecycle) && (deadCar.stuck ?? 0) > 8 && c.racer === undefined && (deadCar.racer !== undefined || c.id > deadCar.id)
      const vehicleStall = !rtStuck && why === 'vehicle' && c.stuck! > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
      if (d > TRAFFIC_RETIRE || (!c.next && c.s! >= c.road!.len - 12 && unseen(c.x, c.z, view)) || (c.stuck! > 10 && unseen(c.x, c.z, view))) {
        letGo(c); traffic.splice(i, 1); freeVehicle(c); continue
      }
      if (mutualDeadlock && deadCar!.racer !== undefined) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
      if (racing?.line && c.racer === undefined && !c.macro && (c.gridS ?? 0) > RACE_GRIDLOCK_S && marshalled(c.x, c.z)) {
        letGo(c); traffic.splice(i, 1); freeVehicle(c); continue
      }
      if (mutualDeadlock || vehicleStall) { retireOrRemove(c, i, view, d); continue }
      if (c.stuck! > 6) letGo(c)

      const movedPose = c.s !== prevPose.s || c.road !== prevPose.road || c.lane !== prevPose.lane
        || (c.laneShift ?? 0) !== prevPose.laneShift || (c.overtakeShift ?? 0) !== prevPose.overtakeShift
        || (c.sirenYieldShift ?? 0) !== prevPose.sirenYieldShift || (c.steerYaw ?? 0) !== prevPose.steerYaw
        || Math.abs(c.latVel ?? 0) >= 1e-4
        || c.y === 0 || c.y <= -25 || !vehicles.hasFlag(c, VF_HAS_GROUND) || changedNear(c.x, c.z)
      if (movedPose) pose(c)

      // Corner-sweep & lateral-shift OBB guard (spatially queried via liveVehicleGrid)
      if (movedPose && (c.v > 0.1 || Math.abs(c.latVel ?? 0) > 0.1)) {
        const pBox = { x: prevPose.x, z: prevPose.z, heading: prevPose.heading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        const findSweptBlocker = () => {
          const nBox = { x: c.x, z: c.z, heading: c.heading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
          const nLv = liveVehicleGrid.queryRadius(c.x, c.z, c.model.long + 160, lvIdxScratch)
          for (let j = 0; j < nLv; j++) {
            const le = liveEntries[lvIdxScratch[j]]
            if (le.car === c) continue
            if (le.car) {
              const oCar = le.car
              if (isEvicted(oCar.lifecycle) || Math.abs(oCar.y - c.y) > 25) continue
              if (stepDeepensOverlap(pBox, nBox, { x: oCar.x, z: oCar.z, heading: oCar.heading, halfL: oCar.model.long / 2, halfW: oCar.model.wide / 2 })) {
                return { wait: oCar.kind === 'tram' || oCar.kind === 'cable' ? 'tram' : 'car', car: oCar.kind === 'traffic' ? oCar : undefined }
              }
            } else {
              if (Math.abs(le.y - c.y) > 25) continue
              if (stepDeepensOverlap(pBox, nBox, le)) return { wait: 'vehicle' as const, car: undefined }
            }
          }
          return null
        }
        let swept = findSweptBlocker()
        const latChanged = (c.laneShift ?? 0) !== prevPose.laneShift
          || (c.overtakeShift ?? 0) !== prevPose.overtakeShift
          || (c.sirenYieldShift ?? 0) !== prevPose.sirenYieldShift
        if (swept && latChanged) {
          c.laneShift = prevPose.laneShift
          c.overtakeShift = prevPose.overtakeShift
          c.sirenYieldShift = prevPose.sirenYieldShift
          c.laneShiftVel = prevPose.laneShiftVel
          c.overtakeShiftVel = prevPose.overtakeShiftVel
          c.sirenYieldVel = prevPose.sirenYieldVel
          c.steerYaw = prevPose.steerYaw
          c.latVel = 0
          pose(c)
          swept = findSweptBlocker()
        }
        if (swept) {
          c.x = prevPose.x; c.z = prevPose.z; c.y = prevPose.y
          c.heading = prevPose.heading; c.pitch = prevPose.pitch; c.roll = prevPose.roll
          c.s = prevPose.s; c.road = prevPose.road; c.prev = prevPose.prev; c.next = prevPose.next; c.lane = prevPose.lane
          c.laneShift = prevPose.laneShift; c.overtakeShift = prevPose.overtakeShift; c.sirenYieldShift = prevPose.sirenYieldShift
          c.laneShiftVel = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = prevPose.steerYaw; c.latVel = 0
          if (prevPose.route) {
            if (!c.route) c.route = { ...prevPose.route }
            else Object.assign(c.route, prevPose.route)
          }
          const sweptQueued = !!(swept.car && (isQueued(swept.car.lifecycle) || vehicleRtStuckOf(swept.car.lifecycle) || swept.car.wait === 'person' || swept.car.wait === 'blast'))
          c.v = 0
          setDrivingFlags(c, sweptQueued)
          c.wait = sweptQueued ? 'queue' : swept.wait
          c.sweptCar = swept.car
          if (swept.car?.waitReason === 'obstruction-no-bypass') c.waitReason = 'obstruction-no-bypass'
          c.stuck = sweptQueued || rtStuck ? 0 : prevStuck + dt
          syncVehicle(c)
          const sweptVehicleStall = !rtStuck && c.wait === 'vehicle' && c.stuck > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
          if (c.stuck > 10 && unseen(c.x, c.z, view)) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
          if (sweptVehicleStall) { retireOrRemove(c, i, view, d); continue }
        } else {
          c.sweptCar = undefined
        }
      } else if (c.v >= 2) {
        c.sweptCar = undefined
      }

      // Persistent overlap recovery (spatially queried via liveVehicleGrid)
      if (c.v < 6) {
        const cfx = Math.cos(c.heading), cfz = Math.sin(c.heading)
        const hl = c.model.long / 2, hw = c.model.wide / 2
        let overlapping = false
        const nLv = liveVehicleGrid.queryRadius(c.x, c.z, 190, lvIdxScratch)
        for (let j = 0; j < nLv && !overlapping; j++) {
          const le = liveEntries[lvIdxScratch[j]]
          if (le.car === c) continue
          if (le.car) {
            const oCar = le.car
            if (isEvicted(oCar.lifecycle) || Math.abs(oCar.y - c.y) > 25) continue
            if (oCar.kind === 'traffic' && (oCar.v >= 12 || c.id <= oCar.id)) continue
            if (Math.abs(oCar.x - c.x) > 180 || Math.abs(oCar.z - c.z) > 180) continue
            if (boxGap(c.x, c.z, cfx, cfz, hl, hw, oCar.x, oCar.z, Math.cos(oCar.heading), Math.sin(oCar.heading), oCar.model.long / 2, oCar.model.wide / 2) < -2) {
              overlapping = true
            }
          } else {
            if (Math.abs(le.x - c.x) > 180 || Math.abs(le.z - c.z) > 180 || Math.abs(le.y - c.y) > 25) continue
            if (boxGap(c.x, c.z, cfx, cfz, hl, hw, le.x, le.z, le.hx, le.hz, le.halfL, le.halfW) < -2) {
              overlapping = true
            }
          }
        }
        if (overlapping) {
          c.overlapTime = (c.overlapTime ?? 0) + dt
          if (c.overlapTime >= 0.28) {
            if (d > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) { letGo(c); traffic.splice(i, 1); freeVehicle(c); continue }
            if (c.s! > 2) { c.s = Math.max(0, c.s! - Math.min(18 * dt, 3)); pose(c) }
            retireOrRemove(c, i, view, d)
            continue
          }
        } else {
          c.overlapTime = 0
        }
      } else {
        c.overlapTime = 0
      }
    }

    if (o.onWaymoNear) {
      let best: { at: [number, number, number]; speed: number; stuck: boolean } | null = null
      let bestD = 420
      for (const c of traffic) {
        if (c.model.kind !== 'robotaxi' || vehicleThingOf(c.lifecycle)) continue
        const isStuck = Boolean(vehicleRtStuckOf(c.lifecycle))
        if (c.v < 1 && !isStuck) continue
        const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [c.x, c.y + 8, c.z], speed: c.v, stuck: isStuck } }
      }
      for (const dc of depotCars) {
        if (dc.model.kind !== 'robotaxi' || vehicleThingOf(dc.lifecycle) || vehicleDepotOf(dc.lifecycle)?.phase === 'charging') continue
        const d = Math.hypot(dc.x - view.eye[0], dc.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [dc.x, dc.y + 8, dc.z], speed: Math.max(12, dc.v), stuck: false } }
      }
      o.onWaymoNear(best)
    }

    if (o.onEmergencySiren) {
      let bestD = 2200
      let bx = 0, by = 0, bz = 0, byelp = false
      for (let i = 0; i < traffic.length; i++) {
        const c = traffic[i]
        if (!hasSirenActive(c) || vehicleThingOf(c.lifecycle)) continue
        const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = c.x; by = c.y + 10; bz = c.z
          byelp = d < 450 || Math.abs(c.v) > 140
        }
      }
      for (const c of living) {
        const thing = vehicleThingOf(c.lifecycle)
        if (!hasSirenActive(c) || !thing?.alive || !thing.strobes || isLanding(c.lifecycle) || thing === o.alive.riding) continue
        const w = o.alive.where(thing)
        if (!w) continue
        const d = Math.hypot(w.at[0] - view.eye[0], w.at[1] - view.eye[1], w.at[2] - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = w.at[0]; by = w.at[1] + 10; bz = w.at[2]
          byelp = isDriven(c.lifecycle) || d < 450 || Math.abs(c.v) > 140
        }
      }
      if (bestD < 2200) {
        o.onEmergencySiren({ at: [bx, by, bz], intensity: Math.max(0.18, Math.min(1, 1 - bestD / 2200)), yelp: byelp })
      } else {
        o.onEmergencySiren(null)
      }
    }
  }

  // ── Cable cars ──
  let cableBases = new Map<Line, number>()
  let cableDirty = false
  let cableWarmIdx = 0
  let cableWarmLeft = 0
  let cableCoordAt = -1
  let cableWaitSince = -1
  const timetables = new Map<Line, Map<number, Float32Array>>()
  const ttScratch = new Float32Array(40001)
  const lightsDone = new WeakSet<Line>()
  const lightsSeen = new WeakMap<Line, string>()

  const lightsOf = (l: SignalledLine) => {
    if (lightsDone.has(l)) return l.lights
    l.lights.length = 0
    const seen = new Set<number>()
    for (let s = 0; s < l.len; s += 40) {
      along(l.p, l.cum, s, P)
      for (const r of roadGrid.get(cellKeyOf(Math.floor(P.x / GRID), Math.floor(P.z / GRID))) ?? []) {
        if (r.ctl < 2 || seen.has(r.b)) continue
        const j = junctionOf(r.b)
        if (Math.hypot(j.x - P.x, j.z - P.z) < 100) {
          seen.add(r.b)
          if (!l.lights.some((L) => Math.abs(L.s - Math.max(0, s - 60)) < 150)) {
            l.lights.push({ s: Math.max(0, s - 60), node: r.b, dx: P.tx, dz: P.tz })
          }
        }
      }
    }
    l.lights.sort((a, b) => a.s - b.s)
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) lightsDone.add(l)
    return l.lights
  }

  const timetable = (l: Line, left: number): Float32Array => {
    let kept = timetables.get(l)
    if (!kept) timetables.set(l, kept = new Map())
    let tt = kept.get(left)
    if (tt) return tt
    const rawLights = cableLights ? lightsOf(l as SignalledLine) : []
    const nL = rawLights.length
    const lS = new Float64Array(nL), lOff = new Float64Array(nL), lShift = new Float64Array(nL), lGreen = new Float64Array(nL)
    for (let k = 0; k < nL; k++) {
      const L = rawLights[k]
      const j = junctionOf(L.node)
      const timing = phaseTiming(j)
      lS[k] = L.s; lOff[k] = j.offset; lShift[k] = phaseOf(j, L.dx, L.dz) * timing.slot; lGreen[k] = timing.green
    }
    let s = 0, v = CABLE_SPEED, tau = 0, braking = -1, lightIdx = 0, len = 0
    while (s < l.len && len < 40000) {
      ttScratch[len++] = s
      while (lightIdx < nL && lS[lightIdx] < s) lightIdx++
      let stop = Infinity
      for (let i = lightIdx; i < nL; i++) {
        const d = lS[i] - s
        if (d > 400) break
        const u = (((left + tau + lOff[i]) % CYCLE) + CYCLE) % CYCLE - lShift[i]
        const isGreen = u >= 0 && u < lGreen[i]
        const isAmber = !isGreen && u >= lGreen[i] && u < lGreen[i] + AMBER
        if ((!isGreen && !isAmber) || (isAmber && (braking === i || d > (v * v) / (2 * CABLE_BRAKE)))) { stop = d; braking = i; break }
        if (braking === i) braking = -1
      }
      const most = stop === Infinity ? CABLE_SPEED : Math.sqrt(2 * CABLE_BRAKE * Math.max(0, stop - 2))
      v = Math.min(CABLE_SPEED, most, v + CABLE_GATHER * STEP)
      s += v * STEP; tau += STEP
    }
    ttScratch[len++] = l.len
    kept.set(left, tt = ttScratch.slice(0, len))
    return tt
  }

  const freshLights = (l: Line) => {
    if (!cableLights || lightsDone.has(l)) return
    const sig = lightsOf(l as SignalledLine).map((L) => { const j = junctionOf(L.node); return `${L.node}:${L.s}:${j.phases}:${phaseOf(j, L.dx, L.dz)}:${j.offset}` }).join()
    if (lightsSeen.get(l) !== sig) { lightsSeen.set(l, sig); timetables.delete(l); cableDirty = true; cableWarmIdx = 0; cableWarmLeft = 0 }
  }

  const ensureCablePhases = () => {
    const now = performance.now()
    let streaming = false
    for (const v of squares.values()) { if (v === 'asked') { streaming = true; break } }
    if (streaming) {
      if (cableWaitSince < 0) cableWaitSince = now
      if (now - cableWaitSince < 1200) return
    }
    for (const ln of lines) freshLights(ln)
    if (!cableDirty && cableBases.size === lines.length) return
    if (cableCoordAt >= 0 && now - cableCoordAt < 350 && cableWarmIdx === 0 && cableWarmLeft === 0) return
    const warmStart = performance.now()
    while (cableWarmIdx < lines.length) {
      const ln = lines[cableWarmIdx]
      timetable(ln, cableWarmLeft)
      cableWarmLeft += 4
      if (cableWarmLeft >= CYCLE) { cableWarmLeft = 0; cableWarmIdx++ }
      if (performance.now() - warmStart >= 2.0) return
    }
    cableWaitSince = -1
    cableCoordAt = now
    cableDirty = false
    cableWarmIdx = 0
    cableWarmLeft = 0
    cableBases = coordinateCablePhases(lines, timetable)
  }

  const departures = (l: Line) => { ensureCablePhases(); return { every: CABLE_EVERY, base: cableBases.get(l) ?? 0 } }

  const cableAt = (l: Line, t: number, each: (s: number, v: number, dep: number) => void) => {
    const { every, base } = departures(l), most = (2 * l.len) / CABLE_SPEED + 300
    for (let n = Math.ceil((t - most - base) / every); n <= Math.floor((t - base) / every); n++) {
      const t0 = base + n * every, tt = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE), f = (t - t0) / STEP, i = Math.floor(f)
      if (i < 0 || i + 1 >= tt.length) continue
      each(tt[i] + (tt[i + 1] - tt[i]) * (f - i), (tt[i + 1] - tt[i]) / STEP, n)
    }
  }

  const cableLive = new Map<string, { s: number; v: number }>()
  const cableCars = (dt: number, t: number, view: View) => {
    const m = ready.get('cable-car')
    if (!m || placeConfig.trafficDensity <= 0) return
    ensureCablePhases()
    if (cableBases.size !== lines.length) return
    const halfL = m.long / 2, halfW = m.wide / 2
    const railObs: { x: number; z: number; hx: number; hz: number; long: number; wide: number }[] = []
    liveVehicleGrid.clear()
    for (const list of [traffic, depotCars, trams]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        const idx = railObs.length
        const hl = vCar.model.long / 2, hw = vCar.model.wide / 2
        railObs.push({ x: vCar.x, z: vCar.z, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), long: hl, wide: hw })
        liveVehicleGrid.insertCircle(idx, vCar.x, vCar.z, Math.max(hl, hw) + 16)
      }
    }
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      const idx = railObs.length
      railObs.push({ x: w.at[0], z: w.at[2], hx: w.front[0], hz: w.front[2], long: hl, wide: hw })
      liveVehicleGrid.insertCircle(idx, w.at[0], w.at[2], Math.max(hl, hw) + 16)
    }
    const cableBlockedAt = (x: number, z: number, tx: number, tz: number, margin: number): boolean => {
      const cnt = liveVehicleGrid.queryRadius(x, z, 180, lvIdxScratch)
      for (let j = 0; j < cnt; j++) {
        const ob = railObs[lvIdxScratch[j]]
        if (Math.abs(ob.x - x) > 160 || Math.abs(ob.z - z) > 160) continue
        if (obbOverlap(x, z, tx, tz, halfL + margin, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide) < 0) return true
      }
      return false
    }
    const seenKeys = new Set<string>()
    let n = 0
    for (const l of lines) {
      along(l.p, l.cum, l.len / 2, P)
      if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > l.len / 2 + TRAFFIC_DRAWN) continue
      cableAt(l, t, (schedS, schedV, dep) => {
        const key = `${l.seed}:${dep}`
        let st = cableLive.get(key)
        let s = schedS
        let v = schedV
        if (st) {
          seenKeys.add(key)
          const stepS = dt > 0 ? Math.min(schedS, st.s + Math.max(schedV, CABLE_SPEED) * dt) : Math.min(schedS, st.s)
          along(l.p, l.cum, st.s, Q)
          along(l.p, l.cum, stepS, P)
          const prevBox = { x: Q.x, z: Q.z, heading: Math.atan2(Q.tz, Q.tx), halfL, halfW }
          const nextBox = { x: P.x, z: P.z, heading: Math.atan2(P.tz, P.tx), halfL, halfW }
          let blocked = false
          const probeS = Math.min(l.len, stepS + 14)
          along(l.p, l.cum, probeS, Q)
          const cnt = liveVehicleGrid.queryRadius(P.x, P.z, 190, lvIdxScratch)
          for (let j = 0; j < cnt; j++) {
            const ob = railObs[lvIdxScratch[j]]
            if (Math.abs(ob.x - P.x) > 180 || Math.abs(ob.z - P.z) > 180) continue
            const obBox = { x: ob.x, z: ob.z, heading: Math.atan2(ob.hz, ob.hx), halfL: ob.long, halfW: ob.wide }
            if (stepDeepensOverlap(prevBox, nextBox, obBox)) { blocked = true; break }
            const gapProbe = obbOverlap(Q.x, Q.z, Q.tx, Q.tz, halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
            if (gapProbe < 2) {
              const gapNow = obbOverlap(prevBox.x, prevBox.z, Math.cos(prevBox.heading), Math.sin(prevBox.heading), halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
              if (gapProbe <= gapNow) { blocked = true; break }
            }
          }
          if (blocked) { s = st.s; v = 0 }
          else { s = stepS; v = dt > 0 ? Math.min(CABLE_SPEED, (s - st.s) / dt) : schedV }
          st.s = s; st.v = v
        } else {
          along(l.p, l.cum, schedS, P)
          if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > TRAFFIC_DRAWN || !hasLoadedGround(P.x, P.z)) return
          if (cableBlockedAt(P.x, P.z, P.tx, P.tz, 6)) return
          st = { s: schedS, v: schedV }
          cableLive.set(key, st)
          seenKeys.add(key)
        }
        along(l.p, l.cum, s, P)
        if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > TRAFFIC_DRAWN) return
        for (let k = 0; k < n; k++) {
          const prev = cables[k]
          if (Math.abs(P.x - prev.x) > 140 || Math.abs(P.z - prev.z) > 140) continue
          if (obbOverlap(P.x, P.z, P.tx, P.tz, halfL, halfW, prev.x, prev.z, Math.cos(prev.heading), Math.sin(prev.heading), prev.model.long / 2, prev.model.wide / 2) < 1) return
        }
        let c = cables[n]
        if (!c) {
          c = vehicles.alloc({
            id: ids++, model: m, paint: -1, kind: 'cable', seed: n,
            lifecycle: { kind: 'rail', railKind: 'cable' },
            occupant: 'none',
            x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
          })
          cables[n] = c
        }
        if (c.routeKey !== key) { c.routeKey = key; c.passDistance = undefined; vehicles.setFlag(c, VF_PASS_HEARD, false) }
        c.x = P.x; c.z = P.z; c.heading = Math.atan2(P.tz, P.tx); c.v = v
        settle(c)
        syncVehicle(c)
        n++
      })
    }
    for (const key of cableLive.keys()) {
      if (!seenKeys.has(key)) cableLive.delete(key)
    }
    for (let i = cables.length - 1; i >= n; i--) { freeVehicle(cables[i]); cables.pop() }
  }

  // ── Streetcars (trams) ──
  const forgetTrams = () => {
    for (const c of trams) freeVehicle(c)
    trams.length = 0
    for (const l of tramLines) l.admitted.clear()
  }
  const rail: { x: number; z: number; tx: number; tz: number }[] = []
  const railAhead = (c: Car) => {
    const l = c.track!
    let n = 0
    for (let d = 0; d <= RAIL_AHEAD && c.s! + d <= l.len; d += RAIL_STEP, n++) {
      along(l.p, l.cum, c.s! + d, Q)
      ;(rail[n] ??= { x: 0, z: 0, tx: 1, tz: 0 })
      rail[n].x = Q.x; rail[n].z = Q.z; rail[n].tx = Q.tx; rail[n].tz = Q.tz
    }
    return n
  }
  const railGap = (c: Car, n: number, ob: { x: number; z: number; long: number; wide: number; hx: number; hz: number }) => {
    const halfL = c.model.long / 2, halfW = c.model.wide / 2 + 1
    const reach = halfL + ob.long + halfW + ob.wide + 2
    if (Math.hypot(ob.x - c.x, ob.z - c.z) > RAIL_AHEAD + reach) return Infinity
    const within = (k: number) => Math.abs(rail[k].x - ob.x) <= reach && Math.abs(rail[k].z - ob.z) <= reach && obbOverlap(rail[k].x, rail[k].z, rail[k].tx, rail[k].tz, halfL, halfW, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide) < 0
    const inNow = n > 0 && within(0)
    for (let k = 1; k < n; k++) {
      if (!within(k)) continue
      if (k === 1 && inNow && (ob.x - c.x) * rail[0].tx + (ob.z - c.z) * rail[0].tz < 0) return Infinity
      return (k - 1) * RAIL_STEP
    }
    return Infinity
  }
  const tramsDrive = (dt: number, view: View, t: number, any: boolean) => {
    const m = ready.get('streetcar') ?? ready.get('cable-car')
    if (!m || placeConfig.trafficDensity <= 0) return
    if (dt <= 0 && trams.length) return
    const eye = view.eye
    for (const l of tramLines) {
      const phase = t / TRAM_EVERY + chance(l.seed, 1) - l.offset / TRAM_APART
      const newest = Math.floor(phase), oldest = Math.floor(phase - l.len / TRAM_APART) + 1
      for (const trip of l.admitted) {
        if (trip > newest || trip < oldest) l.admitted.delete(trip)
      }
      for (let trip = newest; trip >= oldest; trip--) {
        const s = (phase - trip) * TRAM_APART
        along(l.p, l.cum, s, P)
        if (Math.hypot(P.x - eye[0], P.z - eye[2]) > TRAFFIC_DRIVEN) { l.admitted.delete(trip); continue }
        if (l.admitted.has(trip) || !hasLoadedGround(P.x, P.z) || (!any && !unseen(P.x, P.z, view))) continue
        if (trams.some((c) => c.track.route === l.route &&
          (c.trip === trip || Math.abs(c.track.offset + c.s - (l.offset + s)) < TRAFFIC_DRIVEN))) continue
        if (taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 60, m.wide / 2, 3)) continue
        const id = ids++
        const c = vehicles.alloc({
          id, model: m, paint: -1, kind: 'tram', seed: ids,
          lifecycle: { kind: 'rail', railKind: 'tram' },
          occupant: 'none',
          x: P.x, y: 0, z: P.z, heading: Math.atan2(P.tz, P.tx), pitch: 0, v: TRAM_SPEED * 0.6,
        }) as Car & { track: TramLine; trip: number; s: number }
        c.track = l; c.trip = trip; c.s = s; c.stuck = 0
        settle(c)
        indexVehicleImmediate(c)
        trams.push(c)
        l.admitted.add(trip)
      }
    }
    const liveVehicles: { x: number; y: number; z: number; long: number; wide: number; v: number; hx: number; hz: number; heading: number; car?: Car }[] = []
    liveVehicleGrid.clear()
    for (const list of [traffic, depotCars, trams, cables]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        const idx = liveVehicles.length
        const hl = vCar.model.long / 2, hw = vCar.model.wide / 2
        liveVehicles.push({ x: vCar.x, y: vCar.y, z: vCar.z, long: hl, wide: hw, v: vCar.v, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), heading: vCar.heading, car: vCar })
        liveVehicleGrid.insertCircle(idx, vCar.x, vCar.z, Math.max(hl, hw) + 24)
      }
    }
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
      const idx = liveVehicles.length
      liveVehicles.push({ x: w.at[0], y: w.at[1] - th.size[1] / 2, z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], heading: Math.atan2(w.front[2], w.front[0]) })
      liveVehicleGrid.insertCircle(idx, w.at[0], w.at[2], Math.max(hl, hw) + 24)
    }
    for (let i = trams.length - 1; i >= 0; i--) {
      const c = trams[i], l = c.track, hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      let gap = Infinity, lead = 0, held = false
      const poses = railAhead(c)
      const nLv = liveVehicleGrid.queryRadius(c.x, c.z, 520, lvIdxScratch)
      for (let j = 0; j < nLv; j++) {
        const ob = liveVehicles[lvIdxScratch[j]]
        if (ob.car === c) continue
        if (Math.abs(ob.x - c.x) > 520 || Math.abs(ob.z - c.z) > 520 || Math.abs(ob.y - c.y) > 25) continue
        const g = railGap(c, poses, ob)
        if (g < gap) { gap = g; lead = Math.max(0, ob.v * (ob.hx * hx + ob.hz * hz)) }
      }
      const nOb = obstacleGrid.queryRadius(c.x, c.z, 500, obIdxScratch)
      for (let j = 0; j < nOb; j++) {
        const ob = obstacles[obIdxScratch[j]]
        if (ob.car || ob.alive) continue
        const dx = ob.x - c.x, dz = ob.z - c.z
        if (Math.abs(dx) > 500 || Math.abs(dz) > 500) continue
        if (ob.long > 3 && ob.hx * hx + ob.hz * hz < -0.3) continue
        const ahead = dx * hx + dz * hz, across = Math.abs(dx * hz - dz * hx)
        if (ahead <= 0 || ahead > 500 || across > c.model.wide / 2 + ob.wide + 2) continue
        const g = ahead - c.model.long / 2 - ob.long
        if (g < gap) { gap = g; lead = ob.v * (ob.hx * hx + ob.hz * hz) }
      }
      for (const L of lightsOf(l)) {
        const left = L.s - c.s!
        if (left < 0 || left > 250) continue
        const light = lightFor(junctionOf(L.node), L.dx, L.dz, t)
        if (light === 'red' || (light === 'amber' && left > (c.v * c.v) / (2 * BRAKE * 0.6))) { if (left < gap) { gap = left; lead = 0 } held = true; break }
      }
      if (l.len - c.s! < 300 && l.len - c.s! < gap) { gap = l.len - c.s!; lead = 0 }
      const want = 30 + c.v * 1.5 + (c.v * (c.v - lead)) / (2 * Math.sqrt(GATHER * BRAKE))
      const acc = GATHER * 0.6 * (1 - (c.v / TRAM_SPEED) ** 4 - (gap < Infinity ? (Math.max(0, want) / Math.max(1, gap)) ** 2 : 0))
      c.v = Math.max(0, Math.min(TRAM_SPEED, c.v + Math.max(-BRAKE * 2, acc) * dt))
      if (gap < 5) c.v = Math.min(c.v, Math.max(0, gap) * 2)
      const prevS = c.s!, prevX = c.x, prevZ = c.z, prevHeading = c.heading
      c.s! += c.v * dt
      along(l.p, l.cum, c.s!, P)
      const nextHeading = Math.atan2(P.tz, P.tx)
      if (c.v > 0.1) {
        const pBox = { x: prevX, z: prevZ, heading: prevHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        const nBox = { x: P.x, z: P.z, heading: nextHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        let blocked = false
        const cnt = liveVehicleGrid.queryRadius(P.x, P.z, 230, lvIdxScratch)
        for (let j = 0; j < cnt; j++) {
          const ob = liveVehicles[lvIdxScratch[j]]
          if (ob.car === c || Math.abs(ob.x - P.x) > 220 || Math.abs(ob.z - P.z) > 220 || Math.abs(ob.y - c.y) > 25) continue
          if (stepDeepensOverlap(pBox, nBox, { x: ob.x, z: ob.z, heading: ob.heading, halfL: ob.long, halfW: ob.wide })) {
            blocked = true; break
          }
        }
        if (blocked) {
          c.s = prevS; c.v = 0; c.wait = 'car'
          P.x = prevX; P.z = prevZ; P.tx = Math.cos(prevHeading); P.tz = Math.sin(prevHeading)
        }
      }
      c.held = held && c.v < 2 ? (c.held ?? 0) + dt : 0
      c.stuck = c.v < 2 && !held ? c.stuck! + dt : 0
      c.x = P.x; c.z = P.z; c.heading = Math.atan2(P.tz, P.tx)
      for (let j = 0; j < liveVehicles.length; j++) {
        if (liveVehicles[j].car === c) {
          liveVehicles[j].x = c.x; liveVehicles[j].z = c.z; liveVehicles[j].heading = c.heading
          liveVehicles[j].hx = Math.cos(c.heading); liveVehicles[j].hz = Math.sin(c.heading); liveVehicles[j].v = c.v
          break
        }
      }
      if (c.s !== prevS || c.y === 0 || !vehicles.hasFlag(c, VF_HAS_GROUND) || changedNear(c.x, c.z)) settle(c)
      syncVehicle(c)
      const tramRetire = DEVICE === 'phone' ? TRAFFIC_DRAWN : DRIVEN * 1.3
      if (Math.hypot(c.x - eye[0], c.z - eye[2]) > tramRetire || (c.s! >= l.len - 40 && unseen(c.x, c.z, view)) || (c.stuck! > 60 && unseen(c.x, c.z, view))) {
        trams.splice(i, 1)
        freeVehicle(c)
      }
    }
  }

  // ── Blasts, craters & cutter damage probes ──
  const probe = () => {
    const simTime = simTimeNow()
    for (let n = looks.length - 1; n >= 0; n--) {
      const s = looks[n]
      if (simTime < s.when) continue
      looks.splice(n, 1)
      const reach = Math.max(s.radius * 3 + 90, 180)
      const seen = new Set<Road>()
      for (let gx = Math.floor((s.at[0] - reach) / GRID); gx <= Math.floor((s.at[0] + reach) / GRID); gx++) {
        for (let gz = Math.floor((s.at[2] - reach) / GRID); gz <= Math.floor((s.at[2] + reach) / GRID); gz++) {
          for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) seen.add(r)
        }
      }
      let bad = 0, sx = 0, sz = 0
      for (const r of seen) {
        let broken = false
        for (let lane = 0; lane < r.lanes; lane++) for (let d = 0; d <= r.len; d += 8) {
          lanePoint(r, lane, d, P)
          if (Math.hypot(P.x - s.at[0], P.z - s.at[2]) > reach) continue
          for (const side of [0, -9, 9]) {
            const px = P.x - P.tz * side, pz = P.z + P.tx * side
            const x = Math.round(px), z = Math.round(pz)
            const g = o.land.ground_at(x, z)
            const f = o.land.feet_at(x, z)
            const by = bridgeSurfaceAt(r, px, pz)
            const baseY = by > -1_000_000 ? by : (g > -25 ? g : f)
            const hole = !o.land.world_kind(x, f - 1, z) && (!o.land.world_kind(x, f - 2, z) || !o.land.world_kind(x, f - 3, z))
            const heap = isSolidBuildingMat(o.land.world_kind(x, Math.floor(baseY + 8), z) & 15)
              || (o.land.world_kind(x, Math.floor(baseY + 4), z) !== 0 && o.land.world_kind(x, Math.floor(baseY + 7), z) !== 0)
              || (by <= -1_000_000 && g > -25 && f - g > 8)
            if (hole || heap) { broken = true; bad++; sx += px; sz += pz }
          }
        }
        if (broken) { r.blocked = true; blockedRoads.add(r.key) }
      }
      if (bad) {
        const cx = sx / bad, cz = sz / bad
        if (!craters.some((h) => Math.hypot(h.x - cx, h.z - cz) < 24)) craters.push({ x: cx, z: cz, r: s.radius + 10 })
      }
      if ((s.retries ?? 0) > 0) looks.push({ at: s.at, radius: s.radius, when: simTime + 2.0, retries: s.retries! - 1 })
      for (const c of parked.values()) if (!vehicleThingOf(c.lifecycle) && Math.hypot(c.x - s.at[0], c.z - s.at[2]) < reach + c.model.long) { settle(c, true); syncVehicle(c) }
    }
  }

  const shaken = (view: View) => {
    const simTime = simTimeNow()
    if (o.cuts) { if (o.cuts.length < cutsHeard) cutsHeard = 0; for (; cutsHeard < o.cuts.length; cutsHeard++) looks.push({ at: o.cuts[cutsHeard].at, radius: o.cuts[cutsHeard].radius, when: simTime + 1.0, retries: 4 }) }
    if (o.shocks.length < heard) heard = 0
    for (; heard < o.shocks.length; heard++) {
      const s = o.shocks[heard], reach = s.radius * 3 + 40
      if (s.kind === 'gunshot') {
        const alertReach = Math.max(220, Math.min(520, s.radius * 10 + 180))
        for (const c of traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < alertReach) c.shaken = Math.max(c.shaken ?? -Infinity, simTime - 1.5)
        continue
      }
      const inside = (c: Car) => Math.hypot(c.x - s.at[0], c.z - s.at[2]) < s.radius + c.model.long / 2 && Math.abs(c.y - s.at[1]) < s.radius + 20
      for (const c of [...traffic, ...parked.values()]) {
        if (!vehicleThingOf(c.lifecycle) && !c.model.motor && inside(c)) {
          if (c.kind === 'traffic') { const idx = traffic.indexOf(c); if (idx >= 0) traffic.splice(idx, 1); letGo(c) }
          releaseParkedSlot(c, true)
          freeVehicle(c)
        }
      }
      const candidates = [...parked.values(), ...traffic]
        .filter((c) => !vehicleThingOf(c.lifecycle) && !!c.model.motor && Math.hypot(c.x - s.at[0], c.z - s.at[2]) < reach && Math.abs(c.y - s.at[1]) < reach)
        .sort((a, b) => Math.hypot(a.x - s.at[0], a.z - s.at[2]) - Math.hypot(b.x - s.at[0], b.z - s.at[2]))
      const near = candidates.filter((c, i) => i < 3 || inside(c))
      for (const c of near) {
        const dx = c.x - s.at[0], dz = c.z - s.at[2], d = Math.hypot(dx, dz) || 1, k = 1 - d / reach
        if (c.kind === 'traffic') { const idx = traffic.indexOf(c); if (idx >= 0) traffic.splice(idx, 1); letGo(c); c.kind = 'parked' }
        releaseParkedSlot(c, true)
        pending.set(c, { inside: false, push: [(dx / d) * 160 * k, 60 + 80 * k, (dz / d) * 160 * k] })
      }
      for (const c of traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < 800) c.shaken = simTime
      looks.push({ at: s.at, radius: s.radius, when: simTime + 1.5, retries: 4 })
    }
    void view
  }

  // ── Ejected NPC drivers & CarEntryTarget (#1279) ──
  const ejectDriver = (car: Car, worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose, pull: DriverPull): boolean => {
    if (car.occupant === 'ejected' || car.model.kind === 'robotaxi' || car.model.kind === 'cable' || car.model.kind === 'tram') return false
    vehicles.setOccupant(car, 'ejected')
    const thing = vehicleThingOf(car.lifecycle)
    if (thing) {
      o.alive.unpilot?.(thing)
      if (isDriven(car.lifecycle)) {
        const inner = unwrapLifecycle(car.lifecycle)
        if (inner.kind === 'driven') {
          const next: VehicleHoldableLifecycle = { kind: 'living_idle', thing }
          vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        } else if (inner.kind === 'landing') {
          const next: VehicleHoldableLifecycle = {
            kind: 'landing',
            thing,
            forDrive: false,
            thrown: inner.thrown,
            crashedAt: inner.crashedAt,
            heldSince: inner.heldSince,
            then: inner.then,
            toDrive: inner.toDrive,
          }
          vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        }
      }
    }
    const seed = trafficDriverSeed(car.id)
    for (let i = ejectedDrivers.length - 1; i >= 0; i--) if (ejectedDrivers[i].seed === seed) ejectedDrivers.splice(i, 1)
    const ol = Math.hypot(outDir[0], outDir[2]) || 1
    const ox = outDir[0] / ol, oz = outDir[2] / ol
    const g = feetAt(worldAt[0], worldAt[2])
    const y = Number.isFinite(g) && Math.abs(g - worldAt[1]) <= 25 ? g : worldAt[1]
    const cab = hooks.driverCabinOf(car.model)
    let fall = Boolean(cab?.enclosed)
    for (let alongDist = -4; fall && alongDist <= 14; alongDist++) {
      for (const side of [-3, 0, 3]) {
        const x = worldAt[0] + ox * alongDist - oz * side, z = worldAt[2] + oz * alongDist + ox * side
        const ground = feetAt(x, z)
        if (!Number.isFinite(ground) || Math.abs(ground - y) > 0.75 ||
            o.land.world_kind(Math.round(x), Math.round(y + 2), Math.round(z))) { fall = false; break }
      }
    }
    const pedCarBoxes = hooks.getPedCarBoxes()
    for (const box of pedCarBoxes) {
      if (!fall) break
      for (let d = -3; d <= 10; d += 3) {
        if (pedCarBoxPen(box, worldAt[0] + d * ox, y, worldAt[2] + d * oz, 3.5) > 0) { fall = false; break }
      }
    }
    let catchAt: EjectedDriver['catchAt']
    if (!fall) {
      const x = worldAt[0] + 0.9 * ox + 0.25 * oz, z = worldAt[2] + 0.9 * oz - 0.25 * ox
      const ground = feetAt(x, z)
      catchAt = [x, Math.abs(ground - y) <= 1.5 ? ground : y, z]
    }
    pull.driverSeed = seed
    ejectedDrivers.push({
      fall,
      rise: cab?.enclosed ? { seat: sample.placeLocal(cab.seat), rot: [...sample.rot], cab, doorYaw: Math.atan2(-ox, oz), pull } : undefined,
      seed,
      sfSpecialist: car.emergency === 'police' ? SF_SPECIALIST_SKINS.patrol : undefined,
      x: worldAt[0], y, z: worldAt[2],
      yaw: Math.atan2(ox, -oz),
      age: 0,
      maxAge: 24,
      fleeDirX: ox, fleeDirZ: oz,
      struckWay: [ox, 0, oz],
      catchAt,
      stride: 0,
    })
    return true
  }

  const stepEjectedDrivers = (dt: number) => {
    if (!(dt > 0) || !ejectedDrivers.length) return
    for (let i = ejectedDrivers.length - 1; i >= 0; i--) {
      const ed = ejectedDrivers[i]
      let elapsed = dt
      if (ed.rise) {
        const pull = ed.rise.pull
        if (pull.held) continue
        if (pull.elapsed < DRIVER_RISE_SECONDS) pull.elapsed += dt
        if (pull.elapsed < DRIVER_RISE_SECONDS) continue
        elapsed = pull.elapsed - DRIVER_RISE_SECONDS
        ed.rise = undefined
      }
      ed.age += elapsed
      if (ed.age >= ed.maxAge) { ejectedDrivers.splice(i, 1); continue }
      const recovery = ed.fall ? DRIVER_RECOVERY_SECONDS : DRIVER_STUMBLE_SECONDS
      const reeling = ed.age < recovery
      const travel = ed.fall ? driverSlide : stumbleDistance
      const step = travel(ed.age) - travel(ed.age - elapsed) + 30 * Math.max(0, Math.min(elapsed, ed.age - recovery))
      if (step <= 0) continue
      let dx = reeling ? ed.struckWay[0] : ed.fleeDirX
      let dz = reeling ? ed.struckWay[2] : ed.fleeDirZ
      const probeDist = reeling ? 3.5 : 6.0
      if (o.land.world_kind(Math.round(ed.x + dx * probeDist), Math.round(ed.y + 8), Math.round(ed.z + dz * probeDist))) {
        const c = Math.cos(Math.PI / 3), s = Math.sin(Math.PI / 3)
        const r1x = dx * c - dz * s, r1z = dx * s + dz * c
        const r2x = dx * c + dz * s, r2z = -dx * s + dz * c
        if (!o.land.world_kind(Math.round(ed.x + r1x * probeDist), Math.round(ed.y + 8), Math.round(ed.z + r1z * probeDist))) {
          dx = r1x; dz = r1z
        } else if (!o.land.world_kind(Math.round(ed.x + r2x * probeDist), Math.round(ed.y + 8), Math.round(ed.z + r2z * probeDist))) {
          dx = r2x; dz = r2z
        } else {
          dx = -dx; dz = -dz
        }
        if (!reeling) { ed.fleeDirX = dx; ed.fleeDirZ = dz }
      }
      const nx = ed.x + dx * step
      const nz = ed.z + dz * step
      if (!o.land.world_kind(Math.round(nx), Math.round(ed.y + 8), Math.round(nz))) {
        ed.x = nx; ed.z = nz
        const g = feetAt(nx, nz)
        if (Number.isFinite(g) && Math.abs(g - ed.y) <= 18) ed.y = g
        if (!reeling) ed.stride += step / 20
      }
      if (!reeling) ed.yaw = Math.atan2(dx, -dz)
    }
  }

  const makeEntryTarget = (car: Car, source: 'parked' | 'depot' | 'traffic'): CarEntryTarget => {
    const cab = hooks.driverCabinOf(car.model)
    const m = car.model
    const front = m.motor?.front ?? m.front
    const hadOccupant = car.occupant !== 'ejected' && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (source === 'traffic' || isDriven(car.lifecycle) || car.occupant === 'seated')
    let tookWheel = false
    const ensureAwake = () => {
      const th = vehicleThingOf(car.lifecycle)
      if (isEvicted(car.lifecycle) || th?.alive || isWaking(car.lifecycle) || pending.has(car)) return
      const ti = traffic.indexOf(car), di = depotCars.indexOf(car)
      if (ti >= 0) traffic.splice(ti, 1)
      if (di >= 0) depotCars.splice(di, 1)
      letGo(car)
      car.kind = 'parked'
      if (hadOccupant && car.occupant !== 'ejected' && !isDriven(car.lifecycle)) {
        tookWheel = true
        const next: VehicleHoldableLifecycle = { kind: 'waking', inside: true, forDrive: true }
        vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        // Wake directly via pending so wake() handles the spawn cleanly
        const revert: VehicleHoldableLifecycle = { kind: 'driving', queued: true, blockedByObstruction: false, resolvingBlock: false }
        vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: revert } : revert)
        vehicles.setOccupant(car, 'seated')
      }
      pending.set(car, { inside: true })
    }
    return {
      id: `street:${car.id}`,
      spec: {
        size: m.size,
        front,
        seats: m.seats,
        door: huskStreet()?.driverDoorFor?.(m.id, m.size) ?? (vehicleThingOf(car.lifecycle) && o.alive.driverDoor?.(vehicleThingOf(car.lifecycle)!)) ?? streetMesh?.driverDoor(m),
        kind: m.kind,
        ...(cab ? { cabin: { seat: cab.seat, enclosed: cab.enclosed, floorY: cab.seat[1], ceilY: cab.seat[1] + cab.cabinHeight, halfW: cab.cabinHalfW } } : {}),
      },
      powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
      sample() {
        if (isEvicted(car.lifecycle)) return null
        const th = vehicleThingOf(car.lifecycle)
        if (!isLanding(car.lifecycle) && th?.alive) {
          const w = o.alive.where(th)
          if (!w) return null
          const center = o.alive.placeLocal?.(th, [m.size[0] * 0.5, m.size[1] * 0.5, m.size[2] * 0.5]) ?? w.at
          const speed = th.state?.horizontalSpeed ?? Math.abs(th.state?.speed ?? 0)
          return {
            alive: true, center, rot: w.rot, speed,
            placeLocal(local) {
              const p = o.alive.placeLocal?.(th, local)
              if (p) return p
              const com = w.com ?? [m.size[0] * 0.5, m.size[1] / 3, m.size[2] * 0.5]
              const off = rotate(w.rot, [local[0] - com[0], local[1] - com[1], local[2] - com[2]])
              return [w.at[0] + off[0], w.at[1] + off[1], w.at[2] + off[2]]
            },
          }
        }
        const active = traffic.includes(car) || depotCars.includes(car) || pending.has(car) || living.has(car)
          || (car.slot !== undefined && parked.get(car.slot) === car)
        if (!active) return null
        const q = turnOf(m, car.heading, car.pitch, car.roll ?? 0)
        const midOff = rotate(q, [0, m.size[1] * 0.5, 0])
        return {
          alive: true,
          center: [car.x + midOff[0], car.y + midOff[1], car.z + midOff[2]],
          rot: q,
          speed: Math.abs(car.v),
          placeLocal(local) {
            const off = rotate(q, [local[0] - m.size[0] * 0.5, local[1], local[2] - m.size[2] * 0.5])
            return [car.x + off[0], car.y + off[1], car.z + off[2]]
          },
        }
      },
      hasOccupant() {
        return car.occupant !== 'ejected' && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (hadOccupant || isDriven(car.lifecycle) || car.occupant === 'seated')
      },
      setHold(hold) {
        wrapEntryHold(car, hold)
        if (!hold && tookWheel) {
          tookWheel = false
          const th = vehicleThingOf(car.lifecycle)
          if (isDriven(car.lifecycle) && th) {
            vehicles.transition(car, { kind: 'living_idle', thing: th })
          }
          vehicles.setOccupant(car, car.occupant === 'ejected' ? 'ejected' : 'seated')
        }
      },
      setDoorAngle(rad) {
        car.doorFL = rad > 0.001 ? rad : 0
        const th = vehicleThingOf(car.lifecycle)
        if (th) th.doorFL = car.doorFL
      },
      ejectOccupant(worldAt, outDir, sample, pull) {
        return ejectDriver(car, worldAt, outDir, sample, pull)
      },
      ensureAwake,
      completeMount() {
        if (isEvicted(car.lifecycle)) return 'failed'
        const th = vehicleThingOf(car.lifecycle)
        if (th?.alive && !isLanding(car.lifecycle)) {
          wrapEntryHold(car, false)
          car.doorFL = 0
          th.doorFL = 0
          vehicles.setOccupant(car, 'none')
          if (isDriven(car.lifecycle)) {
            vehicles.transition(car, { kind: 'living_idle', thing: th })
          }
          o.alive.unpilot?.(th)
          o.alive.mount(th, { byPlayer: true })
          return 'mounted'
        }
        if (isWaking(car.lifecycle) || pending.has(car) || isLanding(car.lifecycle)) return 'waiting'
        ensureAwake()
        return 'waiting'
      },
    }
  }

  // ── Enter-vehicle offer prompt (spatially queried via allVehicleGrid) ──
  let cue: Car | null = null, beside: (() => void) | null = null
  const dropCue = () => { if (!cue) return; cue = null; beside?.(); beside = null; offerEnter('take', null) }
  const outline: Footprint = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 }
  const gapTo = (c: Car, feet: readonly number[], look: readonly number[]) => {
    outline.x = c.x; outline.y = c.y; outline.z = c.z; outline.fx = Math.cos(c.heading); outline.fz = Math.sin(c.heading)
    outline.halfLong = c.model.long / 2; outline.halfWide = c.model.wide / 2
    return enterGap(feet, look[0], look[2], outline)
  }
  const offer = (feet: readonly number[] | null, look: readonly number[]) => {
    const wheelOpen = typeof document !== 'undefined' && document.documentElement.classList.contains('choosing')
    if (o.suppressEnter?.()) { dropCue(); return }
    let best: Car | null = null, bestSource: 'none' | 'parked' | 'depot' | 'traffic' = 'none', far = Infinity
    if (hooks.isEnabled() && feet && !o.alive.riding && !o.alive.near && !wheelOpen) {
      ensureAllVehicleGrid()
      const nSlots = allVehicleGrid.queryRadius(feet[0], feet[2], 90, vehSlotScratch)
      for (let k = 0; k < nSlots; k++) {
        const c = vehicles.records[vehSlotScratch[k]]
        if (!c || !c.model.motor) continue
        const inner = unwrapLifecycle(c.lifecycle)
        if (inner.kind === 'parked') {
          if (vehicleThingOf(c.lifecycle)) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'parked' }
        } else if (inner.kind === 'depot') {
          if (c.v >= 25) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'depot' }
        } else if (inner.kind === 'driving' || inner.kind === 'uturn' || inner.kind === 'robotaxi_stuck' || inner.kind === 'retiring') {
          if (c.v >= 25) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'traffic' }
        }
      }
    }
    if (cue && cue !== best) dropCue()
    if (!best || cue) return
    const car = best, source = bestSource
    const sit = (thing: Thing) => o.alive.mount(thing, { byPlayer: true })
    const takeIt = () => {
      if (o.onEnter && source !== 'none' && o.onEnter(makeEntryTarget(car, source))) {
        dropCue()
        return
      }
      if (source === 'parked') {
        const th = vehicleThingOf(car.lifecycle)
        if (th?.alive) sit(th)
        else if (isWaking(car.lifecycle)) {
          const inner = unwrapLifecycle(car.lifecycle)
          if (inner.kind === 'waking') inner.then = sit
        } else pending.set(car, { inside: true, then: sit })
        dropCue()
        return
      }
      const ti = traffic.indexOf(car), di = depotCars.indexOf(car)
      if (ti < 0 && di < 0) return
      if (ti >= 0) traffic.splice(ti, 1)
      if (di >= 0) depotCars.splice(di, 1)
      letGo(car)
      car.kind = 'parked'
      pending.set(car, { inside: true, then: sit })
      dropCue()
    }
    cue = car
    offerEnter('take', { verb: source === 'parked' ? 'drive' : 'take', name: carName(car.model, car.paint), enter: takeIt })
    beside = o.input.push({ name: 'take', keepHeld: true, key: (code) => { if (!actions.matches('vehicle', code)) return false; takeIt(); return true } })
  }

  // ── Reactive driving: crash waking, horn reactions & near-miss detection ──
  const activeCrashLiving = () => {
    let n = 0
    for (const c of living) if (vehicleCrashedAtOf(c.lifecycle) !== undefined) n++
    for (const c of pending.keys()) if (vehicleCrashedAtOf(c.lifecycle) !== undefined) n++
    return n
  }
  const makeCrashRoom = (rx: number, rz: number, riding: Thing | null, spare: Thing | null, now: number) => {
    while (activeCrashLiving() >= MAX_CRASH_LIVING) {
      let victim: Car | null = null, worst = -Infinity
      for (const c of living) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        const th = vehicleThingOf(c.lifecycle)
        if (crashedAt === undefined || !th || th === riding || th === spare) continue
        const w = o.alive.where(th)
        const d = w ? Math.hypot(w.at[0] - rx, w.at[2] - rz) : 9999
        const still = !c.going || Number.isNaN(c.going.x) ? 0 : Math.hypot(c.going.vx, c.going.vz) < 5 ? 1000 : 0
        const score = still + d * 0.05 + (now - crashedAt)
        if (score > worst) { worst = score; victim = c }
      }
      if (victim) { sleep(victim); sentAwayStat++; continue }
      let pendVictim: Car | null = null, oldest = Infinity
      for (const c of pending.keys()) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (crashedAt !== undefined && crashedAt < oldest) { oldest = crashedAt; pendVictim = c }
      }
      if (pendVictim) { pending.delete(pendVictim); freeVehicle(pendVictim); sentAwayStat++; continue }
      return false
    }
    return true
  }

  const movers: Mover[] = []
  const followed = (c: Car, x: number, z: number, dt: number) => {
    const g = (c.going ??= { x, z, vx: 0, vz: 0, dt: 0 })
    if (Number.isNaN(g.x)) { g.x = x; g.z = z; g.dt = 0; return g }
    g.dt += dt
    const mx = x - g.x, mz = z - g.z
    if (Math.hypot(mx, mz) > 1e-3 && g.dt > 1e-4) { if (Math.hypot(mx, mz) / g.dt < 900) { g.vx = mx / g.dt; g.vz = mz / g.dt } g.x = x; g.z = z; g.dt = 0 }
    else if (g.dt > 0.08) { g.vx = 0; g.vz = 0 }
    return g
  }
  const TOUCH = { gap: 0, touches: false, nx: 1, nz: 0 }
  const reaches = (m: Mover, c: Car, cfx: number, cfz: number, cHalfL: number, cHalfW: number, ahead: number) => {
    TOUCH.gap = obbOverlap(m.x, m.z, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW)
    TOUCH.touches = TOUCH.gap <= 1.0
    TOUCH.nx = OBB.nx; TOUCH.nz = OBB.nz
    if (TOUCH.touches) return
    const vx = m.vx - cfx * c.v, vz = m.vz - cfz * c.v, far = Math.hypot(vx, vz) * ahead
    if (far <= 1 || vx * OBB.nx + vz * OBB.nz <= 0) return
    const steps = Math.min(8, Math.ceil(far / 10))
    for (let k = 1; k <= steps; k++) {
      const t = (ahead * k) / steps
      if (obbOverlap(m.x + vx * t, m.z + vz * t, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW) <= 1.0) { TOUCH.touches = true; TOUCH.nx = OBB.nx; TOUCH.nz = OBB.nz; return }
    }
  }
  const shove = (m: Mover, x: number, y: number, z: number) => {
    if (m.thing) o.alive.kick(m.thing, [x, y, z])
    else if (m.how?.push) { m.how.push[0] += x; m.how.push[2] += z }
    m.vx += x; m.vz += z
    if (m.car?.going) { m.car.going.vx = m.vx; m.car.going.vz = m.vz }
  }

  const reactiveDrive = (dt: number) => {
    if (dt <= 0) return
    const now = simTimeNow()
    for (let i = hornQueue.length - 1; i >= 0; i--) {
      if (now < hornQueue[i].when) continue
      const h = hornQueue.splice(i, 1)[0]
      hornResponsesStat++
      o.onHorn?.({ at: h.at, pitch: h.pitch, annoyed: h.annoyed })
    }
    movers.length = 0
    const riding = o.alive.riding, rw = riding && o.alive.where(riding)
    if (!riding && prevRideId) { prevRideId = 0; prevRideAt = null; rideDt = 0; rideVel[0] = 0; rideVel[1] = 0; rideVel[2] = 0; hornWas = false }
    let speedKmh = 0, speedCellsForDisplay = 0, vDirX = 1, vDirZ = 0
    if (riding && rw) {
      const rx = rw.at[0], ry = rw.at[1], rz = rw.at[2]
      const rfx = rw.front[0], rfz = rw.front[2]
      if (riding.id !== prevRideId || !prevRideAt) {
        prevRideId = riding.id; prevRideAt = [rx, ry, rz]; rideDt = 0
        const sp = riding.state?.speed ?? 0
        rideVel[0] = rfx * sp; rideVel[1] = 0; rideVel[2] = rfz * sp
      } else {
        rideDt += dt
        const mx = rx - prevRideAt[0], my = ry - prevRideAt[1], mz = rz - prevRideAt[2], moved = Math.hypot(mx, my, mz)
        if (moved > 1e-3 && rideDt > 1e-4) {
          if (moved / rideDt < 2500) {
            const k = Math.min(1, rideDt * 18)
            rideVel[0] += (mx / rideDt - rideVel[0]) * k
            rideVel[1] += (my / rideDt - rideVel[1]) * k
            rideVel[2] += (mz / rideDt - rideVel[2]) * k
          }
          prevRideAt[0] = rx; prevRideAt[1] = ry; prevRideAt[2] = rz; rideDt = 0
        } else if (rideDt > 0.08) {
          const decay = Math.exp(-dt * 12)
          rideVel[0] *= decay; rideVel[1] *= decay; rideVel[2] *= decay
        }
      }
      let rvx = rideVel[0], rvz = rideVel[2]
      const stateSp = riding.state?.speed ?? 0
      if (Math.hypot(rvx, rvz) < 5 && Math.abs(stateSp) > 5) { rvx = rfx * stateSp; rvz = rfz * stateSp }
      const speedCells = Math.max(Math.hypot(rvx, rvz), Math.abs(stateSp))
      speedCellsForDisplay = speedCells
      speedKmh = Math.max(speedKmhFromCells(speedCells, placeConfig.cellSizeM), o.alive.telemetry?.kmh ?? 0)
      const vLen = Math.hypot(rvx, rvz)
      vDirX = vLen > 8 ? rvx / vLen : rfx; vDirZ = vLen > 8 ? rvz / vLen : rfz
      const isDrive = (riding.controls ?? 'drive') === 'drive'
      movers.push({ thing: riding, car: null, how: null, ridden: true, x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, halfL: (riding.motor.front < 2 ? riding.size[0] : riding.size[2]) * 0.5, halfW: (riding.motor.front < 2 ? riding.size[2] : riding.size[0]) * 0.5, vx: rvx, vz: rvz, mass: Math.max(1, riding.size[0] * riding.size[1] * riding.size[2]) })

      if (isDrive) {
        const honking = actions.held(o.input, 'horn')
        if (honking && (!hornWas || now - lastHornPulse >= 1.15)) {
          lastHornPulse = now
          hornPulse = { x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, t: now }
          let responder: Car | null = null, bestScore = Infinity
          const nTr = trafficGrid.queryRadius(rx, rz, HORN_CAR_REACH + 20, trIdxScratch)
          for (let k = 0; k < nTr; k++) {
            const c = vehicles.records[trIdxScratch[k]]
            if (!c || c.kind !== 'traffic' || isEvicted(c.lifecycle) || vehicleThingOf(c.lifecycle) || isWaking(c.lifecycle)) continue
            const dx = c.x - rx, dz = c.z - rz
            if (Math.abs(dx) > HORN_CAR_REACH || Math.abs(dz) > HORN_CAR_REACH) continue
            const d = Math.hypot(dx, dz)
            if (d > HORN_CAR_REACH || Math.abs(c.y - (ry - riding.size[1] * 0.5)) > 35) continue
            const ahead = dx * rfx + dz * rfz, across = Math.abs(dx * (-rfz) + dz * rfx)
            if (ahead > -10 && ahead < 240 && across < 50 && c.v < 22) c.honked = now
            if (d < 185 && now - (c.honkedBack ?? -99) > 8.0) {
              const score = d - (c.v < 12 ? 35 : 0) - (ahead > 0 && across < 45 ? 25 : 0)
              if (score < bestScore) { bestScore = score; responder = c }
            }
          }
          if (responder && now - lastTrafficHorn >= 3.2) {
            lastTrafficHorn = now
            responder.honkedBack = now
            const heavy = responder.model.kind === 'bus' || responder.model.kind === 'trolley' || responder.model.kind === 'truck'
            const pitch = heavy ? 235 + chance(responder.seed, 41) * 65 : 345 + chance(responder.seed, 41) * 145
            const annoyed = responder.v < 12 || (responder.held ?? 0) > 2
            hornQueue.push({ at: [responder.x, responder.y + 8, responder.z], pitch, annoyed, when: now + 0.22 + chance(responder.seed, 42) * 0.26 })
          }
        }
        hornWas = honking
      }
    }

    for (const c of living) {
      const th = vehicleThingOf(c.lifecycle)
      if (!th || th === riding || !(isThrown(c.lifecycle) || isDriven(c.lifecycle))) continue
      const w = o.alive.where(th)
      if (!w) continue
      if (w.at[1] - c.y > SKY / 2) continue
      const g = followed(c, w.at[0], w.at[2], dt)
      if (Math.hypot(g.vx, g.vz) < 3) continue
      movers.push({ thing: th, car: c, how: null, ridden: false, x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], fx: w.front[0], fz: w.front[2], halfL: c.model.long * 0.5, halfW: c.model.wide * 0.5, vx: g.vx, vz: g.vz, mass: Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2]) })
    }
    for (const [c, how] of pending) {
      if (vehicleToDriveOf(c.lifecycle) || !how.push || Math.hypot(how.push[0], how.push[2]) < 3) continue
      movers.push({ thing: null, car: null, how, ridden: false, x: c.x, y: c.y, z: c.z, fx: Math.cos(c.heading), fz: Math.sin(c.heading), halfL: c.model.long * 0.5, halfW: c.model.wide * 0.5, vx: how.push[0], vz: how.push[2], mass: Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2]) })
    }
    if (!movers.length) return

    const nearMissEligible = speedKmh > NEAR_MISS_MIN_KMH
    const tryNearMiss = (m: Mover, id: number, cx: number, cy: number, cz: number, cfx: number, cfz: number, cHalfL: number, cHalfW: number, gap: number) => {
      if (!nearMissEligible || gap <= 1.0 || gap > NEAR_MISS_MAX_GAP) return
      if (now - (nearMissAt.get(id) ?? -99) < NEAR_MISS_COOL) return
      const dx = cx - m.x, dz = cz - m.z
      const alongDist = dx * vDirX + dz * vDirZ
      const cAlongHalf = cHalfL * Math.abs(cfx * vDirX + cfz * vDirZ) + cHalfW * Math.abs(-cfz * vDirX + cfx * vDirZ)
      if (alongDist > m.halfL + cAlongHalf * 0.45 || alongDist < -(m.halfL + cAlongHalf + 10)) return
      nearMissAt.set(id, now)
      if (nearMissAt.size > 128) for (const [k, atT] of nearMissAt) if (now - atT > 10) nearMissAt.delete(k)
      nearMissCountStat++
      const top = m.y + (m.thing?.size[1] ?? 0) * 0.5
      const effectiveCells = Math.max(speedCellsForDisplay, speedKmh / (placeConfig.cellSizeM * 3.6))
      nearMissCb?.({
        speedKmh: Math.round(speedKmh * 10) / 10,
        speedDisplay: Math.round(speedInPlaceUnit(effectiveCells, placeConfig) * 10) / 10,
        speedUnit: placeConfig.speedUnit,
        clearance: Math.round((gap / 10) * 100) / 100,
        at: [(m.x + cx) * 0.5, Math.max(top, cy + 8), (m.z + cz) * 0.5],
      })
    }

    const checkCar = (m: Mover, c: Car) => {
      if (isEvicted(c.lifecycle) || m.car === c || (m.how && m.how === pending.get(c))) return
      const isWakingNow = isWaking(c.lifecycle) || pending.has(c)
      let inSky = false
      const th = vehicleThingOf(c.lifecycle)
      if (th) {
        if (!isLanding(c.lifecycle)) return
        const cw = th.alive ? o.alive.where(th) : null
        if (cw && cw.at[1] - c.y <= SKY / 2) return
        inSky = true
      }
      const speed = Math.hypot(m.vx, m.vz), scan = CRASH_SCAN + speed * wakeLag
      const dx = c.x - m.x, dz = c.z - m.z
      if (Math.abs(dx) > scan || Math.abs(dz) > scan) return
      if (Math.abs(c.y - m.y) > 35) return
      const dist = Math.hypot(dx, dz)
      if (dist > scan) return
      const cfx = Math.cos(c.heading), cfz = Math.sin(c.heading)
      const cHalfL = c.model.long * 0.5, cHalfW = c.model.wide * 0.5
      if (isWakingNow || inSky) {
        const gap = obbOverlap(m.x, m.z, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW)
        if (gap > 1.0) return
        const nx = OBB.nx, nz = OBB.nz
        const cvx = cfx * c.v, cvz = cfz * c.v
        const closing = (m.vx - cvx) * nx + (m.vz - cvz) * nz
        const pen = Math.max(0, -gap)
        if (closing > 0 || pen > 0.35) {
          if (pen > 2.5 || now - (c.hitAt ?? -99) >= 0.015) {
            c.hitAt = now
            const cMass = Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2])
            const share = m.mass / (m.mass + cMass)
            const bounce = closing > 0 ? closing * (m.ridden ? 0.5 + 0.4 * (1 - share) : 1.05 * (1 - share)) : 0
            const sep = pen > 0.35 ? Math.min(160, pen * 16) : 0
            const repel = Math.max(bounce, sep)
            if (repel > 1) shove(m, -nx * repel, m.ridden ? Math.min(8, repel * 0.05) : 0, -nz * repel)
          }
        }
        return
      }
      if (c.model.motor && !wakesCoarseHero(c.model) && dist < scan - 10) {
        const ext = lods(c.model)
        if (ext.length) bornOf(c.model, c.paint, ext[ext.length - 1].i, true)
      }
      const frame = dt * 1.5, far = wakeLag * Math.max(0, Math.min(1, (speed - 60) / 120))
      reaches(m, c, cfx, cfz, cHalfL, cHalfW, c.model.motor ? (m.thing ? Math.max(frame, far) : far || wakeLag) : m.thing ? frame : 0)
      const gap = TOUCH.gap
      if (!TOUCH.touches) { if (m.ridden && now - (c.hitAt ?? -99) > 3.0) tryNearMiss(m, c.id, c.x, c.y, c.z, cfx, cfz, cHalfL, cHalfW, gap); return }
      const nx = TOUCH.nx, nz = TOUCH.nz
      const cvx = cfx * c.v, cvz = cfz * c.v
      const relVx = m.vx - cvx, relVz = m.vz - cvz
      const relSpeed = Math.hypot(relVx, relVz)
      const closing = relVx * nx + relVz * nz
      const cMass = Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2])
      const top = m.y + (m.thing?.size[1] ?? c.model.size[1]) * 0.5
      const hitAt: [number, number, number] = [(m.x + c.x) * 0.5, Math.max(top, c.y + c.model.size[1] * 0.4), (m.z + c.z) * 0.5]
      const force = Math.min(1, Math.max(0.18, relSpeed / 150))
      const hitSpeed = Math.max(closing, relSpeed * 0.6)
      if (c.model.motor && !m.ridden && closing < ROLLS && TOUCH.gap > -2) {
        if (TOUCH.gap <= 1.0 && (closing > 0 || TOUCH.gap < -0.15)) {
          const pen = Math.max(0, -TOUCH.gap)
          if (pen > 0.8 || now - (c.hitAt ?? -99) >= 0.016) {
            c.hitAt = now
            const push = Math.max(0, closing) * 1.15 + (pen > 0.15 ? Math.min(45, pen * 18) : 0)
            if (push > 0.5) shove(m, -nx * push, 0, -nz * push)
          }
        }
        return
      }
      if (c.model.motor && !(racing && c.racer !== undefined)) {
        const by = movers[0].ridden ? movers[0] : m
        makeCrashRoom(by.x, by.z, riding, m.thing, now)
        if (c.kind === 'traffic') { const idx = traffic.indexOf(c); if (idx >= 0) traffic.splice(idx, 1); letGo(c); c.kind = 'parked' }
        const di = depotCars.indexOf(c)
        if (di >= 0) { depotCars.splice(di, 1); c.kind = 'parked' }
        releaseParkedSlot(c, true)
        const relTx = relVx - closing * nx, relTz = relVz - closing * nz
        let jNorm: number, recoil: number, carry: number
        if (m.ridden) {
          const massShare = Math.max(0.24, Math.min(0.85, (m.mass / (m.mass + cMass)) * 1.4))
          recoil = Math.max(0, closing) * (1 - massShare) * 0.5
          if (recoil <= 4) recoil = 0
          jNorm = Math.max(18, Math.max(closing, relSpeed * 0.45) * 1.15 * massShare, closing - recoil + 4)
          carry = 0.35 * massShare
        } else {
          const share = m.mass / (m.mass + cMass), spring = 1.15
          jNorm = Math.max(0, closing) * spring * share
          recoil = Math.max(0, closing) * spring * (1 - share)
          carry = 0.2 * share
        }
        let px = cvx + nx * jNorm + relTx * carry
        let pz = cvz + nz * jNorm + relTz * carry
        const ph = Math.hypot(px, pz)
        if (ph > 420) { px = (px * 420) / ph; pz = (pz * 420) / ph }
        const py = Math.min(12, Math.max(3, (relSpeed - 28) * 0.06))
        if (m.thing) o.alive.hit(m.thing, hitAt, [nx, 0, nz], hitSpeed, hitSpeed * 80)
        c.hitAt = now
        const how: Waking = { inside: false, push: [px, py, pz], asked: performance.now() / 1000, crashedAt: now, then: (thing: Thing) => o.alive.hit(thing, hitAt, [-nx, 0, -nz], hitSpeed, hitSpeed * 80) }
        pending.set(c, how)
        void wake(c, how)
        if (recoil > 0) shove(m, -nx * recoil, m.ridden ? Math.min(12, recoil * 0.08) : 0, -nz * recoil)
        crashCountStat++
        crashShocks.push({ at: hitAt, radius: 14 + force * 24, t: o.clock() })
        if (crashShocks.length > 16) crashShocks.shift()
        for (const tCar of traffic) if (Math.hypot(tCar.x - hitAt[0], tCar.z - hitAt[2]) < 260) tCar.shaken = now - 2.5
        if (m.ridden || closing > 30) o.onCrash?.({ at: hitAt, speed: relSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: m.ridden, thingId: m.thing?.id })
        if (m.ridden) o.onPlayerCollision?.(closing, [m.x, m.y, m.z], true)
      } else if (m.thing && closing > 0 && now - (c.hitAt ?? -99) > 0.45) {
        c.hitAt = now
        const bounce = m.ridden ? Math.max(24, Math.max(closing, relSpeed * 0.5) * 1.25) : closing * 1.15
        shove(m, -nx * bounce, m.ridden ? Math.min(18, 4 + bounce * 0.1) : 0, -nz * bounce)
        if (m.ridden || closing > 30) {
          o.alive.hit(m.thing, hitAt, [nx, 0, nz], hitSpeed, hitSpeed * 120)
          crashShocks.push({ at: hitAt, radius: 14 + force * 20, t: o.clock() })
          if (crashShocks.length > 16) crashShocks.shift()
          o.onCrash?.({ at: hitAt, speed: relSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: false, ridden: m.ridden, thingId: m.thing?.id })
          if (m.ridden) o.onPlayerCollision?.(closing, [m.x, m.y, m.z], true)
        }
      }
    }

    ensureAllVehicleGrid()
    for (const m of movers) {
      const mScan = CRASH_SCAN + Math.hypot(m.vx, m.vz) * wakeLag
      const nSlots = allVehicleGrid.queryRadius(m.x, m.z, mScan + 40, vehSlotScratch)
      for (let k = 0; k < nSlots; k++) {
        const c = vehicles.records[vehSlotScratch[k]]
        if (!c || c.lifecycle.kind === 'showcase') continue
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
    }

    const rider = movers[0]?.ridden ? movers[0] : null
    if (rider && nearMissEligible) {
      for (const c of living) {
        const th = vehicleThingOf(c.lifecycle)
        if (!th || th === riding) continue
        const cw = o.alive.where(th)
        if (!cw || Math.abs(cw.at[0] - rider.x) > CRASH_SCAN || Math.abs(cw.at[2] - rider.z) > CRASH_SCAN || Math.abs(cw.at[1] - c.model.size[1] * 0.5 - rider.y) > 35) continue
        const gap = obbOverlap(rider.x, rider.z, rider.fx, rider.fz, rider.halfL, rider.halfW, cw.at[0], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5)
        tryNearMiss(rider, c.id, cw.at[0], cw.at[1], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5, gap)
      }
    }
  }

  // ── Square eviction hook (called from world-graph.ts) ──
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
          if (th) sleep(pc)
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
    timetables.clear(); cableBases.clear()
    detourCache.map.clear(); activeCongested.clear(); activeBlockedSig = ''
    pedNearMissCool.clear()
    models.trimFaces()
    models.trimEvictedFineKept()
  }

  const onGraphChanged = () => {
    cableBases.clear()
    timetables.clear()
    cableDirty = true
    cableWarmIdx = 0
    cableWarmLeft = 0
  }

  // ── Per-frame orchestrator called from Street.frame ──
  const policeCarsPool: { id: number; x: number; y: number; z: number; heading: number; v: number }[] = []

  const stepFrame = (simDt: number, view: View, lap: (name: string) => void) => {
    const eye = view.eye
    probes = filled ? 8 : 48
    if (lastEye && Math.hypot(eye[0] - lastEye[0], eye[2] - lastEye[2]) > 1500) {
      const kept = traffic.filter((c) => c.racer !== undefined && Math.hypot(c.x - eye[0], c.z - eye[2]) < TRAFFIC_DRIVEN)
      const keptSet = new Set(kept)
      for (const c of traffic) if (!keptSet.has(c)) freeVehicle(c)
      for (const c of depotCars) freeVehicle(c)
      traffic.length = 0; depotCars.length = 0; traffic.push(...kept)
      forgetTrams(); holds.clear(); filled = false; parkAt = -Infinity; spawnAt = -Infinity; world.wantedAt = -Infinity
    }
    lastEye = [eye[0], eye[1], eye[2]]
    lastView = view
    park(eye, o.hour())
    lap('park')
    if (roads.size && ready.size && (!filled || simDt > 0)) {
      spawn(view, !filled)
      busSpawn(view, !filled, o.clock())
      filled = true
    }
    lap('spawn')
    drive(simDt, view, o.clock())
    lap('drive')
    depotStep(simDt, view)
    lap('depot')
    tramsDrive(simDt, view, o.clock(), !trams.length)
    lap('trams')
    cableCars(simDt, o.clock(), view)
    lap('cables')
    stepEjectedDrivers(simDt)
    const feet = o.feet()
    if (o.onPass) {
      const listener = feet ?? eye
      const listen = Boolean(feet) && simDt > 0
      for (const car of traffic) passBy(car, listener, listen && !vehicleThingOf(car.lifecycle)?.alive)
      for (const tram of trams) passBy(tram, listener, listen)
      for (const cable of cables) passBy(cable, listener, listen)
    }
    lap('feet')
    shaken(view)
    lap('shaken')
    reactiveDrive(simDt)
    lap('reactive')
    probe()
    lap('probe')
    for (const [c, how] of pending) void wake(c, how)
    lap('wake')
    reachable(feet)
    lap('reachable')
    offer(feet, view.forward)
    lap('offer')
    const nowShow = simTimeNow()
    for (const c of parked.values()) show(c, view, nowShow)
    lap('showParked')
    for (const c of traffic) show(c, view, nowShow)
    lap('showTraffic')
    for (const c of depotCars) show(c, view, nowShow)
    lap('showDepot')
    showStations(view, simDt)
    lap('showStation')
    for (const c of cables) show(c, view, nowShow)
    lap('showCables')
    for (const c of trams) show(c, view, nowShow)
    lap('showTrams')
    for (const c of showcase) show(c, view, nowShow)
    lap('showcase')
    for (const c of pending.keys()) show(c, view, nowShow)
    landed(view)
    lap('showPending')
  }

  const hideAllWhenDisabled = () => {
    for (const c of [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams]) hide(c)
    hideStations()
  }

  const reset = () => {
    for (const c of [...traffic, ...depotCars, ...parked.values(), ...cables, ...pending.keys(), ...showcase, ...models.drawn, ...living]) hide(c)
    showcase.length = 0
    hideStations()
    for (const k of blockedRoads) { const r = roads.get(k); if (r) r.blocked = false }
    blockedRoads.clear()
    craters.length = 0; looks.length = 0; cutsHeard = o.cuts?.length ?? 0
    crashShocks.length = 0; hornPulse = null; hornQueue.length = 0; nearMissAt.clear()
    prevRideId = 0; prevRideAt = null; rideDt = 0; rideVel[0] = 0; rideVel[1] = 0; rideVel[2] = 0
    hornWas = false; lastHornPulse = -99; lastTrafficHorn = -99
    stuckHonksStat = 0; lastStuckHorn = -99; lastPedHorn = -99
    aiStats.laneChanges = 0; aiStats.detours = 0; aiStats.sirenYields = 0; aiStats.activeEmergency = 0; aiStats.deadlocksResolved = 0
    detourCache.map.clear(); nearMissCues.length = 0; pedNearMissCool.clear(); activeCongested.clear(); activeBlockedSig = ''
    for (const depot of depots) { depot.inGateLift = 0; depot.outGateLift = 0; depot.lastSpawn = -99; depot.arrivals = 0; depot.departures = 0 }
    crashCountStat = 0; nearMissCountStat = 0; hornResponsesStat = 0; sentAwayStat = 0; brokeStat = 0
    const pendingResolvers: ((t: Thing | null) => void)[] = []
    for (let i = 0; i < vehicles.activeSlots.length; i++) {
      const rec = vehicles.records[vehicles.activeSlots[i]]
      const cb = rec ? vehicleToDriveOf(rec.lifecycle) : undefined
      if (cb) pendingResolvers.push(cb)
    }
    for (const how of pending.values()) {
      if (how.toDrive) pendingResolvers.push(how.toDrive)
    }
    traffic.length = 0; depotCars.length = 0; forgetTrams(); parked.clear(); gone.clear(); takenSlots.clear()
    holds.clear(); living.clear(); cables.length = 0; pending.clear(); ejectedDrivers.length = 0
    heard = o.shocks.length
    vehicles.clear()
    for (const resolve of pendingResolvers) resolve(null)
    obstacleGrid.clear(); aiObstacleGrid.clear(); trafficGrid.clear(); liveVehicleGrid.clear(); pedNearMissGrid.clear(); allVehicleGrid.clear()
    maxTrafficSpeed = 0
    vehicleGridDirty = true
    dropCue()
    o.onEmergencySiren?.(null); o.onWaymoNear?.(null)
    rng = 0x2545f491; filled = false; parkAt = -Infinity; spawnAt = -Infinity; world.wantedAt = -Infinity
  }

  // ── Public Street methods backed by TrafficSystem ──
  const pushOutFoot: Street['pushOutFoot'] = (x, y, z, radius = 3.0, out) => {
    if (!hooks.isEnabled() || radius <= 0) return null
    let px = x, pz = z, hitSpeed = 0
    const r2 = radius * radius
    const pushCar = (c: Car) => {
      if (isEvicted(c.lifecycle)) return
      const th = vehicleThingOf(c.lifecycle)
      if (th && th.alive) {
        if (!isLanding(c.lifecycle)) return
        const w = o.alive.where(th)
        if (w && w.at[1] - c.y <= SKY / 2) return
      }
      if (y >= c.y + c.model.size[1] - 2.5 || y + 17 <= c.y + 1) return
      const maxHalf = Math.max(c.model.long, c.model.wide) * 0.5 + radius + 2
      const dx = px - c.x, dz = pz - c.z
      if (Math.abs(dx) > maxHalf || Math.abs(dz) > maxHalf) return
      const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      const rx = -hz, rz = hx
      const hl = c.model.long * 0.5, hw = c.model.wide * 0.5
      const lx = dx * hx + dz * hz, lz = dx * rx + dz * rz
      const cx = lx < -hl ? -hl : lx > hl ? hl : lx
      const cz = lz < -hw ? -hw : lz > hw ? hw : lz
      const ex = lx - cx, ez = lz - cz
      const d2 = ex * ex + ez * ez
      if (d2 >= r2) return
      let nlx = 0, nlz = 0, pen = 0
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2)
        pen = radius - d
        nlx = ex / d; nlz = ez / d
      } else {
        const dFront = hl - lx, dBack = lx + hl, dRight = hw - lz, dLeft = lz + hw
        if (dFront <= dBack && dFront <= dRight && dFront <= dLeft) { nlx = 1; pen = dFront + radius }
        else if (dBack <= dRight && dBack <= dLeft) { nlx = -1; pen = dBack + radius }
        else if (dRight <= dLeft) { nlz = 1; pen = dRight + radius }
        else { nlz = -1; pen = dLeft + radius }
      }
      px += (nlx * hx + nlz * rx) * pen
      pz += (nlx * hz + nlz * rz) * pen
      hitSpeed = Math.max(hitSpeed, c.v * nlx)
    }
    ensureAllVehicleGrid()
    const nSlots = allVehicleGrid.queryRadius(x, z, radius + 90, vehSlotScratch)
    for (let k = 0; k < nSlots; k++) {
      const c = vehicles.records[vehSlotScratch[k]]
      if (c && c.lifecycle.kind !== 'showcase') pushCar(c)
    }
    if (hitSpeed > 0) o.onPlayerCollision?.(hitSpeed, [x, y, z], false)
    const sepX = px - x, sepZ = pz - z
    if (sepX === 0 && sepZ === 0) return null
    if (out) { out[0] = sepX; out[1] = 0; out[2] = sepZ; return out }
    return [sepX, 0, sepZ]
  }

  const raycast: Street['raycast'] = (from, dir, maxDist) => {
    if (!hooks.isEnabled() || !Number.isFinite(maxDist) || maxDist <= 0) return null
    const lenD = Math.hypot(dir[0], dir[1], dir[2])
    if (!Number.isFinite(lenD) || lenD < 1e-12) return null
    const dx = dir[0] / lenD, dy = dir[1] / lenD, dz = dir[2] / lenD
    const unitDir: [number, number, number] = [dx, dy, dz]
    let best = maxDist
    let hit: StreetCarHit | null = null
    const check = (c: Car) => {
      if (isEvicted(c.lifecycle) || (vehicleThingOf(c.lifecycle) && !isLanding(c.lifecycle))) return
      const sy = c.model.size[1]
      const boundR = 0.5 * Math.hypot(c.model.size[0], sy, c.model.size[2]) + 1
      const cx = c.x - from[0], cy = c.y + sy * 0.5 - from[1], cz = c.z - from[2]
      const alongDist = cx * dx + cy * dy + cz * dz
      if (alongDist < -boundR || alongDist > best + boundR) return
      if (cx * cx + cy * cy + cz * cz - alongDist * alongDist > boundR * boundR) return
      const q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
      const res = intersectRayObb(from, unitDir, best, obbFromBottomCenter([c.x, c.y, c.z], q, c.model.size))
      if (res && res.dist < best) {
        best = res.dist
        const glassHit = res.pos[1] > c.y + c.model.size[1] * 0.52
        hit = {
          id: c.id,
          kind: c.kind,
          living: false,
          ...(c.emergency ? { emergency: c.emergency } : {}),
          pos: res.pos,
          normal: res.normal,
          dist: res.dist,
          material: glassHit ? MAT.GLASS : MAT.STEEL,
        }
      }
    }
    const endX = from[0] + dx * maxDist, endZ = from[2] + dz * maxDist
    ensureAllVehicleGrid()
    const nSlots = allVehicleGrid.queryAabb(
      Math.min(from[0], endX) - 70, Math.min(from[2], endZ) - 70,
      Math.max(from[0], endX) + 70, Math.max(from[2], endZ) + 70,
      vehSlotScratch,
    )
    for (let k = 0; k < nSlots; k++) {
      const c = vehicles.records[vehSlotScratch[k]]
      if (c) check(c)
    }
    return hit
  }

  const hitCar: Street['hitCar'] = (carId, at, dir, weapon, normal) => {
    const simTime = simTimeNow()
    const c = vehicles.getById(carId)
    if (!c || isEvicted(c.lifecycle)) return false

    const dl = Math.hypot(dir[0], dir[1], dir[2])
    const d: [number, number, number] = dl > 1e-12 ? [dir[0] / dl, dir[1] / dl, dir[2] / dl] : [1, 0, 0]
    const nl = normal ? Math.hypot(normal[0], normal[1], normal[2]) : 0
    const norm: [number, number, number] = nl > 1e-12 && normal
      ? [normal[0] / nl, normal[1] / nl, normal[2] / nl]
      : [-d[0], 0.1, -d[2]]
    const hitAt: [number, number, number] = [at[0], at[1], at[2]]

    if (weapon === 'laser' && simTime - (c.hitAt ?? -99) < 0.16) return true
    c.hitAt = simTime

    const isHeavy = weapon === 'cannon' || weapon === 'rocket'
    const glassHit = hitAt[1] > c.y + c.model.size[1] * 0.52
    const pushSpeed = weapon === 'rocket' ? 165 : weapon === 'cannon' ? 150 : weapon === 'rifle' ? 0.5 : 0
    const pushUp = weapon === 'rocket' ? 55 : weapon === 'cannon' ? 16 : 0
    const hitSpeed = weapon === 'rocket' ? 115 : weapon === 'cannon' ? 105 : weapon === 'rifle' ? 38 : 32
    const hitPush = weapon === 'rocket' ? 11000 : weapon === 'cannon' ? 9500 : weapon === 'rifle' ? 2400 : 1800
    const force = weapon === 'rocket' ? 0.95 : weapon === 'cannon' ? 0.85 : weapon === 'rifle' ? 0.28 : 0.22
    const soundSpeed = isHeavy ? 95 : glassHit ? 65 : 34
    c.beamFlash = Math.max(c.beamFlash ?? 0, simTime + (isHeavy ? 2.0 : weapon === 'rifle' ? 1.2 : 0.6))

    const th = vehicleThingOf(c.lifecycle)
    if (th?.alive) {
      o.alive.hit(th, hitAt, norm, hitSpeed, hitPush)
      if (isHeavy) o.alive.kick(th, [d[0] * pushSpeed, pushUp, d[2] * pushSpeed])
      const inner = unwrapLifecycle(c.lifecycle)
      const prevCrashed = vehicleCrashedAtOf(c.lifecycle)
      const next: VehicleHoldableLifecycle = inner.kind === 'landing'
        ? { ...inner, thrown: true, crashedAt: prevCrashed ?? simTime }
        : { kind: 'thrown', thing: th, crashedAt: prevCrashed ?? simTime }
      vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
      if (c.slot !== undefined) releaseParkedSlot(c, true)
      o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: false, thingId: th.id })
      return true
    }

    if (c.model.motor && !(racing && c.racer !== undefined)) {
      const wasMoving = c.kind === 'traffic' ? c.v : 0
      let px = Math.cos(c.heading) * wasMoving + d[0] * pushSpeed
      let pz = Math.sin(c.heading) * wasMoving + d[2] * pushSpeed
      const ph = Math.hypot(px, pz)
      if (ph > 420) { px = (px * 420) / ph; pz = (pz * 420) / ph }
      makeCrashRoom(c.x, c.z, o.alive.riding, null, simTime)
      if (c.kind === 'traffic') { const idx = traffic.indexOf(c); if (idx >= 0) traffic.splice(idx, 1); letGo(c); c.kind = 'parked' }
      const di = depotCars.indexOf(c)
      if (di >= 0) { depotCars.splice(di, 1); c.kind = 'parked' }
      const si = showcase.indexOf(c)
      if (si >= 0) showcase.splice(si, 1)
      releaseParkedSlot(c, true)
      if (!wakesCoarseHero(c.model)) {
        const ext = lods(c.model)
        if (ext.length) bornOf(c.model, c.paint, ext[ext.length - 1].i, true)
      }
      const existing = pending.get(c)
      if (existing) {
        if (isHeavy) {
          const prev = existing.push ?? [0, 0, 0]
          let nx = prev[0] + d[0] * pushSpeed, nz = prev[2] + d[2] * pushSpeed
          const nh = Math.hypot(nx, nz)
          if (nh > 420) { nx = (nx * 420) / nh; nz = (nz * 420) / nh }
          existing.push = [nx, Math.max(prev[1], pushUp), nz]
        }
        const prevThen = existing.then
        existing.then = (thing: Thing) => { prevThen?.(thing); o.alive.hit(thing, hitAt, norm, hitSpeed, hitPush) }
      } else {
        const how: Waking = {
          inside: false,
          push: [px, pushUp, pz],
          asked: performance.now() / 1000,
          crashedAt: simTime,
          then: (thing: Thing) => o.alive.hit(thing, hitAt, norm, hitSpeed, hitPush),
        }
        pending.set(c, how)
        void wake(c, how)
      }
      if (isHeavy) for (const tCar of traffic) if (Math.hypot(tCar.x - hitAt[0], tCar.z - hitAt[2]) < 260) tCar.shaken = simTime - 2.5
      if ((weapon === 'rifle' || isHeavy) && simTime - (c.honkedBack ?? -99) > 6.0) {
        c.honkedBack = simTime
        const heavyHorn = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
        const pitch = heavyHorn ? 235 + chance(c.seed, 41) * 65 : 345 + chance(c.seed, 41) * 145
        o.onHorn?.({ at: [c.x, c.y + 8, c.z], pitch, annoyed: true })
      }
      o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: false, thingId: undefined })
      return true
    }

    c.shaken = simTime
    if (c.kind === 'traffic' && (weapon === 'rifle' || isHeavy) && simTime - (c.honkedBack ?? -99) > 6.0) {
      c.honkedBack = simTime
      const heavyHorn = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
      o.onHorn?.({ at: [c.x, c.y + 8, c.z], pitch: heavyHorn ? 235 : 380, annoyed: true })
    }
    o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: false, ridden: false, thingId: undefined })
    return true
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
    open,
    grantProbes: (minProbes: number) => { probes = Math.max(probes, minProbes) },
    onEvictSquare,
    onGraphChanged,
    onRobotaxiModelReady,
    stepFrame,
    hideAllWhenDisabled,
    dropCue,
    reset,
    getHornPulse: () => hornPulse,
    clearHornPulse: () => { hornPulse = null },
    get rng() { return rng },
    set rng(v: number) { if (Number.isInteger(v) && v !== 0) rng = v | 0 },
    get onNearMiss() { return nearMissCb },
    set onNearMiss(fn: ((info: NearMiss) => void) | undefined) { nearMissCb = fn },
    rules: {
      get yieldLeft() { return yieldLeft }, set yieldLeft(v: boolean) { yieldLeft = v },
      get cableLights() { return cableLights }, set cableLights(v: boolean) { cableLights = v; timetables.clear(); cableBases.clear() },
    },
    macro: {
      get ready() { return streetMacro !== null },
      load: loadJunctions,
      route(carId: number, toX: number, toZ: number, archetype?: MacroArchetype) {
        const c = streetMacro ? vehicles.getById(carId) : null
        if (!streetMacro || !c || !c.road || !traffic.includes(c)) return false
        const m = streetMacro.plan(c.macro, carId, c.road, toX, toZ, archetype ?? (c.emergency ? 'emergency' : 'commuter'), simMs())
        c.macro = m ?? undefined
        if (m && c.road.len - (c.s ?? 0) > 60) c.next = null
        return m !== null
      },
      clear(carId: number) {
        const c = vehicles.getById(carId)
        if (c) c.macro = undefined
      },
      get router() { return streetMacro?.router ?? null },
      stats(): StreetMacroStats {
        let routed = 0
        for (const c of traffic) if (c.macro) routed++
        const z = { routes: 0, replans: 0, stranded: 0, handoffs: 0, escapes: 0, fallbacks: 0, arrivals: 0, craters: 0, congestedEdges: 0 }
        return { state: macroState, routed, ...(streetMacro?.stats ?? z) }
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
      const cars = carModels()
      const m = (kind === 'ambulance' ? ready.get('van') : patrolCar() ?? ready.get('saloon')) ?? cars[0] ?? robotaxiModels.values().next().value
      if (!m) return null
      const c = putOnRoad(m, opts, kind, (car) => { car.emergency = kind; setSirenFlag(car, sirenActive) })
      if (!c) return null
      aiStats.activeEmergency = traffic.filter((t2) => hasSirenActive(t2)).length
      return { id: c.id, kind, x: c.x, y: c.y, z: c.z, heading: c.heading, road: c.road!.key, sirenActive }
    },
    spawnRacer(opts: Parameters<Street['spawnRacer']>[0]) {
      const cars = carModels()
      const m = opts.model ? ready.get(opts.model) : ready.get('coupe') ?? ready.get('saloon') ?? cars[0]
      if (!m) return null
      const [x, z] = opts.at
      if (opts.hidden && lastEye && Math.hypot(x - lastEye[0], z - lastEye[2]) > TRAFFIC_DRIVEN) return null
      if (opts.hidden && lastView && !unseen(x, z, lastView)) return null
      const given = opts.road ? roads.get(opts.road) : undefined
      const near = roadsNearPoint(x, z, 300)
      const onLayer = opts.layer !== undefined && !introPlant('layerblind') ? near.filter((r) => r.layer === opts.layer) : near
      const under = given
        ? { road: given, s: opts.s ?? onLine(given, x, z).s, right: onLine(given, x, z).right, against: false }
        : roadUnder(onLayer.length ? onLayer : near, x, z, Math.cos(opts.heading), Math.sin(opts.heading), laneOff)
      if (!under || under.against) return null
      const r = under.road
      probes = Math.max(probes, 2)
      if (!open(r)) return null
      let lane = opts.lane ?? 0
      if (opts.lane === undefined) { let best = Infinity; for (let l = 0; l < r.lanes; l++) { const d = Math.abs(laneOff(r, l) - under.right); if (d < best) { best = d; lane = l } } }
      lane = Math.max(0, Math.min(lane, r.lanes - 1))
      const s = Math.max(5, Math.min(r.len - 10, under.s))
      lanePoint(r, lane, s, P)
      if (opts.hidden && taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 10, m.wide / 2 + 1, 2)) return null
      const named = opts.variant !== undefined ? m.variants.findIndex((v) => v.name === opts.variant) : -1
      const paint = named >= 0 ? named : opts.paint !== undefined && opts.paint >= 0 && opts.paint < m.variants.length ? opts.paint : -1
      const c = putOnRoad(m, { roadKey: r.key, lane, s }, opts.emergency, (car) => {
        const v = Math.max(0, opts.speed ?? 0)
        car.racer = v; car.v = v; car.paint = paint
        if (v > maxTrafficSpeed) maxTrafficSpeed = v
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
      const road = (x: number, z: number) => { if (o.land.ground_at(Math.round(x), Math.round(z)) <= -25) unmade = true; return asphaltAt(x, z) }
      const gridSlots = laneGrid(under.road, under.s, n, laneOff, before, under.against, (x, z, h) => footprintOn(x, z, h, road))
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
      for (let i = 2; i + 1 < line.length; i += 2) {
        const x0 = line[i - 2], z0 = line[i - 1], len = Math.hypot(line[i] - x0, line[i + 1] - z0) || 1, dx = (line[i] - x0) / len, dz = (line[i + 1] - z0) / len
        const layer = layers ? layers[i / 2 - 1] : undefined
        for (let t = 0; t < len; t += 100) {
          const x = x0 + dx * t, z = z0 + dz * t
          for (const r of roadsNearPoint(x, z, 200)) {
            if (layer !== undefined && r.layer !== layer) continue
            const at = onLine(r, x, z)
            if (at.d > r.lanes * LANE_CELLS * 0.5 + 40 || at.tx * dx + at.tz * dz < 0.7) continue
            heldRoads.add(r.key)
          }
        }
      }
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || !c.road || !heldRoads.has(c.road.key)) continue
        if (lastView && lastEye && !unseen(c.x, c.z, lastView) && Math.hypot(c.x - lastEye[0], c.z - lastEye[2]) < HOLD_SEEN) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
      }
      return [...heldRoads]
    },
    raceTraffic(race: Parameters<Street['raceTraffic']>[0]): readonly string[] {
      if (!race) { racing = null; return [] }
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
      racing = { density: Math.max(0, Math.min(1, race.density)), held, line: line && line.length >= 4 ? raceLineIndex(line) : null, ways: new Map(), nodes: new Map() }
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.macro || !c.road || !held.has(c.road.key) || (lastView && !unseen(c.x, c.z, lastView))) continue
        letGo(c); traffic.splice(i, 1); freeVehicle(c)
      }
      return [...held]
    },
    pace(carId: number, cellsPerSecond: number | null) {
      const c = vehicles.getById(carId)
      if (!c || !traffic.includes(c) || (c.racer === undefined && !c.emergency)) return false
      c.racer = cellsPerSecond === null ? undefined : Number.isFinite(cellsPerSecond) ? Math.max(0, cellsPerSecond) : 0
      if (c.racer !== undefined && c.racer > maxTrafficSpeed) maxTrafficSpeed = c.racer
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
        void wake(c, how)
      })
    },
    spawnDriven(opts: Parameters<Street['spawnDriven']>[0]) {
      const m = ready.get(opts.model)
      if (!m?.motor) return null
      const [x, y, z] = opts.at
      if (opts.hidden && lastView && !unseen(x, z, lastView)) return null
      const named = opts.variant !== undefined ? m.variants.findIndex((v) => v.name === opts.variant) : -1
      const seed = ids + 1, v = Math.max(0, opts.speed ?? 0)
      const c = vehicles.alloc({
        id: ids++, model: m, paint: named, kind: 'parked', seed,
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
        void wake(c, how)
      })
      return { id: c.id, body }
    },
    release(carId: number) {
      const c = drivenCar(carId)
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
        const d = drivenCar(carId) ?? (pending.has(c) && vehicleToDriveOf(c.lifecycle) ? c : undefined)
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
      return makeEntryTarget(c, isDriven(c.lifecycle) || c.occupant === 'seated' ? 'traffic' : 'parked')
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
    pushOutFoot,
    raycast,
    hitCar,
    lights(sink: LocalLightSink) {
      if (!hooks.isEnabled()) return
      const nowSec = simTimeNow()
      const husk = huskStreet()
      const emitList = (list: readonly Car[]) => {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]
          if (vehicleThingOf(c.lifecycle) && !isLanding(c.lifecycle)) continue
          if (hasSirenActive(c)) {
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
            undefined, husk?.lampAtFor(c.model.id) ?? null,
          )
        }
      }
      for (const c of living) {
        const th = vehicleThingOf(c.lifecycle)
        if (!isDriven(c.lifecycle) || !hasSirenActive(c) || !th?.alive || isLanding(c.lifecycle)) continue
        const w = o.alive.where(th)
        if (!w) continue
        emitEmergencyFlashers(sink, { x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], heading: Math.atan2(w.front[2], w.front[0]), height: c.model.size[1], emergency: c.emergency!, sirenActive: true, seed: c.seed }, nowSec, c.emergency === 'police')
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
      for (const m of models.library.map((c) => ready.get(c.id)).filter((m): m is Model => !!m)) {
        const id = ids++
        const c = vehicles.alloc({
          id, model: m, paint: -1, kind: 'parked', seed: ids,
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
        freshLights(l)
        const { every, base } = departures(l), most = (2 * l.len) / CABLE_SPEED + 300
        for (let n = Math.ceil((t - most - base) / every); n <= Math.floor((t + most - base) / every); n++) {
          const t0 = base + n * every, tt = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE)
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
        freshLights(l)
        const { every, base } = departures(l), lights = cableLights ? lightsOf(l as SignalledLine) : lightsOf({ ...l, lights: [] } as SignalledLine)
        for (let n = Math.ceil((t - base) / every); n <= Math.floor((t + seconds - base) / every); n++) {
          const t0 = base + n * every, tt = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE)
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
                  fresh: (() => { const kept = timetables.get(l)?.get(((t0 % CYCLE) + CYCLE) % CYCLE); timetables.get(l)?.delete(((t0 % CYCLE) + CYCLE) % CYCLE); const f = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE); if (kept) timetables.get(l)!.set(((t0 % CYCLE) + CYCLE) % CYCLE, kept); let i = 0; while (i < f.length - 1 && f[i] <= L.s) i++; return lightFor(junctionOf(L.node), L.dx, L.dz, t0 + i * STEP) })(),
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
        left: { turns: leftTurns, conflicts: leftConflicts },
        buses: { driving: buses.length, onRoute: buses.filter((c) => c.route && c.route.piece.keys[c.route.i] === c.road!.key).length, trolleys: buses.filter((c) => c.model.kind === 'trolley').length, trolleysWired: buses.filter((c) => c.model.kind === 'trolley' && c.road!.wired).length, stops: busStops, pieces: busPieces.length },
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
        reactions: { honks: stuckHonksStat, shouts: crowdReact.shouts, filmers: crowdReact.filmers, yellers: crowdReact.yellers },
        triggerStuck(kind: 'intersection' | 'narrow' = 'intersection', serviceId?: string) {
          const svc = serviceId === undefined ? ROBOTAXI_SERVICES[0] : serviceById.get(serviceId)
          if (!svc) return null
          const svcModel = robotaxiModels.get(svc.id)
          if (!svcModel) return null
          const eye = lastEye ?? [svc.station.cx, 50, svc.station.cz]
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
                  probes = Math.max(probes, 2)
                  if (!open(r) || r.len < 130) continue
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
              const id = ids++
              target = vehicles.alloc({
                id, model: svcModel, paint: -1, kind: 'traffic', seed: ids,
                lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
                occupant: 'none',
                x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
              })
              target.road = bestR; target.prev = null; target.next = choose(bestR, 'robotaxi'); target.lane = 0; target.s = bestS; target.hold = null; target.stuck = 0; target.lidarAngle = 0
              pose(target)
              indexVehicleImmediate(target)
              traffic.push(target)
            }
          }
          if (!target) return null
          const tr = target.road!, ts = target.s!, tl = target.lane ?? 0
          const cars = carModels()
          const sleekCars = cars.filter((m) => m.id !== 'suv')
          const pool = sleekCars.length ? sleekCars : cars
          for (const backOff of [68, 138]) {
            if (!pool.length || ts <= backOff + 6) continue
            const sFollow = ts - backOff
            const takenSpot = traffic.some((c) => c !== target && c.road === tr && c.lane === tl && Math.abs(c.s! - sFollow) < 52)
            if (takenSpot) continue
            const followerM = pool[Math.floor(random() * pool.length)]
            const fid = ids++
            const follower = vehicles.alloc({
              id: fid, model: followerM, paint: followerM.variants.length ? Math.floor(random() * followerM.variants.length) : -1,
              kind: 'traffic', seed: ids,
              lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
              occupant: 'seated',
              x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
            })
            follower.road = tr; follower.prev = null; follower.next = choose(tr, followerM.kind); follower.lane = tl; follower.s = sFollow
            follower.hold = null; follower.stuck = 0; follower.annoyedAt = 2.2; follower.laneChangeCoolAt = nowT + 4.8
            pose(follower)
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
        inLanes,
        signStops,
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
        wakeLag,
        soaVehicles: vehicles.activeCount,
        reactive: { sentAway: sentAwayStat, raceWrecks: raceWrecksStat, raceWreckShoves, raceWrecksCleared, broke: brokeStat, crashes: crashCountStat, nearMisses: nearMissCountStat, hornResponses: hornResponsesStat, crashLiving: activeCrashLiving() },
        faces: [...models.faces.entries()].map(([k, v]) => `${k}:${v === 'asked' ? 'asked' : 'made'}`),
        asking: models.asking,
      }
    },
  }
}

export type TrafficSystem = ReturnType<typeof createTrafficSystem>

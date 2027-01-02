// Shared state, constants, and cross-module context for the street traffic system.
import type { View } from '../../../engine/page/march.ts'
import type { Piece } from '../../../engine/page/pieces.ts'
import type { Fine, Thing } from '../../../engine/page/living.ts'
import type { CarEntryTarget, CarEntryTargetPose, DriverPull } from '../../../engine/page/car-entry.ts'
import { type Footprint } from '../../../engine/page/hud-enter.ts'
import { type Shock } from '../../../engine/page/residents.ts'
import { type RobotaxiService, type StationBorns } from '../../../engine/page/robotaxi.ts'
import {
  createDetourCache,
  type DetourGraph,
  type DriverProfile,
  type EmergencyEmitter,
  type EmergencyKind,
  type ObstacleBox,
  type PedestrianNearMissCue,
  type TrafficAiStats,
} from '../../../engine/page/traffic-ai.ts'
import {
  type BusPiece,
  type Car,
  type EjectedDriver,
  type Line,
  type Look,
  type Model,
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
  type Waking,
} from './types.ts'
import { type VehicleTable } from './vehicles.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import { ROBOTAXI_SERVICES } from '../../../engine/page/robotaxi.ts'
import { along } from './geometry.ts'
import { StreetMacro } from './geometry.ts'
import type { StreetWorldGraph } from './world-graph.ts'
import { type FineCells, type StreetModelsRender } from './models-render.ts'

export interface TrafficSystemHooks {
  isEnabled: () => boolean
  getSimTime: () => number
  getCrossing: () => readonly [number, number, number][]
  getNearPeds: () => readonly [number, number][]
  getShownPeople: () => readonly import('../../../engine/page/people.ts').Person[]
  getPedCarBoxes: () => readonly PedCarBox[]
  driverCabinOf: (m: Model) => TrafficDriverCabin | null
  getCrowdReactions: () => { shouts: number; filmers: number; yellers: number }
}

export const HEAD_FRONT = { front: 0 } as const
export const RACE_WRECK_GONE = 1.0
export const RACE_BORE_REACH = 60
export const PUT_RINGS = 24
export const STEP = 0.25
export const CABLE_GATHER = 9
export const CABLE_BRAKE = 14
export const TRAM_SPEED = 100
export const TRAM_EVERY = 12 * 60
export const TRAM_APART = TRAM_EVERY * 30
export const RAIL_STEP = 12
export const RAIL_AHEAD = 400

export interface DepotState {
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

export interface Mover {
  thing: Thing
  car: Car | null
  ridden: boolean
  x: number; y: number; z: number
  fx: number; fz: number
  halfL: number; halfW: number
  vx: number; vz: number
}

export interface TrafficShared {
  o: StreetOptions
  placeConfig: StreetPlaceConfig
  vehicles: VehicleTable
  world: StreetWorldGraph
  models: StreetModelsRender
  hooks: TrafficSystemHooks
  sideSign: number
  simTimeNow: () => number
  simMs: () => number

  parked: Map<number, Car>
  gone: Set<number>
  living: Set<Car>
  pending: Map<Car, Waking>
  carByThing: WeakMap<Thing, Car>
  coarseCars: WeakSet<Thing>
  traffic: Car[]
  depotCars: Car[]
  cables: Car[]
  trams: (Car & { track: TramLine; trip: number; s: number })[]
  showcase: Car[]
  ejectedDrivers: EjectedDriver[]

  obstacleGrid: SpatialHashGrid
  aiObstacleGrid: SpatialHashGrid
  trafficGrid: SpatialHashGrid
  maxTrafficSpeed: number
  liveVehicleGrid: SpatialHashGrid
  pedNearMissGrid: SpatialHashGrid
  allVehicleGrid: SpatialHashGrid
  vehicleGridDirty: boolean

  obIdxScratch: number[]
  aiObIdxScratch: number[]
  aiObScratch: ObstacleBox[]
  trIdxScratch: number[]
  lvIdxScratch: number[]
  pedIdxScratch: number[]
  pedNearMissScratch: [number, number][]
  vehSlotScratch: number[]
  stuckRobotaxis: Car[]

  ids: number
  rng: number
  random: () => number
  syncVehicle: (c: Car) => void
  indexVehicleImmediate: (c: Car) => void
  ensureAllVehicleGrid: () => void
  freeVehicle: (c: Car) => void
  setSirenFlag: (c: Car, active: boolean) => void
  hasSirenActive: (c: Car) => boolean
  setDrivingFlags: (c: Car, queued: boolean, blockedByObstruction?: boolean, resolvingBlock?: boolean) => void
  wrapEntryHold: (c: Car, hold: boolean) => void

  detourCache: ReturnType<typeof createDetourCache>
  activeCongested: Set<string>
  activeBlockedSig: string
  aiStats: TrafficAiStats
  nearMissCues: PedestrianNearMissCue[]
  pedNearMissCool: Map<string, number>
  nextNearMissCueId: number

  craters: { x: number; z: number; r: number }[]
  looks: { at: readonly [number, number, number]; radius: number; when: number; retries?: number }[]
  crashShocks: Shock[]
  hornPulse: { x: number; y: number; z: number; fx: number; fz: number; t: number } | null
  hornQueue: { at: [number, number, number]; pitch: number; annoyed: boolean; when: number }[]

  inLanes: number; signStops: number
  leftTurns: number; leftConflicts: number; yieldLeft: boolean; cableLights: boolean
  busStops: number; busLooked: number
  stuckHonksStat: number; lastStuckHorn: number; lastPedHorn: number
  raceWrecksStat: number; raceWreckShoves: number; raceWrecksCleared: number
  crashCountStat: number; nearMissCountStat: number; hornResponsesStat: number; sentAwayStat: number; brokeStat: number
  /** The first cars are all there. `arriving`: they come while an eye comes down to the player, and none may appear before it. */
  filled: boolean; arriving: boolean; busesIn: boolean; carsIn: boolean; fillAsked: number; parkFilled: boolean; lastEye: number[] | null
  lastView: View | null
  probes: number

  nearMissCb: StreetOptions["onNearMiss"]
  prevRideId: number
  rideMotion?: Car['going']
  hornWas: boolean; lastHornPulse: number; lastTrafficHorn: number
  nearMissAt: Map<number, number>
  wakeLag: number
  wakeLags: number[]
  heard: number
  cutsHeard: number

  holds: Map<number, Map<Car, { ax: number; az: number; straight: boolean }>>
  letGo: (c: Car) => void
  P: { x: number; z: number; tx: number; tz: number }
  Q: { x: number; z: number; tx: number; tz: number }
  W: { x: number; z: number; tx: number; tz: number }

  detourGraph: DetourGraph
  streetMacro: StreetMacro | null
  macroState: StreetMacroStats["state"]
  macroLoading: Promise<"ready" | "off" | "failed"> | null
  heldRoads: Set<string>
  racing: { density: number; held: Set<string>; line: RaceLine | null; ways: Map<string, number>; nodes: Map<number, boolean> } | null
  racers: number[]
  RS: { x: number; z: number; tx: number; tz: number }
  RN: { d: number; side: number; tx: number; tz: number }
  OBB: { gap: number; nx: number; nz: number }
  parkAt: number; parkEyeX: number; parkEyeZ: number; parkedTrackGen: number
  parkLiveBoxes: { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[]
  parkSeen: Set<number>
  activeFootScratch: { car: Car; x: number; z: number }[]
  nearbyUnwokenScratch: Car[]
  spawnAt: number; spawnEyeX: number; spawnEyeZ: number
  spawnNear: Road[]; spawnSeen: Set<Road>; spawnShares: number[]

  depots: DepotState[]
  depotByService: Map<string, DepotState>
  obstacles: TrafficObstacle[]
  aiObstacles: ObstacleBox[]
  emitters: EmergencyEmitter[]
  pedPts: [number, number][]
  pedPtPool: [number, number][]
  nearMissPedsScratch: [number, number][]
  stalledPerRoad: Map<string, number>
  prevRouteScratch: NonNullable<Car['route']>
  prevPoseScratch: {
    x: number; z: number; y: number; heading: number; pitch: number; roll: number | undefined
    s: number; road: Road | undefined; prev: Road | null | undefined; next: Road | null | undefined; lane: number | undefined; fromLane: number | undefined
    laneShift: number; overtakeShift: number; sirenYieldShift: number
    laneShiftVel: number; overtakeShiftVel: number; sirenYieldVel: number; steerYaw: number
    passed: Car['passed']; plan: Car['plan']
    route: Car["route"] | undefined; overtake: Car["overtake"]
  }
  aliveBoxes: { x: number; y: number; z: number; heading: number; halfL: number; halfW: number }[]
  liveEntries: { x: number; y: number; z: number; heading: number; hx: number; hz: number; halfL: number; halfW: number; v: number; car?: Car }[]
  meCarScratch: { x: number; y: number; z: number; hx: number; hz: number; halfL: number; halfW: number; v: number; id: number; offLane: boolean }

  cableBases: Map<Line, number>
  cableDirty: boolean
  cableWarmIdx: number
  cableWarmLeft: number
  cableCoordAt: number
  cableWaitSince: number
  timetables: Map<Line, Map<number, Float32Array>>
  ttScratch: Float32Array
  lightsDone: WeakSet<Line>
  lightsSeen: WeakMap<Line, string>
  cableLive: Map<string, { s: number; v: number }>
  rail: { x: number; z: number; tx: number; tz: number }[]

  cue: Car | null
  /** Why the nearest car beside the player cannot be got into, where none can: said if they press the key. */
  refused: string
  beside: (() => void) | null
  outline: Footprint
  movers: Mover[]
  TOUCH: { gap: number; touches: boolean; nx: number; nz: number }

  // Cross-module functions
  releaseParkedSlot: (c: Car, permanent: boolean) => void
  stationFactorAt: (st: RobotaxiService["station"], x: number, z: number) => number
  maxStationFactor: (x: number, z: number) => number
  carModels: () => Model[]
  mixOf: (r: Road, cars: Model[]) => Model
  isSolidBuildingMat: (m: number) => boolean
  isBarrierAt: (x: number, baseY: number, z: number, includeBuildings?: boolean) => boolean
  isLateralPathClearOfWalls: (r: Road, lane: number, fromS: number, dist: number, shift: number, halfW: number) => boolean
  open: (r: Road) => boolean
  ensureProfile: (c: Car) => DriverProfile
  roadLookup: (k: string) => Road | undefined
  leadsToClosedTunnel: (r: Road, depth?: number) => boolean
  leadsToDeadEnd: (r: Road, depth?: number) => boolean
  isImmediateTunnelMouth: (r: Road) => boolean
  loadJunctions: () => Promise<"ready" | "off" | "failed">
  raceWay: (r: Road) => number
  raceNode: (node: number) => boolean
  marshalled: (x: number, z: number) => boolean
  turning: (r: Road, n: Road) => 0 | 1 | -1
  raceMarshal: (c: Car, r: Road) => "" | "go" | "hold"
  roadHeld: (key: string) => boolean
  civilHeld: (c: Car, r: Road | null | undefined) => boolean
  asphaltAt: (x: number, z: number) => boolean
  choose: (r: Road, kind?: string) => Road | null
  alongLine: (r: Road, line: ArrayLike<number>) => Road | null
  exitOf: (c: Car, r: Road) => Road | null
  settleAhead: (c: Car) => void
  nextOf: (c: Car, r: Road) => Road | null
  place: (c: Car) => void
  pose: (c: Car, keepGridClean?: boolean) => void
  limit: (r: Road) => number
  unseen: (x: number, z: number, view: View) => boolean
  testAxis: (dx: number, dz: number, ux: number, uz: number, afx: number, afz: number, arx: number, arz: number, ahl: number, ahw: number, bfx: number, bfz: number, brx: number, brz: number, bhl: number, bhw: number) => number
  obbOverlap: (ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number, bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number) => number
  taken: (x: number, z: number, hx: number, hz: number, halfL: number, halfW: number, room: number, cars?: boolean, y?: number, ignore?: Car) => boolean
  parkedFill: (s: Slot, hour: number) => number
  park: (eye: readonly number[], hour: number) => void
  drivenCar: (id: number) => Car | undefined
  wakeReady: (c: Car, inside: boolean) => boolean
  buildFineParts: (m: Model, paint: number, parts: readonly { l: Look; i: number }[], looksArr: readonly FineCells[], outside: ReadonlySet<number>) => Fine[]
  wake: (c: Car, o2: Waking) => Promise<boolean>
  sleep: (c: Car) => void
  landed: (view: View) => void
  reachable: (feet: readonly number[] | null) => void
  passKind: (car: Car, kmh: number) => "car" | "truck" | "tram" | "train"
  passBy: (car: Car, eye: readonly number[], listen: boolean) => void
  spawn: (view: View, any: boolean, landing?: boolean) => boolean
  standsAside: (c: Car) => boolean
  standsFor: (o: Car, c: Car) => boolean
  laneInto: (c: Car, to: Road, lane: number) => number
  oncoming: (c: Car, r: Road, ax: number, az: number, jx: number, jz: number) => Car | undefined
  busSpawn: (view: View, any: boolean, t: number) => void

  onRobotaxiModelReady: (built: Model) => void
  smoothWaypoints: (ctrl: [number, number][]) => { pts: [number, number][]; cum: number[] }
  sampleDepotPath: (pts: [number, number][], cum: number[], s: number) => { x: number; z: number; heading: number }
  exitPathFor: (st: RobotaxiService["station"], bayIdx: number) => { pts: [number, number][]; cum: number[] }
  enterPathFor: (st: RobotaxiService["station"], bayIdx: number, fromX?: number, fromZ?: number) => { pts: [number, number][]; cum: number[] }
  attachToCityRoad: (c: Car) => boolean
  spawnDepotRobotaxi: (depot: DepotState, bayIdx: number, phase: "charging" | "exiting" | "entering", now: number, progress?: number) => Car
  hideDepot: (d: DepotState) => void
  hideStations: () => void
  pushPedPt: (x: number, z: number, idx: number) => void
  isOffLane: (c: Car) => boolean
  queryLocalAiObstacles: (x: number, z: number, radius: number) => ObstacleBox[]
  pushAiObstacle: (ob: ObstacleBox) => void
  depotStep: (dt: number, view: View) => void
  showStations: (view: View, dt: number) => void
  putOnRoad: (m: Model, opts: { at?: readonly [number, number]; roadKey?: string; lane?: number; s?: number; hidden?: boolean; minDist?: number }, role: EmergencyKind | undefined, dress: (c: Car) => void) => Car | null
  retireOrRemove: (c: Car, i: number, view: View, d: number) => boolean
  startUTurn: (c: Car, back: Road, backLane: number, ns: number, view: View) => void

  drive: (dt: number, view: View, t: number) => void

  lightsOf: (l: SignalledLine) => SignalledLine["lights"]
  timetable: (l: Line, left: number) => Float32Array
  freshLights: (l: Line) => void
  ensureCablePhases: () => void
  departures: (l: Line) => { every: number; base: number }
  cableAt: (l: Line, t: number, each: (s: number, v: number, dep: number) => void) => void
  cableCars: (dt: number, t: number, view: View) => void
  forgetTrams: () => void
  railAhead: (l: TramLine, s0: number) => void
  railGap: (x: number, z: number, tx: number, tz: number, half: number) => number
  tramsDrive: (dt: number, view: View, t: number, any: boolean) => void

  probe: () => void
  shaken: (view: View) => void
  ejectDriver: (car: Car, worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose, pull: DriverPull) => boolean
  stepEjectedDrivers: (dt: number) => void
  makeEntryTarget: (car: Car, source: "parked" | "depot" | "traffic") => CarEntryTarget
  dropCue: () => void
  gapTo: (c: Car, feet: readonly number[], look: readonly number[]) => number
  offer: (feet: readonly number[] | null, look: readonly number[], dt: number) => void
  activeCrashLiving: () => number
  makeCrashRoom: (eyeX: number, eyeZ: number) => boolean
  reaches: (m: Mover, c: Car, cfx: number, cfz: number, cHalfL: number, cHalfW: number, ahead: number) => void
  shove: (m: Mover, x: number, y: number, z: number) => void
  reactiveDrive: (dt: number, solverPending?: boolean) => void
  pushOutFoot: Street["pushOutFoot"]
  raycast: Street["raycast"]
  hitCar: Street["hitCar"]
  glassAt: NonNullable<Street["glassAt"]>
}

export function createTrafficShared(
  o: StreetOptions,
  placeConfig: StreetPlaceConfig,
  vehicles: VehicleTable,
  world: StreetWorldGraph,
  models: StreetModelsRender,
  hooks: TrafficSystemHooks,
): TrafficShared {
  const { roads } = world
  const sideSign = placeConfig.drivingSign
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

  const obstacleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)
  const aiObstacleGrid = new SpatialHashGrid(160, 4096, 1024, 1024)
  const trafficGrid = new SpatialHashGrid(160, 2048, 512, 512)
  const liveVehicleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)
  const pedNearMissGrid = new SpatialHashGrid(64, 2048, 512, 512)
  const allVehicleGrid = new SpatialHashGrid(128, 4096, 1024, 1024)

  const obIdxScratch: number[] = []
  const aiObIdxScratch: number[] = []
  const aiObScratch: ObstacleBox[] = []
  const trIdxScratch: number[] = []
  const lvIdxScratch: number[] = []
  const pedIdxScratch: number[] = []
  const pedNearMissScratch: [number, number][] = []
  const vehSlotScratch: number[] = []
  const stuckRobotaxis: Car[] = []

  const detourCache = createDetourCache(128)
  const activeCongested = new Set<string>()
  const aiStats: TrafficAiStats = { laneChanges: 0, detours: 0, sirenYields: 0, activeEmergency: 0, deadlocksResolved: 0 }
  const nearMissCues: PedestrianNearMissCue[] = []
  const pedNearMissCool = new Map<string, number>()
  const craters: { x: number; z: number; r: number }[] = []
  const looks: { at: readonly [number, number, number]; radius: number; when: number; retries?: number }[] = []
  const crashShocks: Shock[] = []
  const hornQueue: { at: [number, number, number]; pitch: number; annoyed: boolean; when: number }[] = []
  const nearMissAt = new Map<number, number>()
  const wakeLags: number[] = []
  const holds = new Map<number, Map<Car, { ax: number; az: number; straight: boolean }>>()
  const P = { x: 0, z: 0, tx: 0, tz: 0 }, Q = { x: 0, z: 0, tx: 0, tz: 0 }
  const W = { x: 0, z: 0, tx: 1, tz: 0 }

  const heldRoads = new Set<string>()
  const racers: number[] = []
  const RS = { x: 0, z: 0, tx: 0, tz: 0 }, RN = { d: 0, side: 0, tx: 0, tz: 0 }
  const OBB = { gap: 0, nx: 1, nz: 0 }
  const parkLiveBoxes: { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[] = []
  const parkSeen = new Set<number>()
  const activeFootScratch: { car: Car; x: number; z: number }[] = []
  const nearbyUnwokenScratch: Car[] = []
  const spawnNear: Road[] = [], spawnSeen = new Set<Road>(), spawnShares: number[] = []

  const depots: DepotState[] = ROBOTAXI_SERVICES.map((service) => ({
    service,
    model: null,
    borns: null,
    shown: false,
    mascotAngle: 0,
    inGateLift: 0,
    outGateLift: 0,
    lastSpawn: -1e9,
    arrivals: 0,
    departures: 0,
    pieces: {
      gantry: null, mascot: null, northCanopy: null, southCanopy: null,
      pavilion: null, inGate: null, outGate: null, inGatePosts: null, outGatePosts: null,
      chargers: service.station.bays.map(() => null),
      chargerActive: service.station.bays.map(() => false),
      bollards: [],
    },
  }))
  const depotByService = new Map<string, DepotState>(depots.map((d) => [d.service.id, d]))
  const obstacles: TrafficObstacle[] = []
  const aiObstacles: ObstacleBox[] = []
  const emitters: EmergencyEmitter[] = []
  const pedPts: [number, number][] = []
  const pedPtPool: [number, number][] = []
  const nearMissPedsScratch: [number, number][] = []
  const stalledPerRoad = new Map<string, number>()
  const prevRouteScratch: NonNullable<Car['route']> = { piece: null as unknown as BusPiece, i: 0, served: 0, dwell: undefined, past: undefined }
  const prevPoseScratch = {
    x: 0, z: 0, y: 0, heading: 0, pitch: 0, roll: 0 as number | undefined,
    s: 0, road: undefined as Road | undefined, prev: null as Road | null | undefined, next: null as Road | null | undefined, lane: 0 as number | undefined, fromLane: undefined as number | undefined,
    laneShift: 0, overtakeShift: 0, sirenYieldShift: 0,
    laneShiftVel: 0, overtakeShiftVel: 0, sirenYieldVel: 0, steerYaw: 0,
    passed: undefined as Car['passed'], plan: undefined as Car['plan'],
    route: undefined as Car["route"] | undefined, overtake: undefined as Car["overtake"],
  }
  const aliveBoxes: { x: number; y: number; z: number; heading: number; halfL: number; halfW: number }[] = []
  const liveEntries: { x: number; y: number; z: number; heading: number; hx: number; hz: number; halfL: number; halfW: number; v: number; car?: Car }[] = []
  const meCarScratch = { x: 0, y: 0, z: 0, hx: 0, hz: 0, halfL: 0, halfW: 0, v: 0, id: 0, offLane: false }

  const timetables = new Map<Line, Map<number, Float32Array>>()
  const ttScratch = new Float32Array(40001)
  const lightsDone = new WeakSet<Line>()
  const lightsSeen = new WeakMap<Line, string>()
  const cableLive = new Map<string, { s: number; v: number }>()
  const rail: { x: number; z: number; tx: number; tz: number }[] = []

  const outline: Footprint = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 }
  const movers: Mover[] = []
  const TOUCH = { gap: 0, touches: false, nx: 1, nz: 0 }

  const detourGraph: DetourGraph = {
    getRoad: (k) => roads.get(k),
    isOpen: (r) => tc.open(r as Road),
    tangentAt: (r, atEnd) => {
      const rr = r as Road
      const tmp = { x: 0, z: 0, tx: 1, tz: 0 }
      along(rr.p, rr.cum, atEnd ? rr.len : 0, tmp)
      return { tx: tmp.tx, tz: tmp.tz }
    },
  }

  const tc: TrafficShared = {
    o, placeConfig, vehicles, world, models, hooks, sideSign,
    simTimeNow: () => hooks.getSimTime(),
    simMs: () => hooks.getSimTime() * 1000,
    parked, gone, living, pending, carByThing, coarseCars,
    traffic, depotCars, cables, trams, showcase, ejectedDrivers,
    obstacleGrid, aiObstacleGrid, trafficGrid, maxTrafficSpeed: 0,
    liveVehicleGrid, pedNearMissGrid, allVehicleGrid, vehicleGridDirty: true,
    obIdxScratch, aiObIdxScratch, aiObScratch, trIdxScratch, lvIdxScratch,
    pedIdxScratch, pedNearMissScratch, vehSlotScratch, stuckRobotaxis,
    ids: 1, rng: 0x2545f491,
    random: () => 0, syncVehicle: () => {}, indexVehicleImmediate: () => {},
    ensureAllVehicleGrid: () => {}, freeVehicle: () => {}, setSirenFlag: () => {},
    hasSirenActive: () => false, setDrivingFlags: () => {}, wrapEntryHold: () => {},
    detourCache, activeCongested, activeBlockedSig: "", aiStats, nearMissCues,
    pedNearMissCool, nextNearMissCueId: 1, craters, looks, crashShocks,
    hornPulse: null, hornQueue,
    inLanes: 0, signStops: 0, leftTurns: 0, leftConflicts: 0, yieldLeft: true, cableLights: true,
    busStops: 0, busLooked: -Infinity, stuckHonksStat: 0, lastStuckHorn: -99, lastPedHorn: -99,
    raceWrecksStat: 0, raceWreckShoves: 0, raceWrecksCleared: 0,
    crashCountStat: 0, nearMissCountStat: 0, hornResponsesStat: 0, sentAwayStat: 0, brokeStat: 0,
    filled: false, arriving: false, busesIn: false, carsIn: false, fillAsked: -Infinity, parkFilled: false, lastEye: null, lastView: null, probes: 0,
    nearMissCb: o.onNearMiss, prevRideId: 0,
    hornWas: false, lastHornPulse: -99, lastTrafficHorn: -99, nearMissAt,
    wakeLag: 0.05, wakeLags, heard: o.shocks.length, cutsHeard: o.cuts?.length ?? 0,
    holds, letGo: () => {}, P, Q, W,
    detourGraph, streetMacro: null, macroState: o.junctions ? "idle" : "off", macroLoading: null,
    heldRoads, racing: null, racers, RS, RN, OBB,
    parkAt: -Infinity, parkEyeX: 0, parkEyeZ: 0, parkedTrackGen: -1, parkLiveBoxes, parkSeen,
    activeFootScratch, nearbyUnwokenScratch, spawnAt: -Infinity, spawnEyeX: Infinity, spawnEyeZ: Infinity,
    spawnNear, spawnSeen, spawnShares,
    depots, depotByService, obstacles, aiObstacles, emitters, pedPts, pedPtPool,
    nearMissPedsScratch, stalledPerRoad, prevRouteScratch, prevPoseScratch,
    aliveBoxes, liveEntries, meCarScratch,
    cableBases: new Map(), cableDirty: false, cableWarmIdx: 0, cableWarmLeft: 0,
    cableCoordAt: -1, cableWaitSince: -1, timetables, ttScratch, lightsDone, lightsSeen,
    cableLive, rail, cue: null, refused: '', beside: null, outline, movers, TOUCH,
    // Placeholders populated by submodules below
    releaseParkedSlot: () => {}, stationFactorAt: () => 0, maxStationFactor: () => 0,
    carModels: () => [], mixOf: (_r, cars) => cars[0], isSolidBuildingMat: () => false, isBarrierAt: () => false,
    isLateralPathClearOfWalls: () => true, open: () => true,
    ensureProfile: () => { throw new Error("uninitialized") },
    roadLookup: () => undefined, leadsToClosedTunnel: () => false,
    leadsToDeadEnd: () => false, isImmediateTunnelMouth: () => false,
    loadJunctions: async () => "off", raceWay: () => 0, raceNode: () => false,
    marshalled: () => false, turning: () => 0, raceMarshal: () => "",
    roadHeld: () => false, civilHeld: () => false, asphaltAt: () => true,
    choose: () => null, alongLine: () => null, exitOf: () => null, settleAhead: () => {}, nextOf: () => null, place: () => {}, pose: () => {},
    limit: () => 60, unseen: () => false, testAxis: () => 0, obbOverlap: () => 0,
    taken: () => false, parkedFill: () => 0, park: () => {}, drivenCar: () => undefined,
    wakeReady: () => false, buildFineParts: () => [], wake: async () => false,
    sleep: () => {}, landed: () => {}, reachable: () => {}, passKind: () => "car",
    passBy: () => {}, spawn: () => true, standsAside: () => false, standsFor: () => false, laneInto: (_c, _to, lane) => lane, oncoming: () => undefined, busSpawn: () => {},
    onRobotaxiModelReady: () => {}, smoothWaypoints: () => ({ pts: [], cum: [] }), sampleDepotPath: () => ({ x: 0, z: 0, heading: 0 }),
    exitPathFor: () => ({ pts: [], cum: [] }), enterPathFor: () => ({ pts: [], cum: [] }), attachToCityRoad: () => false,
    spawnDepotRobotaxi: () => { throw new Error('uninitialized') }, hideDepot: () => {}, hideStations: () => {},
    pushPedPt: () => {}, isOffLane: () => false, queryLocalAiObstacles: () => [],
    pushAiObstacle: () => {}, depotStep: () => {}, showStations: () => {},
    putOnRoad: () => null, retireOrRemove: () => false, startUTurn: () => {},
    drive: () => {},
    lightsOf: () => [], timetable: () => ttScratch, freshLights: () => {},
    ensureCablePhases: () => {}, departures: () => ({ every: 0, base: 0 }), cableAt: () => {},
    cableCars: () => {}, forgetTrams: () => {}, railAhead: () => {}, railGap: () => 0,
    tramsDrive: () => {},
    probe: () => {}, shaken: () => {}, ejectDriver: () => false, stepEjectedDrivers: () => {},
    makeEntryTarget: () => { throw new Error("uninitialized") },
    dropCue: () => {}, gapTo: () => Infinity, offer: () => {}, activeCrashLiving: () => 0,
    makeCrashRoom: () => false, reaches: () => {},
    shove: () => {}, reactiveDrive: () => {}, pushOutFoot: () => null,
    raycast: () => null, hitCar: () => false, glassAt: () => null,
  }

  return tc
}

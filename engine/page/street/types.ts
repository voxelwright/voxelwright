// Shared types, constants, PlaceManifest config resolution, and generational entity handle
// primitives for the data-oriented street simulation (#1497 Unit 2).
import {
  ACTIVITY_PRESETS,
  drivingSideSign,
  speedFromMps,
  type DrivingSide,
  type GameplayLoopId,
  type PlaceActivityProfile,
  type PlaceManifest,
  type SpeedUnit,
} from '../../runtime/place-manifest.ts'
import type { VehicleHero } from '../hero-vehicle.ts'
import type { StreetCarHit } from '../ray-hit.ts'
import type { View } from '../march.ts'
import type { LocalLightSink } from '../lights.ts'
import type { Person } from '../people.ts'
import type { Me } from '../person.ts'
import type { Piece, Pieces } from '../pieces.ts'
import type { Living, Making, Motor, Thing } from '../living.ts'
import type { CarEntryTarget, DriverPull } from '../car-entry.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import type { Born } from '../told.ts'
import type { Shock } from '../residents.ts'
import type { LodStats } from '../../sf-walks.mjs'
import type { SharedLent } from '../lent.ts'
import { DEVICE } from '../bay.ts'
import type { RobotaxiModel } from '../robotaxi.ts'
import type {
  DriverProfile,
  EmergencyKind,
  PedestrianNearMissCue,
  TrafficAiStats,
} from '../traffic-ai.ts'
import type { JunctionRouter, MacroArchetype, RouterOptions } from '../junction-graph.ts'
import type { RivalState } from '../race-ai.ts'
import { STREET_MESH_DIST, type StreetMeshCar } from '../street-mesh.ts'
import type { HeroRenderer } from '../hero-mesh.ts'
import type { WheelVehicle } from '../wheels.ts'
import type { HuskCarPose } from '../husk-car.ts'

// ── Generational Entity Handles ──────────────────────────────────────────────

/**
 * Packed 32-bit generational handle for a vehicle in `VehicleTable`.
 * Low 16 bits = slot index (`0..65535`); high 16 bits = generation (`1..65535`, never 0).
 * Value `0` is always `INVALID_VEHICLE_HANDLE`.
 */
export type VehicleHandle = number & { readonly __brand: 'VehicleHandle' }

/**
 * Packed 32-bit generational handle for a pedestrian agent in `PedTable`.
 * Low 16 bits = slot index (`0..65535`); high 16 bits = generation (`1..65535`, never 0).
 * Value `0` is always `INVALID_PED_HANDLE`.
 */
export type PedHandle = number & { readonly __brand: 'PedHandle' }

export const INVALID_VEHICLE_HANDLE = 0 as VehicleHandle
export const INVALID_PED_HANDLE = 0 as PedHandle

export const HANDLE_INDEX_MASK = 0xffff
export const HANDLE_GEN_SHIFT = 16
export const HANDLE_MAX_GEN = 0xffff

export function makeVehicleHandle(index: number, gen: number): VehicleHandle {
  return (((gen & HANDLE_MAX_GEN) << HANDLE_GEN_SHIFT) | (index & HANDLE_INDEX_MASK)) as VehicleHandle
}

export function vehicleHandleIndex(handle: VehicleHandle): number {
  return handle & HANDLE_INDEX_MASK
}

export function vehicleHandleGen(handle: VehicleHandle): number {
  return (handle >>> HANDLE_GEN_SHIFT) & HANDLE_MAX_GEN
}

export function makePedHandle(index: number, gen: number): PedHandle {
  return (((gen & HANDLE_MAX_GEN) << HANDLE_GEN_SHIFT) | (index & HANDLE_INDEX_MASK)) as PedHandle
}

export function pedHandleIndex(handle: PedHandle): number {
  return handle & HANDLE_INDEX_MASK
}

export function pedHandleGen(handle: PedHandle): number {
  return (handle >>> HANDLE_GEN_SHIFT) & HANDLE_MAX_GEN
}

// ── PlaceManifest-driven Street Configuration ────────────────────────────────

/** Resolved place-agnostic street parameters derived from `PlaceManifest` (#1506, #1497). */
export interface StreetPlaceConfig {
  readonly placeId: string
  readonly drivingSide: DrivingSide
  readonly drivingSign: 1 | -1
  readonly speedUnit: SpeedUnit
  /** Finest voxel cell size in meters (`0.1` = 10 cm default). */
  readonly cellSizeM: number
  readonly activityPreset: PlaceActivityProfile['preset']
  /** Road traffic density scale (`0..2`; `0` disables ambient traffic). */
  readonly trafficDensity: number
  /** Pedestrian crowd density scale (`0..2`; `0` disables ambient crowds). */
  readonly pedestrianDensity: number
  /** Ambient police patrol intensity (`0..2`; `0` disables ambient police spawns). */
  readonly policePresence: number
  /** Parked roadside vehicle density scale (`0..2`; `0` disables ambient parked cars). */
  readonly parkedVehicleDensity: number
  readonly loops: readonly GameplayLoopId[]
}

/** Partial override accepted by `street({ place })` when a full `PlaceManifest` is not provided. */
export interface StreetPlaceOverrides {
  readonly placeId?: string
  readonly drivingSide?: DrivingSide
  readonly speedUnit?: SpeedUnit
  readonly cellSizeM?: number
  readonly activityProfile?: Partial<PlaceActivityProfile>
}

export type StreetPlaceInput = PlaceManifest | StreetPlaceOverrides

const clampDensity = (v: number | undefined, fallback: number): number => {
  if (v === undefined || !Number.isFinite(v)) return fallback
  return v < 0 ? 0 : v > 2 ? 2 : v
}

export const DEFAULT_STREET_PLACE_CONFIG: StreetPlaceConfig = Object.freeze({
  placeId: 'default',
  drivingSide: 'right',
  drivingSign: 1,
  speedUnit: 'mph',
  cellSizeM: 0.1,
  activityPreset: ACTIVITY_PRESETS.metropolis.preset,
  trafficDensity: 1.0,
  pedestrianDensity: 1.0,
  policePresence: 1.0,
  parkedVehicleDensity: 1.0,
  loops: ACTIVITY_PRESETS.metropolis.loops,
})

function isPlaceManifest(input: StreetPlaceInput): input is PlaceManifest {
  return 'schemaVersion' in input && 'origin' in input && 'activityProfile' in input
}

/**
 * Resolves a validated `PlaceManifest` (or partial override) into a normalized `StreetPlaceConfig`
 * with zero hardcoded place assumptions.
 */
export function resolveStreetPlaceConfig(input?: StreetPlaceInput | null): StreetPlaceConfig {
  if (!input) return DEFAULT_STREET_PLACE_CONFIG
  if (isPlaceManifest(input)) {
    const ap = input.activityProfile
    const trafficDensity = clampDensity(ap.trafficDensity, 1)
    return {
      placeId: input.id,
      drivingSide: input.drivingSide,
      drivingSign: drivingSideSign(input.drivingSide),
      speedUnit: input.speedUnit,
      cellSizeM: Number.isFinite(input.origin.cellSizeM) && input.origin.cellSizeM > 0 ? input.origin.cellSizeM : 0.1,
      activityPreset: ap.preset,
      trafficDensity,
      pedestrianDensity: clampDensity(ap.pedestrianDensity, 1),
      policePresence: clampDensity(ap.policePresence, 1),
      parkedVehicleDensity: clampDensity(ap.parkedVehicleDensity, trafficDensity),
      loops: ap.loops,
    }
  }
  const ap = input.activityProfile
  const basePreset = ap?.preset && ap.preset !== 'custom' ? ACTIVITY_PRESETS[ap.preset] : ACTIVITY_PRESETS.metropolis
  const drivingSide: DrivingSide = input.drivingSide ?? DEFAULT_STREET_PLACE_CONFIG.drivingSide
  const trafficDensity = clampDensity(ap?.trafficDensity, basePreset.trafficDensity)
  const cellSizeM = input.cellSizeM !== undefined && Number.isFinite(input.cellSizeM) && input.cellSizeM > 0
    ? input.cellSizeM
    : DEFAULT_STREET_PLACE_CONFIG.cellSizeM
  return {
    placeId: input.placeId ?? DEFAULT_STREET_PLACE_CONFIG.placeId,
    drivingSide,
    drivingSign: drivingSideSign(drivingSide),
    speedUnit: input.speedUnit ?? DEFAULT_STREET_PLACE_CONFIG.speedUnit,
    cellSizeM,
    activityPreset: ap?.preset ?? basePreset.preset,
    trafficDensity,
    pedestrianDensity: clampDensity(ap?.pedestrianDensity, basePreset.pedestrianDensity),
    policePresence: clampDensity(ap?.policePresence, basePreset.policePresence),
    parkedVehicleDensity: clampDensity(ap?.parkedVehicleDensity, basePreset.parkedVehicleDensity ?? trafficDensity),
    loops: ap?.loops ?? basePreset.loops,
  }
}

/** Converts speed in simulation cells/second into the Place's configured display unit (`mph` or `kmh`). */
export function speedInPlaceUnit(cellsPerSecond: number, config: Pick<StreetPlaceConfig, 'cellSizeM' | 'speedUnit'>): number {
  if (!Number.isFinite(cellsPerSecond)) return 0
  return speedFromMps(cellsPerSecond * config.cellSizeM, config.speedUnit)
}

/** Converts speed in simulation cells/second into km/h using `config.cellSizeM`. */
export function speedKmhFromCells(cellsPerSecond: number, cellSizeM = 0.1): number {
  if (!Number.isFinite(cellsPerSecond)) return 0
  return speedFromMps(cellsPerSecond * cellSizeM, 'kmh')
}

/** Scales Three-Ring pedestrian LOD caps proportionally to `pedestrianDensity` (`0..2`). */
export function scaledRingCaps(
  baseCaps: Readonly<{ 1: number; 2: number; 3: number }>,
  pedestrianDensity: number,
): { 1: number; 2: number; 3: number } {
  const d = clampDensity(pedestrianDensity, 1)
  if (d <= 0) return { 1: 0, 2: 0, 3: 0 }
  return {
    1: Math.max(1, Math.round(baseCaps[1] * d)),
    2: Math.max(1, Math.round(baseCaps[2] * d)),
    3: Math.max(1, Math.round(baseCaps[3] * d)),
  }
}

// ── Explicit Vehicle Lifecycle & Occupant Discriminated Unions ───────────────

export type VehicleOccupantState = 'none' | 'seated' | 'ejected'

export interface UTurnState {
  fromX: number
  fromZ: number
  fromHeading: number
  toX: number
  toZ: number
  toHeading: number
  t: number
  dur: number
}

export interface RobotaxiStuckState {
  readonly stuckKind: 'intersection' | 'narrow'
  at: number
  until: number
  stutter: number
  microEnd: number
  lastHazard?: number
  nextChime?: number
  chimeStep?: number
  wasMicro?: boolean
}

export interface DepotRouteState {
  serviceId: string
  phase: 'charging' | 'exiting' | 'entering'
  bay: number
  until: number
  pts: [number, number][]
  cum: number[]
  s: number
  retryRoadAt?: number
}

export interface Waking {
  inside: boolean
  push?: [number, number, number]
  asked?: number
  then?: (t: Thing) => void
  toDrive?: (t: Thing | null) => void
  crashedAt?: number
}

export type VehicleHoldableLifecycle =
  | { readonly kind: 'parked'; readonly slot: number; readonly slotKey?: string; fineGround: boolean }
  | { readonly kind: 'depot'; readonly depot: DepotRouteState }
  | { readonly kind: 'driving'; queued: boolean; blockedByObstruction: boolean; resolvingBlock: boolean }
  | { readonly kind: 'uturn'; readonly uturn: UTurnState }
  | { readonly kind: 'robotaxi_stuck'; readonly stuck: RobotaxiStuckState }
  | { readonly kind: 'retiring' }
  | { readonly kind: 'waking'; readonly inside: boolean; readonly forDrive: boolean; crashedAt?: number; then?: (t: Thing) => void; toDrive?: (t: Thing | null) => void }
  | { readonly kind: 'landing'; readonly thing: Thing; readonly forDrive: boolean; readonly thrown: boolean; crashedAt?: number; heldSince?: number; then?: (t: Thing) => void; toDrive?: (t: Thing | null) => void }
  | { readonly kind: 'living_idle'; readonly thing: Thing }
  | { readonly kind: 'thrown'; readonly thing: Thing; crashedAt?: number }
  | { readonly kind: 'driven'; readonly thing: Thing }
  | { readonly kind: 'rail'; readonly railKind: 'cable' | 'tram' }
  | { readonly kind: 'showcase' }

/**
 * Explicit discriminated union replacing the 18 overlapping booleans previously on `Car`.
 * Illegal state combinations (e.g. simultaneously `evicted` + `waking` + `driven`, or
 * `landing` without a `Thing`) are structurally unrepresentable.
 */
export type VehicleLifecycle =
  | VehicleHoldableLifecycle
  | { readonly kind: 'entry_hold'; readonly prev: VehicleHoldableLifecycle }
  | { readonly kind: 'evicted' }

export type VehicleLifecycleKind = VehicleLifecycle['kind']

export const VEHICLE_LIFECYCLE_TAG: Readonly<Record<VehicleLifecycleKind, number>> = {
  parked: 0,
  depot: 1,
  driving: 2,
  uturn: 3,
  robotaxi_stuck: 4,
  entry_hold: 5,
  retiring: 6,
  waking: 7,
  landing: 8,
  living_idle: 9,
  thrown: 10,
  driven: 11,
  rail: 12,
  showcase: 13,
  evicted: 14,
} as const

// ── Public Interfaces ────────────────────────────────────────────────────────

/** What street life asks of the land (the core's exports). */
export interface Ground {
  feet_at(x: number, z: number): number
  ground_at(x: number, z: number): number
  bay_bridge_y?(x: number, z: number, layer: number): number
  bay_tunnel_y?(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
  world_under?(x: number, y: number, z: number, depth: number): number
  top_at?(x: number, z: number): number
  memory?: WebAssembly.Memory
  nav_bake_area?(fx: number, fz: number, radius_tiles: number, max_tiles: number): number
  nav_rebake_budget?(fx: number, fz: number, max_tiles: number): number
  nav_dirty_count?(): number
  nav_flow_clear?(): void
  nav_flow_add_threat?(x: number, y: number, z: number, radius: number): void
  nav_flow_build?(): number
  nav_flow_sample?(x: number, y: number, z: number): number
  nav_flow_vec_ptr?(): number
  crowd_reset?(): void
  crowd_set_origin?(ox: number, oz: number): void
  crowd_clear_obstacles?(): void
  crowd_add_obstacle?(x0: number, z0: number, x1: number, z1: number): void
  crowd_agents_ptr?(): number
  crowd_step?(count: number, dt: number, time_horizon: number): number
  crowd_capacity?(): number
}

/** Crowd AI telemetry counters for WASM RVO2 avoidance, panic flow fields & rain shelter (#164). */
export interface CrowdAiStats {
  rvoAgents: number
  rvoStepMs: number
  flowActive: boolean
  panicRoles: { flee: number; shelter: number; film: number; glance: number }
  rainSheltered: number
}

export interface TrafficDriverCabin {
  readonly seat: readonly [number, number, number]
  readonly localYaw: number
  readonly cabinHeight: number
  readonly cabinHalfW: number
  readonly enclosed: boolean
}

export interface TrafficDriverModel {
  readonly kind: string
  readonly size: readonly [number, number, number]
  readonly body?: { readonly palette: readonly number[]; readonly runs: string }
  readonly motor?: { readonly front?: number }
  readonly front?: number
  readonly long?: number
  readonly wide?: number
  readonly seats?: readonly (readonly [number, number, number])[]
  readonly eye?: readonly [number, number, number]
  readonly looks?: readonly { readonly size: readonly [number, number, number]; readonly per: number; readonly low: readonly [number, number, number]; readonly palette: readonly number[]; readonly runs: string }[]
}

export type Ring = Float64Array

export interface LaneRoad {
  readonly key: string
  readonly way: number
  readonly a: number
  readonly b: number
  readonly lanes: number
  readonly flags: number
  readonly p: Ring
  readonly cum: Ring
  readonly len: number
}

export interface ParkSlotRoad {
  readonly way: number
  readonly flags: number
  readonly p: ArrayLike<number>
  readonly highway?: string
  readonly bridge?: boolean
  readonly tunnel?: boolean
  readonly layer?: number
}

export interface RaceLine {
  readonly p: Float64Array
  readonly buckets: Map<number, number[]>
}

export interface GridSlot {
  x: number
  z: number
  heading: number
  road: string
  lane: number
  s: number
}

export interface NearMiss {
  speedKmh: number
  /** Speed converted into the active Place's configured display unit (`mph` or `kmh`). */
  speedDisplay?: number
  speedUnit?: SpeedUnit
  clearance: number
  at: [number, number, number]
}

export interface StreetCrash {
  at: [number, number, number]
  speed: number
  force: number
  car: string
  carId?: number
  emergency?: EmergencyKind
  woke: boolean
  ridden: boolean
  thingId?: number
}

export interface TrafficHorn {
  at: [number, number, number]
  pitch: number
  annoyed: boolean
}

export interface CrowdShout {
  service: string
  serviceName: string
  name: string
  text: string
  at: [number, number, number]
}

export type { StreetCarHit }

export interface StreetStreamBudget {
  readonly streetRadius: number
  readonly maxStreetSquares: number
}

export interface MacroCar {
  readonly rival: RivalState
  archetype: MacroArchetype
  arrived: boolean
}

export interface StreetMacroStats {
  state: 'off' | 'idle' | 'loading' | 'ready' | 'failed'
  routed: number
  routes: number
  replans: number
  stranded: number
  handoffs: number
  escapes: number
  fallbacks: number
  arrivals: number
  craters: number
  congestedEdges: number
}

// ── Internal Street Domain Models ────────────────────────────────────────────

export interface RoadView {
  key: string
  name: number
  a: number
  b: number
  ctl: number
  lanes: number
  flags: number
  next: string[]
  line: number[]
  open: boolean | null
}

export interface Road {
  key: string
  way: number
  a: number
  b: number
  lanes: number
  flags: number
  next: string[]
  ctl: number
  cls: number
  wired: boolean
  blocked: boolean
  p: Ring
  cum: Ring
  len: number
  open: boolean | null
  weight: number
  mx: number
  mz: number
  seq: number
  pickStamp?: number
  railShift?: number
  highway?: string
  bridge?: boolean
  tunnel?: boolean
  excavatedTunnel?: boolean
  layer: number
  hasBridge?: boolean
  askGen?: number
  view?: RoadView
  dryAt?: number
}

export interface Slot {
  x: number
  z: number
  yaw: number
  mapped: boolean
  seed: number
  key: string
  square: string
  y?: number
  pitch?: number
  ok?: boolean
  aligned?: boolean
}

export interface Line {
  p: Ring
  cum: Ring
  len: number
  seed: number
  lights?: { s: number; node: number; dx: number; dz: number }[]
}

export type SignalledLine = Line & { lights: NonNullable<Line['lights']> }

export interface TramLine extends SignalledLine {
  route: number
  offset: number
  admitted: Set<number>
}

export interface Look {
  size: [number, number, number]
  per: number
  low: [number, number, number]
  palette: number[]
  runs: string
  roles?: string[]
  surface?: string
}

export interface Model {
  heroMesh?: VehicleHero['descriptor']
  heroCharts?: VehicleHero['charts']
  heroRestBox?: { size: [number, number, number]; per: number; low: [number, number, number] }
  mechanical?: unknown
  heroWheels?: unknown
  wheelProfile?: unknown
  heroSubMeshes?: unknown
  heroCockpit?: unknown
  heroLivery?: { variant?: string }
  id: string
  name: string
  kind: string
  serviceId?: string
  domeOffset?: readonly [number, number, number]
  size: [number, number, number]
  body: { palette: number[]; runs: string; roles?: string[] }
  motor?: Motor
  controls?: Making['controls']
  seats?: [number, number, number][]
  eye?: [number, number, number]
  looks: Look[]
  variants: { name: string; body: number[]; looks: number[][] }[]
  front: number
  long: number
  wide: number
  detail?: { png: string }
  detailId?: number
}

export interface BusPiece {
  keys: string[]
  stops: [number, number][]
  seed: number
  apart: number
  kind: 'bus' | 'trolley'
  hours: [number, number]
  ref: string
}

export type VehicleCategory = 'parked' | 'traffic' | 'cable' | 'tram'

/**
 * Cold/structured vehicle record paired 1:1 with a generational SoA slot in `VehicleTable`.
 * All 18 legacy boolean flags are replaced by `lifecycle: VehicleLifecycle`,
 * `occupant: VehicleOccupantState`, and SoA bitflags in `VehicleTable.flags`.
 */
export interface Car {
  handle: VehicleHandle
  slotIdx: number
  id: number
  model: Model
  paint: number
  kind: VehicleCategory
  seed: number
  lifecycle: VehicleLifecycle
  occupant: VehicleOccupantState

  // Pose & kinematics (mirrored in VehicleTable SoA Float64/Float32 arrays for hot spatial queries)
  x: number
  y: number
  z: number
  heading: number
  pitch: number
  roll?: number
  v: number

  // Audio/pass-by tracking
  passDistance?: number
  routeKey?: string

  // Rail line (trams)
  track?: TramLine
  trip?: number

  // Render state (polygon-only: HSK1, HMS1 streetMesh, or preloaded LOD2/LOD3 fleet — never voxel pieces, #1612)
  piece: Piece | null
  shown: string
  rot?: [number, number, number, number]
  lamps?: [number, number, number, number]
  meshDrawn?: boolean

  // Road navigation
  road?: Road
  prev?: Road | null
  next?: Road | null
  lane?: number
  s?: number
  hold?: number | null
  stuck?: number
  holdStall?: number
  gridS?: number
  overlapTime?: number
  stopped?: number
  held?: number
  slot?: number
  slotKey?: string
  square?: string

  // Shock / crash / race wreck tracking
  shaken?: number
  seenAt?: number
  raceRest?: { x: number; z: number; at: number }
  raceAside?: number
  hitAt?: number
  going?: { x: number; z: number; vx: number; vz: number; dt: number }
  honked?: number
  honkedBack?: number
  wait?: string
  waitReason?: 'obstruction-no-bypass'
  sweptCar?: Car

  // Bus route
  route?: { piece: BusPiece; i: number; served: number; dwell?: number }

  // Robotaxi dome & cooldowns
  dome?: Piece | null
  domeMode?: '' | 'normal' | 'stuck'
  lidarAngle?: number
  rtCool?: number
  rtNode?: number
  rtRoadKey?: string
  annoyedAt?: number
  beamFlash?: number

  // Driver profile & smooth lateral maneuvers
  profile?: DriverProfile
  laneShift?: number
  laneShiftVel?: number
  overtakeShift?: number
  overtakeShiftVel?: number
  overtake?: { shiftTarget: number; clearS: number; roadKey: string; aroundId?: number; startedAt?: number }
  overtakeFailedAt?: number
  sirenYieldShift?: number
  sirenYieldVel?: number
  latVel?: number
  steerYaw?: number

  // Emergency & racing
  emergency?: EmergencyKind
  racer?: number
  racerLine?: ArrayLike<number>

  // Timers & damage probe cache
  blockedAheadTime?: number
  pedBlockedTime?: number
  laneChangeCoolAt?: number
  dmgAt?: number
  dmgX?: number
  dmgZ?: number
  settledAt?: number
  macro?: MacroCar
  doorFL?: number
}

export interface Junction {
  x: number
  z: number
  ax: number
  az: number
  axes: [number, number][]
  phases: number
  offset: number
  lights: boolean
  stops: boolean
  allway: boolean
  size: number
}

export type PanicRole = 'flee' | 'shelter' | 'film' | 'glance'

export interface ActiveThreat {
  x: number
  y: number
  z: number
  radius: number
  age: number
  maxAge: number
  crash: boolean
  gunshot: boolean
}

export interface EjectedDriver {
  rise?: { seat: [number, number, number]; rot: [number, number, number, number]; cab: TrafficDriverCabin; doorYaw: number; pull: DriverPull }
  seed: number
  sfSpecialist?: Person['sfSpecialist']
  x: number
  y: number
  z: number
  yaw: number
  age: number
  maxAge: number
  fleeDirX: number
  fleeDirZ: number
  struckWay: [number, number, number]
  catchAt?: [number, number, number]
  fall: boolean
  stride: number
}

export interface PedCarBox {
  cx: number
  cy: number
  cz: number
  fx: number
  fz: number
  hl: number
  hw: number
  tall: number
  vx: number
  vz: number
}

export interface TrafficObstacle {
  x: number
  y?: number
  z: number
  long: number
  wide: number
  v: number
  hx: number
  hz: number
  id?: number
  car?: Car
  alive?: boolean
  offLane?: boolean
  isCrater?: boolean
  isPedestrian?: boolean
  stalled?: boolean
}

export interface SignalHead {
  key: string
  x: number
  z: number
  piece: Piece | null
  shown: string
  curbed?: boolean
}

export interface Street {
  /** The people to draw, for people.ts `from`. Omit `seconds` to evaluate at the current sim clock without advancing it. */
  folk(view: View, seconds?: number): readonly Person[]
  /** Read-only snapshot of the people evaluated on the latest `folk()` pass (zero simulation or clock side effects). */
  readonly people: readonly Person[]
  /** Active resolved place configuration (`drivingSide`, `speedUnit`, `activityProfile` density scales). */
  readonly placeConfig: StreetPlaceConfig
  /** Drives, parks and draws the vehicles: once a frame, before the pieces are drawn. */
  frame(dt: number, view: View): void
  readonly parkedCars?: ReadonlyMap<number, Car>
  meshCars(view: View): readonly StreetMeshCar[]
  meshWheels(): readonly WheelVehicle[]
  huskCars(id: string, out: HuskCarPose[]): HuskCarPose[]
  reset(): void
  raycast(from: readonly number[], dir: readonly number[], maxDist: number): StreetCarHit | null
  hitCar(carId: number, at: readonly number[], dir: readonly number[], weapon: 'rifle' | 'rocket' | 'laser' | 'cannon', normal?: readonly number[]): boolean
  carOfThing(thingId: number): { id: number; kind: Car['kind']; emergency?: EmergencyKind } | null
  entryTargetForThing?(thing: Thing): CarEntryTarget | null
  onNearMiss?: (info: NearMiss) => void
  count(view: View, r?: number): { people: number; peopleSeen: number; parked: number; traffic: number; cable: number; tram: number; bus: number; trolley: number; van: number; truck: number; robotaxi: number; robotaxiStuck: number; vehiclesSeen: number; living: number; waiting: number; crossingRed: number; crossingLights: number; craters: number; blockedRoads: number; parkedInLane: number; signStops: number; parkedInLaneNow: number; heads: number; headsShown: number; headsLit: Record<string, number> }
  readonly robotaxis: {
    readonly services: { id: string; name: string; badge: string; station: string }[]
    readonly stations: { serviceId: string; serviceName: string; name: string; cx: number; cz: number; visit: readonly [number, number]; bays: number; occupied: number; exiting: number; entering: number; arrivals: number; departures: number; shown: boolean }[]
    readonly stuck: { id: number; serviceId: string; serviceName: string; kind: 'intersection' | 'narrow'; x: number; y: number; z: number; heading: number; pitch: number; age: number; hazardOn: boolean; hazardPhase: number }[]
    readonly reactions: { honks: number; shouts: number; filmers: number; yellers: number }
    triggerStuck(kind?: 'intersection' | 'narrow', serviceId?: string): { id: number; serviceId: string; serviceName: string; kind: 'intersection' | 'narrow'; x: number; y: number; z: number; heading: number } | null
  }
  inTrack(x: number, z: number, half?: number): boolean
  roads(x: number, z: number, r: number, probes?: number): RoadView[]
  readonly roadAsk: { readonly scanned: number; readonly probed: number; readonly unknown: number }
  carOf(thing: Thing): { model: string; paint: number; name: string; coat?: number; emergency?: EmergencyKind } | null
  cars(x: number, z: number, r: number): { id: number; kind: Car['kind']; model: string; service: string; x: number; y: number; z: number; heading: number; name: string; v: number; living: boolean; wait: string; stuck: number }[]
  snapshot(x: number, z: number, r: number, distance?: 'extent'): { id: number; kind: Car['kind']; model: string; modelId: string; name: string; x: number; y: number; z: number; heading: number; v: number; long: number; wide: number; road: string; lane: number; s: number; wait: string; waitReason?: 'obstruction-no-bypass'; stuck: number; blocked: boolean; living: boolean; emergency?: EmergencyKind; racer?: boolean; archetype?: string; laneShift?: number; sirenYieldShift?: number }[]
  policeCars(x: number, z: number, r: number, out?: { id: number; x: number; y: number; z: number; heading: number; v: number }[]): readonly { id: number; x: number; y: number; z: number; heading: number; v: number }[]
  pushOutFoot(x: number, y: number, z: number, radius?: number, out?: [number, number, number]): [number, number, number] | null
  trafficAiStats(): TrafficAiStats
  readonly macro: {
    readonly ready: boolean
    load(): Promise<'ready' | 'off' | 'failed'>
    route(carId: number, toX: number, toZ: number, archetype?: MacroArchetype): boolean
    clear(carId: number): void
    stats(): StreetMacroStats
    readonly router: JunctionRouter | null
  }
  crowdAiStats(): CrowdAiStats
  spawnEmergency(opts?: { kind?: EmergencyKind; at?: readonly [number, number]; siren?: boolean; roadKey?: string; lane?: number; s?: number; hidden?: boolean; minDist?: number }): { id: number; kind: EmergencyKind; x: number; y: number; z: number; heading: number; road: string; sirenActive: boolean } | null
  spawnRacer(opts: { at: readonly [number, number]; heading: number; road?: string; lane?: number; s?: number; layer?: number; paint?: number; variant?: string; hidden?: boolean; model?: string; emergency?: EmergencyKind; line?: ArrayLike<number>; speed?: number }): { id: number; x: number; y: number; z: number; heading: number; road: string; paints: number } | null
  drive(carId: number): Promise<Thing | null>
  spawnDriven(opts: { at: readonly [number, number, number]; heading: number; model: string; variant?: string; emergency?: EmergencyKind; speed?: number; hidden?: boolean }): { id: number; body: Promise<Thing | null> } | null
  release(carId: number): boolean
  racerGrid(at: readonly [number, number], heading: number, n: number): { slots: GridSlot[]; against: boolean } | null
  holdGrid(grid: { slots: readonly GridSlot[]; against: boolean; ahead: number } | null): readonly string[]
  holdLine(line: ArrayLike<number> | null, layers?: ArrayLike<number>): readonly string[]
  raceTraffic(race: { line: ArrayLike<number> | null; density: number } | null): readonly string[]
  pace(carId: number, cellsPerSecond: number | null): boolean
  setSiren(carId: number, active: boolean): boolean
  hasModel(id: string): boolean
  remove(carId: number): boolean
  where(carId: number, out: Float64Array): boolean
  readonly nearMissCues: readonly PedestrianNearMissCue[]
  rng: number
  cable(x: number, z: number): { in: number; near: number } | null
  enabled: boolean
  prewarm(): void
  warmAt(x: number, z: number): void
  lights(sink: LocalLightSink): void
  lineup(at: readonly [number, number] | null, heading?: number, gap?: number): string[]
  readonly pictured: { carry: string[]; held: string[] }
  audit(seconds: number): { cable: { lines: number; crossings: number; red: number; amber: number; redAt: object[] }; left: { turns: number; conflicts: number }; buses: { driving: number; onRoute: number; trolleys: number; trolleysWired: number; stops: number; pieces: number } }
  rules: { yieldLeft: boolean; cableLights: boolean }
  readonly debug: unknown
  readonly red: unknown
  readonly lod: LodStats
  trace(seed: number, times: number[]): unknown
  readonly ms: number
  readonly ingestErrors: readonly { name: string; error: string }[]
  readonly squares: number
  readonly ready: boolean
  readonly progress: number
}

export interface StreetOptions {
  /** Where the life files (`life/index.json`) and the kept vehicles (`cars/index.json`) are. */
  life: URL
  cars: URL
  land: Ground
  /** Optional `PlaceManifest` or partial place overrides driving traffic/crowd density, `drivingSide`, and `speedUnit`. */
  place?: StreetPlaceInput | null
  fine?: (x: number, z: number) => boolean
  noParking?: (x: number, z: number) => boolean
  hour: () => number
  rain: () => number
  lights?: () => number
  clock: () => number
  shocks: readonly Shock[]
  taken?: { has(seed: number): boolean }
  injured?: (seed: number) => boolean
  cuts?: readonly { at: readonly [number, number, number]; radius: number }[]
  bodies: () => readonly (readonly [number, number, number])[]
  settled?: () => readonly { readonly at: readonly [number, number, number] }[]
  pushOutProps?: NonNullable<Me['footPushOut']>
  feet: () => readonly [number, number, number] | null
  pieces: Pieces
  alive: Living
  vehicleRagdolls?: boolean
  hud: Hud
  input: Input
  faces?: (kinds: Uint16Array, size: readonly [number, number, number], born: Born) => void
  robotaxis?: Promise<readonly RobotaxiModel[]>
  onNearMiss?: (info: NearMiss) => void
  onCrash?: (info: StreetCrash) => void
  onPlayerCollision?: (speed: number, at: readonly number[], inVehicle: boolean) => void
  onHorn?: (info: TrafficHorn) => void
  onPass?: (at: readonly [number, number, number], kmh: number, kind: 'car' | 'truck' | 'tram' | 'train') => void
  onShout?: (info: CrowdShout) => void
  onRobotaxiAudio?: (info: { kind: 'stuck' | 'hazard' | 'lidar' | 'brake' | 'support' | 'reverse' | 'yield'; at: [number, number, number] }) => void
  onWaymoNear?: (info: { at: [number, number, number]; speed: number; stuck: boolean } | null) => void
  onEmergencySiren?: (info: { at: [number, number, number]; intensity: number; yelp: boolean } | null) => void
  facePool?: SharedLent | null
  onEnter?: (target: CarEntryTarget) => boolean
  suppressEnter?: () => boolean
  velocity?: () => readonly [number, number]
  junctions?: (opts: RouterOptions) => Promise<JunctionRouter>
  heroRenderer?: () => Promise<HeroRenderer>
  onlyModel?: string
}

// ── Shared Simulation Constants ──────────────────────────────────────────────

export const TRAFFIC = [0.15, 0.1, 0.07, 0.07, 0.1, 0.25, 0.55, 0.9, 1, 0.85, 0.75, 0.8, 0.85, 0.8, 0.8, 0.85, 0.95, 1, 1, 0.85, 0.65, 0.5, 0.35, 0.22] as const
export const DRAWN = 3600
export const DRIVEN = 2600
export const PARKED = DEVICE === 'phone' ? 2200 : 2800
export const CURVE = 60
export const CAR_DRAWN = DEVICE === 'phone' ? 1400 : STREET_MESH_DIST
export const TRANSIT_DRAWN = DEVICE === 'phone' ? 2000 : 2400
export const BROADWAY_BORE_WAY = 8921175
export const TRAFFIC_DRIVEN = DEVICE === 'phone' ? 1450 : DRIVEN
export const HOLD_SEEN = 4000
export const LINE_LAYER = 120
export const TRAFFIC_DRAWN = DEVICE === 'phone' ? 1500 : DRAWN
export const TRAFFIC_RETIRE = DEVICE === 'phone' ? 1750 : DRIVEN * 1.25
export const CYCLE = 60
export const GREEN = 26
export const AMBER = 3
export const WALK = 16
export const SLOW = 70
export const ORDINARY = 110
export const FAST = 130
export const GATHER = 18
export const BRAKE = 30
export const CABLE_SPEED = 42
export const CABLE_EVERY = CYCLE * 2
export const LANE_CELLS = 33
export const TRAM_TRACK_HALF = 16
export const CABLE_TRACK_HALF = 15
export const GRID_ROW = 90
export const GRID_END = 60
export const GRID_HALF_L = 26
export const GRID_HALF_W = 12.5
export const ASPHALT_TOP = 6
export const RACE_ROAD_REACH = 50
export const RACE_MARSHAL_REACH = 1500
export const RACE_WRECK_LINE = 45
export const RACE_WRECK_REST = 1
export const RACE_WRECK_CLEAR = 2.5
export const RACE_GRIDLOCK_S = 20
export const RACE_MARSHAL_WAIT_S = 15
export const RACE_WRECK_SHOVE = 80
export const SKY = 3000
export const FOOT_PARKED_WAKE_RADIUS = 160
export const FOOT_PARKED_WAKE_Y = 60
export const FOOT_PARKED_CAP = 4
export const FOOT_PARKED_EVICT_MIN_DIST = 50
export const FOOT_PARKED_EVICT_MARGIN = 15
export const MAX_CRASH_LIVING = 6
export const CRASH_SCAN = 120
export const HORN_CAR_REACH = 260
export const NEAR_MISS_MIN_KMH = 65
export const NEAR_MISS_MAX_GAP = 20
export const NEAR_MISS_COOL = 3.0
export const ROLLS = 60
export const PED_RVO_RADIUS = 3.05
export const SETTLED_APART = PED_RVO_RADIUS * 2
export const CROWD_FLAG_STATIC = 1 << 0
export const CROWD_FLAG_IGNORE_WORLD = 1 << 2
export const CROWD_POS_X = 0
export const CROWD_POS_Z = 1
export const CROWD_POS_Y = 2
export const CROWD_VEL_X = 3
export const CROWD_VEL_Z = 4
export const CROWD_PREF_VX = 5
export const CROWD_PREF_VZ = 6
export const CROWD_RADIUS = 7
export const CROWD_MAX_SPEED = 8
export const CROWD_FLAGS = 9
export const GRID = 1000
export const cellKeyOf = (gx: number, gz: number): number => gx * 100003 + gz
export const ease = (v: number): number => { const c = Math.max(0, Math.min(1, v)); return c * c * (3 - 2 * c) }
export const mix = (a: number, b: number): number => (Math.imul(a | 0, 73856093) ^ Math.imul(b | 0, 19349663)) | 0
export const idSeed = (n: number): number => mix(n % 2147483647, Math.floor(n / 2147483647))
export const COLOUR_PREFIX = /^(grey|gray|blue|red|white|black|silver|green|beige|navy|yellow|orange|brown|gold|tan)\s+/i
export const carName = (m: Model, paint: number): string => {
  if (paint < 0 || paint >= m.variants.length) return m.name
  const v = m.variants[paint].name
  if (v === 'taxi') return 'yellow taxi'
  if (COLOUR_PREFIX.test(m.name)) return m.name.replace(COLOUR_PREFIX, `${v} `)
  return `${v} ${m.name}`
}

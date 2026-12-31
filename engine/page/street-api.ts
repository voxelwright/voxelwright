import type { VehicleShotResolution } from './combat-api.ts'
import type { DrivingSide, GameplayLoopId, PlaceActivityProfile, PlaceManifest, SpeedUnit } from '../runtime/place-manifest.ts'
import type { VehicleHero } from './hero-vehicle.ts'
import type { StreetCarHit } from './ray-hit.ts'
import type { DecksNear } from './decks.ts'
import type { View } from './march.ts'
import type { LocalLightSink } from './lights.ts'
import type { Person } from './people.ts'
import type { Me } from './person.ts'
import type { Piece, Pieces } from './pieces.ts'
import type { Living, Making, Motor, Thing } from './living.ts'
import type { CarEntryTarget, DriverPull } from './car-entry.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { Born } from './told.ts'
import type { Shock } from './residents.ts'
import type { LodStats } from '../sf-walks.mjs'
import type { SharedLent } from './lent.ts'
import type { DriverProfile, EmergencyKind, PedestrianNearMissCue, TrafficAiStats } from './traffic-ai.ts'
import type { JunctionRouter, MacroArchetype, RouterOptions } from './junction-graph.ts'
import type { RivalState } from './race-ai.ts'
import type { WheelVehicle } from './wheels.ts'
import type { HuskCarPose } from './husk-car.ts'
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
// ── PlaceManifest-driven Street Configuration ────────────────────────────────

/** How a street car was drawn on the last frame (#1679). `full`: its own detailed exterior (street mesh, HSK1 pack or
 * awake hero). `fleet`: the shared low-detail archetype fallback. `carved`: a cut-up awake body neither mesh pass takes.
 * `none`: nothing has drawn it yet. */
export type CarDrawnAs = 'full' | 'fleet' | 'carved' | 'none'
/** One nearby car in a feedback report: names and rounded metres only, no coordinates. */
export interface NearCarFact {
  /** The model's display name (e.g. its in-game make and model). */
  model: string
  /** Distance from the eye in whole metres. */
  m: number
  as: CarDrawnAs
  /** Awake as a physics body (`alive`), rather than a street car. */
  living: boolean
  /** Whether the model ships a detailed exterior at all; false means it can only ever draw the fleet fallback. */
  asset: boolean
}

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
  /** The blast it wakes because of (#2590): its middle and radius, and when it went off on the street's clock. What it does to the car is the core's to say, once the car is there; `push` is then only how the street guesses it goes until it is seen. */
  blast?: { at: readonly [number, number, number]; radius: number; t: number }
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

// ── Public Interfaces ────────────────────────────────────────────────────────

/** What street life asks of the land (the core's exports). */
export interface Ground {
  feet_at(x: number, z: number): number
  ground_at(x: number, z: number): number
  bay_bridge_y?(x: number, z: number, layer: number): number
  bay_tunnel_y?(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
  /** Batched pedestrian voxel clearance check (`1` blocked, `0` clear, #2120). */
  world_ped_blocked?(px: number, fy: number, pz: number, pad: number): number
  world_under?(x: number, y: number, z: number, depth: number): number
  /** 1 where nothing solid stands between two points (glass, leaves and water are seen through). */
  world_los?(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number
  top_at?(x: number, z: number): number
  memory?: WebAssembly.Memory
  nav_bake_area?(fx: number, fz: number, radius_tiles: number, max_tiles: number): number
  nav_rebake_budget?(fx: number, fz: number, max_tiles: number): number
  nav_dirty_count?(): number
  /** Reads the tiles missing round a place, a slice at a time; 0 where none was missing (#2590). */
  nav_fill?(fx: number, fz: number, radius_tiles: number, budget_cells: number): number
  /** Another escape field, a slice at a time: the threats told anew, then stepped till it is not -1. The one before serves until then. */
  nav_flow_anew?(): void
  nav_flow_step?(budget: number): number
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
  readonly cabinFloorOffset?: number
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
  /** The solver told of it, and the car itself has answered: it was seen, heard, felt and paid for. What is left is what others make of it (#2017). */
  answered?: boolean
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
  heroRestBox?: { size: [number, number, number]; per: number; low: [number, number, number] }
  heroWheels?: unknown
  wheelProfile?: unknown
  heroLivery?: { variant?: string }
  /** The release's full mesh packs (HSK1), read by the pack residency. */
  husk?: { desktop?: { url: string; sha256: string }; phone?: { url: string; sha256: string }; wheel?: { url: string; sha256: string } }
  /** The release's 5-tier sculpted VLOD1 package (`_base.vlod` + `_hi.glb`), read by the sculpted runtime (#2161). */
  sculpted?: { format?: string; base?: { url: string; sha256: string }; hi?: { url: string; sha256: string }; understructure?: { url: string; sha256: string }; fit?: number }
  /** How a vehicle that keeps its own route (bus, tram) drives when a player takes one from the Valet. The street reads only its wheels. */
  drive?: Pick<Making, 'motor' | 'size'> & { wheelProfile?: unknown }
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

/** Where a car's last step put it (cells, radians) and how fast that went (a second). */
export interface CarStep {
  x: number; y: number; z: number; heading: number; pitch: number; roll: number
  vx: number; vy: number; vz: number; vHeading: number; vPitch: number; vRoll: number
  /** Where it is shown between two steps. */
  shownX: number; shownZ: number; between: boolean
}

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
  /** Where its last step put it, for the frames between two of them (kits/open-world/street/between-steps.ts). */
  step?: CarStep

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
  /** What drew this car on the last frame (#1679): its own detailed exterior, the shared fleet fallback, or nothing. */
  drawnAs?: CarDrawnAs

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
  /** Seconds a retiring car has had clear road ahead (to resume driving once a temporary blockage clears). */
  retireClearS?: number
  overlapTime?: number
  /** The lane it came onto this road from: a narrower road renumbers it, and the bend is still drawn from the old one. */
  fromLane?: number
  /** The roads it drove before `prev`, the last first, with the lane it kept on each: as far back as the bend it is drawn on
   * reaches (lane-path.ts `LANE_SMOOTH`), so that leaving a short road moves nothing it has already been drawn round. */
  passed?: { road: Road; lane: number }[]
  /** The street's own car it is held up by, if any: these links are how a circle of waiting cars is found. */
  waitsOn?: Car
  /** Seconds it has stood, for whatever reason. */
  stood?: number
  /** Seconds it has been the first of a circle of cars that each wait for the next. */
  standoff?: number
  /** A car it may come close to, until this time, so that the two can get apart. Never a way through its body. */
  parting?: { car: Car; until: number }
  /** The car it lets into a lane before it, where one of the two is too long to turn beside the other (`mergeAhead`), until when. */
  after?: { car: Car; until: number }
  /** The way out of the next crossing that a long vehicle waits for room on, and then takes: from the last road before it. */
  exit?: { from: string; to: string }
  /** The ways through the crossings ahead that it has settled on, as far as the bend it is drawn on reaches (lane-path.ts). */
  plan?: { from: string; to: string }[]
  /** Cells left to back up, and until when it then gives way. */
  backing?: number
  /** When a car that means to swing out round somebody, but stands too near, looks again whether it can back up for that. */
  swingAt?: number
  givesWay?: number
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

  // Bus route: the road of the piece it is on, and how far along it the stops are served. `past` is the furthest road it was on before it backed up.
  route?: { piece: BusPiece; i: number; served: number; dwell?: number; past?: { i: number; served: number } }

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
  overtake?: { shiftTarget: number; clearS: number; roadKey: string; aroundId?: number; startedAt?: number; /** Round a person who stands in the road. */ aroundBody?: boolean }
  overtakeFailedAt?: number
  sirenYieldShift?: number
  sirenYieldVel?: number
  latVel?: number
  steerYaw?: number
  /** How fast that lean changes (rad/s): it is turned, not set. */
  steerYawVel?: number
  /** How much the bend it is on turned it last frame (radians per cell of road): a sharp one is driven slower. */
  bendRate?: number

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
  settledX?: number
  settledZ?: number
  settledH?: number
  macro?: MacroCar
  doorFL?: number
  doorFR?: number
  doorRL?: number
  doorRR?: number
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
  /** For a player's body on foot: how long it has stood there (s). */
  stood?: number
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

/** A car of the street's own that something coming down can land on (#2363): where its middle stands on the road, and its size (cells). */
export interface StrikeCar {
  id: number
  x: number
  y: number
  z: number
  heading: number
  long: number
  wide: number
  high: number
  /** A police car on the road, as `policeCars` tells of them. One standing parked is a car like any other. */
  police: boolean
}

/** The round behind a `Street.hitCar` strike (#2266). */
export interface StreetShot extends VehicleShotResolution {
  readonly origin?: readonly number[]
}

/** A pane a round would take on a street car (#2266): `Street.glassAt`'s read-only answer, with nothing applied. */
export interface StreetGlassHit {
  readonly paneId: number
  readonly glassType: 'laminated' | 'tempered'
  /** Tempered glass shatters on its first hit; laminated opens a hole and a crack web. */
  readonly shattered: boolean
  readonly hitWorld: readonly [number, number, number]
  readonly normalWorld: readonly [number, number, number]
}

export interface Street {
  /** The people to draw, for people.ts `from`. Omit `seconds` to evaluate at the current sim clock without advancing it. */
  folk(view: View, seconds?: number): readonly Person[]
  /** Read-only snapshot of the people evaluated on the latest `folk()` pass (zero simulation or clock side effects). */
  readonly people: readonly Person[]
  /** Active resolved place configuration (`drivingSide`, `speedUnit`, `activityProfile` density scales). */
  readonly placeConfig: StreetPlaceConfig
  /** Whether a car stands where someone would, with their feet at a place, or will have rolled there within `seconds`.
   * As of the latest `folk()` pass. */
  carAt(x: number, y: number, z: number, radius: number, seconds?: number): boolean
  /** Drive, park and draw once per frame. While a solver step is outstanding,
   * keep traffic moving but defer reactions against the old body poses. */
  frame(dt: number, view: View, solverPending?: boolean): void
  readonly parkedCars?: ReadonlyMap<number, Car>
  /** Cars within `r` cells of `eye`, nearest first, with what drew each on the last frame (feedback reports, #1679). */
  nearCars?(eye: readonly number[], r?: number): NearCarFact[]
  /** Once a frame, after `frame`: which cars the mesh pass draws and the wheels drawn under them. */
  meshFrame(): void
  meshWheels(): readonly WheelVehicle[]
  /** Ground contact shades for drawn non-living street cars (parked & sleeping traffic; skips any car already in `alive.things`). */
  meshShades?(): readonly import('./under.ts').Shade[]
  huskCars(id: string, out: HuskCarPose[]): HuskCarPose[]
  /** Writes each car model's nearest need (cells from `eye`) into `out`, for husk-residency.ts. */
  huskNeeds(eye: readonly number[], out: Map<string, number>): void
  reset(): void
  raycast(from: readonly number[], dir: readonly number[], maxDist: number): StreetCarHit | null
  /** The cars only the street moves that are near any of these places, for the solver's next step (`Ask.cars`, #1405).
   * `reach`: how near, from a car's side (cells). */
  drawnCars(near: readonly (readonly number[])[], reach?: number): Float32Array<ArrayBuffer>
  /** The same cars, for somebody on foot who climbs one or stands on it (decks.ts, #2498). */
  decks: DecksNear
  /**
   * A weapon strikes a street car. `shot.origin` is the round's start, kept through a parked car's wake so its
   * glass is tested along the real ray (#2266); `shot.glass` is what the caller's own glass probe already did
   * for a live car (`'hit'`: applied, so no dent; `'miss'`: body steel, so no second probe).
   */
  hitCar(carId: number, at: readonly number[], dir: readonly number[], weapon: 'rifle' | 'rocket' | 'laser' | 'cannon', normal?: readonly number[], shot?: StreetShot): boolean
  /**
   * Whether a rifle round along `origin` to `dir` takes a pane of a street car that has no live body yet (a
   * parked one), read from its street pose with nothing applied or woken (#2266). Null for a woken car (its
   * own glass probe answers), a missing car, body steel, or a pane already shattered.
   */
  glassAt?(carId: number, at: readonly number[], normal: readonly number[], origin: readonly number[], dir: readonly number[]): StreetGlassHit | null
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
  /**
   * The signal heads drawn now whose roads end within `r`: where each road ends, the way it runs there, what its head shows, and
   * how far before that end (`line`, cells) the street's own cars keep their bumper, clear of the lanes that cross.
   */
  signalsShown(x: number, z: number, r: number): { x: number; z: number; dx: number; dz: number; shown: string; line: number }[]
  readonly roadAsk: { readonly scanned: number; readonly probed: number; readonly unknown: number }
  carOf(thing: Thing): { model: string; paint: number; name: string; coat?: number; emergency?: EmergencyKind } | null
  cars(x: number, z: number, r: number): { id: number; kind: Car['kind']; model: string; service: string; x: number; y: number; z: number; heading: number; name: string; v: number; living: boolean; wait: string; stuck: number }[]
  snapshot(x: number, z: number, r: number, distance?: 'extent'): { id: number; kind: Car['kind']; model: string; modelId: string; name: string; x: number; y: number; z: number; heading: number; v: number; long: number; wide: number; road: string; lane: number; s: number; wait: string; waitReason?: 'obstruction-no-bypass'; stuck: number; blocked: boolean; living: boolean; emergency?: EmergencyKind; racer?: boolean; archetype?: string; laneShift?: number; sirenYieldShift?: number }[]
  policeCars(x: number, z: number, r: number, out?: { id: number; x: number; y: number; z: number; heading: number; v: number }[]): readonly { id: number; x: number; y: number; z: number; heading: number; v: number }[]
  /** The cars within `r` that something falling must be tested against, in `out`: traffic and parked cars the solver has
   * no body for, and every police car on the road. The rest live in the solver and meet it there; cable cars and trams
   * keep to their rails. The entries are used again by the next call. */
  carsToStrike(x: number, z: number, r: number, out: StrikeCar[]): readonly StrikeCar[]
  /** A car in traffic brakes for two and a half seconds and then drives on, as after a blast further off. False for any other car. */
  startle(carId: number): boolean
  /** How far the cars near by put somebody whose feet are at a place aside: what of a car stands higher than they step up, so that one on
   * a bonnet is stopped by the windscreen and not put off it. */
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
  /**
   * The street as it was, for a mission's beat that starts again: every struck car goes (never the one being driven), and
   * with a line so does the traffic standing on its roads. In sight or not, so only at a cut. Returns how many went.
   */
  restage(line: ArrayLike<number> | null, layers?: ArrayLike<number>): number
  raceTraffic(race: { line: ArrayLike<number> | null; density: number } | null): readonly string[]
  /** Holds the kerbs and the traffic to these mesh models, whatever the hour or the fleet; null lets the cast turn again. */
  pinCast(ids: readonly string[] | null): void
  pace(carId: number, cellsPerSecond: number | null): boolean
  setSiren(carId: number, active: boolean): boolean
  hasModel(id: string): boolean
  /** The model the police drive in this release, whether it has loaded or not. */
  policeModel(): string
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
  /** Fault injection for the multilayer route regression check. */
  ignoreRacerLayers?: boolean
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
  /** Who is down in the road or getting up off it, and where (cells, radians). The street keeps them there with their
   * route held, and they walk on from that place once it says no more of them (#1405). */
  lying?: (seed: number) => { readonly at: readonly [number, number, number]; readonly yaw?: number } | null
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
  onlyModel?: string
}

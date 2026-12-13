// Street life on San Francisco's own streets (#450): the people on its pavements and crossings, the cars parked at
// its kerbs and driving its lanes, and the cable cars on their rails. All of it comes from plain files beside the page
// (sf/life.py's graphs of each square, sf/cars.mjs's kept vehicles); nothing is made, asked for or kept anywhere.
//
// People are a rule of place and time, as the town's residents are (residents.ts): anyone asked about the same
// pavement at the same second says the same people in the same places, so a blast can ask where somebody was when
// it went off. Each lives somewhere along a pavement, and goes out on a walk of the graph that their number chooses,
// stands a while at the far end, and comes back the same way, a new walk each round. How many live along a pavement
// is how busy the land round it is (shops, offices, visitors and homes within 60 m), and how many are out is the hour.
//
// Cars are the page's own: parked where the graph says there is a kerb to park at (a rule of the place, as people
// are), and driven round the eye in lanes, keeping their distance and taking turns at junctions with three ways or
// more. They are drawn, not solved: the solver's living things (living.ts) are for the few a visitor can reach. A
// parked car within a few steps of someone on foot is brought to life where it stands, so E gets in and drives it;
// a car stopped beside someone (it waits for whoever stands in its lane) can be taken the same way.
// Lengths are the world's finest cells (10 cm); time is seconds.
import { actions } from './actions.ts'
import { enterGap, offerEnter, type Footprint } from './hud-enter.ts'
import { heroPaintFinish, parseHeroWheels, vehicleHero, type VehicleHero } from './hero-vehicle.ts'
import { introPlant } from './intro/plant.ts'
import { huskStreet, type HuskCarPose } from './husk-car.ts'
import { createStreetMesh, STREET_MESH_CONSTRAINED_DIST, STREET_MESH_DIST, STREET_MESH_HYSTERESIS, STREET_WHEEL_ID, streetMeshOn, streetMeshWanted, type StreetMeshCar } from './street-mesh.ts'
import type { HeroRenderer } from './hero-mesh.ts'
import type { WheelVehicle } from './wheels.ts'
import { rollsOnCarWheels, type WheelProfile } from './wheel-carve.ts'
import type { WorkerCarveSpec } from './streetfaces.ts'
import {
  evaluateRollingCarYield,
  ROLL_YIELD_MAX_SPEED,
  rollingCarOf,
  vehicleBoxCenter,
  type RollingCar,
  type RollingCarYield,
} from './vehicle-pedestrian.ts'
import { intersectRayObb, MAT, obbFromBottomCenter, type StreetCarHit } from './ray-hit.ts'
import type { View } from './march.ts'
import type { LocalLightSink } from './lights.ts'
import type { Person } from './people.ts'
import type { Me } from './person.ts'
import { detailImage, type Piece, type Pieces } from './pieces.ts'
import type { Fine, Living, Making, Motor, Thing } from './living.ts'
import { fitCabin, isWornLook } from './living.ts'
import {
  DRIVER_RISE_SECONDS, DRIVER_STUMBLE_SECONDS, DRIVER_RECOVERY_SECONDS, driverFooting, driverLanding, driverSlide, seatTransfer, stumbleDistance,
  type DriverPull, type CarEntryTarget, type CarEntryTargetPose,
} from './car-entry.ts'
import { SF_SPECIALIST_SKINS } from './sf-resident-roster.ts'
import { KIT_REACH, KITS_KEPT, KITS_PER_SECOND, kitBytes, kitPacer, kitStats, kitsWanted, type LookKit } from './look-kit.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { Born } from './told.ts'
import { chance, type Shock } from './residents.ts'
import { createNavWarm, warmNav, WARM_TILES, WARM_TILES_PHONE } from './nav-warm.ts'
import { buildSignalAxes, createWalkGraph, cycleAt, DEFAULT_RING_CAPS, hourly, lightFor, phaseOf, phaseTiming, REACH, RING2_RADIUS, RING3_RADIUS, type LodStats, type WalkGraph } from '../sf-walks.mjs'
import { NAMED as NAMED_MOVES } from './moves.ts'
import { unrun } from './runs.ts'
import { POLISHED } from './spells.ts'
import { faces as facesOf } from './fine.ts'
import { wasmView } from './wasm.ts'
import { lent, type SharedLent } from './lent.ts'
import { BUDGET, DEVICE, shareCore, streamCentre, TIER, WASM_SHARED_QUERY } from './bay.ts'
import { LOCAL } from './local.ts'
import { fetchStored } from './stored.ts'
import { carsPackUrlFor, PACKS_ENABLED, readPackedJson, squarePackName } from './pack.ts'
import { buildLidarDomeBorns, buildRobotaxiModel, buildStationBorns, ROBOTAXI_SERVICES, type RobotaxiModel, type RobotaxiService, type StationBorns } from './robotaxi.ts'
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
  macroEdgeOfRoad,
  macroHandoff,
  planLocalDetour,
  rainDrivingFactors,
  stepLateralShift,
  type DetourCache,
  type DetourGraph,
  type DriverProfile,
  type EmergencyEmitter,
  type EmergencyKind,
  type ObstacleBox,
  type PedestrianNearMissCue,
  type TrafficAiStats,
  type TrafficRoad,
} from './traffic-ai.ts'
import { type JunctionRouter, type MacroArchetype, type RouterOptions } from './junction-graph.ts'
import { createRival, REPLAN_COOLDOWN_MS, RIVAL_REPLANNED, RIVAL_STRANDED, updateRival, type RivalState } from './race-ai.ts'
import { BODY_SPAWN, mark } from './pace-probe.ts'
import { nearestRoads } from './nearest-roads.ts'
import { createRouteSpans } from './bus-route.ts'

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

type Ring = Float64Array
interface Road { key: string; way: number; a: number; b: number; lanes: number; flags: number; next: string[]; ctl: number; cls: number; wired: boolean; blocked: boolean; p: Ring; cum: Ring; len: number; open: boolean | null; weight: number; mx: number; mz: number; /** Its place in the order of `roads` (a key loaded again keeps its place; one loaded after its square was dropped goes last). */ seq: number; pickStamp?: number; railShift?: number; highway?: string; bridge?: boolean; tunnel?: boolean; excavatedTunnel?: boolean; layer: number; hasBridge?: boolean; askGen?: number; view?: RoadView; dryAt?: number }
/** A road as `roads()` gives it: made once per road (its line copied once), its lanes and clearance kept current at each ask. */
type RoadView = { key: string; name: number; a: number; b: number; ctl: number; lanes: number; flags: number; next: string[]; line: number[]; open: boolean | null }
interface Slot { x: number; z: number; yaw: number; mapped: boolean; seed: number; key: string; square: string; y?: number; pitch?: number; ok?: boolean; aligned?: boolean }
interface Line { p: Ring; cum: Ring; len: number; seed: number; lights?: { s: number; node: number; dx: number; dz: number }[] }
type SignalledLine = Line & { lights: NonNullable<Line['lights']> }
/** A piece of one directed service, starting `offset` cells from its route's origin. */
interface TramLine extends SignalledLine { route: number; offset: number; admitted: Set<number> }
interface Look { size: [number, number, number]; per: number; low: [number, number, number]; palette: number[]; runs: string; roles?: string[]; surface?: string }
interface Model { heroMesh?: VehicleHero['descriptor']; heroCharts?: VehicleHero['charts']; heroRestBox?: { size: [number, number, number]; per: number; low: [number, number, number] }; mechanical?: unknown; heroWheels?: unknown; /** Where a body baked from a wheel manifest has its wheels (#961). */ wheelProfile?: unknown; heroSubMeshes?: unknown; heroCockpit?: unknown; heroLivery?: { variant?: string }; id: string; name: string; kind: string; serviceId?: string; domeOffset?: readonly [number, number, number]; size: [number, number, number]; body: { palette: number[]; runs: string; roles?: string[] }; motor?: Motor; controls?: Making['controls']; seats?: [number, number, number][]; eye?: [number, number, number]; looks: Look[]; variants: { name: string; body: number[]; looks: number[][] }[]; front: number; long: number; wide: number; /** Its detail atlas as the library has it (sf/detail.mjs), and what pieces.ts answers once it holds it (0 until then). */ detail?: { png: string }; detailId?: number }
/** How a drawn car comes to life (`wake`): with its inside, the speed it is given, when it was struck, and what to do with it then. */
interface Waking { inside: boolean; push?: [number, number, number]; asked?: number; then?: (t: Thing) => void }
interface Car {
  /** Last horizontal distance squared to a listener on foot, in cells squared. */
  passDistance?: number
  passHeard?: boolean
  routeKey?: string
  id: number; model: Model; paint: number; kind: 'parked' | 'traffic' | 'cable' | 'tram'; seed: number
  /** A streetcar's line. */
  track?: TramLine
  x: number; y: number; z: number; heading: number; pitch: number; roll?: number; v: number
  /** Whether this parked car was settled after the finest terrain tiles covering its wheels had arrived. */
  fineGround?: boolean
  /** Whether this vehicle has ever settled onto loaded main-core ground (`ground_at > -25` or bridge deck, #255). */
  hasGround?: boolean
  placed?: boolean
  piece: Piece | null; shown: string
  // Driving: the road, its lane, how far along, the road before (for the corner) and the one after.
  road?: Road; prev?: Road | null; next?: Road | null; lane?: number; s?: number; hold?: number | null; stuck?: number; queued?: boolean
  /** Accumulated seconds stopped (v < 2) while holding an unsignalled junction > 40 cells back (#379). */
  holdStall?: number
  /** Seconds it has stood in a queue behind queued cars (`wait` 'queue'): a ring of them through a junction never ends of itself (a queued car is never stuck), and in a race it is let go after RACE_GRIDLOCK_S. */
  gridS?: number
  /** Marked to retire out of view rather than popping out onscreen (#379). */
  retiring?: boolean
  /** Active smooth visible U-turn interpolation (`from` -> `to` over `dur` seconds) so cars never flip 180° in one frame (#379). */
  uturn?: { fromX: number; fromZ: number; fromHeading: number; toX: number; toZ: number; toHeading: number; t: number; dur: number }
  /** Accumulated seconds this stopped/slow vehicle has remained in OBB overlap with another vehicle (independent of `queued`). */
  overlapTime?: number
  /** The junction it last came to a stop at (a stop sign's), and how long it has waited on a control (lights, a sign, its turn). */
  stopped?: number; held?: number
  slot?: number; slotKey?: string; square?: string; evicted?: boolean; thing?: Thing | null; waking?: boolean
  /** When a blast near it went off (seconds on the page's clock): it stands on its brakes a while. */
  shaken?: number
  /** Thrown by a blast or struck by a driven car: it lives until the street is reset or the eye is far from it, wherever nobody is. */
  thrown?: boolean
  /** When this car was woken by a driven-vehicle crash (sim seconds), for cap recycling. */
  crashed?: number
  /** During a race (`raceTraffic`): when this wreck was last in sight (the street's `simTime`, seconds). */
  seenAt?: number
  /** During a race (`raceTraffic`): a wreck in the race's way, where it last moved and when (the street's `simTime`, seconds). */
  raceRest?: { x: number; z: number; at: number }
  /** During a race: when a wreck in the race's way was shoved aside (`raceWreckRule`). */
  raceAside?: number
  /** Last non-waking contact timestamp (seconds), for cooldown on rail/non-motorized vehicles. */
  hitAt?: number
  /** Alive, and still drawn where it stood: until the solver's answers show its body on the road (`wake`). And what is done with it then. */
  landing?: boolean
  /** When its landing began to wait for its own hero mesh (simTime, street-mesh.ts): it is drawn as the street's mesh until then. */
  heldSince?: number
  then?: (t: Thing) => void
  /** Alive and thrown: where it was last seen to have moved to, how fast it goes on the ground (cells a second), and the seconds since. */
  going?: { x: number; z: number; vx: number; vz: number; dt: number }
  /** When the player honked near this traffic car (seconds), nudging it to pull forward or yield. */
  honked?: number
  /** Last time this traffic car honked back (seconds), so it never spams. */
  honkedBack?: number
  /** What it last waited for, if it is held up: a car, a person, a turn at a junction, the end of the road. */
  wait?: string
  /** Set when queued behind an unbypassable stopped living/player obstruction with no safe lane change or overtake. */
  waitReason?: 'obstruction-no-bypass'
  /** Last traffic car that triggered the corner-sweep OBB guard, so mutual deadlocks resolve symmetrically. */
  sweptCar?: Car
  /** A bus's route (OSM's, sf/life.py): the piece it runs, which of its roads it is on, the stop it last served there, and until when it stands at one. */
  route?: { piece: BusPiece; i: number; served: number; dwell?: number }
  /** Robotaxi spinning roof LiDAR turret piece, mode ('normal' | 'stuck'), and spin phase (radians). */
  dome?: Piece | null; domeMode?: '' | 'normal' | 'stuck'; lidarAngle?: number
  /** Active robotaxi freeze/deadlock at an intersection or blocking a narrow street (sim seconds). */
  rtStuck?: { at: number; until: number; kind: 'intersection' | 'narrow'; stutter: number; microEnd: number; lastHazard?: number; nextChime?: number; chimeStep?: number; wasMicro?: boolean }
  /** Cooldown timestamp after recovering from a robotaxi freeze, and last evaluated junction/road so rolls happen once. */
  rtCool?: number; rtNode?: number; rtRoadKey?: string
  /** Impatience timer (seconds) while blocked behind a stuck robotaxi, and high-beam flash end timestamp. */
  annoyedAt?: number; beamFlash?: number
  /** Robotaxi charging-station depot circulation state: charging in a bay, exiting to the street, or entering a bay. */
  depot?: { serviceId: string; phase: 'charging' | 'exiting' | 'entering'; bay: number; until: number; pts: [number, number][]; cum: number[]; s: number; retryRoadAt?: number }
  /** Individualized seed-derived driver profile (#164 Phase 3A). */
  profile?: DriverProfile
  /** Smooth lateral offset from nominal lane center (cells; + right, - left) for zero-snap lane changes. */
  laneShift?: number
  laneShiftVel?: number
  /** Smooth lateral offset for single-lane shoulder/opposing-lane overtaking around stalled cars/craters. */
  overtakeShift?: number
  overtakeShiftVel?: number
  /** Active lateral overtake target around a lane obstruction on narrow/blocked roads. */
  overtake?: { shiftTarget: number; clearS: number; roadKey: string; aroundId?: number; startedAt?: number }
  overtakeFailedAt?: number
  /** Smooth right-kerb pull offset (cells, >= 0) while yielding inside an emergency acoustic siren cone. */
  sirenYieldShift?: number
  sirenYieldVel?: number
  /** Instantaneous lateral velocity (cells/s) for steering yaw during lane transitions and kerb yields. */
  latVel?: number
  /** Smoothed visual steering yaw offset (rad) aligned to lateral/forward velocity (#1177). */
  steerYaw?: number
  /** Emergency vehicle class and active acoustic siren state. */
  emergency?: EmergencyKind
  sirenActive?: boolean
  sirenYielding?: boolean
  /** A race's car (`spawnRacer`): the speed it is told to hold, cells a second. It goes through lights and stop signs with a siren's caution. */
  racer?: number
  /** A race's car kept to a line (`spawnRacer` `line`, x, z cells): at each junction it takes the road nearest the line. */
  racerLine?: ArrayLike<number>
  /** A race's car the game drives as a body (`drive`, #712): asked to wake (`toDrive`), then awake (`driven`), kept awake
   * until it is taken off (`remove`) or let go to the street (`release`): looked at as a mover, never put to sleep here. */
  toDrive?: (thing: Thing | null) => void
  driven?: boolean
  /** Accumulated sim time (seconds) held behind a lane obstruction (crater, stalled robotaxi, or stopped car). */
  blockedAheadTime?: number
  /** True when queued behind an obstructed lane so trailing cars proactively change lanes or detour. */
  blockedByObstruction?: boolean
  /** True while executing an overtake or detour away from a blockage (credits `deadlocksResolved` once clear). */
  resolvingBlock?: boolean
  /** Accumulated sim time (seconds) held up by a pedestrian at a crosswalk. */
  pedBlockedTime?: number
  /** Sim-time cooldown timestamp before another lane change or overtake maneuver. */
  laneChangeCoolAt?: number
  /** Last time road-damage cells ahead were probed in `drive()` and cached hit state. */
  dmgAt?: number; dmgX?: number; dmgZ?: number; dmgHit?: boolean
  /** Last simTime this car was settled onto ground. */
  settledAt?: number
  /** Its city route, when the game routes it (`macro.route`): the junction graph picks its road at each junction. */
  macro?: MacroCar
  /** Front-left (driver) door swing angle in radians (`0` closed, #1279). */
  doorFL?: number
  /** Held stationary while the player is opening the door / pulling the occupant out (#1279). */
  entryHold?: boolean
  /** True once the seated NPC driver has been physically pulled out onto the street (#1279). */
  driverEjected?: boolean
  /** The NPC still sits in a car that nothing drives: an entry was aborted before pulling them out (#1279). */
  seated?: boolean
}
/** A piece of a bus route in these squares: its roads in order, and its stops as [road index, cells along that road]. */
interface BusPiece { keys: string[]; stops: [number, number][]; seed: number; apart: number; kind: 'bus' | 'trolley'; hours: [number, number]; ref: string }

/** Variant name of a model's police/emergency livery, if any (e.g. `'patrol'` on the Caliber Interceptor). */
export const policeLiveryName = (m: { id: string; heroLivery?: { variant?: string } }): string | null =>
  m.heroLivery?.variant ?? (m.id === 'patrol' ? 'patrol' : null)

/**
 * Picks a civilian paint index for `park()` and non-emergency traffic `spawn()`.
 * Models with a police livery (e.g. `patrol`, whose default `-1` and `'patrol'` variant wear Bay Highway Patrol
 * black-and-white + roof lightbar) ALWAYS choose one of their non-livery civilian variants instead, so no
 * non-police vehicle ever spawns wearing police livery or lightbars.
 */
export function pickCivilianPaint(
  m: { id: string; variants: readonly { name: string }[]; heroLivery?: { variant?: string } },
  defaultRoll: () => number,
  variantRoll: () => number,
): number {
  const livery = policeLiveryName(m)
  if (livery) {
    const civilian: number[] = []
    for (let i = 0; i < m.variants.length; i++) if (m.variants[i].name !== livery) civilian.push(i)
    if (civilian.length > 0) return civilian[Math.min(civilian.length - 1, Math.floor(variantRoll() * civilian.length))]
  }
  return !m.variants.length || defaultRoll() < 0.3 ? -1 : Math.floor(variantRoll() * m.variants.length)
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

const DRIVER_FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const

/** Deterministic non-zero 32-bit driver seed for a street vehicle id (`#1278`). */
export function trafficDriverSeed(carId: number): number {
  return (mix(carId, 0x44525652) >>> 0) || 1
}

/**
 * Computes a vehicle model's local driver-seat coordinates (10 cm body cells from `[0, 0, 0]`),
 * vehicle-local character yaw (matching `people.ts`/`character-anim.ts` `localYaw`), and interior
 * cabin dimensions for `inCar` seating. Returns `null` for autonomous driverless robotaxis
 * and rail/cable vehicles.
 */
export function trafficDriverCabin(m: TrafficDriverModel): TrafficDriverCabin | null {
  if (m.kind === 'robotaxi' || m.kind === 'cable' || m.kind === 'tram') return null
  const front = m.motor?.front ?? m.front ?? 0
  const f = DRIVER_FRONTS[front] ?? DRIVER_FRONTS[0]
  const r = [-f[2], 0, f[0]]
  const [sx, sy, sz] = m.size
  const long = m.long ?? (front < 2 ? sx : sz)
  const wide = m.wide ?? (front < 2 ? sz : sx)

  let seats = m.seats
  let eye = m.eye
  if (!seats?.length) {
    if (m.kind === 'bus' || m.kind === 'trolley') {
      const along = Math.max(0, long * 0.5 - 10.5)
      const leftOff = Math.min(wide * 0.25, 6.5)
      const px = sx * 0.5 + f[0] * along - r[0] * leftOff
      const pz = sz * 0.5 + f[2] * along - r[2] * leftOff
      seats = [[px, 4.65, pz]]
      eye = eye ?? [px - f[0] * 0.5, 14.5, pz - f[2] * 0.5]
    } else {
      const along = long * 0.04
      const leftOff = Math.min(wide * 0.2, 3.8)
      const px = sx * 0.5 + f[0] * along - r[0] * leftOff
      const pz = sz * 0.5 + f[2] * along - r[2] * leftOff
      const seatY = Math.max(1.5, sy * 0.2)
      seats = [[px, seatY, pz]]
      eye = eye ?? [px - f[0] * 0.5, Math.max(seatY + 6.5, sy * 0.72), pz - f[2] * 0.5]
    }
  }

  let ext: NonNullable<TrafficDriverModel['looks']>[number] | undefined
  if (m.looks?.length) {
    for (let i = 0; i < m.looks.length; i++) {
      const l = m.looks[i]
      if (Math.abs(l.low[0]) >= 0.5 || Math.abs(l.low[2]) >= 0.5) continue
      if (Math.abs(l.size[0] / l.per - sx) >= 2.5 || Math.abs(l.size[2] / l.per - sz) >= 2.5) continue
      if (!ext || l.per > ext.per) ext = l
    }
  }

  const parts: { kinds: Uint16Array; size: readonly number[]; per: number; low: readonly number[] }[] = []
  try {
    if (ext?.runs) {
      const n = ext.size[0] * ext.size[1] * ext.size[2]
      parts.push({ kinds: unrun(ext.runs, n, ext.palette), size: ext.size, per: ext.per, low: ext.low })
    } else if (m.body?.runs) {
      const n = sx * sy * sz
      parts.push({ kinds: unrun(m.body.runs, n, m.body.palette), size: m.size, per: 1, low: [0, 0, 0] })
    }
  } catch {
    parts.length = 0
  }

  const cab = fitCabin(m.size, front, seats, eye, parts)
  return {
    seat: cab.seat,
    localYaw: Math.atan2(f[0], -f[2]),
    cabinHeight: +Math.max(8, cab.ceilY - cab.floorY).toFixed(2),
    cabinHalfW: cab.halfW,
    enclosed: cab.enclosed,
  }
}

/** Leading colour word on a base car name ("grey saloon", "blue saloon", "grey SUV"). */
const COLOUR_PREFIX = /^(grey|gray|blue|red|white|black|silver|green|beige|navy|yellow|orange|brown|gold|tan)\s+/i
/** Variant-aware car name (#74): a repainted street car names its paint ("white saloon", "yellow taxi"), not its base model. */
const carName = (m: Model, paint: number): string => {
  if (paint < 0 || paint >= m.variants.length) return m.name
  const v = m.variants[paint].name
  if (v === 'taxi') return 'yellow taxi'
  if (COLOUR_PREFIX.test(m.name)) return m.name.replace(COLOUR_PREFIX, `${v} `)
  return `${v} ${m.name}`
}
/** How much traffic there is at each hour, against the most. */
const TRAFFIC = [0.15, 0.1, 0.07, 0.07, 0.1, 0.25, 0.55, 0.9, 1, 0.85, 0.75, 0.8, 0.85, 0.8, 0.8, 0.85, 0.95, 1, 1, 0.85, 0.65, 0.5, 0.35, 0.22]
const ease = (v: number) => { const c = Math.max(0, Math.min(1, v)); return c * c * (3 - 2 * c) }
const mix = (a: number, b: number) => (Math.imul(a | 0, 73856093) ^ Math.imul(b | 0, 19349663)) | 0
/** A number for an OSM node or way id (up to 2^53): the same always. */
const idSeed = (n: number) => mix(n % 2147483647, Math.floor(n / 2147483647))

/** Cars are drawn this far off, and driven round the eye this far; parked ones are set down this far. */
const DRAWN = 3600, DRIVEN = 2600, PARKED = DEVICE === 'phone' ? 2200 : 2800, CURVE = 60
/**
 * Per-class street vehicle draw cutoff (cells, #957): passenger cars match the sleeping hero-mesh horizon
 * (`STREET_MESH_DIST = 1600` on desktop, plus `STREET_MESH_HYSTERESIS` while mesh-drawn) so distant cars retire
 * cleanly instead of falling back to 5,000-face voxel pieces (~1.5 M vertices/frame in downtown SF); tall transit keeps 240 m reach.
 */
export const CAR_DRAWN = DEVICE === 'phone' ? 1400 : STREET_MESH_DIST
export const TRANSIT_DRAWN = DEVICE === 'phone' ? 2000 : 2400
/** The Broadway Tunnel's OSM way (8921175): dug as twin bores where the land has them (`bay_tunnel_y`), so its road
 * is open to cars and to the city's router, unlike every other tunnel (#352). */
export const BROADWAY_BORE_WAY = 8921175
/** Moving traffic spawn/retire/draw bounds (cells): stays inside phone `nearMain`'s ±200 m L1 loaded ground window (#255). */
export const TRAFFIC_DRIVEN = DEVICE === 'phone' ? 1450 : DRIVEN
/** `holdLine` leaves a car on a held road that is in sight within this (cells): it would be seen to go. */
const HOLD_SEEN = 4000
/** A road on another layer than the one a racer kept to a line is on counts as this much further off the line (cells, `alongLine`). */
const LINE_LAYER = 120
export const TRAFFIC_DRAWN = DEVICE === 'phone' ? 1500 : DRAWN
const TRAFFIC_RETIRE = DEVICE === 'phone' ? 1750 : DRIVEN * 1.25
/** A junction's lights (seconds): one cycle, each phase's green and amber, and how long a walking sign shows at the start of a green. */
const CYCLE = 60, GREEN = 26, AMBER = 3, WALK = 16
/** Cells a second: a car's top speed on a small street, an ordinary one and a wide one; how fast it gathers and stops. */
const SLOW = 70, ORDINARY = 110, FAST = 130, GATHER = 18, BRAKE = 30
/** A cable car's speed (9.5 mph, as the cable runs) and cycle-aligned departure period (2 light cycles = 120 s, ~500 m apart). */
const CABLE_SPEED = 42, CABLE_EVERY = CYCLE * 2

/** 2D SAT minimum separation gap between two oriented boxes (negative = overlapping penetration depth, cells). */
export function boxGap(ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number, bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number): number {
  const arx = -afz, arz = afx, brx = -bfz, brz = bfx, dx = bx - ax, dz = bz - az
  let gap = -Infinity
  const axis = (ux: number, uz: number) => {
    const d = Math.abs(dx * ux + dz * uz)
    const pA = Math.abs(afx * ux + afz * uz) * ahl + Math.abs(arx * ux + arz * uz) * ahw
    const pB = Math.abs(bfx * ux + bfz * uz) * bhl + Math.abs(brx * ux + brz * uz) * bhw
    const g = d - (pA + pB)
    if (g > gap) gap = g
  }
  axis(afx, afz); axis(arx, arz); axis(bfx, bfz); axis(brx, brz)
  return gap
}

/**
 * Forward swept-corridor OBB check: returns the nearest distance along `(hx, hz)` from `(x, z)` where an oriented
 * obstacle enters the corridor of half-width `half`, or `Infinity` if clear.
 */
export function sweptPathNear(
  x: number, z: number, hx: number, hz: number, half: number,
  ob: { x: number; z: number; long: number; wide: number; hx: number; hz: number },
): number {
  const dx = ob.x - x, dz = ob.z - z
  const a0 = dx * hx + dz * hz, l0 = dz * hx - dx * hz
  const ca = ob.hx * hx + ob.hz * hz, sa = ob.hz * hx - ob.hx * hz
  let near = Infinity
  for (let k = 0; k < 4; k++) {
    const s0 = k === 0 || k === 3 ? 1 : -1, t0 = k < 2 ? 1 : -1, s1 = k === 3 || k === 2 ? 1 : -1, t1 = k === 0 || k === 3 ? 1 : -1
    const pa = a0 + s0 * ob.long * ca - t0 * ob.wide * sa, pl = l0 + s0 * ob.long * sa + t0 * ob.wide * ca
    const qa = a0 + s1 * ob.long * ca - t1 * ob.wide * sa, ql = l0 + s1 * ob.long * sa + t1 * ob.wide * ca
    let from = 0, to = 1
    if (Math.abs(ql - pl) < 1e-9) { if (Math.abs(pl) > half) continue } else {
      const u = (-half - pl) / (ql - pl), v = (half - pl) / (ql - pl)
      from = Math.max(0, Math.min(u, v)); to = Math.min(1, Math.max(u, v))
      if (from > to) continue
    }
    near = Math.min(near, pa + (qa - pa) * from, pa + (qa - pa) * to)
  }
  return near
}

/**
 * Returns `true` when stepping a vehicle from `prev` to `next` creates or deepens an oriented-box overlap
 * (`boxGap < -0.5` cells) with another vehicle `other` (#155). Prevents turning long vehicles (such as a city bus
 * bending out of lane 2 onto a corner curve) from sweeping their flank/tail into an adjacent-lane car.
 */
export function stepDeepensOverlap(
  prev: { x: number; z: number; heading: number; halfL: number; halfW: number },
  next: { x: number; z: number; heading: number; halfL: number; halfW: number },
  other: { x: number; z: number; heading: number; halfL: number; halfW: number },
): boolean {
  if (Math.abs(next.x - other.x) > 220 || Math.abs(next.z - other.z) > 220) return false
  const gapNext = boxGap(
    next.x, next.z, Math.cos(next.heading), Math.sin(next.heading), next.halfL, next.halfW,
    other.x, other.z, Math.cos(other.heading), Math.sin(other.heading), other.halfL, other.halfW,
  )
  if (gapNext >= -0.5) return false
  const gapPrev = boxGap(
    prev.x, prev.z, Math.cos(prev.heading), Math.sin(prev.heading), prev.halfL, prev.halfW,
    other.x, other.z, Math.cos(other.heading), Math.sin(other.heading), other.halfL, other.halfW,
  )
  return gapNext < gapPrev - 0.05
}

/**
 * Bumper-to-obstacle following/crossing gap (cells) for a traffic vehicle relative to one obstacle, or `Infinity` when
 * clear. Uses exact swept-path OBB checks for long transit vehicles AND for oblique-crossing cars (`-0.82 <= dot < -0.25`)
 * so diagonal intersections (like Columbus Ave) never drive through turning cross-traffic.
 */
export function trafficObstacleGap(
  c: { x: number; y?: number; z: number; hx: number; hz: number; halfL: number; halfW: number; v: number; id: number; offLane?: boolean },
  ob: { x: number; y?: number; z: number; hx: number; hz: number; long: number; wide: number; v: number; id?: number; alive?: boolean; offLane?: boolean },
): number {
  if (c.y !== undefined && ob.y !== undefined && Math.abs(c.y - ob.y) > 25) return Infinity
  const dx = ob.x - c.x, dz = ob.z - c.z
  if (Math.abs(dx) > 450 || Math.abs(dz) > 450) return Infinity
  if (ob.long > 40) {
    const near = sweptPathNear(c.x, c.z, c.hx, c.hz, c.halfW + 1, ob)
    return near > 0 && near <= 400 ? near - c.halfL : Infinity
  }
  const dot = ob.hx * c.hx + ob.hz * c.hz
  // Ignore moving oncoming AI traffic staying in its own opposite lane, but ALWAYS swept-path check stationary,
  // living/player, or off-lane/overtaking vehicles even when facing opposite (dot < -0.82, #379).
  if (ob.long > 3 && dot < -0.82 && !ob.alive && !ob.offLane && !c.offLane && ob.v >= 2) return Infinity
  if (ob.long > 3 && dot < -0.25) {
    const near = sweptPathNear(c.x, c.z, c.hx, c.hz, c.halfW + 1, ob)
    if (near <= 0 || near > 300) return Infinity
    if (dot >= -0.82 && ob.id !== undefined && c.v < 2 && ob.v < 2 && c.id < ob.id && near > c.halfL - 4) return Infinity
    return near - c.halfL
  }
  const ahead = dx * c.hx + dz * c.hz, across = Math.abs(dx * c.hz - dz * c.hx)
  const ext = Math.abs(ob.hx * c.hz - ob.hz * c.hx) * ob.long + Math.abs(dot) * ob.wide
  if (ahead <= 0 || ahead > 400 || across > c.halfW + ext * 0.9 + 2) return Infinity
  const g = ahead - c.halfL - (Math.abs(dot) * ob.long + Math.abs(ob.hx * c.hz - ob.hz * c.hx) * ob.wide)
  // Break perpendicular/oblique mutual deadlocks between two stopped traffic cars so intersections never gridlock (#129).
  if (Math.abs(dot) < 0.35 && ob.id !== undefined && c.v < 2 && ob.v < 2 && c.id < ob.id && g > -2) return Infinity
  return g
}

/**
 * Picks a departure phase offset `base` in `[0, every)` for each cable car line so cars sharing a corridor
 * (Powell–Hyde and Powell–Mason on Powell & Washington Sts) or crossing (California St) keep positive OBB
 * clearance throughout the entire shared period. Deterministic from each line's seed.
 */
export function coordinateCablePhases<L extends { p: ArrayLike<number>; cum: ArrayLike<number>; len: number; seed: number }>(
  lines: readonly L[],
  timetableAt: (l: L, left: number) => ArrayLike<number>,
  { every = CABLE_EVERY, cycle = CYCLE, step = 0.25, halfL = 44, halfW = 13, phaseStep = 4 }: { every?: number; cycle?: number; step?: number; halfL?: number; halfW?: number; phaseStep?: number } = {},
): Map<L, number> {
  const bases = new Map<L, number>()
  if (!lines.length) return bases

  // Precompute 2D AABBs per line so non-intersecting corridors skip O(every * cars^2) checks completely.
  const bounds = lines.map((l) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
    const p = l.p
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i], z = p[i + 1]
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    return [minX, maxX, minZ, maxZ] as const
  })

  // Flat [x, z, tx, tz] per integer second dt = 0..maxSec-1 for a given (line, base % cycle).
  // Reusing by `base % cycle` shares samples between `base` and `base + cycle`, and a monotonic
  // segment cursor replaces O(log N) binary search + per-sample object allocation with O(1) flat writes.
  const sampleFlat = (l: L, left: number): Float32Array => {
    const tt = timetableAt(l, left)
    const maxSec = Math.max(0, Math.ceil((tt.length - 1) * step))
    const flat = new Float32Array(maxSec * 4)
    const { p, cum } = l
    const n = cum.length
    const lastSeg = Math.max(0, n - 2)
    let seg = 0
    for (let dt = 0; dt < maxSec; dt++) {
      const f = dt / step, i = Math.floor(f)
      if (i + 1 >= tt.length) break
      const s = tt[i] + (tt[i + 1] - tt[i]) * (f - i)
      let lo: number, hi: number, frac: number
      if (s <= 0 || n < 2) {
        lo = 0; hi = Math.min(1, n - 1); frac = 0
      } else if (s >= cum[n - 1]) {
        lo = lastSeg; hi = n - 1; frac = 1
      } else {
        while (seg < lastSeg && cum[seg + 1] <= s) seg++
        while (seg > 0 && cum[seg] > s) seg--
        lo = seg; hi = seg + 1
        frac = (s - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo])
      }
      const dx = p[2 * hi] - p[2 * lo], dz = p[2 * hi + 1] - p[2 * lo + 1]
      const len = Math.hypot(dx, dz) || 1
      const o = dt * 4
      flat[o] = p[2 * lo] + dx * frac
      flat[o + 1] = p[2 * lo + 1] + dz * frac
      flat[o + 2] = dx / len
      flat[o + 3] = dz / len
    }
    return flat
  }

  const placed: { flat: Float32Array; sec: number; base: number; box: readonly [number, number, number, number] }[] = []
  const minGap = (candFlat: Float32Array, candBase: number, candBox: readonly [number, number, number, number], cutoff = -Infinity) => {
    const candSec = candFlat.length >> 2
    let worst = Infinity
    for (let pi = 0; pi < placed.length; pi++) {
      const prev = placed[pi]
      const pb = prev.box
      if (candBox[1] + 200 < pb[0] || candBox[0] - 200 > pb[1] || candBox[3] + 200 < pb[2] || candBox[2] - 200 > pb[3]) continue
      const pf = prev.flat, pSec = prev.sec, pBase = prev.base
      let dt0 = ((-candBase) % every + every) % every
      let pdt0 = ((-pBase) % every + every) % every
      for (let t = 0; t < every; t++) {
        for (let dt = dt0; dt < candSec; dt += every) {
          const co = dt * 4
          const cx = candFlat[co], cz = candFlat[co + 1], ctx = candFlat[co + 2], ctz = candFlat[co + 3]
          for (let pdt = pdt0; pdt < pSec; pdt += every) {
            const po = pdt * 4
            const px = pf[po], pz = pf[po + 1]
            if (Math.abs(cx - px) > 200 || Math.abs(cz - pz) > 200) continue
            const g = boxGap(cx, cz, ctx, ctz, halfL, halfW, px, pz, pf[po + 2], pf[po + 3], halfL, halfW)
            if (g < worst) {
              worst = g
              if (worst <= cutoff) return worst
            }
          }
        }
        if (++dt0 === every) dt0 = 0
        if (++pdt0 === every) pdt0 = 0
      }
    }
    return worst
  }

  for (let li = 0; li < lines.length; li++) {
    const l = lines[li], box = bounds[li]
    const seedStart = Math.floor(chance(l.seed, 1) * (every / phaseStep)) * phaseStep
    const cache = new Map<number, Float32Array>()
    const flatFor = (base: number) => {
      const left = ((base % cycle) + cycle) % cycle
      let f = cache.get(left)
      if (!f) { f = sampleFlat(l, left); cache.set(left, f) }
      return f
    }
    if (li === 0) {
      bases.set(l, seedStart)
      const f = flatFor(seedStart)
      placed.push({ flat: f, sec: f.length >> 2, base: seedStart, box })
      continue
    }
    let bestBase = seedStart, bestGap = -Infinity, bestFlat: Float32Array | null = null
    for (let k = 0; k < every; k += phaseStep) {
      const b = (seedStart + k) % every
      const cand = flatFor(b)
      const g = minGap(cand, b, box, bestGap)
      if (g > bestGap) { bestGap = g; bestBase = b; bestFlat = cand }
    }
    // If coarse search landed tight (< 5 cells), refine +-3 s at 1 s resolution around the best phase.
    if (bestGap < 5 && phaseStep > 1) {
      for (let d = -phaseStep + 1; d < phaseStep; d++) {
        if (d === 0) continue
        const b = ((bestBase + d) % every + every) % every
        const cand = flatFor(b)
        const g = minGap(cand, b, box, bestGap)
        if (g > bestGap) { bestGap = g; bestBase = b; bestFlat = cand }
      }
    }
    bases.set(l, bestBase)
    const chosen = bestFlat ?? flatFor(bestBase)
    placed.push({ flat: chosen, sec: chosen.length >> 2, base: bestBase, box })
  }
  return bases
}

/** Tuning constants for waking parked cars near someone on foot (cells). */
export const FOOT_PARKED_WAKE_RADIUS = 160
export const FOOT_PARKED_WAKE_Y = 60
export const FOOT_PARKED_CAP = 4
export const FOOT_PARKED_EVICT_MIN_DIST = 50
export const FOOT_PARKED_EVICT_MARGIN = 15

/**
 * Pure wake/eviction planner for on-foot parked cars (`reachable`):
 * - Only unmoved parked cars occupying kerb slots (never distant crashed/thrown or driven-away cars) count toward `cap`.
 * - Up to `cap` nearest unwoken candidates within `wakeRadius` (and `wakeY` vertically) are selected.
 * - When at capacity, the farthest unmoved awake parked car outside entry reach (`evictMinDist`) and meaningfully
 *   farther than the incoming car (`evictMargin`) is evicted so walking down a dense block wakes cars ahead.
 */
export function planParkedWakes<T extends { x: number; y: number; z: number }>(
  feet: readonly number[],
  active: readonly { car: T; x: number; z: number }[],
  candidates: readonly T[],
  wakingCount: number,
  {
    cap = FOOT_PARKED_CAP,
    wakeRadius = FOOT_PARKED_WAKE_RADIUS,
    wakeY = FOOT_PARKED_WAKE_Y,
    evictMinDist = FOOT_PARKED_EVICT_MIN_DIST,
    evictMargin = FOOT_PARKED_EVICT_MARGIN,
  } = {},
): { wake: T[]; evict: T[] } {
  const pool = active.map((a) => ({ car: a.car, dist: Math.hypot(a.x - feet[0], a.z - feet[2]) }))
  const near = candidates
    .map((car) => ({ car, dist: Math.hypot(car.x - feet[0], car.z - feet[2]) }))
    .filter(({ car, dist }) => dist < wakeRadius && Math.abs(car.y - feet[1]) < wakeY)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, cap)
  const wake: T[] = []
  const evict: T[] = []
  let inFlight = wakingCount
  for (const { car, dist } of near) {
    if (pool.length + inFlight >= cap) {
      let farIdx = -1, farDist = -1
      for (let i = 0; i < pool.length; i++) {
        if (pool[i].dist > farDist) { farDist = pool[i].dist; farIdx = i }
      }
      if (farIdx >= 0 && farDist > evictMinDist && farDist > dist + evictMargin) {
        evict.push(pool[farIdx].car)
        pool.splice(farIdx, 1)
      } else {
        break
      }
    }
    inFlight++
    wake.push(car)
  }
  return { wake, evict }
}

/** Where along a line a distance is, and which way it runs there. */
function along(p: ArrayLike<number>, cum: ArrayLike<number>, s: number, into: { x: number; z: number; tx: number; tz: number }): number {
  const n = cum.length
  if (n < 2) { into.x = p[0]; into.z = p[1]; into.tx = 1; into.tz = 0; return 0 }
  if (s <= 0) { into.x = p[0]; into.z = p[1]; seg(p, 0, into); return 0 }
  if (s >= cum[n - 1]) { into.x = p[2 * n - 2]; into.z = p[2 * n - 1]; seg(p, n - 2, into); return n - 2 }
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m }
  const f = (s - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo])
  into.x = p[2 * lo] + (p[2 * hi] - p[2 * lo]) * f; into.z = p[2 * lo + 1] + (p[2 * hi + 1] - p[2 * lo + 1]) * f
  seg(p, lo, into)
  return lo
}
function seg(p: ArrayLike<number>, i: number, into: { tx: number; tz: number }) { const dx = p[2 * i + 2] - p[2 * i], dz = p[2 * i + 3] - p[2 * i + 1], l = Math.hypot(dx, dz) || 1; into.tx = dx / l; into.tz = dz / l }
function line(flat: readonly number[], from: number): { p: Ring; cum: Ring; len: number } {
  const n = (flat.length - from) >> 1, p = new Float64Array(n * 2), cum = new Float64Array(n)
  for (let i = 0; i < n * 2; i++) p[i] = flat[from + i]
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1])
  return { p, cum, len: cum[n - 1] }
}

/** A line from a life square's road record (sf/life.py: x, z pairs in cells from `from` on), with its running length. */
export const lifeLine = line

// ── Lanes and a race's grid (#704) ──
// One owner for where a lane runs: the street's traffic drives these offsets, and a race's grid stands in them.

/** A lane's width, cells (3.3 m). */
export const LANE_CELLS = 33
/** A directed road as lanes and grids read it: its line in cells and the way it is drawn (sf/life.py's roads). */
export interface LaneRoad {
  readonly key: string; readonly way: number; readonly a: number; readonly b: number
  readonly lanes: number; readonly flags: number; readonly p: Ring; readonly cum: Ring; readonly len: number
}
/**
 * How far right of a road's drawn line (cells, + to the right of travel) lane `lane`'s middle runs: a one-way road's
 * lanes straddle its line, a two-way road's half (one directed road a way) lies wholly right of it; `railShift` moves
 * them clear of an oncoming streetcar's rails (`railShiftFor`).
 */
export function laneOffset(lanes: number, flags: number, lane: number, railShift: number): number {
  return (flags & 1 ? (lane - (lanes - 1) / 2) * LANE_CELLS : (lane + 0.5) * LANE_CELLS) + railShift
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

/**
 * Aligns a parked-car slot against nearby ground-level roads: flips any slot facing opposite its closest parallel
 * one-way carriageway, drops unmapped motorway/ramp slots, and drops unmapped left-side slots on divided-boulevard
 * center medians (e.g. Van Ness Ave BRT) where an opposing carriageway of the same class lies across the median.
 */
export function alignParkedSlot(
  px: number,
  pz: number,
  yaw: number,
  mapped: boolean,
  roadsNear: Iterable<ParkSlotRoad>,
): { keep: boolean; yaw: number } {
  const fx = Math.cos(yaw), fz = Math.sin(yaw)
  let bestD2 = 14401 // 120^2 cells (12 m)
  let found = false
  let bestOneWay = false
  let bestUx = 0, bestUz = 0, bestDot = 0, bestWay = 0, bestRight = 0
  let bestHw: string | undefined
  for (const r of roadsNear) {
    if ((r.layer ?? 0) !== 0 || r.bridge || r.tunnel) continue
    const p = r.p
    const oneway = (r.flags & 1) !== 0
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az
      const l2 = dx * dx + dz * dz
      if (l2 < 1) continue
      const l = Math.sqrt(l2), ux = dx / l, uz = dz / l
      const par = fx * ux + fz * uz
      if (Math.abs(par) < 0.9) continue
      const t = Math.max(0, Math.min(l, (px - ax) * ux + (pz - az) * uz))
      const qx = ax + ux * t - px, qz = az + uz * t - pz
      const d2 = qx * qx + qz * qz
      if (d2 > 14400) continue
      if (d2 < bestD2 - 1 || (Math.abs(d2 - bestD2) <= 1 && bestOneWay && !oneway)) {
        found = true
        bestD2 = d2
        bestOneWay = oneway
        bestUx = ux
        bestUz = uz
        bestDot = par
        bestWay = r.way
        bestHw = r.highway
        bestRight = (px - ax) * -uz + (pz - az) * ux
      }
    }
  }
  if (!found) return { keep: true, yaw }
  if (!mapped) {
    if (bestHw === 'motorway' || bestHw === 'motorway_link' || bestHw === 'trunk_link') return { keep: false, yaw }
    if (bestOneWay && (bestHw === 'trunk' || bestHw === 'primary') && bestRight < -15) {
      const lx = bestUz, lz = -bestUx
      for (const r of roadsNear) {
        if ((r.layer ?? 0) !== 0 || r.bridge || r.tunnel || r.way === bestWay || r.highway !== bestHw) continue
        const p = r.p
        for (let i = 0; i + 3 < p.length; i += 2) {
          const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az
          const l2 = dx * dx + dz * dz
          if (l2 < 1) continue
          const l = Math.sqrt(l2), ux = dx / l, uz = dz / l
          if (bestUx * ux + bestUz * uz > -0.85) continue
          const t = Math.max(0, Math.min(l, (px - ax) * ux + (pz - az) * uz))
          const vx = ax + ux * t - px, vz = az + uz * t - pz
          if (vx * lx + vz * lz > 10 && vx * vx + vz * vz <= 57600) return { keep: false, yaw }
        }
      }
    }
  }
  if (bestOneWay && bestDot < -0.9) return { keep: true, yaw: Math.atan2(-fz, -fx) }
  return { keep: true, yaw }
}

/** How far a place is from a line of x, z pairs (cells). */
export function offLine(line: ArrayLike<number>, x: number, z: number): number {
  let best = Infinity
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i], az = line[i + 1], dx = line[i + 2] - ax, dz = line[i + 3] - az, l2 = dx * dx + dz * dz || 1
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)), px = ax + dx * t - x, pz = az + dz * t - z
    best = Math.min(best, px * px + pz * pz)
  }
  return Math.sqrt(best)
}
// ── A race's line on the street (#704 Gate 3) ──
// What the street's own traffic does round a race's line (`raceTraffic`): the roads along it, its junctions, its wrecks.

/** A race's line (x, z cells, in order) with its segments bucketed by RACE_LINE_BUCKET cells. */
export interface RaceLine { readonly p: Float64Array; readonly buckets: Map<number, number[]> }
const RACE_LINE_BUCKET = 400
const raceBucket = (bx: number, bz: number) => (bx + 32768) * 65536 + (bz + 32768)
/** Cells from a race's line within which a road runs along it: its racing line stands up to a lane (3.3 m) right of the drawn line. */
export const RACE_ROAD_REACH = 50
/** Cells from a racer (the player or a race's car) within which a junction on the line is marshalled: 150 m, four seconds at race pace. */
export const RACE_MARSHAL_REACH = 1500
/** Cells either side of the line within which a wreck stands in the race's way: half a car's length and the race's lane. */
export const RACE_WRECK_LINE = 45
/** Seconds a wreck in a race's way stands still before it is shoved aside, and seconds after that before it is cleared. */
export const RACE_WRECK_REST = 1, RACE_WRECK_CLEAR = 2.5
/** Seconds a street car near a racer may stand in a queue behind queued cars before it goes (#704 Gate 3: a ring of queued cars at Columbus and Chestnut, a five-way with lights, held the pilot for 290 s). */
export const RACE_GRIDLOCK_S = 20
/** Seconds a street car crossing a race's line waits at a marshalled junction before the junction's own rules take it again. */
export const RACE_MARSHAL_WAIT_S = 15
/** Cells a second a wreck in the race's way is shoved aside at: a slide of two or three metres towards the nearer side. */
export const RACE_WRECK_SHOVE = 80

export function raceLineIndex(line: ArrayLike<number>): RaceLine {
  const p = Float64Array.from(line), buckets = new Map<number, number[]>()
  for (let i = 0; i + 3 < p.length; i += 2) {
    const x0 = Math.floor(Math.min(p[i], p[i + 2]) / RACE_LINE_BUCKET), x1 = Math.floor(Math.max(p[i], p[i + 2]) / RACE_LINE_BUCKET)
    const z0 = Math.floor(Math.min(p[i + 1], p[i + 3]) / RACE_LINE_BUCKET), z1 = Math.floor(Math.max(p[i + 1], p[i + 3]) / RACE_LINE_BUCKET)
    for (let bx = x0; bx <= x1; bx++) for (let bz = z0; bz <= z1; bz++) {
      const k = raceBucket(bx, bz), list = buckets.get(k)
      if (list) list.push(i); else buckets.set(k, [i])
    }
  }
  return { p, buckets }
}

/**
 * The nearest point of a race's line to (x, z) within `reach` cells: into `out` its distance, the side (cells, + right
 * of the line's way) and the line's way there. False when no point of it is that near.
 */
export function raceLineNear(l: RaceLine, x: number, z: number, reach: number, out: { d: number; side: number; tx: number; tz: number }): boolean {
  const p = l.p
  let best = reach
  let found = false
  for (let bx = Math.floor((x - reach) / RACE_LINE_BUCKET); bx <= Math.floor((x + reach) / RACE_LINE_BUCKET); bx++) for (let bz = Math.floor((z - reach) / RACE_LINE_BUCKET); bz <= Math.floor((z + reach) / RACE_LINE_BUCKET); bz++) {
    for (const i of l.buckets.get(raceBucket(bx, bz)) ?? []) {
      const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az, l2 = dx * dx + dz * dz
      if (l2 < 1e-6) continue
      const u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)), d = Math.hypot(ax + u * dx - x, az + u * dz - z)
      if (d > best) continue
      const len = Math.sqrt(l2)
      best = d; found = true
      out.d = d; out.tx = dx / len; out.tz = dz / len; out.side = ((x - ax) * -dz + (z - az) * dx) / len
    }
  }
  return found
}

/**
 * What a race does with a woken wreck (#704 Gate 3; a robotaxi van lay across a crosswalk on the line for 34 s at
 * Gate 2): one out of the race's way is kept; one in it that has stood RACE_WRECK_REST seconds is shoved aside
 * (`asideS` null: not yet), and one still in the way RACE_WRECK_CLEAR seconds after that is cleared.
 */
export function raceWreckRule(restS: number, asideS: number | null, inWay: boolean): 'keep' | 'aside' | 'clear' {
  if (!inWay) return 'keep'
  if (asideS === null) return restS >= RACE_WRECK_REST ? 'aside' : 'keep'
  return asideS >= RACE_WRECK_CLEAR ? 'clear' : 'keep'
}

/** Streetcar rails within this many cells of lane 0's middle push the lanes over (#72). */
const RAIL_CLEAR = 28
/**
 * Cells a road's lanes move right so lane 0 stays `RAIL_CLEAR` from oncoming streetcar rails (`tram`: each line's
 * x, z pairs in cells), at most 35 (#72). Squares built since carry the shift in their lines and come out 0.
 */
export function railShiftFor(r: Pick<LaneRoad, 'lanes' | 'flags' | 'p' | 'cum' | 'len'>, tram: readonly { readonly p: ArrayLike<number> }[]): number {
  const base0 = (r.flags & 1 ? (0 - (r.lanes - 1) / 2) * LANE_CELLS : 0.5 * LANE_CELLS)
  const S0 = { x: 0, z: 0, tx: 0, tz: 0 }
  let need = 0
  for (let s = 0; s <= r.len; s += Math.max(40, r.len / 4)) {
    along(r.p, r.cum, s, S0)
    const lx = S0.x - S0.tz * base0, lz = S0.z + S0.tx * base0
    for (const l of tram) {
      for (let i = 0; i + 3 < l.p.length; i += 2) {
        const ax = l.p[i], az = l.p[i + 1], bx = l.p[i + 2] - ax, bz = l.p[i + 3] - az
        if (Math.min(ax, ax + bx) - 60 > lx || Math.max(ax, ax + bx) + 60 < lx || Math.min(az, az + bz) - 60 > lz || Math.max(az, az + bz) + 60 < lz) continue
        const l2 = bx * bx + bz * bz
        if (l2 < 1) continue
        const len = Math.sqrt(l2)
        if ((S0.tx * bx + S0.tz * bz) / len > -0.9) continue
        const t = Math.max(0, Math.min(1, ((lx - ax) * bx + (lz - az) * bz) / l2))
        const d = Math.hypot(lx - ax - bx * t, lz - az - bz * t)
        if (d < RAIL_CLEAR) need = Math.max(need, RAIL_CLEAR - d)
      }
    }
  }
  return Math.min(35, need)
}
/**
 * Where a point lies on a road: the distance along its line (`s`, cells) of the nearest point, the signed distance
 * right of it (`right`), and the way the line runs there.
 */
export function onLine(r: Pick<LaneRoad, 'p' | 'cum'>, x: number, z: number): { s: number; right: number; d: number; tx: number; tz: number } {
  const p = r.p, n = r.cum.length
  let best = Infinity, bs = 0, br = 0, btx = 1, btz = 0
  for (let i = 0; i + 1 < n; i++) {
    const ax = p[2 * i], az = p[2 * i + 1], dx = p[2 * i + 2] - ax, dz = p[2 * i + 3] - az
    const l2 = dx * dx + dz * dz
    if (l2 < 1e-9) continue
    const l = Math.sqrt(l2)
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2))
    const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz)
    if (d < best) { best = d; bs = r.cum[i] + l * t; btx = dx / l; btz = dz / l; br = (x - px) * -btz + (z - pz) * btx }
  }
  return { s: bs, right: br, d: best, tx: btx, tz: btz }
}
/**
 * The directed road a car at (x, z) cells heading (hx, hz) is on: among `roads`, those running within 60 degrees of
 * the heading, the one whose carriageway (its lanes, `offset` of the first and last) the point is in or nearest,
 * within `reach` cells. Where none runs that way (a one-way street raced the wrong way), the carriageway nearest of
 * those running against it, said by `against`. Null when there is neither.
 */
export function roadUnder<R extends LaneRoad>(roads: Iterable<R>, x: number, z: number, hx: number, hz: number, offset: (r: R, lane: number) => number, reach = 250): { road: R; s: number; right: number; against: boolean } | null {
  const hl = Math.hypot(hx, hz) || 1
  const pickWay = (way: 1 | -1) => {
    let pick: R | null = null, pickOut = Infinity, pickD = Infinity, pickS = 0, pickRight = 0
    for (const r of roads) {
      const at = onLine(r, x, z)
      if (at.d > reach + r.lanes * LANE_CELLS) continue
      if (way * (at.tx * hx + at.tz * hz) / hl < 0.5) continue
      const lo = offset(r, 0) - LANE_CELLS / 2, hi = offset(r, r.lanes - 1) + LANE_CELLS / 2
      const out = at.right < lo ? lo - at.right : at.right > hi ? at.right - hi : 0
      if (out > reach) continue
      if (out < pickOut || (out === pickOut && at.d < pickD)) { pick = r; pickOut = out; pickD = at.d; pickS = at.s; pickRight = at.right }
    }
    return pick ? { road: pick, s: pickS, right: pickRight, against: way < 0 } : null
  }
  return pickWay(1) ?? pickWay(-1)
}
/**
 * The road a car comes along into `r`: of the roads ending where `r` begins (`into`), not `r` turned round, the same
 * way's (OSM way) if there is one, else the one that runs straightest on, if within 45 degrees. Null otherwise. With
 * `onward`, the road it goes on along out of `r` instead.
 */
export function roadBefore<R extends LaneRoad>(r: R, into: Iterable<R>, onward = false): R | null {
  const P = { x: 0, z: 0, tx: 0, tz: 0 }, Q = { x: 0, z: 0, tx: 0, tz: 0 }
  along(r.p, r.cum, onward ? r.len : 0, Q)
  let pick: R | null = null, best = 0.7
  for (const c of into) {
    if ((onward ? c.a !== r.b : c.b !== r.a) || (c.way === r.way && c.a === r.b && c.b === r.a)) continue
    along(c.p, c.cum, onward ? 0 : c.len, P)
    const straight = P.tx * Q.tx + P.tz * Q.tz + (c.way === r.way ? 1 : 0)
    if (straight > best) { best = straight; pick = c }
  }
  return pick
}
/** A place on a race's grid: where a car stands (cells), which way it faces (radians, as cars' `heading`: the angle of
 * its direction from +x), and the road, lane and distance along it. */
export interface GridSlot { x: number; z: number; heading: number; road: string; lane: number; s: number }
/** Cells between rows of a race's grid (9 m: a car and a half), and the least a slot keeps from its road's ends, inside
 * which it would stand in the junction. */
export const GRID_ROW = 90
export const GRID_END = 60
/** A grid car's footprint (cells): half the coupe's 4.6 m by 1.9 m, with 30 cm to spare all round. */
export const GRID_HALF_L = 26, GRID_HALF_W = 12.5
/** The kind of the ground's top that is carriageway (kinds.rs ASPHALT; `top_at` & 15). */
export const ASPHALT_TOP = 6
/** Whether every corner and side of a grid car's footprint at (x, z) cells, facing `heading`, is carriageway by
 * `road(x, z)` (the page: the core's `top_at` is asphalt there, kerbs and medians being paving). */
export function footprintOn(x: number, z: number, heading: number, road: (x: number, z: number) => boolean): boolean {
  const fx = Math.cos(heading), fz = Math.sin(heading)
  for (const a of [-1, 0, 1]) for (const b of [-1, 1]) {
    const px = x + fx * GRID_HALF_L * a - fz * GRID_HALF_W * b, pz = z + fz * GRID_HALF_L * a + fx * GRID_HALF_W * b
    if (!road(px, pz)) return false
  }
  return true
}
/**
 * A race's grid on the street (#704): `n` slots from the front, at `s0` along `start`, back the way the race comes.
 * Cars stand in the middle of lanes (`offset`, the street's own `laneOff`) whose footprint is all carriageway
 * (`clear`: the page asks the built surface, as a kerb or a median may lie inside a lane the map draws), never within
 * `GRID_END` of a road's end (in the junction), and at least most of a row (`GRID_ROW`) behind the car ahead in the
 * same lane. Where two lanes are clear, cars take them by turns, each half a row behind the one before; where one is,
 * single file a row apart; where none is, the grid moves back half a row and asks again. A grid longer than its road
 * goes on down the road before it (`before`). `against`: the race runs against the road's way (a one-way street raced
 * the wrong way), so "back" is on along the road (`before` gives the road after) and the cars face against it. Fewer
 * than `n` slots when the roads run out.
 */
export function laneGrid<R extends LaneRoad>(start: R, s0: number, n: number, offset: (r: R, lane: number) => number, before: (r: R) => R | null, against = false, clear: (x: number, z: number, heading: number) => boolean = () => true): GridSlot[] {
  const out: GridSlot[] = []
  const P = { x: 0, z: 0, tx: 0, tz: 0 }
  // The roads the grid stands on, front first: `top` is the foremost usable distance into each (from the end it is
  // entered by), `head` how far behind the grid's front that point is (stretches inside junctions are not counted).
  const chain = [{ road: start, top: Math.max(0, Math.min(against ? start.len - s0 : s0, start.len - GRID_END) - GRID_END), head: 0 }]
  let back = 0, k = 0, turn = 0
  for (let tries = 0; out.length < n && tries < n * 24; tries++) {
    for (;;) {
      const c = chain[k]
      if (back - c.head <= c.top) break
      if (k + 1 === chain.length) {
        const prev = chain.length < 16 ? before(c.road) : null
        if (!prev) return out
        chain.push({ road: prev, top: Math.max(0, prev.len - 2 * GRID_END), head: c.head + c.top })
      }
      k++
      back = Math.max(back, chain[k].head)
    }
    const c = chain[k], r = c.road
    const into = GRID_END + c.top - (back - c.head)
    const s = against ? r.len - into : into
    along(r.p, r.cum, s, P)
    const heading = Math.atan2(P.tz, P.tx) + (against ? Math.PI : 0)
    let placed: GridSlot | null = null, open = 0
    for (let j = 0; j < r.lanes; j++) {
      const lane = (turn + j) % Math.max(1, r.lanes)
      const off = offset(r, lane), x = P.x - P.tz * off, z = P.z + P.tx * off
      if (!clear(x, z, heading)) continue
      open++
      if (placed) continue
      let room = true
      for (const g of out) if (g.road === r.key && g.lane === lane && Math.abs(g.s - s) < GRID_ROW * 0.9) room = false
      if (room) placed = { x, z, heading, road: r.key, lane, s }
    }
    if (placed) { out.push(placed); turn = placed.lane + 1 }
    back += placed && open >= 2 ? GRID_ROW / 2 : placed ? GRID_ROW : GRID_ROW / 2
  }
  return out
}

/** High-speed clean close pass past a street vehicle (speed in km/h, lateral clearance in metres, world position in cells). */
export interface NearMiss { speedKmh: number; clearance: number; at: [number, number, number] }
/** Contact between a living vehicle and a street vehicle (speed in cells/s, normalised force 0..1, ridden flag and striker thing id). */
export interface StreetCrash { at: [number, number, number]; speed: number; force: number; car: string; carId?: number; emergency?: EmergencyKind; woke: boolean; ridden: boolean; thingId?: number }
/** A nearby traffic vehicle honking back in response to the player's horn or a stuck robotaxi. */
export interface TrafficHorn { at: [number, number, number]; pitch: number; annoyed: boolean }
/** A frustrated pedestrian yelling at a stuck robotaxi blocking traffic. */
export interface CrowdShout { service: string; serviceName: string; name: string; text: string; at: [number, number, number] }

export type { StreetCarHit }

export interface Street {
  /** The people to draw, for people.ts `from`. Omit `seconds` to evaluate at the current sim clock without advancing it. */
  folk(view: View, seconds?: number): readonly Person[]
  /** Read-only snapshot of the people evaluated on the latest `folk()` pass (zero simulation or clock side effects). */
  readonly people: readonly Person[]
  /** Drives, parks and draws the vehicles: once a frame, before the pieces are drawn. */
  frame(dt: number, view: View): void
  /**
   * Sleeping cars of a mesh model drawn as their hero mesh this frame (street-mesh.ts, `?streetMesh=1`, #584), posed
   * from the street's state, for main.ts `prepareHero`; their voxel looks are left out of the colour passes. Call
   * after `frame`. `meshWheels` are their wheels, for wheels.ts.
   */
  meshCars(view: View): readonly StreetMeshCar[]
  meshWheels(): readonly WheelVehicle[]
  /** Every car of model `id` drawn now, asleep or alive, as husk-car.ts poses it (#961 dev view, `?huskCar=`). */
  huskCars(id: string, out: HuskCarPose[]): HuskCarPose[]
  /** Everything as it was: the traffic begins again, every parked car is back at its kerb. */
  reset(): void
  /** Intersects sleeping, driving, or landing street vehicle OBBs along `(from, dir)` within `maxDist` cells. */
  raycast(from: readonly number[], dir: readonly number[], maxDist: number): StreetCarHit | null
  /** Applies a weapon hit (rifle, rocket, laser, cannon) to a street vehicle, waking or jolting it visibly. */
  hitCar(carId: number, at: readonly number[], dir: readonly number[], weapon: 'rifle' | 'rocket' | 'laser' | 'cannon', normal?: readonly number[]): boolean
  /** Returns the street vehicle id, kind, and emergency class for a living `Thing.id`, or null if not owned by street life. */
  carOfThing(thingId: number): { id: number; kind: Car['kind']; emergency?: EmergencyKind } | null
  /** Builds a `CarEntryTarget` for an already-awake street `Thing` (preserving occupant/ejection state for AI-driven cruisers), or null. */
  entryTargetForThing?(thing: Thing): CarEntryTarget | null
  /** Callback fired on a high-speed clean close pass (> 65 km/h within ~2.0 m lateral clearance, 3 s per-car cooldown). */
  onNearMiss?: (info: NearMiss) => void
  /** What is in sight: people and vehicles within `r` cells of a point (both counted on the ground plan) and in the eye's view. */
  count(view: View, r?: number): { people: number; peopleSeen: number; parked: number; traffic: number; cable: number; tram: number; bus: number; trolley: number; van: number; truck: number; robotaxi: number; robotaxiStuck: number; vehiclesSeen: number; living: number; waiting: number; crossingRed: number; crossingLights: number; craters: number; blockedRoads: number; parkedInLane: number; signStops: number; parkedInLaneNow: number; heads: number; headsShown: number; headsLit: Record<string, number> }
  /** Autonomous robotaxi services, stations, stuck-incident & crowd-reaction inspection and deterministic test triggers. */
  readonly robotaxis: {
    readonly services: { id: string; name: string; badge: string; station: string }[]
    readonly stations: { serviceId: string; serviceName: string; name: string; cx: number; cz: number; visit: readonly [number, number]; bays: number; occupied: number; exiting: number; entering: number; arrivals: number; departures: number; shown: boolean }[]
    readonly stuck: { id: number; serviceId: string; serviceName: string; kind: 'intersection' | 'narrow'; x: number; y: number; z: number; heading: number; pitch: number; age: number; hazardOn: boolean; hazardPhase: number }[]
    readonly reactions: { honks: number; shouts: number; filmers: number; yellers: number }
    triggerStuck(kind?: 'intersection' | 'narrow', serviceId?: string): { id: number; serviceId: string; serviceName: string; kind: 'intersection' | 'narrow'; x: number; y: number; z: number; heading: number } | null
  }
  /** Whether `(x, z)` with half-width `half` (cells) intrudes into any streetcar or cable-car track envelope. */
  inTrack(x: number, z: number, half?: number): boolean
  /**
   * The roads near a place, for a driver to follow (the checks): those whose middle is within `r` cells of (x, z) and
   * half their length, in the order they were loaded, each new one probed for clearance. Given a `probes` budget (the
   * chase driver), only the road grid's squares the reach covers are looked over, nearest first, so only roads with a
   * part in that square come back, and at most `probes` new roads are probed: the rest come back with `open: null`
   * and a later ask probes them (a road whose land is not loaded yet comes back closed, and is probed again after a
   * second). With a budget the records are the street's own, kept current at each ask: read them, do not change them.
   */
  roads(x: number, z: number, r: number, probes?: number): RoadView[]
  /** What the last `roads()` ask did (the checks): the roads it looked at in the grid, the new roads it probed, and those it left unknown. */
  readonly roadAsk: { readonly scanned: number; readonly probed: number; readonly unknown: number }
  /** Vehicles near a place: where each stands, which way it heads, and what it is (`id` is its own for as long as it is there). */
  /**
   * What a woken street car is, to be made again (#711, save.ts `CarKind` 'street'): its model's id, its paint variant
   * (-1 its base), its name, and the paint word its body is drawn in (the first of its look's paint). Null for a thing
   * that is not one of the street's cars.
   */
  carOf(thing: Thing): { model: string; paint: number; name: string; coat?: number; emergency?: EmergencyKind } | null
  cars(x: number, z: number, r: number): { id: number; kind: Car['kind']; model: string; service: string; x: number; y: number; z: number; heading: number; name: string; v: number; living: boolean; wait: string; stuck: number }[]
  /** Snapshot within `r` cells of vehicle centers or, with `extent`, their circumscribed footprints. */
  snapshot(x: number, z: number, r: number, distance?: 'extent'): { id: number; kind: Car['kind']; model: string; modelId: string; name: string; x: number; y: number; z: number; heading: number; v: number; long: number; wide: number; road: string; lane: number; s: number; wait: string; waitReason?: 'obstruction-no-bypass'; stuck: number; blocked: boolean; living: boolean; emergency?: EmergencyKind; racer?: boolean; archetype?: string; laneShift?: number; sirenYieldShift?: number }[]
  /** Lightweight zero-alloc query of active police traffic/driven vehicles within `r` cells. */
  policeCars(x: number, z: number, r: number, out?: { id: number; x: number; y: number; z: number; heading: number; v: number }[]): readonly { id: number; x: number; y: number; z: number; heading: number; v: number }[]
  /** Zero-alloc horizontal OBB pushout for an on-foot player against unwoken/unlanded street vehicles. */
  pushOutFoot(x: number, y: number, z: number, radius?: number, out?: [number, number, number]): [number, number, number] | null
  /** Traffic AI telemetry counters (#164 Phase 3A). */
  trafficAiStats(): TrafficAiStats
  /**
   * City routing for traffic the game steers (guide/macro-routing.md): off until `load` has read the junction graph.
   * `route` sends a traffic car (an id from `spawnEmergency` or `cars`) to the junction nearest a place (cells), planning
   * as `archetype` (default `emergency` for an emergency vehicle, else `commuter`; police chasing use `interceptor`);
   * false when routing is off, the car is not driving here or there is no way. Calling it again re-aims the car. The
   * car follows the route at junctions and is replanned round craters, clogs and detours; at the goal local driving has
   * it again. `clear` hands it back at once.
   */
  readonly macro: {
    readonly ready: boolean
    /** Asks for the junction graph once (a race starting) and builds the router: `ready`, `off` (this realm has no
     * graph) or `failed` (it could not be fetched or read; asking again tries again). Calls while it loads share it. */
    load(): Promise<'ready' | 'off' | 'failed'>
    route(carId: number, toX: number, toZ: number, archetype?: MacroArchetype): boolean
    clear(carId: number): void
    stats(): StreetMacroStats
    /** The junction graph's router the street drives by, once it is loaded: craters added to it are the ones its cars go round. */
    readonly router: JunctionRouter | null
  }
  /** Crowd AI telemetry counters (WASM ORCA/RVO2, panic flow fields, divergent roles & rain shelter, #164). */
  crowdAiStats(): CrowdAiStats
  /** Spawns an emergency vehicle (`police` | `ambulance`) with active siren cone and roof flashers (#164 Phase 3A). */
  spawnEmergency(opts?: { kind?: EmergencyKind; at?: readonly [number, number]; siren?: boolean; roadKey?: string; lane?: number; s?: number; hidden?: boolean; minDist?: number }): { id: number; kind: EmergencyKind; x: number; y: number; z: number; heading: number; road: string; sirenActive: boolean } | null
  /**
   * A race's rival (features/racing.ts): a car put on the road under `at` (cells) that runs within 60 degrees of
   * `heading` (radians, as `cars` has it), in `lane` or the lane `at` is in, wearing paint `paint` (an index into its
   * model's colours, -1 its own), driving on at the speed `pace` last told it and through lights and stop signs with a
   * siren's caution. The street never retires a race's car while it can be seen: it lets it go only out of sight or out
   * of its reach (`where` then says false). `hidden`: only in the street's reach and out of sight (a rival coming back
   * to the street). Null where no road here runs that way or is open, no car model is ready, or, with `hidden`, where
   * it would be seen, out of reach, or the lane is taken. `road`, `lane` and `s`: a place the street gave (a `racerGrid` slot), taken as it is.
   * `model`: the kept model it is (the coupe when not said); null while that model is not ready, never another.
   * `emergency`: it runs as one (siren and flashers, traffic yields). `line` (x, z cells): at each junction it takes
   * the road that keeps nearest the line (the intro's pack on its route, #712), unless the macro router steers it.
   * `speed` (cells a second): it starts at that speed and holds it until `pace` says otherwise (0, standing, when not said).
   */
  spawnRacer(opts: { at: readonly [number, number]; heading: number; road?: string; lane?: number; s?: number; layer?: number; paint?: number; variant?: string; hidden?: boolean; model?: string; emergency?: EmergencyKind; line?: ArrayLike<number>; speed?: number }): { id: number; x: number; y: number; z: number; heading: number; road: string; paints: number } | null
  /**
   * Makes a race's car (`spawnRacer`) a body the game drives (#712: the intro's police, driven by the core's pilot):
   * it comes to life where it is, going as it goes, with its look's hero (its livery, light bar and strobes), and is
   * the game's from then on: the street draws, strikes and counts it (`snapshot`, `where`) but no longer drives it or
   * puts it to sleep. Resolves with the body (null when the car is gone or cannot live), once it stands on the road.
   */
  drive(carId: number): Promise<Thing | null>
  /**
   * A car the game drives (`drive`) made where the street has no road (#712: the life squares leave parts of the Bay
   * Bridge's west span out): `at` its place on the road's top (cells), `heading` as `cars` has it, going `speed`.
   * `hidden`: only out of sight. It is not traffic at any moment; until it lives it is drawn standing. Null where it
   * cannot be made (the model not ready, or it would be seen).
   */
  spawnDriven(opts: { at: readonly [number, number, number]; heading: number; model: string; variant?: string; emergency?: EmergencyKind; speed?: number; hidden?: boolean }): { id: number; body: Promise<Thing | null> } | null
  /** Gives a driven car (`drive`) back to the street as a wreck: let go and put away out of reach, as a crash's are. */
  release(carId: number): boolean
  /**
   * A race's grid (features/racing.ts): `n` slots back from `at` (cells) on the street's roads running within 60
   * degrees of `heading` (radians, as `cars` has it), each in a lane whose footprint is all asphalt (`laneGrid`). `against`
   * when the road under `at` is one-way the other way (the grid faces the race's way on it, and no street car can stand
   * there). Null until the street holds every square near it and the ground under the grid is made.
   */
  racerGrid(at: readonly [number, number], heading: number, n: number): { slots: GridSlot[]; against: boolean } | null
  /**
   * Holds the street's own traffic off a race's grid and the road ahead of it (`ahead` cells) from now until it is
   * called with null: cars on it now are taken off (the race has just put the player there), none is made on it, none
   * turns onto it or into a junction on it. A race's cars and routed cars are not held. Returns the roads held.
   */
  holdGrid(grid: { slots: readonly GridSlot[]; against: boolean; ahead: number } | null): readonly string[]
  /**
   * Holds the street's own traffic off every road under a stretch of a line (x, z cells, a point at least every 20 m;
   * `layers` the street-graph layer at each point, so the street under a deck is not held) from now until it or
   * `holdGrid` is called with null (#712, the intro's route while the K3 is driven for the player): those on it now go
   * (but those in sight within 400 m, which would be seen to go: called again as the eye goes on, it takes them then),
   * none is made on it, and none turns onto it (those on a road into it wait at its end). Following the graph from
   * road to road, as `holdGrid` does, stopped at a fork of the I-80 interchange. Returns the roads held.
   */
  holdLine(line: ArrayLike<number> | null, layers?: ArrayLike<number>): readonly string[]
  /**
   * The street's own traffic while a race runs (features/racing.ts, from the grid until the race is cleared; null lets
   * it go), #704: traffic stays a hazard the player can read, never a wall. `density` (0 to 1, the menu's Traffic) scales
   * how many cars the street makes. The tunnels on `line` (the racing line, x, z cells) and the roads that lead only into
   * them are held as `holdGrid` holds a grid's roads, for the whole race: a bore has no way round, so its own cars are
   * kept out, and those in it now go where they are out of sight. No robotaxi stages a freeze (one frozen now drives
   * on), a race's car is not woken into a wreck by a crash (it is struck as a bus is), and a wreck goes a second after
   * it was last in sight, not 180 m away. Returns the roads held.
   */
  raceTraffic(race: { line: ArrayLike<number> | null; density: number } | null): readonly string[]
  /** Tells a race or emergency car what speed to hold (cells a second, or null to restore normal traffic pace). False when that car is no longer driving here. */
  pace(carId: number, cellsPerSecond: number | null): boolean
  /** Switches an emergency vehicle's siren and roof strobes on or off. False when that car is not found. */
  setSiren(carId: number, active: boolean): boolean
  /** Whether a kept model is in and ready to put on the road (`spawnRacer` `model`). */
  hasModel(id: string): boolean
  /** Takes a car the game put on the road (a racer, an emergency vehicle) off it at once. False when it was not there. */
  remove(carId: number): boolean
  /** Where a driving car is, into `out`: x, y, z (cells), heading (radians, as `cars` has it) and speed (cells a second). False when it is not driving here. A driven car (`drive`) is where its body is (y its middle). */
  where(carId: number, out: Float64Array): boolean
  /** Recent pedestrian near-miss reaction cues readable by street/HUD/sound (#164 Phase 3A). */
  readonly nearMissCues: readonly PedestrianNearMissCue[]
  /** Deterministic xorshift32 PRNG state for traffic replay. */
  rng: number
  /** Seconds from now on the clock people walk by until a cable car is nearest a place, and how near it comes (cells); null with no line. */
  cable(x: number, z: number): { in: number; near: number } | null
  /** Off, nothing of street life is worked out or drawn (for timing what it costs). */
  enabled: boolean
  /** Pre-warms location-independent vehicle models, smooth faces and robotaxi domes off-thread before landing. */
  prewarm(): void
  /** Pre-fetches the street-life graph squares around `(x, z)` cells ahead of arrival. */
  warmAt(x: number, z: number): void
  /** Appends active street-vehicle lights (traffic, robotaxis, trams, cable cars) to the shared GPU local-light sink. */
  lights(sink: LocalLightSink): void
  /** One of every kept vehicle side by side, `gap` cells apart (22), standing still, all facing a heading (radians) with their fronts on a line through a place (cells) and the row going off to their left: for looking at them (the checks' line-up). Null clears it. */
  lineup(at: readonly [number, number] | null, heading?: number, gap?: number): string[]
  /** The library's cars that carry a detail atlas (#257, sf/detail.mjs), and those of them whose picture is held and drawn by now. */
  readonly pictured: { carry: string[]; held: string[] }
  /**
   * The rules kept, over `seconds` of the clock from now (for the checks): every cable car crossing a stop line with
   * lights, and how many of those at red; left turns on green as they crossed the line, and how many with something
   * coming the other way; the buses and trolleybuses driving, how many on their route, and the stops they served.
   */
  audit(seconds: number): { cable: { lines: number; crossings: number; red: number; amber: number; redAt: object[] }; left: { turns: number; conflicts: number }; buses: { driving: number; onRoute: number; trolleys: number; trolleysWired: number; stops: number; pieces: number } }
  /** Rules turned off, to show what each is for (the checks): left turns that wait for nobody, cable cars that pass every light. */
  rules: { yieldLeft: boolean; cableLights: boolean }
  /** What is on its way to life and which faces are made (for the checks). */
  readonly debug: unknown
  readonly red: unknown
  /** Three-Ring Multi-Tier AI LOD counts and suppression telemetry (#164). */
  readonly lod: LodStats
  trace(seed: number, times: number[]): unknown
  readonly ms: number
  /** Recorded errors from malformed life squares dropped during time-sliced ingestion (#255). */
  readonly ingestErrors: readonly { name: string; error: string }[]
  readonly squares: number
  readonly ready: boolean
  /** Roads, car models and robotaxis come so far: it changes while street life is still arriving, and stands still
   * when a fetch failed (the held loader stops waiting for `ready` then, main/local-ui.ts, #1063). */
  readonly progress: number
}

/**
 * Picks which loaded 1 km street-life squares to evict as the player drives (#255).
 * On finite-cap tiers (`Number.isFinite(cap)`), any square further than `keepMargin` (600 m on phones)
 * is always let go behind the player, and if more than `cap` remain, the furthest squares past `minEvictDist`
 * are also retired until at most `cap` are held.
 */
export function farSquaresToEvict(
  squares: readonly { name: string; d: number }[],
  opts: { cap: number; keepMargin: number; minEvictDist?: number },
): string[] {
  if (!Number.isFinite(opts.cap)) return []
  const minEvict = opts.minEvictDist ?? opts.keepMargin
  const sorted = [...squares].sort((a, b) => b.d - a.d)
  const out: string[] = []
  let left = sorted.length
  for (const s of sorted) {
    if (s.d > opts.keepMargin) {
      out.push(s.name)
      left--
    } else if (left > opts.cap && s.d > minEvict) {
      out.push(s.name)
      left--
    }
  }
  return out
}

/** A street-life square's box in cells, `[x0, z0, x1, z1]`, from its name (`<east km>_<north km>`, UTM). */
export function lifeSquareBox(name: string): [number, number, number, number] {
  const [e, n] = name.split('_').map((v) => Number(v) * 1000)
  return [(e - 500000) * 10, (4250000 - n - 1000) * 10, (e + 1000 - 500000) * 10, (4250000 - n) * 10]
}

/**
 * How far (cells) a street-life square is from where streaming looks: the nearer of the eye and the stream centre ahead
 * of a moving eye (bay.ts `streamCentre`, #651). Standing, the centre is the eye and this is the plain distance from it.
 * Loading and eviction both measure with it, so a square ahead of a fast car is fetched early and kept.
 */
export function streamSquareDistance(box: readonly number[], eyeX: number, eyeZ: number, aheadX: number, aheadZ: number): number {
  const de = Math.hypot(Math.max(box[0] - eyeX, 0, eyeX - box[2]), Math.max(box[1] - eyeZ, 0, eyeZ - box[3]))
  if (aheadX === eyeX && aheadZ === eyeZ) return de
  return Math.min(de, Math.hypot(Math.max(box[0] - aheadX, 0, aheadX - box[2]), Math.max(box[1] - aheadZ, 0, aheadZ - box[3])))
}

/** What a tier lets street life hold: `BUDGET`'s load radius and square cap. */
export interface StreetStreamBudget { readonly streetRadius: number; readonly maxStreetSquares: number }

/**
 * The street-life squares to load, nearest first: those not yet held within `streetRadius` of the eye or of the stream
 * centre ahead (`streamSquareDistance`).
 */
export function streetSquaresToLoad(names: Iterable<string>, held: (name: string) => boolean, eyeX: number, eyeZ: number, aheadX: number, aheadZ: number, budget: StreetStreamBudget): { name: string; d: number }[] {
  const near: { name: string; d: number }[] = []
  for (const name of names) {
    if (held(name)) continue
    const d = streamSquareDistance(lifeSquareBox(name), eyeX, eyeZ, aheadX, aheadZ)
    if (d <= budget.streetRadius) near.push({ name, d })
  }
  return near.sort((a, b) => a.d - b.d)
}

/**
 * The held street-life squares to let go (`farSquaresToEvict`), measured as `streamSquareDistance`: past the load
 * radius plus 150 m always, and the furthest past the cap. Over the cap a square is never dropped while it is inside the
 * load radius, so a square kept for the centre ahead is not evicted and fetched again in turn. Standing, no more than
 * the cap ever lie inside the load radius on any tier, so this is the old rule (`DRAWN + 500` cells) unchanged there.
 */
export function streetSquaresToEvict(names: Iterable<string>, eyeX: number, eyeZ: number, aheadX: number, aheadZ: number, budget: StreetStreamBudget): string[] {
  if (!Number.isFinite(budget.maxStreetSquares)) return []
  const measured: { name: string; d: number }[] = []
  for (const name of names) measured.push({ name, d: streamSquareDistance(lifeSquareBox(name), eyeX, eyeZ, aheadX, aheadZ) })
  return farSquaresToEvict(measured, { cap: budget.maxStreetSquares, keepMargin: budget.streetRadius + 1500, minEvictDist: Math.max(DRAWN + 500, budget.streetRadius) })
}

// ── City routing handed to local driving (#670, guide/macro-routing.md) ──

/** A car the game routes across the city: race-ai.ts's rival state (its route cursor, goal junction, the edge it drives
 * and its replan clock) and the driver it plans as. */
export interface MacroCar {
  readonly rival: RivalState
  archetype: MacroArchetype
  /** Reached its goal junction: local driving has it from there until it is routed again. */
  arrived: boolean
}

/** What city routing has done since it loaded. */
export interface StreetMacroStats {
  /** `off`: no junction graph given; `idle`: given, not asked for yet (`macro.load`); `loading`; `ready`; `failed`: it
   * could not be fetched or read. */
  state: 'off' | 'idle' | 'loading' | 'ready' | 'failed'
  /** Traffic cars routed now. */
  routed: number
  /** Routes planned by `route`, and replans after a crater, a clog or a detour. */
  routes: number
  replans: number
  /** Routes or replans that found no way to the goal. */
  stranded: number
  /** Junctions where the route chose the road, and those of them whose road is not in the street's own next-road list. */
  handoffs: number
  escapes: number
  /** Junctions where the route had no drivable road (not streamed here, or none open), so the local chooser drove. */
  fallbacks: number
  arrivals: number
  /** Craters fed to the router, and edges it holds as congested. */
  craters: number
  congestedEdges: number
}

/**
 * The road local driving takes for a city route at the end of `road`, or null to let the local chooser drive: the road
 * must be held here, start where `road` ends, be open and not cratered. It need not be one of `road.next`: at an escape
 * (junction-graph.ts `escape`) the route turns round or leaves by an exit the street's own list lacks, and that is
 * taken when the road itself can be driven.
 */
export function acceptMacroRoad(graph: DetourGraph, road: TrafficRoad, key: string | null): TrafficRoad | null {
  if (!key) return null
  const n = graph.getRoad(key)
  if (!n || n.a !== road.b || n.blocked) return null
  if (graph.isOpen && !graph.isOpen(n)) return null
  return n
}

/** How near (cells) a goal must be to a junction-graph edge to be routed to. */
const MACRO_GOAL_SNAP = 1500
/** A street crater closes edges within its own radius and slows those within this much more (cells) by up to `MACRO_RUBBLE_SECONDS`. */
const MACRO_CRATER_REACH = 150
const MACRO_RUBBLE_SECONDS = 6
/** How often (ms) the street's congested roads are folded into the router's per-edge congestion. */
const MACRO_CONGESTION_MS = 250
/** Congested edges tracked at once. */
const MACRO_MAX_CONGESTED = 2048

/**
 * City routes for street traffic: plans a car's route on the junction graph, hands it to local driving at each
 * junction (traffic-ai.ts `macroHandoff`), replans it after a detour, a crater or a clog ahead (race-ai.ts
 * `updateRival`, at most every `REPLAN_COOLDOWN_MS` unless the way is blocked), and keeps the router's live costs (rain,
 * craters, congestion) in step with the street. Allocation-free per frame once warm, apart from a crater coming or going.
 */
export class StreetMacro {
  readonly router: JunctionRouter
  readonly stats: Omit<StreetMacroStats, 'state' | 'routed'> = { routes: 0, replans: 0, stranded: 0, handoffs: 0, escapes: 0, fallbacks: 0, arrivals: 0, craters: 0, congestedEdges: 0 }
  private readonly graph: DetourGraph
  private readonly congested: ReadonlySet<string>
  private readonly handoffOpts: { kind: string; cache?: DetourCache; blockedSignature: string }
  private readonly craterSlot = new Map<object, number>()
  private readonly edgeOfKey = new Map<string, number>()
  private readonly congestedLen: Float32Array
  private readonly edgeStamp: Uint32Array
  private stamp = 0
  private current: Int32Array
  private previous: Int32Array
  private currentCount = 0
  private previousCount = 0
  private nextCongestionAt = -Infinity
  private readonly addCongested = (key: string): void => {
    const e = this.edgeOf(key)
    if (e < 0) return
    if (this.edgeStamp[e] !== this.stamp) {
      if (this.currentCount >= this.current.length) return
      this.edgeStamp[e] = this.stamp
      this.congestedLen[e] = 0
      this.current[this.currentCount++] = e
    }
    const r = this.graph.getRoad(key)
    if (r) this.congestedLen[e] += r.len
  }

  /** `graph` is the street's roads, `congested` the keys of its blocked and congested roads (read each frame), `cache` its detour cache. */
  constructor(router: JunctionRouter, graph: DetourGraph, congested: ReadonlySet<string>, cache?: DetourCache) {
    this.router = router
    this.graph = graph
    this.congested = congested
    this.handoffOpts = { kind: 'car', cache, blockedSignature: '' }
    const edges = router.graph.edgeCount
    this.congestedLen = new Float32Array(edges)
    this.edgeStamp = new Uint32Array(edges)
    this.current = new Int32Array(MACRO_MAX_CONGESTED)
    this.previous = new Int32Array(MACRO_MAX_CONGESTED)
  }

  /**
   * Routes a car on `road` to the junction nearest (`toX`, `toZ`), reusing `car`'s state when it has one. Null when
   * the goal is off the graph, the car's own edge cannot be told (its road ahead is not streamed) or no route exists.
   */
  plan(car: MacroCar | undefined, id: number, road: TrafficRoad, toX: number, toZ: number, archetype: MacroArchetype, nowMs: number): MacroCar | null {
    const r = this.router, g = r.graph
    const e = r.nearest(toX, toZ, MACRO_GOAL_SNAP)
    if (e < 0) return null
    const goal = r.nearT < 0.5 ? g.edgeFrom[e] : g.edgeTo[e]
    const start = macroEdgeOfRoad(this.graph, road, r)
    if (start < 0) return null
    const m = car ?? { rival: createRival(id, id), archetype, arrived: false }
    const rv = m.rival
    m.archetype = archetype
    m.arrived = false
    rv.goal = goal; rv.edge = start; rv.replan = false; rv.line = -1; rv.index = 0
    rv.readyAt = nowMs + REPLAN_COOLDOWN_MS
    const n = r.route(-1, goal, archetype, rv.route, start)
    if (n < 0) { rv.length = 0; this.stats.stranded++; return null }
    rv.length = n
    if (n === 0) m.arrived = true
    this.stats.routes++
    return m
  }

  /**
   * The road `car` takes at the end of `road`, or null for the local chooser. Inside an edge that is the one way on;
   * at a junction it is the route's next road, or the local detour's when that road is cratered or congested (and the
   * route is replanned from where the detour leads).
   */
  next(car: MacroCar, road: TrafficRoad, nowMs: number, kind: string, blockedSignature: string): TrafficRoad | null {
    const r = this.router, rv = car.rival
    const j = r.junctionOf(road.b)
    if (j < 0) return this.onward(road)
    if (car.arrived) return null
    const here = r.arrivingEdge(j, road.way, road.a)
    // Replan when asked, or when the way ahead is cratered or clogs.
    if (here >= 0) this.update(car, here, nowMs)
    const opts = this.handoffOpts
    opts.kind = kind
    opts.blockedSignature = blockedSignature
    let key = macroHandoff(this.graph, road, rv, r, this.congested, opts)
    if (rv.replan) {
      // Off the route, or its next road is blocked: replan from the edge the car is about to drive (the detour's, or
      // this junction's when the detour planner found nothing), then, from here, ask the fresh route for the road.
      const via = key ? this.graph.getRoad(key) : undefined
      this.update(car, via ? macroEdgeOfRoad(this.graph, via, r) : here, nowMs)
      if (!key && !rv.replan && rv.length > 0) key = macroHandoff(this.graph, road, rv, r, this.congested, opts)
    } else if (!key && rv.length > 0 && rv.index >= rv.length && r.graph.edgeTo[rv.route[rv.length - 1]] === j) {
      car.arrived = true
      this.stats.arrivals++
      return null
    }
    const n = acceptMacroRoad(this.graph, road, key)
    if (!n) { this.stats.fallbacks++; return null }
    this.stats.handoffs++
    if (road.next.indexOf(n.key) < 0) this.stats.escapes++
    return n
  }

  /** The car left the road the route gave it (a local detour before the junction): replan at the next junction. */
  detoured(car: MacroCar): void {
    car.rival.replan = true
  }

  /** Folds the street's weather, craters and congested roads into the router's costs; call once a frame. */
  tick(nowMs: number, rain: number, craters: readonly { readonly x: number; readonly z: number; readonly r: number }[]): void {
    this.router.rain = rain < 0 ? 0 : rain > 1 ? 1 : rain
    this.syncCraters(craters)
    if (nowMs >= this.nextCongestionAt) {
      this.nextCongestionAt = nowMs + MACRO_CONGESTION_MS
      this.syncCongestion()
    }
  }

  private update(car: MacroCar, edge: number, nowMs: number): void {
    const res = updateRival(this.router, car.rival, edge, nowMs, car.archetype)
    if (res === RIVAL_REPLANNED) this.stats.replans++
    else if (res === RIVAL_STRANDED) this.stats.stranded++
  }

  /** Inside a macro edge: the one road on that is not back the way it came, if it can be driven. */
  private onward(road: TrafficRoad): TrafficRoad | null {
    const g = this.graph
    for (let k = 0; k < road.next.length; k++) {
      const n = g.getRoad(road.next[k])
      if (!n || (n.way === road.way && n.b === road.a)) continue
      return n.blocked || (g.isOpen && !g.isOpen(n)) ? null : n
    }
    return null
  }

  /** Each street crater is a router crater for as long as it is in the list (it leaves with its square or a reset). */
  private syncCraters(craters: readonly { readonly x: number; readonly z: number; readonly r: number }[]): void {
    const slots = this.craterSlot
    for (let i = 0; i < craters.length; i++) {
      const c = craters[i]
      if (!slots.has(c)) slots.set(c, this.router.addCrater(c.x, c.z, c.r, c.r + MACRO_CRATER_REACH, MACRO_RUBBLE_SECONDS))
    }
    if (slots.size > craters.length) {
      const live = new Set<object>(craters)
      for (const [c, slot] of slots) if (!live.has(c)) { this.router.removeCrater(slot); slots.delete(c) }
    }
    this.stats.craters = slots.size
  }

  /** Each edge holding a congested road is congested by at least half, more the more of its length is. */
  private syncCongestion(): void {
    const r = this.router, len = r.graph.edgeLen
    this.stamp = (this.stamp + 1) >>> 0 || 1
    const swap = this.previous
    this.previous = this.current; this.previousCount = this.currentCount
    this.current = swap; this.currentCount = 0
    this.congested.forEach(this.addCongested)
    for (let i = 0; i < this.previousCount; i++) {
      const e = this.previous[i]
      if (this.edgeStamp[e] !== this.stamp) r.setCongestion(e, 0)
    }
    for (let i = 0; i < this.currentCount; i++) {
      const e = this.current[i]
      r.setCongestion(e, 0.5 + this.congestedLen[e] / Math.max(1, len[e]))
    }
    this.stats.congestedEdges = this.currentCount
  }

  /** The macro edge a street road lies on (kept: the graph does not change), or -1 while the roads ahead are not streamed. */
  private edgeOf(key: string): number {
    const known = this.edgeOfKey.get(key)
    if (known !== undefined) return known
    const road = this.graph.getRoad(key)
    if (!road) return -1
    const e = macroEdgeOfRoad(this.graph, road, this.router)
    if (e >= 0) {
      if (this.edgeOfKey.size >= 8192) this.edgeOfKey.clear()
      this.edgeOfKey.set(key, e)
    }
    return e
  }
}

/** Stable identity for a kerb parking slot across 1 km street-life square evictions and reloads (#255). */
export const slotKey = (x: number, z: number): string => `${Math.round(x)},${Math.round(z)}`

/**
 * 2D oriented bounding-box overlap check between a candidate kerb slot and currently live solver vehicles (#255).
 * Prevents a reloaded square from standing a parked car on top of a vehicle already parked at that kerb.
 */
export function overlapsLiveVehicle(
  slot: { x: number; z: number; yaw: number; long: number; wide: number },
  live: readonly { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[],
  margin = 3,
): boolean {
  const afx = Math.cos(slot.yaw), afz = Math.sin(slot.yaw)
  const arx = -afz, arz = afx
  const aL = slot.long * 0.5, aW = slot.wide * 0.5
  const aRad = Math.hypot(aL, aW)
  for (let i = 0; i < live.length; i++) {
    const b = live[i]
    const dx = b.x - slot.x, dz = b.z - slot.z
    const rSum = aRad + Math.hypot(b.halfL, b.halfW) + margin
    if (dx * dx + dz * dz > rSum * rSum) continue
    const bLen = Math.hypot(b.fx, b.fz) || 1
    const bfx = b.fx / bLen, bfz = b.fz / bLen
    const brx = -bfz, brz = bfx
    let separated = false
    const axes: readonly (readonly [number, number])[] = [[afx, afz], [arx, arz], [bfx, bfz], [brx, brz]]
    for (let k = 0; k < 4; k++) {
      const ux = axes[k][0], uz = axes[k][1]
      const dist = Math.abs(dx * ux + dz * uz)
      const projA = aL * Math.abs(afx * ux + afz * uz) + aW * Math.abs(arx * ux + arz * uz)
      const projB = b.halfL * Math.abs(bfx * ux + bfz * uz) + b.halfW * Math.abs(brx * ux + brz * uz)
      if (dist > projA + projB + margin) { separated = true; break }
    }
    if (!separated) return true
  }
  return false
}

/** Streetcar track half-width in 10 cm cells (2.7 m wide streetcar + 25 cm clearance margin). */
export const TRAM_TRACK_HALF = 16
/** Cable-car track half-width in 10 cm cells (2.6 m wide cable car + 20 cm clearance margin). */
export const CABLE_TRACK_HALF = 15

/**
 * Pure check: whether a circle of radius `half` (10 cm cells) at `(x, z)` intrudes into any
 * streetcar or cable-car track polyline envelope (`track.half ?? defaultTrackHalf`).
 */
export function inTrackEnvelope(
  x: number,
  z: number,
  half: number,
  tracks: readonly { p: ArrayLike<number>; box?: readonly [number, number, number, number]; half?: number }[],
  defaultTrackHalf = TRAM_TRACK_HALF,
): boolean {
  for (let ti = 0; ti < tracks.length; ti++) {
    const tr = tracks[ti]
    const lim = half + (tr.half ?? defaultTrackHalf)
    if (tr.box) {
      if (x < tr.box[0] - lim || x > tr.box[2] + lim || z < tr.box[1] - lim || z > tr.box[3] + lim) continue
    }
    const lim2 = lim * lim
    const p = tr.p
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2] - ax, bz = p[i + 3] - az
      const l2 = bx * bx + bz * bz
      if (l2 < 1e-6) continue
      let t = ((x - ax) * bx + (z - az) * bz) / l2
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const dx = x - (ax + bx * t), dz = z - (az + bz * t)
      if (dx * dx + dz * dz < lim2) return true
    }
  }
  return false
}

export function street(o: {
  /** Where the life files (`life/index.json`) and the kept vehicles (`cars/index.json`) are. */
  life: URL; cars: URL
  land: Ground
  /** Whether the finest terrain tiles covering `(x, z)` are loaded, so parked cars re-settle once fine ground arrives. */
  fine?: (x: number, z: number) => boolean
  /** Kerbs no car is parked at (cells): before a garage's door (#733, garages.ts `beforeDoor`), as at a driveway. */
  noParking?: (x: number, z: number) => boolean
  hour: () => number; rain: () => number
  /** How far lamps and headlights are on (0 by day to 1 at night/rain/fog, march.lights). */
  lights?: () => number
  /** Seconds on the clock people walk by. */
  clock: () => number
  shocks: readonly Shock[]
  /** Residents currently promoted to authoritative world actors: suppressed here so they never double-render (#164). */
  taken?: { has(seed: number): boolean }
  /** Residents who have been struck by gunfire/weapons: never calmly film an incident (`panicRole = 'film'`). */
  injured?: (seed: number) => boolean
  /** Where the cutter cut (main.ts `cut`): the road there is looked at as a blast's is. */
  cuts?: readonly { at: readonly [number, number, number]; radius: number }[]
  /** Where everyone else stands (their feet): people go round them, cars wait for them. */
  bodies: () => readonly (readonly [number, number, number])[]
  /** People who stay put where they are (their feet, cells): neighborhood.ts café patrons and gathering crowds. Walkers
   * go round them and never stop inside them (#255); they are nobody walkers turn to look at. */
  settled?: () => readonly { readonly at: readonly [number, number, number] }[]
  /** Separation from solid storefront props for pedestrians, in world cells. */
  pushOutProps?: NonNullable<Me['footPushOut']>
  /** Where this page's own person stands on foot, or null: what is near is near them. */
  feet: () => readonly [number, number, number] | null
  pieces: Pieces
  alive: Living
  vehicleRagdolls?: boolean
  hud: Hud
  input: Input
  /** Faces made for a look's cells, for the page to keep beside the ones it makes itself (main.ts): a car brought to life finds its look's faces made. */
  faces?: (kinds: Uint16Array, size: readonly [number, number, number], born: Born) => void
  /** Pre-sculpted robotaxi models built off the page thread (robotaxi-maker.ts); built synchronously here when omitted. */
  robotaxis?: Promise<readonly RobotaxiModel[]>
  /** Called on a high-speed clean close pass past a parked or traffic car. */
  onNearMiss?: (info: NearMiss) => void
  /** Called when the driven vehicle collides with a street vehicle (for sparks, audio, and events). */
  onCrash?: (info: StreetCrash) => void
  onPlayerCollision?: (speed: number, at: readonly [number, number, number], inVehicle: boolean) => void
  /** Called when a nearby traffic car honks back after the player honks or at a stuck robotaxi. */
  onHorn?: (info: TrafficHorn) => void
  /** A nearby moving vehicle has reached the closest point of its pass. */
  onPass?: (at: readonly [number, number, number], kmh: number, kind: 'car' | 'truck' | 'tram' | 'train') => void
  /** Called when a bystander yells at a stuck robotaxi blocking an intersection or narrow street. */
  onShout?: (info: CrowdShout) => void
  /** Called when an autonomous robotaxi emits an exterior/stuck sound cue (stuck alert, hazard tick, LiDAR scan, brake sigh, support chime, reverse warble, yield). */
  onRobotaxiAudio?: (info: { kind: 'stuck' | 'hazard' | 'lidar' | 'brake' | 'support' | 'reverse' | 'yield'; at: [number, number, number] }) => void
  /** Updated each frame with the nearest audible autonomous robotaxi for spatialized exterior AVAS hum, or null when none are nearby. */
  onWaymoNear?: (info: { at: [number, number, number]; speed: number; stuck: boolean } | null) => void
  /** Updated each frame with the nearest active emergency vehicle (ambulance or chasing cruiser) emitting a siren, or null. */
  onEmergencySiren?: (info: { at: [number, number, number]; intensity: number; yelp: boolean } | null) => void
  /** Optional shared `streetfaces.ts` lent worker pool (used on phones so two Wasm face workers never coexist, #255). */
  facePool?: SharedLent | null
  /** Optional physical car-entry hook (#1279): returns true when the animated entry sequence owns boarding `target`. */
  onEnter?: (target: CarEntryTarget) => boolean
  /** Suppresses the enter-vehicle prompt while an entry sequence is already underway (#1279). */
  suppressEnter?: () => boolean
  /** The eye's velocity in cells a second (x, z; bay.ts `trackEye`): street-life squares ahead of a fast eye load early and
   * are kept (#651). Without it streaming centres on the eye alone. */
  velocity?: () => readonly [number, number]
  /** The router over the city's junction graph (junction-graph.ts `loadJunctionRouter`, built off the page's thread,
   * guide/macro-routing.md) with the options the street asks for (its dug tunnels open), asked for only by
   * `macro.load()` (a race starting), never as street life wakes: cars the game routes (`macro.route`) follow it at
   * junctions. A rejection leaves city routing `failed` until `load` is called again. */
  junctions?: (opts: RouterOptions) => Promise<JunctionRouter>
  /** The hero renderer (main.ts `loadHeroRenderer`): sleeping cars of a mesh model draw as their hero mesh with it while `streetMeshOn()` (street-mesh.ts, #584). */
  heroRenderer?: () => Promise<HeroRenderer>
  /** Every parked and traffic car is this model when it is ready (`?streetModel=patrol`): for checks and frames. */
  onlyModel?: string
}): Street {
  // ── The graph, a square at a time ──
  const walkGraph: WalkGraph = createWalkGraph()
  let roadSeq = 0
  const roads = new Map<string, Road>(), roadsFrom = new Map<number, Road[]>(), roadsTo = new Map<number, Road[]>(), ways = new Map<number, Set<number>>()
  const slots = new Map<number, Slot>(), lines: Line[] = []
  let nextSlotId = 1
  const freeHeads: number[] = []
  /** Kerb slots taken (driven, broken, or blasted) this session, keyed by stable `slotKey(x, z)` so eviction + reload never respawns duplicates (#255). */
  const takenSlots = new Set<string>()
  const MAX_TAKEN_SLOTS = 4096
  const markSlotTaken = (key?: string) => {
    if (!key) return
    takenSlots.delete(key)
    takenSlots.add(key)
    if (takenSlots.size > MAX_TAKEN_SLOTS) {
      const oldest = takenSlots.values().next().value
      if (oldest !== undefined) takenSlots.delete(oldest)
    }
  }
  /** The signal heads (sf/life.py): where each post stands, and the road whose lights it shows. */
  const heads: ({ key: string; x: number; z: number; piece: Piece | null; shown: string; curbed?: boolean } | null)[] = [], headGrid = new Map<number, number[]>()
  const GRID = 1000
  const roadGrid = new Map<number, Road[]>(), slotGrid = new Map<number, number[]>()
  type TrackEntry = { p: Ring; half: number; box: readonly [number, number, number, number] }
  const trackGrid = new Map<number, TrackEntry[]>()
  let trackGen = 0
  let parkedTrackGen = 0
  const cell = (gx: number, gz: number) => gx * 100003 + gz
  const file = (grid: Map<number, unknown[]>, x0: number, z0: number, x1: number, z1: number, v: unknown, keysOut?: Set<number>) => {
    for (let gx = Math.floor(x0 / GRID); gx <= Math.floor(x1 / GRID); gx++) for (let gz = Math.floor(z0 / GRID); gz <= Math.floor(z1 / GRID); gz++) { const k = cell(gx, gz); let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(v); if (keysOut) keysOut.add(k) }
  }
  const EMPTY_ROADS: readonly Road[] = []
  const alignScratch: Road[] = []
  const roadsAroundSlot = (px: number, pz: number, radius: number): readonly Road[] => {
    const gx0 = Math.floor((px - radius) / GRID), gx1 = Math.floor((px + radius) / GRID)
    const gz0 = Math.floor((pz - radius) / GRID), gz1 = Math.floor((pz + radius) / GRID)
    if (gx0 === gx1 && gz0 === gz1) return roadGrid.get(cell(gx0, gz0)) ?? EMPTY_ROADS
    alignScratch.length = 0
    for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
      const bucket = roadGrid.get(cell(gx, gz))
      if (bucket) for (let i = 0; i < bucket.length; i++) alignScratch.push(bucket[i])
    }
    return alignScratch
  }
  const box = (p: Ring) => { let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity; for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); z0 = Math.min(z0, p[i + 1]); z1 = Math.max(z1, p[i + 1]) } return [x0, z0, x1, z1] as const }
  const rebuildTrackGrid = () => {
    trackGrid.clear()
    trackGen++
    const addTracks = (list: readonly Line[], half: number) => {
      for (const l of list) {
        if (l.p.length < 4) continue
        const b = box(l.p)
        const entry: TrackEntry = { p: l.p, half, box: b }
        file(trackGrid, b[0] - 50, b[1] - 50, b[2] + 50, b[3] + 50, entry)
      }
    }
    addTracks(tramLines, TRAM_TRACK_HALF)
    addTracks(lines, CABLE_TRACK_HALF)
  }
  let index: { life: Record<string, { path: string }>; transit?: { path: string } } | null = null
  /** The streetcar lines (life/transit.json), each a route's pieces of track in its order: driven, stopping at lights and behind cars. */
  const tramLines: TramLine[] = []
  /** The bus and trolleybus routes' pieces (life/transit.json `buses`). */
  const busPieces: BusPiece[] = []
  /** Each piece's loaded roads, kept until one of its keys is loaded or dropped (#958). */
  const busRoutes = createRouteSpans<BusPiece, Road>((key) => roads.get(key))
  let routed = false
  const squares = new Map<string, 'asked' | 'held' | 'failed'>()
  interface SquareRecord {
    roadList: Road[]
    roadGridKeys: Set<number>
    slotIdxs: number[]
    slotGridKeys: Set<number>
    headIdxs: number[]
    headGridKeys: Set<number>
  }
  const squareRecords = new Map<string, SquareRecord>()
  const rails: { a: number; b: number; p: Ring }[] = []
  const railKeys = new Set<string>()
  type LifeSquare = { walk: number[][]; roads: (number | number[])[][]; park: number[]; rail: number[][]; heads?: number[][]; roadTags?: Record<string, { highway?: string; layer?: string | number; bridge?: string; tunnel?: string }> }
  type SquareIngest = { name: string; step: (budgetMs: number) => boolean; cancel: () => void }
  const ingestQueue: { s: LifeSquare; name: string }[] = []
  const ingestErrors: { name: string; error: string }[] = []
  let activeIngest: SquareIngest | null = null
  let ingestPumpTimer: ReturnType<typeof setTimeout> | null = null
  let lastFrameIngestAt = 0

  const recordIngestError = (name: string, err: unknown) => {
    const error = err instanceof Error ? err.message : String(err)
    ingestErrors.push({ name, error })
    if (ingestErrors.length > 32) ingestErrors.shift()
    if (name) squares.set(name, 'failed')
    console.warn(`street life square ${name || '(unnamed)'} ingest failed: ${error}`)
  }

  const createSquareIngest = (s: LifeSquare, name: string): SquareIngest => {
    const rtags = s.roadTags ?? {}
    let walkStep: ReturnType<typeof walkGraph.beginSquare> | undefined
    let phase = 0
    let roadIdx = 0
    let parkIdx = 0
    const mid = { x: 0, z: 0, tx: 0, tz: 0 }
    const rec: SquareRecord = { roadList: [], roadGridKeys: new Set(), slotIdxs: [], slotGridKeys: new Set(), headIdxs: [], headGridKeys: new Set() }
    const step = (budgetMs: number): boolean => {
      const deadline = performance.now() + budgetMs
      if (phase === 0) {
        for (const [way, a, b, x, z] of s.heads ?? []) {
          const entry = { key: `${way}/${a}/${b}`, x, z, piece: null, shown: '' }
          const n = freeHeads.length > 0 ? freeHeads.pop()! : heads.length
          heads[n] = entry
          rec.headIdxs.push(n)
          file(headGrid, x, z, x, z, n, rec.headGridKeys)
        }
        phase = 1
      }
      if (phase === 1) {
        if (walkStep === undefined) walkStep = walkGraph.beginSquare(name || `sq:${squares.size}`, s)
        if (walkStep && !walkStep(Math.max(0.5, deadline - performance.now()))) return false
        phase = 2
        if (performance.now() >= deadline) return false
      }
      if (phase === 2) {
        while (roadIdx < s.roads.length) {
          const end = Math.min(s.roads.length, roadIdx + 64)
          for (; roadIdx < end; roadIdx++) {
            const r = s.roads[roadIdx]
            let [way, a, b, lanes, flags, next, ctl] = r as [number, number, number, number, number, number[], number]
            let geom = line(r as number[], 7)
            if (geom.len < 1) continue
            const key = `${way}/${a}/${b}`, nexts: string[] = []
            for (let i = 0; i < next.length; i += 2) nexts.push(`${next[i]}/${b}/${next[i + 1]}`)
            const tag = rtags[String(way)]
            const highway = tag?.highway
            const bridge = !!(tag?.bridge && tag.bridge !== 'no' && tag.bridge !== 'None')
            const tunnel = !!(tag?.tunnel && tag.tunnel !== 'no' && tag.tunnel !== 'None')
            const layer = Number(tag?.layer ?? 0) || 0
            // Excavated twin-bore Broadway Tunnel (OSM way 8921175): split westbound into North bore and
            // eastbound into South bore, with smooth approach/exit flares in the open portal plazas (#352).
            let excavatedTunnel = false
            if (o.land.bay_tunnel_y) {
              const bwPt = (d: number, w: number): [number, number] => [
                518304.0 + d * -0.9859887 + w * 0.1668122,
                665182.6 + d * 0.1668122 + w * 0.9859887,
              ]
              if (way === BROADWAY_BORE_WAY) {
                excavatedTunnel = true
                lanes = 2
                flags |= 1
                const wb = geom.p[0] > geom.p[geom.p.length - 2]
                geom = wb
                  ? line([...bwPt(3, -46.0), ...bwPt(80, -46.0), ...bwPt(5760, -45.0), ...bwPt(5860, -45.0)], 0)
                  : line([...bwPt(5860, 45.0), ...bwPt(5760, 45.0), ...bwPt(80, 46.0), ...bwPt(3, 46.0)], 0)
              } else if (way === 26938401 && b === 65364716) {
                geom = line([geom.p[0], geom.p[1], ...bwPt(6380, -29), ...bwPt(6080, 22), ...bwPt(5860, 28.5)], 0)
              } else if (way === 133376103 && a === 295186045) {
                geom = line([...bwPt(3, 29.5), ...bwPt(-95, 24), ...bwPt(-155, 6), geom.p[geom.p.length - 2], geom.p[geom.p.length - 1]], 0)
              }
            }
            const { p, cum, len } = geom
            const isMotorway = highway === 'motorway'
            const isRamp = highway === 'motorway_link'
            // How many cars it carries, per cell of its length: by its class (sf/life.py: service, residential, tertiary,
            // secondary, primary, busway) and its lanes; an alley or a place fewer still.
            const cls = isMotorway ? 5 : isRamp ? Math.max(flags >> 4, 4) : (flags >> 4)
            const weight = (isMotorway ? 2.6 : isRamp ? 1.5 : ([0.15, 0.5, 1, 1.5, 2, 0.4][flags >> 4] ?? 0.5)) * (flags & 4 ? 0.5 : 1) * Math.min(3, lanes) / 1000
            along(p, cum, len / 2, mid)
            // Close unexcavated tunnels (layer < 0 or tunnel=yes) via `open = false` (not `blocked`, which is reserved for
            // dynamic blast craters and drives `activeCongested` detour routing) (#228).
            const closedTunnel = !excavatedTunnel && (tunnel || layer < 0)
            const road: Road = { key, way, a, b, lanes: Math.max(1, Math.min(4, lanes)), flags, next: nexts, ctl: isMotorway || isRamp ? 0 : ctl, cls, wired: (flags & 8) !== 0, blocked: false, p, cum, len, open: closedTunnel ? false : null, weight, mx: mid.x, mz: mid.z, seq: roads.get(key)?.seq ?? roadSeq++, highway, bridge, tunnel, excavatedTunnel: excavatedTunnel || undefined, layer, hasBridge: bridge || layer > 0 ? true : undefined }
            roads.set(key, road)
            busRoutes.changed(key)
            rec.roadList.push(road)
            let from = roadsFrom.get(a); if (!from) roadsFrom.set(a, from = []); from.push(road)
            let to = roadsTo.get(b); if (!to) roadsTo.set(b, to = []); to.push(road)
            for (const n of [a, b]) { let w = ways.get(n); if (!w) ways.set(n, w = new Set()); w.add(way) }
            const [x0, z0, x1, z1] = box(p)
            file(roadGrid, x0, z0, x1, z1, road, rec.roadGridKeys)
          }
          if (roadIdx < s.roads.length && performance.now() >= deadline) return false
        }
        phase = 3
        if (performance.now() >= deadline) return false
      }
      if (phase === 3) {
        while (parkIdx < s.park.length) {
          const end = Math.min(s.park.length, parkIdx + 1024)
          for (; parkIdx < end; parkIdx += 4) {
            const px = s.park[parkIdx], pz = s.park[parkIdx + 1], mapped = s.park[parkIdx + 3] === 1
            if (o.noParking?.(px, pz)) continue
            const aligned = alignParkedSlot(px, pz, s.park[parkIdx + 2] / 100, mapped, roadsAroundSlot(px, pz, 240))
            if (!aligned.keep) continue
            const slot: Slot = { x: px, z: pz, yaw: aligned.yaw, mapped, seed: mix(px, pz), key: slotKey(px, pz), square: name }
            const n = nextSlotId++
            slots.set(n, slot)
            rec.slotIdxs.push(n)
            file(slotGrid, px, pz, px, pz, n, rec.slotGridKeys)
          }
          if (parkIdx < s.park.length && performance.now() >= deadline) return false
        }
        phase = 4
        if (performance.now() >= deadline) return false
      }
      for (const r of s.rail) if (r[2] === 1) { const rk = `${r[0]}/${r[1]}`; if (!railKeys.has(rk)) { railKeys.add(rk); rails.push({ a: r[0], b: r[1], p: line(r, 3).p }) } }
      // (The rail's own joining is only for a release without transit routes.)
      if (!routed) joinRails()
      for (const l of [...tramLines, ...lines]) { l.lights!.length = 0; lightsDone.delete(l) }
      // A junction on a seam is whole only now: walks timed against half of it are timed again, and the cable cars'
      // timetables.
      junctions.clear(); timetables.clear(); cableBases.clear()
      if (name) { squares.set(name, 'held'); squareRecords.set(name, rec) }
      return true
    }
    return { name, step, cancel: () => { walkStep?.cancel() } }
  }

  /** Steps pending life-square ingestion within a strict per-frame time budget so 4 km VXPK unpacks never hitch (#255). */
  const stepIngest = (budgetMs = 3.5) => {
    const deadline = performance.now() + budgetMs
    while (performance.now() < deadline) {
      if (!activeIngest) {
        const next = ingestQueue.shift()
        if (!next) break
        try {
          activeIngest = createSquareIngest(next.s, next.name)
        } catch (err) {
          activeIngest = null
          recordIngestError(next.name, err)
          continue
        }
      }
      const current = activeIngest
      try {
        if (current.step(Math.max(0.5, deadline - performance.now()))) {
          activeIngest = null
        } else {
          break
        }
      } catch (err) {
        activeIngest = null
        current.cancel()
        recordIngestError(current.name, err)
      }
    }
  }

  const scheduleIngestPump = () => {
    if (ingestPumpTimer !== null) return
    ingestPumpTimer = setTimeout(() => {
      ingestPumpTimer = null
      // When frame() is actively ticking, it drives stepIngest() directly; pump only when prewarming/paused.
      if (performance.now() - lastFrameIngestAt > 50) stepIngest(3.5)
      if (activeIngest || ingestQueue.length) scheduleIngestPump()
    }, 16)
  }

  const enqueueSquare = (s: LifeSquare, name = '') => {
    ingestQueue.push({ s, name })
    scheduleIngestPump()
  }
  /** The cable car lines: track pieces joined end to end where only two meet, longest first. */
  const joinRails = () => {
    lines.length = 0; cableBases.clear()
    const ends = new Map<number, number[]>()
    rails.forEach((r, i) => { for (const n of [r.a, r.b]) { let l = ends.get(n); if (!l) ends.set(n, l = []); l.push(i) } })
    const used = new Set<number>()
    for (let i = 0; i < rails.length; i++) {
      if (used.has(i)) continue
      used.add(i)
      let pts = Array.from(rails[i].p), head = rails[i].b, tail = rails[i].a
      // Forward from its end, then back from its start, while the way on is one piece.
      for (const forward of [true, false]) {
        for (;;) {
          const at = forward ? head : tail, on = (ends.get(at) ?? []).filter((j) => !used.has(j))
          if (on.length !== 1 || (ends.get(at) ?? []).length > 2) break
          const j = on[0], r = rails[j], q = Array.from(r.p)
          used.add(j)
          const flip = (r.a === at) !== forward
          const add = flip ? q.reduceRight((acc: number[], _v, k) => { if (k % 2 === 0) acc.push(q[k], q[k + 1]); return acc }, []) : q
          if (forward) { pts = pts.concat(add.slice(2)); head = flip ? r.a : r.b } else { pts = add.slice(0, -2).concat(pts); tail = flip ? r.b : r.a }
        }
      }
      const l = line(pts, 0)
      if (l.len > 3000) lines.push({ ...l, seed: mix(Math.round(pts[0]), Math.round(pts[1])), lights: [] })
    }
    rebuildTrackGrid()
  }
  const squareOf = lifeSquareBox
  /** Life files on their way: at most `LIFE_AT_ONCE` (#81), the nearest the eye first, so a jump across the city does not ask for a dozen at once. */
  let lifeComing = 0
  const LIFE_AT_ONCE = 3
  const lifePacks = PACKS_ENABLED ? LOCAL?.packs ?? null : null
  const lifeReleaseRoot = new URL('../', o.life)
  const lifeJson = async <T>(relPath: string, packUrl: string | null): Promise<T | null> => {
    if (packUrl) {
      const packed = await readPackedJson<T>(packUrl, `life/${relPath}`)
      if (packed) return packed
    }
    return fetchStored(new URL(relPath, o.life)).then((r) => (r.ok ? (r.json() as Promise<T>) : null), () => null)
  }
  /** Evicts 1 km street-life squares behind the player (`> keepMargin`) and past `BUDGET.maxStreetSquares` so plain driving stays O(1) in JS heap (#255), measured from the nearer of the eye and the stream centre ahead (`streetSquaresToEvict`, #651). Distances are in 0.1 m world cells (`4_500 = 450 m`, `6_000 = 600 m` on phones). */
  const evictFarSquares = (eye: readonly number[], aheadX: number, aheadZ: number) => {
    if (!Number.isFinite(BUDGET.maxStreetSquares) || squareRecords.size === 0) return
    const drop = streetSquaresToEvict(squareRecords.keys(), eye[0], eye[2], aheadX, aheadZ, BUDGET)
    if (!drop.length) return
    for (const name of drop) {
      const rec = squareRecords.get(name)
      if (!rec) continue
      const [sx0, sz0, sx1, sz1] = squareOf(name)
      squareRecords.delete(name)
      squares.delete(name)
      walkGraph.removeSquare(name)
      const dropRoads = new Set(rec.roadList)
      for (const road of rec.roadList) {
        if (roads.get(road.key) === road) { roads.delete(road.key); busRoutes.changed(road.key) }
        blockedRoads.delete(road.key)
        const rf = roadsFrom.get(road.a)
        if (rf) { let w = 0; for (let i = 0; i < rf.length; i++) if (!dropRoads.has(rf[i])) rf[w++] = rf[i]; if (w === 0) roadsFrom.delete(road.a); else rf.length = w }
        const rt = roadsTo.get(road.b)
        if (rt) { let w = 0; for (let i = 0; i < rt.length; i++) if (!dropRoads.has(rt[i])) rt[w++] = rt[i]; if (w === 0) roadsTo.delete(road.b); else rt.length = w }
        if (!roadsFrom.has(road.a) && !roadsTo.has(road.a)) ways.delete(road.a)
        if (!roadsFrom.has(road.b) && !roadsTo.has(road.b)) ways.delete(road.b)
      }
      // Drop craters belonging to the evicted square so reloaded roads never keep phantom obstacles (#379).
      if (craters.length) {
        let cw = 0
        for (let i = 0; i < craters.length; i++) {
          const cr = craters[i]
          if (cr.x >= sx0 && cr.x <= sx1 && cr.z >= sz0 && cr.z <= sz1) continue
          craters[cw++] = cr
        }
        craters.length = cw
      }
      for (const k of rec.roadGridKeys) {
        const list = roadGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropRoads.has(list[i])) list[w++] = list[i]
        if (w === 0) roadGrid.delete(k)
        else list.length = w
      }
      const dropSlots = new Set(rec.slotIdxs)
      for (const k of rec.slotGridKeys) {
        const list = slotGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropSlots.has(list[i])) list[w++] = list[i]
        if (w === 0) slotGrid.delete(k)
        else list.length = w
      }
      for (const idx of rec.slotIdxs) {
        const pc = parked.get(idx)
        if (pc) {
          if (pc.thing && pc.thing === o.alive.riding) {
            markSlotTaken(pc.slotKey)
            pc.slot = undefined
            parked.delete(idx)
          } else {
            pc.evicted = true
            pending.delete(pc)
            if (pc.thing) sleep(pc)
            hide(pc)
            parked.delete(idx)
          }
        }
        gone.delete(idx)
        slots.delete(idx)
      }
      for (const c of [...pending.keys()]) {
        if (c.square === name) {
          c.evicted = true
          pending.delete(c)
          hide(c)
        }
      }
      const dropHeads = new Set(rec.headIdxs)
      for (const k of rec.headGridKeys) {
        const list = headGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropHeads.has(list[i])) list[w++] = list[i]
        if (w === 0) headGrid.delete(k)
        else list.length = w
      }
      for (const idx of rec.headIdxs) {
        const h = heads[idx]
        if (h) { h.piece?.destroy(); h.piece = null; headsShown.delete(h) }
        heads[idx] = null
        freeHeads.push(idx)
      }
      junctions.clear(); timetables.clear(); cableBases.clear()
      detourCache.map.clear(); activeCongested.clear(); activeBlockedSig = ''
      awningCache.clear(); pedNearMissCool.clear()
      trimFaces()
      // Trim idle decoded fine car arrays during driving so WeakMap-shadowed car looks don't accumulate (#255).
      const idleFineCap = DEVICE === 'phone' ? 1 : fineKeptCap
      for (const k of fineKept.keys()) {
        if (fineKept.size <= idleFineCap) break
        if (cellsAsked.has(k)) continue
        fineKept.delete(k)
        fineKeptAt.delete(k)
        // (And its cells and kit with it: kept here they were held past the bound, #958.)
        fineKeptSync.delete(k)
      }
      countKept()
    }
  }
  let wantedEyeX = Infinity, wantedEyeZ = Infinity, wantedAheadX = Infinity, wantedAheadZ = Infinity, wantedAt = -Infinity
  const isHeld = (name: string) => squares.has(name)
  /** Slower than this (cells a second) the stream centre is the eye (perf-mode.ts `lookahead` biases from 6 m/s), so a walk costs no `streamCentre`. */
  const STREAM_BIAS_FROM = 60
  const wanted = (eye: readonly number[]) => {
    if (!index) return
    // The stream centre ahead of a moving eye (#651): squares near it load early and are kept with the eye's own.
    let aheadX = eye[0], aheadZ = eye[2]
    const v = o.velocity?.()
    if (v && v[0] * v[0] + v[1] * v[1] > STREAM_BIAS_FROM * STREAM_BIAS_FROM) { const c = streamCentre(eye[0], eye[2], v[0], v[1]); aheadX = c.x; aheadZ = c.z }
    const now = performance.now()
    // Unmoved eye and centre within 250 ms: nothing new to ask (a car speeding up moves its centre with the eye still).
    if (squares.size > 0 && Math.hypot(eye[0] - wantedEyeX, eye[2] - wantedEyeZ) < 100 && Math.hypot(aheadX - wantedAheadX, aheadZ - wantedAheadZ) < 100 && now - wantedAt < 250) return
    wantedEyeX = eye[0]; wantedEyeZ = eye[2]; wantedAheadX = aheadX; wantedAheadZ = aheadZ; wantedAt = now
    evictFarSquares(eye, aheadX, aheadZ)
    if (lifeComing >= LIFE_AT_ONCE) return
    const near = streetSquaresToLoad(Object.keys(index.life), isHeld, eye[0], eye[2], aheadX, aheadZ, BUDGET)
    for (const { name } of near.slice(0, LIFE_AT_ONCE - lifeComing)) {
      squares.set(name, 'asked')
      lifeComing++
      const packName = lifePacks?.life ? squarePackName('life', name, lifePacks.life) : null
      const packUrl = packName ? new URL(`${lifePacks!.dir ?? 'packs/'}${packName}`, lifeReleaseRoot).href : null
      void lifeJson<LifeSquare>(index.life[name].path, packUrl).then((s) => { if (s) enqueueSquare(s, name); else squares.delete(name) }, () => squares.delete(name)).finally(() => { lifeComing--; wantedAt = -Infinity })
    }
  }
  /**
   * The life files' listing and the transit routes: asked for the first time street life is on or prewarmed (#81),
   * not as the page opens. In the first view it sleeps (main.ts `leaveLanding`), and a visitor who bounces off the landing costs none of these.
   */
  let pendingWarm: readonly [number, number, number] | null = null
  let lifeAsked = false
  /** City routing (`macro`): the junction graph is asked for by `macro.load()` alone (a race), so free roam never fetches it. */
  let streetMacro: StreetMacro | null = null
  let macroState: StreetMacroStats['state'] = o.junctions ? 'idle' : 'off'
  let macroLoading: Promise<'ready' | 'off' | 'failed'> | null = null
  const loadJunctions = (): Promise<'ready' | 'off' | 'failed'> => {
    if (streetMacro) return Promise.resolve('ready')
    if (!o.junctions) return Promise.resolve('off')
    if (macroLoading) return macroLoading
    const ask = o.junctions
    macroState = 'loading'
    // The Broadway Tunnel is dug where the land has its bore (as the street opens its road), so the router opens it too.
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
  const askLife = () => {
    if (lifeAsked) return
    lifeAsked = true
    const metaPack = lifePacks?.lifeMeta ? new URL(lifePacks.lifeMeta, lifeReleaseRoot).href : null
    void lifeJson<typeof index>('index.json', metaPack).then((i) => {
      if (!i) return
      index = i
      wantedAt = -Infinity
      if (pendingWarm) wanted(pendingWarm)
      if (!i.transit) return
      void lifeJson<{ routes: { ref: string; kind: string; lines: number[][] }[]; buses?: { ref: string; kind: string; operator: string; hours: [number, number]; pieces: { roads: string[]; stops: [number, number][] }[] }[] }>(i.transit.path, metaPack).then((t) => {
        if (!t) return
        // The cable cars run their routes as OSM orders them, one way each; the streetcars are driven.
        lines.length = 0; cableBases.clear()
        for (const [routeId, route] of t.routes.entries()) {
          const first = route.lines.find((p) => p.length >= 4)
          if (!first) continue
          const seed = mix(Math.round(first[0]), Math.round(first[1]))
          let offset = 0
          for (const flat of route.lines) {
            if (flat.length < 4) continue
            const l = line(flat, 0)
            if (l.len >= 3000) {
              if (route.kind === 'cable') lines.push({ ...l, seed: mix(Math.round(flat[0]), Math.round(flat[1])), lights: [] })
              else tramLines.push({ ...l, seed, route: routeId, offset, lights: [], admitted: new Set() })
            }
            offset += l.len
          }
        }
        // The buses' and trolleybuses' routes, a piece at a time: a Muni line every 8 minutes or so at its usual 7 m/s
        // between stops, another operator's every 20.
        for (const b of t.buses ?? []) for (const p of b.pieces) {
          const seed = mix(idSeed(Number(p.roads[0].split('/')[0])), b.ref.split('').reduce((h, ch) => mix(h, ch.charCodeAt(0)), 7))
          busPieces.push({ keys: p.roads, stops: p.stops, seed, apart: (/muni/i.test(b.operator) ? 8 : 20) * 60 * 70, kind: b.kind === 'trolleybus' ? 'trolley' : 'bus', hours: b.hours, ref: b.ref })
        }
        for (const r of roads.values()) r.railShift = undefined
        rebuildTrackGrid()
        routed = true
      }, () => {})
    }, () => {})
  }

  // ── People (delegated to shared deterministic sf-walks.mjs evaluator + Three-Ring AI LOD, #164) ──
  /** Fallback from unloaded fine `feet_at` (`BED + 1 = -29`) or overhead awnings (`f - g > 25`) to coarse terrain ground. */
  const surfaceFoot = (f: number, g: number) => (f - g > 25 || (g > -25 && f < g - 4)) ? g + 1 : f
  /** Live ground elevation at `(x, z)` cells (`<= -25` means unloaded `BED = -30` square). */
  const groundAt = (x: number, z: number) => o.land.ground_at(Math.round(x), Math.round(z))
  /** Feet on the ground: the Bay's footing, but never on a roof over the pavement (an arcade, an awning). */
  const feetAt = (x: number, z: number) => { const ix = Math.round(x), iz = Math.round(z); return surfaceFoot(o.land.feet_at(ix, iz), o.land.ground_at(ix, iz)) }
  /** 3-point foot-height smoothing along `(sx, sz)` that never blends unloaded `BED = -30` (`<= -25`) or steep cliffs into valid ground (#255). */
  const smoothFeetAt = (x: number, z: number, sx: number, sz: number, centerY: number) => {
    const g = groundAt(x, z)
    if (!Number.isFinite(g) || g <= -25) return -30
    const cf = feetAt(x, z)
    const c = Number.isFinite(centerY) && centerY >= g && centerY <= cf + 6 ? centerY : cf
    const f1 = feetAt(x + sx * 2, z + sz * 2)
    const f2 = feetAt(x - sx * 2, z - sz * 2)
    const s1 = Number.isFinite(f1) && f1 > -25 && Math.abs(f1 - c) <= 12 ? f1 : c
    const s2 = Number.isFinite(f2) && f2 > -25 && Math.abs(f2 - c) <= 12 ? f2 : c
    const avg = (s1 + s2 + c) / 3
    return avg < g ? Math.max(g + 1, cf) : avg
  }
  /** Clamps a pedestrian's elevation onto loaded terrain/sidewalk surface (never below `groundAt` or floating > `maxAbove` cells above `feetAt`). */
  const clampPedY = (y: number, x: number, z: number, maxAbove = 10): number => {
    const g = groundAt(x, z)
    if (!Number.isFinite(g) || g <= -25) return -30
    const fy = feetAt(x, z)
    if (!Number.isFinite(y) || y < g || y > fy + maxAbove) return Math.max(g + 1, fy)
    return y
  }
  /** Crash-induced shocks for pedestrians (separate from bomb blasts in `o.shocks` so crashes never crater roads or toss unrelated cars). */
  const crashShocks: Shock[] = []
  /** Most recent player horn pulse while driving, for pedestrian startle/step-clear within 14 m. */
  let hornPulse: { x: number; y: number; z: number; fx: number; fz: number; t: number } | null = null
  /** How far someone steps aside (to their right, cells; under 0 to their left) to go round whoever stands in their way. */
  const aside = (x: number, z: number, high: number, hx: number, hz: number, bodies: readonly (readonly [number, number, number])[]) => {
    let step = 0
    const ix = -hz, iz = hx
    for (const b of bodies) {
      const dx = b[0] - x, dz = b[2] - z
      if (Math.abs(dx) > 36 || Math.abs(dz) > 36 || Math.abs(b[1] - high) > 25) continue
      const ahead = dx * hx + dz * hz, across = dx * ix + dz * iz
      const near = ease((ahead + 22) / 18) * (1 - ease((ahead - 8) / 28))
      if (near <= 0 || Math.abs(across) >= 7) continue
      step -= (across > -1 ? 1 : -1) * (7 - Math.abs(across)) * near
    }
    return Math.max(-12, Math.min(12, step))
  }
  const pedCarBoxes: { cx: number; cy: number; cz: number; fx: number; fz: number; hl: number; hw: number; tall: number; vx: number; vz: number }[] = []
  const pedCarBoxPen = (b: typeof pedCarBoxes[number], px: number, py: number, pz: number, radius: number): number => {
    if (py >= b.cy + b.tall - 2.0 || py + 17 <= b.cy + 1) return 0
    const maxR = Math.max(b.hl, b.hw) + radius + 2
    const dx = px - b.cx, dz = pz - b.cz
    if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) return 0
    const rx = -b.fz, rz = b.fx
    const lx = dx * b.fx + dz * b.fz
    const lz = dx * rx + dz * rz
    const cx = lx < -b.hl ? -b.hl : lx > b.hl ? b.hl : lx
    const cz = lz < -b.hw ? -b.hw : lz > b.hw ? b.hw : lz
    const ex = lx - cx, ez = lz - cz
    const d2 = ex * ex + ez * ez
    if (d2 >= radius * radius) return 0
    if (d2 > 1e-8) return radius - Math.sqrt(d2)
    const dF = b.hl - lx, dB = lx + b.hl, dR = b.hw - lz, dL = lz + b.hw
    return Math.min(dF, dB, dR, dL) + radius
  }

  const shown: Person[] = [], held = new Map<number, { x: number; z: number; at: number }>()
  const watching = new Map<number, { car: number; when: number; seen: number; left?: number; gather?: { path: [number, number][]; dist: number } }>()
  // ── WASM ORCA/RVO2 Crowd Avoidance, Panic Flow Fields & Rain-Awning Shelter (#164) ──
  const CROWD_FLAG_STATIC = 1 << 0
  const CROWD_FLAG_IGNORE_WORLD = 1 << 2
  const CROWD_POS_X = 0, CROWD_POS_Z = 1, CROWD_POS_Y = 2
  const CROWD_VEL_X = 3, CROWD_VEL_Z = 4
  const CROWD_PREF_VX = 5, CROWD_PREF_VZ = 6
  const CROWD_RADIUS = 7, CROWD_MAX_SPEED = 8, CROWD_FLAGS = 9
  const PED_RVO_RADIUS = 3.05
  const propPush: [number, number, number] = [0, 0, 0]
  /** How near a walker comes to someone settled (feet to feet, cells): two walkers' own spacing. */
  const SETTLED_APART = PED_RVO_RADIUS * 2
  const NOBODY_SETTLED: readonly { readonly at: readonly [number, number, number] }[] = []
  type PanicRole = 'flee' | 'shelter' | 'film' | 'glance'
  interface CrowdAgentState {
    x: number
    z: number
    y: number
    vx: number
    vz: number
    seen: number
    clock: number
    r2Pass: number
    mode: 'walk' | PanicRole | 'rain' | 'yield'
    rainSpot?: { x: number; z: number; y: number } | null
    coverSpot?: { x: number; z: number; y: number } | null
    panicAt?: number
    crouched?: boolean
    /** Hysteresis memory for yielding/stepping aside from a slow-rolling car (#738). */
    yieldCarId?: number
    yieldSide?: 1 | -1
    yieldAction?: 'step' | 'wait'
    /** Rolling net-displacement anchor & speed (cells/s) to catch oscillation and obstacle pinning (#255). */
    anchorX: number
    anchorZ: number
    anchorAt: number
    netSpeed: number
    stuckS: number
    detourSign?: number
    yieldUntil?: number
    /** Proactive sidewalk obstacle avoidance memory: committed detour side, smoothed steer angle, and clear timer (#1133, #1177). */
    avoidSign?: 1 | -1
    avoidAngle?: number
    avoidClearS?: number
    /** Smoothed facing yaw (rad) and rate-limited preferred velocity for smooth obstacle steering (#1177). */
    yaw?: number
    prefVx?: number
    prefVz?: number
  }
  interface ActiveThreat { x: number; y: number; z: number; radius: number; age: number; maxAge: number; crash: boolean; gunshot: boolean }
  const crowdAgents = new Map<number, CrowdAgentState>()
  const awningCache = new Map<number, { x: number; z: number; y: number } | null>()
  let lastFlowSig = '', lastFlowRefresh = -99, flowSpansActive = 0, flowFrames = 0, lastAwningShockLen = 0
  const crowdStats: CrowdAiStats = {
    rvoAgents: 0,
    rvoStepMs: 0,
    flowActive: false,
    panicRoles: { flee: 0, shelter: 0, film: 0, glance: 0 },
    rainSheltered: 0,
  }
  const hasWasmCrowd = (): boolean => !!(o.land.memory && o.land.crowd_step && o.land.crowd_agents_ptr)
  const hasWasmFlow = (): boolean => !!(o.land.memory && o.land.nav_flow_clear && o.land.nav_flow_add_threat && o.land.nav_flow_build && o.land.nav_flow_sample && o.land.nav_flow_vec_ptr)
  const hasAwningAt = (cx: number, cz: number, baseY: number): number | null => {
    const ix = Math.round(cx), iz = Math.round(cz), fy = feetAt(ix, iz)
    if (Math.abs(fy - baseY) > 10) return null
    // Require clear pedestrian-width headroom (±3 cells laterally) so shelter spots never sit inside storefront walls/pillars.
    for (const [ox, oz] of [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3]] as const) {
      if (o.land.world_kind(ix + ox, fy + 4, iz + oz) !== 0 || o.land.world_kind(ix + ox, fy + 14, iz + oz) !== 0) return null
    }
    for (let oy = 20; oy <= 56; oy += 4) {
      if (o.land.world_kind(ix, fy + oy, iz) !== 0) return fy
    }
    return null
  }
  const AWNING_DIRS: readonly (readonly [number, number])[] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.7071, 0.7071], [-0.7071, 0.7071], [0.7071, -0.7071], [-0.7071, -0.7071],
  ]
  const YIELD_PROBE_DISTS = [6, 12, 18, 24] as const
  /** Route-return pull rate (1/s) used when estimating a walker's desired velocity toward their sidewalk route. */
  const YIELD_ROUTE_PULL_PER_S = 3.2
  const probeYieldClearance = (sx: number, sy: number, sz: number, rx: number, rz: number, sign: 1 | -1): number => {
    let clear = 0
    for (let i = 0; i < YIELD_PROBE_DISTS.length; i++) {
      const dist = YIELD_PROBE_DISTS[i]
      const tx = sx + rx * sign * dist, tz = sz + rz * sign * dist
      const ix = Math.round(tx), iz = Math.round(tz)
      const ng = groundAt(ix, iz)
      if (!Number.isFinite(ng) || ng <= -25) break
      const nfy = surfaceFoot(o.land.feet_at(ix, iz), ng)
      if (Math.abs(nfy - sy) > 8) break
      if (o.land.world_kind(ix, nfy + 6, iz) !== 0 || o.land.world_kind(ix, nfy + 14, iz) !== 0) break
      clear = dist
    }
    return clear
  }
  const findAwningNear = (bx: number, by: number, bz: number): { x: number; z: number; y: number } | null => {
    const key = ((bx >> 3) * 100003) ^ (bz >> 3)
    const cached = awningCache.get(key)
    if (cached !== undefined) return cached
    if (awningCache.size >= 2048) awningCache.clear()
    let found: { x: number; z: number; y: number } | null = null
    if (!inLane(bx, bz, 6)) {
      const y0 = hasAwningAt(bx, bz, by)
      if (y0 !== null) found = { x: bx, z: bz, y: y0 }
    }
    if (!found) {
      outer: for (const r of [12, 24, 38, 52]) {
        for (let di = 0; di < AWNING_DIRS.length; di++) {
          const tx = Math.round(bx + AWNING_DIRS[di][0] * r)
          const tz = Math.round(bz + AWNING_DIRS[di][1] * r)
          if (inLane(tx, tz, 6)) continue
          const fy = hasAwningAt(tx, tz, by)
          if (fy !== null) {
            found = { x: tx, z: tz, y: fy }
            break outer
          }
        }
      }
    }
    awningCache.set(key, found)
    return found
  }
  const syncPanicFlow = (eye: readonly number[], t: number): ActiveThreat[] => {
    const active: ActiveThreat[] = []
    const collect = (list: readonly Shock[], crash: boolean) => {
      for (let i = list.length - 1; i >= 0 && active.length < 8; i--) {
        const s = list[i], age = t - s.t
        const gunshot = !crash && s.kind === 'gunshot'
        const maxAge = crash ? 12 : gunshot ? 14 : 22
        const maxEyeDist = crash ? REACH + 300 : gunshot ? REACH + 360 : REACH + 450
        if (age < 0 || age > maxAge) continue
        if (Math.hypot(s.at[0] - eye[0], s.at[2] - eye[2]) > maxEyeDist) continue
        const radius = crash
          ? Math.max(160, Math.min(300, s.radius * 6 + 120))
          : gunshot
            ? Math.max(200, Math.min(420, s.radius * 8 + 140))
            : Math.max(220, Math.min(480, s.radius * 10 + 160))
        active.push({ x: s.at[0], y: s.at[1], z: s.at[2], radius, age, maxAge, crash, gunshot })
      }
    }
    collect(o.shocks, false)
    collect(crashShocks, true)
    // Only threats near walkable street elevation affect pedestrians (`Math.abs(st.y - th.y) < 80`); skip
    // high-altitude skyscraper blasts when building the street panic flow field.
    const flowThreats: ActiveThreat[] = []
    let sig = ''
    for (let i = 0; i < active.length; i++) {
      const a = active[i]
      if (Math.abs(a.y - feetAt(Math.round(a.x), Math.round(a.z))) > 120) continue
      flowThreats.push(a)
      sig += `${Math.round(a.x / 32)},${Math.round(a.z / 32)},${Math.round(a.radius / 32)},${a.crash ? 1 : a.gunshot ? 2 : 0};`
    }
    flowFrames++
    const clearing = flowThreats.length === 0 && lastFlowSig !== ''
    const changed = sig !== lastFlowSig && (flowFrames >= 6 || !lastFlowSig)
    const periodic = flowThreats.length > 0 && flowFrames >= 30 && (t - lastFlowRefresh >= 1.0 || t < lastFlowRefresh)
    if (clearing || changed || periodic) {
      lastFlowSig = sig
      lastFlowRefresh = t
      flowFrames = 0
      if (hasWasmFlow()) {
        o.land.nav_flow_clear!()
        if (flowThreats.length) {
          for (let i = 0; i < flowThreats.length; i++) {
            const a = flowThreats[i]
            o.land.nav_flow_add_threat!(a.x, a.y, a.z, a.radius)
          }
          flowSpansActive = o.land.nav_flow_build!()
        } else {
          flowSpansActive = 0
        }
      } else {
        flowSpansActive = flowThreats.length ? 1 : 0
      }
    }
    return active
  }
  const sampleFlow = (x: number, y: number, z: number, th: ActiveThreat): [number, number] => {
    if (flowSpansActive > 0 && hasWasmFlow()) {
      if (o.land.nav_flow_sample!(x, y, z) === 1) {
        const v = wasmView(Float32Array, o.land.memory!, o.land.nav_flow_vec_ptr!(), 2)
        if (Number.isFinite(v[0]) && Number.isFinite(v[1]) && Math.hypot(v[0], v[1]) > 0.1) {
          return [v[0], v[1]]
        }
      }
    }
    const dx = x - th.x, dz = z - th.z, d = Math.hypot(dx, dz) || 1
    return [dx / d, dz / d]
  }
  let lastSeconds = 0
  const navWarm = createNavWarm()
  let lastFolkClock = 0
  let hasFolkStep = false
  let folkPass = 0
  let lastLod: LodStats = { ring1: 0, ring2: 0, ring3: 0, total: 0, capped: 0, suppressedTaken: 0, caps: { ...DEFAULT_RING_CAPS } }
  let macroAt = -99, macroRing3 = 0
  /** Where people were drawn last, for the cars to wait for them on a crossing, plus Ring-1 sidewalk pedestrians for near-miss reactions. */
  const crossing: [number, number, number][] = []
  const nearPeds: [number, number][] = []
  /** Living City Traffic AI state (#164 Phase 3A): sim clock, stats, detour cache, & pedestrian near-miss reaction cues. */
  let simTime = 0
  /** The sim clock in whole milliseconds (race-ai.ts takes an integer so it stays unboxed). */
  const simMs = () => Math.floor(simTime * 1000)
  const aiStats: TrafficAiStats = { laneChanges: 0, detours: 0, sirenYields: 0, activeEmergency: 0, deadlocksResolved: 0 }
  const detourCache = createDetourCache(256)
  const nearMissCues: PedestrianNearMissCue[] = []
  const pedNearMissCool = new Map<string, number>()
  let nextNearMissCueId = 1
  const activeCongested = new Set<string>()
  const blockedRoads = new Set<string>()
  let activeBlockedSig = ''
  let lastCrowdShout = -99, crowdShoutsStat = 0, rtFilmersStat = 0, rtYellersStat = 0, stuckHonksStat = 0, lastStuckHorn = -99, lastPedHorn = -99
  let peopleMs = 0
  const DRIVE_MOVE = { move: NAMED_MOVES.drive, t: 10 } as const
  const driverCabins = new WeakMap<Model, TrafficDriverCabin | null>()
  const driverCabinOf = (m: Model): TrafficDriverCabin | null => {
    let cab = driverCabins.get(m)
    if (cab === undefined) {
      cab = trafficDriverCabin(m)
      driverCabins.set(m, cab)
    }
    return cab
  }
  const folk = (view: View, seconds: number = hasFolkStep ? lastSeconds : simTime): readonly Person[] => {
    if (!on) { shown.length = 0; return shown }
    begin()
    const t0 = performance.now(), t = o.clock(), hour = o.hour(), rain = o.rain(), eye = view.eye, bodies = o.bodies()
    const settled = o.settled?.() ?? NOBODY_SETTLED
    const prevSeconds = lastSeconds
    const prevFolkClock = lastFolkClock
    const dt = hasFolkStep ? Math.max(0, Math.min(0.1, seconds - lastSeconds)) : Math.max(0, Math.min(0.1, seconds))
    const pausedGap = hasFolkStep && seconds - prevSeconds > 1.0
    const rewound = hasFolkStep && (t < prevFolkClock - 1e-4 || seconds < prevSeconds - 1e-4)
    lastSeconds = seconds
    lastFolkClock = t
    hasFolkStep = true
    folkPass++
    wanted(eye)
    let blastShockCount = 0
    for (let i = 0; i < o.shocks.length; i++) if (o.shocks[i].kind !== 'gunshot') blastShockCount++
    if (blastShockCount !== lastAwningShockLen) {
      awningCache.clear()
      lastAwningShockLen = blastShockCount
    }
    warmNav(o.land, navWarm, eye[0], eye[2], dt, DEVICE === 'phone' ? WARM_TILES_PHONE : WARM_TILES)
    const activeThreats = syncPanicFlow(eye, t)
    const nowPerf = simTime
    const activeHorn = hornPulse && nowPerf - hornPulse.t < 2.6 ? hornPulse : null
    if (hornPulse && !activeHorn) hornPulse = null
    // Stuck robotaxis that nearby Ring-1 sidewalk pedestrians react to (turning, yelling, and filming with phones).
    const stuckRT = traffic.filter((c) => c.rtStuck && nowPerf - c.rtStuck.at > 0.6 && Math.hypot(c.x - eye[0], c.z - eye[2]) < REACH + 250)
    const stuckIds = new Set(stuckRT.map((c) => c.id))
    const nearCars = stuckRT.length
      ? [...traffic, ...depotCars, ...parked.values()].filter((c) => Math.hypot(c.x - eye[0], c.z - eye[2]) < 380)
      : []
    const bubblePts: [number, number, number, number][] = []
    // Match people.ts SIGN depth bias (28 cells forward): test only obstacles closer than dist - 28 so walls behind/beside a sidewalk speaker never false-reject, while foreground awnings/buildings that would slice the pill DO reject!
    const rayFree = (tx: number, ty: number, tz: number, pull: number) => {
      const dx = tx - eye[0], dy = ty - eye[1], dz = tz - eye[2]
      const dist = Math.hypot(dx, dy, dz)
      const end = dist - pull
      if (end <= 12) return true
      const steps = Math.min(48, Math.max(10, Math.ceil(end / 4)))
      const uMax = end / dist
      for (let k = 1; k <= steps; k++) {
        const u = 0.06 + (k / steps) * (uMax - 0.06)
        if (u <= 0.05 || u >= uMax) continue
        if (o.land.world_kind(Math.floor(eye[0] + dx * u), Math.floor(eye[1] + dy * u), Math.floor(eye[2] + dz * u)) !== 0) return false
      }
      return true
    }
    // Only show a bystander speech bubble when the speaker AND full pill width have clean LOS (never awning-sliced or hidden behind a vehicle!)
    // and clear both 3D and screen-space separation from other active bubbles.
    const bubblePos = (px: number, py: number, pz: number): [number, number] | null => {
      if (bubblePts.length >= 8) return null
      const dx = px - eye[0], dy = py + 23 - eye[1], dz = pz - eye[2]
      const ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
      if (ahead < 18) return null
      const sx = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (ahead * view.tanHalf * 1.78)
      const sy = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (ahead * view.tanHalf)
      if (Math.abs(sx) > 0.88 || Math.abs(sy) > 0.86) return null
      // Keep world speech pills clear of the center aiming reticle so text never collides with crosshairs.
      if (Math.abs(sx) < 0.28 && Math.abs(sy) < 0.28) return null
      for (const b of bubblePts) {
        if (Math.hypot(px - b[0], pz - b[1]) <= 44) return null
        if (Math.abs(sx - b[2]) < 0.44 && Math.abs(sy - b[3]) < 0.26) return null
      }
      const l2 = dx * dx + dz * dz
      if (l2 > 16) {
        for (const c of nearCars) {
          const tc = ((c.x - eye[0]) * dx + (c.z - eye[2]) * dz) / l2
          if (tc <= 0.04 || tc >= 0.96) continue
          const perp = Math.hypot(c.x - (eye[0] + dx * tc), c.z - (eye[2] + dz * tc))
          const rad = Math.max(c.model.long, c.model.wide) * 0.58 + 7
          const rayY = eye[1] + (py + 19 - eye[1]) * tc
          if (perp < rad && rayY < c.y + c.model.size[1] + 10) return null
        }
        // Also avoid signal-light posts standing directly between the eye and the speech pill (signal heads are pieces, not world_kind!).
        for (const h of headsShown) {
          const th = ((h.x - eye[0]) * dx + (h.z - eye[2]) * dz) / l2
          if (th <= 0.04 || th >= 0.96) continue
          const perp = Math.hypot(h.x - (eye[0] + dx * th), h.z - (eye[2] + dz * th))
          if (perp < 11) return null
        }
      }
      if (!rayFree(px, py + 15, pz, 12)) return null
      // Reject speakers standing directly underneath a storefront awning/overhang so dark speech pills never merge into black awnings!
      for (const oy of [20, 26, 32, 38]) {
        for (const ox of [-2, 0, 2]) {
          if (o.land.world_kind(Math.floor(px + view.right[0] * ox), Math.floor(py + oy), Math.floor(pz + view.right[2] * ox)) !== 0) return null
        }
      }
      // Test the true distance-scaled world footprint of the people.ts SIGN pill against foreground obstacles,
      // and ensure the pill's center doesn't sit directly over an awning overhang behind the speaker.
      const pillTall = Math.max(0.038 * 2 * view.tanHalf * ahead, 2.8) * 1.45
      const pillHalfW = Math.max(16, pillTall * 2.5)
      for (const fy of [0.2, 0.8]) {
        const ty = py + 19.5 + pillTall * fy
        for (const fx of [-0.8, 0, 0.8]) {
          const off = pillHalfW * fx
          const tx = px + view.right[0] * off, tz = pz + view.right[2] * off
          if (!rayFree(tx, ty, tz, 22)) return null
        }
        // Check center of pill for a dark awning immediately behind the speaker so pills never merge into a black awning band.
        for (const back of [4, 12]) {
          const bx = Math.floor(px + view.forward[0] * back)
          const by = Math.floor(ty + view.forward[1] * back)
          const bz = Math.floor(pz + view.forward[2] * back)
          if (o.land.world_kind(bx, by, bz) !== 0 && o.land.world_kind(bx, by - 12, bz) === 0) return null
        }
      }
      return [sx, sy]
    }

    // Pre-collect nearby static/slow vehicle OBBs once per folk() frame for unified lookahead, ORCA, and hard clamping (#1133, #1134).
    pedCarBoxes.length = 0
    const pushPedCarBox = (cx: number, cy: number, cz: number, fx: number, fz: number, hl: number, hw: number, tall: number, vx: number, vz: number) => {
      if (Math.hypot(cx - eye[0], cz - eye[2]) > 460) return
      pedCarBoxes.push({ cx, cy, cz, fx, fz, hl, hw, tall, vx, vz })
    }
    const pushPedCar = (c: Car) => {
      if (c.evicted) return
      const fx = Math.cos(c.heading), fz = Math.sin(c.heading)
      pushPedCarBox(c.x, c.y, c.z, fx, fz, c.model.long * 0.5, c.model.wide * 0.5, c.model.size[1], fx * c.v, fz * c.v)
    }
    for (const th of o.alive.things) {
      if (th.alive === false) continue
      const w = o.alive.where(th)
      if (!w) continue
      const spd = th.state?.speed ?? 0
      // High-speed player vehicle resolves actual contact in the mover (`strikePedestrians`); keep slow/stopped cars solid (#738, #1134).
      if (o.vehicleRagdolls && th === o.alive.riding && (th.controls ?? 'drive') === 'drive' && Math.abs(spd) > ROLL_YIELD_MAX_SPEED) continue
      const box = vehicleBoxCenter(w.at, w.front, w.size ?? th.size, w.com, th.motor?.front)
      if (!box) continue
      const sz = w.size ?? th.size
      pushPedCarBox(box.cx, box.cy, box.cz, box.fx, box.fz, box.hl, box.hw, sz[1], box.fx * spd, box.fz * spd)
    }
    for (let ci = 0; ci < traffic.length; ci++) pushPedCar(traffic[ci])
    for (let ci = 0; ci < depotCars.length; ci++) pushPedCar(depotCars[ci])
    for (let ci = 0; ci < trams.length; ci++) pushPedCar(trams[ci])
    for (let ci = 0; ci < cables.length; ci++) pushPedCar(cables[ci])
    for (const pc of parked.values()) { if (!pc.thing) pushPedCar(pc) }

    const pedCarPush: [number, number] = [0, 0]
    const pedCarBoxPushOut = (px: number, py: number, pz: number, radius: number): boolean => {
      let sx = px, sz = pz, hit = false
      const r2 = radius * radius
      for (let i = 0; i < pedCarBoxes.length; i++) {
        const b = pedCarBoxes[i]
        if (py >= b.cy + b.tall - 2.0 || py + 17 <= b.cy + 1) continue
        const maxR = Math.max(b.hl, b.hw) + radius + 2
        const dx = sx - b.cx, dz = sz - b.cz
        if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) continue
        const rx = -b.fz, rz = b.fx
        const lx = dx * b.fx + dz * b.fz
        const lz = dx * rx + dz * rz
        const cx = lx < -b.hl ? -b.hl : lx > b.hl ? b.hl : lx
        const cz = lz < -b.hw ? -b.hw : lz > b.hw ? b.hw : lz
        const ex = lx - cx, ez = lz - cz
        const d2 = ex * ex + ez * ez
        if (d2 >= r2) continue
        hit = true
        let nlx = 0, nlz = 0, pen = 0
        if (d2 > 1e-8) {
          const d = Math.sqrt(d2)
          pen = radius - d + 0.05
          nlx = ex / d; nlz = ez / d
        } else {
          const dF = b.hl - lx, dB = lx + b.hl, dR = b.hw - lz, dL = lz + b.hw
          if (dF <= dB && dF <= dR && dF <= dL) { nlx = 1; pen = dF + radius + 0.05 }
          else if (dB <= dR && dB <= dL) { nlx = -1; pen = dB + radius + 0.05 }
          else if (dR <= dL) { nlz = 1; pen = dR + radius + 0.05 }
          else { nlz = -1; pen = dL + radius + 0.05 }
        }
        sx += (nlx * b.fx + nlz * rx) * pen
        sz += (nlx * b.fz + nlz * rz) * pen
      }
      pedCarPush[0] = sx - px
      pedCarPush[1] = sz - pz
      return hit
    }

    const pedCarMaxPen = (px: number, py: number, pz: number, radius: number): number => {
      let maxP = 0
      for (let i = 0; i < pedCarBoxes.length; i++) {
        const p = pedCarBoxPen(pedCarBoxes[i], px, py, pz, radius)
        if (p > maxP) maxP = p
      }
      return maxP
    }

    /**
     * Separate depenetration sweep for a walker already embedded inside a vehicle OBB (#1134):
     * permits stepping outward so overlap strictly decreases (without entering any other vehicle,
     * solid voxel column, or prop), while keeping the strict clear-start sweep in `isPedStepClear`.
     */
    const isPedDepenetrationClear = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean => {
      const carR = PED_RVO_RADIUS - 0.35
      const origMax = pedCarMaxPen(x0, y0, z0, carR)
      if (origMax <= 0) return false
      const destMax = pedCarMaxPen(x1, y1, z1, carR)
      if (destMax > 0 && destMax >= origMax - 0.05) return false
      if (!isPedStepClear(x0, y0, z0, x1, y1, z1, false)) return false
      const dist = Math.hypot(x1 - x0, z1 - z0)
      const steps = Math.max(1, Math.ceil(dist / 1.2))
      for (let i = 0; i < pedCarBoxes.length; i++) {
        const b = pedCarBoxes[i]
        const p0 = pedCarBoxPen(b, x0, y0, z0, carR)
        let prevP = p0
        for (let s = 1; s <= steps; s++) {
          const u = s / steps
          const sx = x0 + (x1 - x0) * u
          const sz = z0 + (z1 - z0) * u
          const sy = y0 + (y1 - y0) * u
          const ps = pedCarBoxPen(b, sx, sy, sz, carR)
          if (p0 <= 0) {
            if (ps > 0) return false
          } else {
            if (ps > prevP + 0.15) return false
            prevP = ps
          }
        }
      }
      return true
    }

    /** True if any solid voxel intersects a pedestrian's full 1.8 m height column (`+3..+17`) or shoulders (`±pad`) (#1133, #1134). */
    const pedVoxelBlocked = (px: number, fy: number, pz: number, pad = 1.4): boolean => {
      const ix = Math.round(px), iz = Math.round(pz)
      // Every cell of the column: an overhang one cell thick falls between any spaced samples.
      for (let h = 3; h <= 17; h++) if (o.land.world_kind(ix, fy + h, iz) !== 0) return true
      if (pad > 0) {
        for (let k = 0; k < 4; k++) {
          const ox = k === 0 ? pad : k === 1 ? -pad : 0
          const oz = k === 2 ? pad : k === 3 ? -pad : 0
          const sx = Math.round(px + ox), sz = Math.round(pz + oz)
          if (sx === ix && sz === iz) continue
          if (
            o.land.world_kind(sx, fy + 6, sz) !== 0 ||
            o.land.world_kind(sx, fy + 12, sz) !== 0 ||
            o.land.world_kind(sx, fy + 16, sz) !== 0
          ) return true
        }
      }
      return false
    }

    const isPedSpotClear = (px: number, baseY: number, pz: number, checkCars = true, pad = 1.4): boolean => {
      const ix = Math.round(px), iz = Math.round(pz)
      const ng = o.land.ground_at(ix, iz)
      if (!Number.isFinite(ng) || ng <= -25) return false
      const nfy = surfaceFoot(o.land.feet_at(ix, iz), ng)
      if (nfy <= -25 || Math.abs(nfy - baseY) > 10) return false
      if (pedVoxelBlocked(px, nfy, pz, pad)) return false
      if (o.pushOutProps?.(px, nfy, pz, PED_RVO_RADIUS - 0.6, propPush)) return false
      if (checkCars && pedCarBoxPushOut(px, nfy, pz, PED_RVO_RADIUS - 0.35)) return false
      return true
    }

    const isPedStepClear = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, checkCars = true): boolean => {
      const dist = Math.hypot(x1 - x0, z1 - z0)
      const steps = Math.max(1, Math.ceil(dist / 1.2))
      let prevY = y0
      for (let s = 1; s <= steps; s++) {
        const u = s / steps
        const sx = x0 + (x1 - x0) * u
        const sz = z0 + (z1 - z0) * u
        const ix = Math.round(sx), iz = Math.round(sz)
        const ng = o.land.ground_at(ix, iz)
        if (!Number.isFinite(ng) || ng <= -25) return false
        const nfy = surfaceFoot(o.land.feet_at(ix, iz), ng)
        if (nfy <= -25 || Math.abs(nfy - prevY) > 10) return false
        if (pedVoxelBlocked(sx, nfy, sz, 1.3)) return false
        if (o.pushOutProps?.(sx, nfy, sz, PED_RVO_RADIUS - 0.6, propPush)) return false
        if (checkCars && pedCarBoxPushOut(sx, nfy, sz, PED_RVO_RADIUS - 0.35)) return false
        prevY = nfy
      }
      return Math.abs(y1 - prevY) <= 12
    }

    const separateFromBodies = (px: number, py: number, pz: number, seed: number, minR: number, maxStep = Infinity): [number, number] => {
      let tx = px, tz = pz
      for (let bi = 0; bi < bodies.length; bi++) {
        const b = bodies[bi]
        if (Math.abs(py - b[1]) > 24) continue
        const dx = tx - b[0], dz = tz - b[2], d = Math.hypot(dx, dz)
        if (d < minR) {
          const ux = d > 1e-3 ? dx / d : Math.cos(seed)
          const uz = d > 1e-3 ? dz / d : Math.sin(seed)
          const need = minR - d
          // Hard non-overlap below physical touch (`6.35` cells) resolves immediately; outer comfort margin eases smoothly (#1132).
          const hardNeed = Math.max(0, 6.35 - d)
          const move = Math.max(hardNeed, Math.min(need, maxStep))
          tx += ux * move
          tz += uz * move
        }
      }
      for (let si = 0; si < settled.length; si++) {
        const b = settled[si].at
        if (Math.abs(py - b[1]) > 12) continue
        const dx = tx - b[0], dz = tz - b[2], d = Math.hypot(dx, dz)
        if (d < SETTLED_APART) {
          const ux = d > 1e-3 ? dx / d : Math.cos(seed)
          const uz = d > 1e-3 ? dz / d : Math.sin(seed)
          tx = b[0] + ux * SETTLED_APART
          tz = b[2] + uz * SETTLED_APART
        }
      }
      const prop = o.pushOutProps?.(tx, py, tz, PED_RVO_RADIUS, propPush)
      return prop ? [tx + prop[0], tz + prop[2]] : [tx, tz]
    }

    const timeOf = watching.size
      ? (seed: number, baseTime: number, st: { down: number; flinch: number; turned: number; frozen: boolean }) => {
        const watch = watching.get(seed)
        if (!watch) return baseTime
        if (st.down || st.flinch || st.turned || st.frozen || t < watch.when) { watching.delete(seed); return baseTime }
        if (!stuckIds.has(watch.car)) watch.left ??= t
        // Hold the walk itself while watching. Resume along it and catch up as after a startle.
        const rt = watch.left === undefined ? watch.when : Math.min(t, watch.when + (t - watch.left) * 1.7)
        if (watch.left !== undefined && rt >= t) watching.delete(seed)
        watch.seen = seconds
        return rt
      }
      : undefined

    // Shared deterministic pedestrian evaluation + Three-Ring AI LOD classification & taken suppression (#164).
    // Filter out non-cratering `gunshot` shocks from `walkGraph.query` so bystanders stay upright and immediately
    // enter divergent panic roles (`flee`/`shelter`/`film`/`glance`) via `activeThreats` instead of blast-flopping (#859).
    const blastShocks = o.shocks.some((s) => s.kind === 'gunshot')
      ? o.shocks.filter((s) => s.kind !== 'gunshot')
      : o.shocks
    const queried = walkGraph.query([eye[0], eye[2]], {
      reach: REACH,
      t,
      hour,
      rain,
      taken: o.taken,
      shocks: blastShocks,
      crashShocks,
      feetAt,
      ring3Feet: true,
      timeOf,
    })

    // Refresh Ring-3 macro city count (110–300 m) at throttled cadence without building/evicting distant routes.
    if (seconds - macroAt >= 0.5 || seconds < macroAt) {
      macroAt = seconds
      macroRing3 = walkGraph.countRing3([eye[0], eye[2]], { reach: RING3_RADIUS, hour, rain, taken: o.taken })
    }
    lastLod = { ...queried.stats, ring3: Math.max(queried.stats.ring3, macroRing3), total: queried.stats.ring1 + queried.stats.ring2 + Math.max(queried.stats.ring3, macroRing3) }

    const wasmRvo = hasWasmCrowd()
    const rvoDt = dt > 1e-4 ? dt : 0
    interface PedPrep {
      ev: (typeof queried.people)[number]
      st: CrowdAgentState | null
      x: number; y: number; z: number; yaw: number
      nomX: number; nomZ: number
      prefVx: number; prefVz: number; maxSpeed: number; flags: number
      mode: 'walk' | PanicRole | 'rain' | 'yield'
      panicRole: PanicRole | null
      panicThreat: ActiveThreat | null
      panicEnv: number
      crouched: boolean
      rainSheltered: boolean
      carYield: RollingCarYield | null
      hornFlinch: number; hornTurn: number; hornToward: number; hornGlance: number
      rtReact: { car: Car; env: number; toward: number; dist: number } | null
      shockDown: number
      glance: number
      rvoSlot: number
      movedSpeed: number
    }
    // Driven living vehicles near Ring 1 for driveway/pavement yielding (#738).
    const rollingCars: RollingCar[] = []
    for (let ti = 0; ti < o.alive.things.length; ti++) {
      const th = o.alive.things[ti]
      if (th.alive === false || (th.controls ?? 'drive') !== 'drive') continue
      const w = o.alive.where(th)
      if (!w || Math.hypot(w.at[0] - eye[0], w.at[2] - eye[2]) > 470) continue
      const rc = rollingCarOf(th.id ?? (ti + 1), w.at, w.front, w.size ?? th.size, th.state?.speed ?? 0, th.state?.go ?? 0, w.com, th.motor?.front)
      if (rc) rollingCars.push(rc)
    }
    const preps: PedPrep[] = []
    const rvoIndices: number[] = []
    const cap = wasmRvo ? (o.land.crowd_capacity?.() ?? 512) : 0
    const maxRvoPeds = wasmRvo ? Math.max(0, cap - 96) : 0
    const panicCounts = { flee: 0, shelter: 0, film: 0, glance: 0 }
    let rainShelteredNow = 0

    // Pass 1: per-pedestrian micro-reactions, divergent blast roles, rain-awning shelter, and RVO preferred velocities.
    for (let idx = 0; idx < queried.people.length; idx++) {
      const ev = queried.people[idx]
      const { seed, down, flinch, turned, lod } = ev
      let x = ev.x, z = ev.z, y = ev.at[1], yaw = ev.yaw
      const gNom = groundAt(x, z)
      if (!Number.isFinite(y) || y <= -25 || !Number.isFinite(gNom) || gNom <= -25) continue
      y = clampPedY(y, x, z, 10)
      const hx = ev.hx, hz = ev.hz
      let hornFlinch = 0, hornTurn = 0, hornToward = 0, hornGlance = 0
      let rtReact: { car: Car; env: number; toward: number; dist: number } | null = null
      let hdx = 0, hdz = 0, rtdx = 0, rtdz = 0
      let want = 0

      // Ring 1 (<= 35 m): horn & near-miss micro-reactions (and fallback `aside` when WASM RVO is absent).
      if (lod === 1) {
        const high = feetAt(x, z)
        if (!wasmRvo) want = bodies.length && !down ? aside(x, z, high, hx, hz, bodies) : 0
        if (activeHorn && !down) {
          const dx = x - activeHorn.x, dz = z - activeHorn.z, d = Math.hypot(dx, dz)
          if (d < 140 && Math.abs(high - activeHorn.y) < 30) {
            const age = nowPerf - activeHorn.t
            const nearness = 1 - ease((d - 30) / 110)
            hornFlinch = ease(age / 0.14) * (1 - ease((age - 0.55) / 0.85)) * nearness * 0.65
            hornToward = Math.atan2(activeHorn.x - x, -(activeHorn.z - z))
            const turnEnv = ease(age / 0.18) * (1 - ease((age - 1.4) / 1.1))
            if (d < 95) hornTurn = 0.65 * turnEnv * nearness
            else hornGlance = turnEnv * nearness
            const ahead = dx * activeHorn.fx + dz * activeHorn.fz
            const lat = dx * (-activeHorn.fz) + dz * activeHorn.fx
            if (ahead > -25 && ahead < 140 && Math.abs(lat) < 55) {
              const sideSign = lat >= 0 ? 1 : -1
              const clear = (1 - ease((Math.abs(lat) - 16) / 39)) * ease(age / 0.22) * (1 - ease((age - 1.55) / 1.0)) * 14
              hdx = -activeHorn.fz * sideSign * clear
              hdz = activeHorn.fx * sideSign * clear
            }
          }
        }
        // Pedestrian-vehicle near-miss micro-reactions (#164 Phase 3A): visibly flinch and step back away from close passing cars.
        if (nearMissCues.length && !down) {
          for (let ci = 0; ci < nearMissCues.length; ci++) {
            const cue = nearMissCues[ci]
            const age = simTime - cue.at
            if (age < 0 || age > 2.2) continue
            const distC = Math.hypot(x - cue.pedX, z - cue.pedZ)
            if (distC > 38) continue
            const nearEnv = 1 - ease((distC - 12) / 26)
            const flinchEnv = ease(age / 0.12) * (1 - ease((age - 0.55) / 0.9)) * cue.severity * nearEnv * 0.85
            if (flinchEnv > hornFlinch) {
              hornFlinch = flinchEnv
              hornToward = Math.atan2(cue.carX - x, -(cue.carZ - z))
              hornGlance = Math.max(hornGlance, Math.min(1, flinchEnv * 1.1))
            }
            const stepAmt = ease(age / 0.16) * (1 - ease((age - 0.75) / 1.1)) * (10 + 10 * cue.severity) * nearEnv
            hdx += cue.stepDirX * stepAmt
            hdz += cue.stepDirZ * stepAmt
          }
        }
      }
      // Crowd reaction to a stuck robotaxi blocking an intersection or narrow street (Ring 1 & Ring 2 within 28 m of the car):
      if (lod <= 2 && stuckRT.length && !down && !flinch && !ev.crossing && !activeThreats.length) {
        const high = feetAt(x, z)
        let bestD = 280, bestC: Car | null = null
        for (const sc of stuckRT) {
          const d = Math.hypot(sc.x - x, sc.z - z)
          if (d < bestD && Math.abs(sc.y - high) < 40) { bestD = d; bestC = sc }
        }
        if (bestC) {
          const age = nowPerf - bestC.rtStuck!.at
          const env = ease((age - 0.5) / 0.7) * (1 - ease((bestD - 200) / 80))
          if (env > 0.05) {
            rtReact = { car: bestC, env, toward: Math.atan2(bestC.x - x, -(bestC.z - z)), dist: bestD }
            let watch = watching.get(seed)
            if (!watch || watch.car !== bestC.id || watch.left !== undefined) {
              watch = { car: bestC.id, when: ev.routeTime, seen: seconds }
              watching.set(seed, watch)
            }
            if (!watch.gather) {
              const curbSafe = (tx: number, tz: number, curY: number): number | null => {
                if (inLane(tx, tz, 7)) return null
                const ix = Math.round(tx), iz = Math.round(tz), fy = feetAt(tx, tz)
                if (Math.abs(fy - curY) > 4 || Math.abs(fy - bestC.y) >= 35) return null
                const groundCell = o.land.world_kind(ix, fy - 1, iz)
                const groundMat = groundCell & 15
                // Keep bystanders on sidewalks (never asphalt=6, track=12, water=5, sand=4, rubble bit 16, or road markings/crosswalks: CONCRETE=7 + grey(1)=2).
                if (groundMat === 6 || groundMat === 12 || groundMat === 5 || groundMat === 4 || (groundCell & 16) !== 0 || (groundMat === 7 && (groundCell >> 8) === 2)) return null
                return o.land.world_kind(ix, fy + 6, iz) === 0
                  && o.land.world_kind(ix, fy + 10, iz) === 0
                  && o.land.world_kind(ix, fy + 14, iz) === 0
                  ? fy
                  : null
              }
              const openSky = (tx: number, tz: number) => {
                const ix = Math.round(tx), iz = Math.round(tz), fy = feetAt(tx, tz)
                for (let yy = 18; yy <= 40; yy += 4) if (o.land.world_kind(ix, fy + yy, iz) !== 0) return false
                return true
              }
              // Walk briskly along the sidewalk curb to gather beside the stuck robotaxi (sliding parallel to the curb
              // when the direct chord crosses asphalt, while staying off road lanes, crosswalks, and walls).
              const cfx = Math.cos(bestC.heading), cfz = Math.sin(bestC.heading)
              const alongOff = (chance(seed, 74) - 0.5) * 44
              const tgtX = bestC.x + cfx * alongOff, tgtZ = bestC.z + cfz * alongOff
              let cx = x, cz = z, curY = high, walked = 0
              const path: [number, number][] = [[0, 0]]
              const STEP = 4
              for (let s = 0; s < 35; s++) {
                const toCar = Math.hypot(bestC.x - cx, bestC.z - cz)
                const tdx = tgtX - cx, tdz = tgtZ - cz, toTgt = Math.hypot(tdx, tdz)
                if (toCar <= 44 || toTgt <= 10) break
                if (walked >= 24 && toCar <= 58 && openSky(cx, cz)) break
                const ux = tdx / toTgt, uz = tdz / toTgt
                const parSign = (tdx * cfx + tdz * cfz) >= 0 ? 1 : -1
                const px = cfx * parSign, pz = cfz * parSign
                const bx = ux + px, bz = uz + pz, bl = Math.hypot(bx, bz) || 1
                const c35 = 0.819152, s35 = 0.573576, c65 = 0.422618, s65 = 0.906308
                const dirs: readonly [number, number][] = [
                  [ux, uz],
                  [bx / bl, bz / bl],
                  [px, pz],
                  [ux * c35 - uz * s35, ux * s35 + uz * c35],
                  [ux * c35 + uz * s35, -ux * s35 + uz * c35],
                  [ux * c65 - uz * s65, ux * s65 + uz * c65],
                  [ux * c65 + uz * s65, -ux * s65 + uz * c65],
                ]
                let moved = false
                for (let di = 0; di < dirs.length; di++) {
                  const nx = cx + dirs[di][0] * STEP, nz = cz + dirs[di][1] * STEP
                  if (Math.hypot(tgtX - nx, tgtZ - nz) >= toTgt - 0.8) continue
                  if (Math.hypot(bestC.x - nx, bestC.z - nz) < 40) continue
                  const nfy = curbSafe(nx, nz, curY)
                  if (nfy === null) continue
                  cx = nx; cz = nz; curY = nfy; walked += STEP
                  path.push([cx - x, cz - z])
                  moved = true; break
                }
                if (!moved) break
              }
              watch.gather = { path, dist: walked }
            }
            if (watch.gather.dist > 0.5 && watch.gather.path.length > 1) {
              const moveDur = Math.max(0.9, watch.gather.dist / 30)
              const moveEnv = ease((age - 0.35) / moveDur)
              const lastIdx = watch.gather.path.length - 1
              const pos = moveEnv * lastIdx
              const i0 = Math.min(lastIdx, Math.floor(pos))
              const i1 = Math.min(lastIdx, i0 + 1)
              const frac = pos - i0
              rtdx = watch.gather.path[i0][0] + (watch.gather.path[i1][0] - watch.gather.path[i0][0]) * frac
              rtdz = watch.gather.path[i0][1] + (watch.gather.path[i1][1] - watch.gather.path[i0][1]) * frac
            }
          }
        }
      }

      const nomX = x + hdx + rtdx
      const nomZ = z + hdz + rtdz
      let effLod = lod
      // Ring 2/3 hysteresis (#381): keep a diverged walker (fleeing, sheltering, or displaced > 8 cells off route)
      // in Ring 2 ONLY while it was active in Ring 1/2 on the previous pass, until it walks back onto its route;
      // once settled into Ring 3, retire its crowd state so route advance never re-promotes or flickers it.
      if (effLod === 3) {
        const prevSt = crowdAgents.get(seed)
        if (prevSt) {
          const prevGap = pausedGap ? prevSeconds - prevSt.seen : seconds - prevSt.seen
          const prevDist = Math.hypot(prevSt.x - nomX, prevSt.z - nomZ)
          if (!rewound && prevSt.r2Pass === folkPass - 1 && prevGap <= 1.5 && prevDist <= 800 && (prevSt.mode !== 'walk' || prevDist > 2.0)) {
            effLod = 2
            ev.lod = 2
          } else {
            crowdAgents.delete(seed)
          }
        }
      }
      let st: CrowdAgentState | null = null
      let mode: 'walk' | PanicRole | 'rain' | 'yield' = 'walk'
      let panicRole: PanicRole | null = null
      let panicThreat: ActiveThreat | null = null
      let panicEnv = 0
      let crouched = false
      let rainSheltered = false
      let carYield: RollingCarYield | null = null
      let prefVx = 0, prefVz = 0, maxSpeed = Math.max(16, ev.speed * 1.35)
      let flags = CROWD_FLAG_IGNORE_WORLD
      let rvoSlot = -1
      let shockDown = 0

      // Ring 1 & Ring 2: persistent crowd state for WASM RVO2 avoidance, panic flow fields, divergent reactions & rain-awning shelter.
      if (effLod <= 2) {
        st = crowdAgents.get(seed) ?? null
        const distNom = st ? Math.hypot(st.x - nomX, st.z - nomZ) : 0
        // Distinguish a real sim-clock jump (e.g. Time Rewind) from a tab-hide / frame-stall pause where `folk()`
        // stopped running: if the agent was visible just before the pause (`prevSeconds - st.seen <= 1.5`), keep its
        // live position instead of snapping visible pedestrians 15–60 m back onto their nominal route (#347).
        const clockJump = st
          ? (pausedGap
              ? Math.abs((t - prevFolkClock) - (seconds - prevSeconds)) > 1.5
              : Math.abs((t - st.clock) - (seconds - st.seen)) > 1.0)
          : false
        const gapSinceSeen = st ? (pausedGap ? prevSeconds - st.seen : seconds - st.seen) : Infinity
        const stGround = st ? groundAt(st.x, st.z) : gNom
        const stale = !st || rewound || clockJump || gapSinceSeen > 1.5 || seconds < st.seen - 0.5 || distNom > 800 || !Number.isFinite(stGround) || stGround <= -25
        if (stale) {
          let sx = nomX, sz = nomZ
          const gNomPos = groundAt(sx, sz)
          let sy = Number.isFinite(gNomPos) && gNomPos > -25
            ? ((sx === x && sz === z) ? y : Math.max(gNomPos + 1, feetAt(sx, sz)))
            : (sx = x, sz = z, y)
          if (effLod === 1 && !isPedSpotClear(sx, sy, sz, true, 1.3)) {
            outerSpawn: for (const rad of [4, 8, 13, 18]) {
              for (let di = 0; di < AWNING_DIRS.length; di++) {
                const cx = nomX + AWNING_DIRS[di][0] * rad
                const cz = nomZ + AWNING_DIRS[di][1] * rad
                const cg = groundAt(cx, cz)
                if (!Number.isFinite(cg) || cg <= -25) continue
                const cfy = Math.max(cg + 1, feetAt(cx, cz))
                if (Math.abs(cfy - sy) <= 18 && isPedSpotClear(cx, cfy, cz, true, 1.3)) {
                  sx = cx; sz = cz; sy = cfy
                  break outerSpawn
                }
              }
            }
          }
          st = {
            x: sx,
            z: sz,
            y: sy,
            vx: ev.walking > 0.1 ? hx * ev.speed : 0,
            vz: ev.walking > 0.1 ? hz * ev.speed : 0,
            seen: seconds,
            clock: t,
            r2Pass: folkPass,
            mode: 'walk',
            anchorX: sx,
            anchorZ: sz,
            anchorAt: seconds,
            netSpeed: ev.walking > 0.1 ? ev.speed : 0,
            stuckS: 0,
            yaw: ev.yaw,
            prefVx: ev.walking > 0.1 ? hx * ev.speed : 0,
            prefVz: ev.walking > 0.1 ? hz * ev.speed : 0,
          }
          crowdAgents.set(seed, st)
        } else {
          st!.seen = seconds
          st!.clock = t
          st!.r2Pass = folkPass
          st!.y = clampPedY(st!.y, st!.x, st!.z, 10)
        }

        if (o.shocks.length && down <= 0.3) {
          for (let si = o.shocks.length - 1; si >= 0; si--) {
            const sh = o.shocks[si]
            if (sh.kind === 'gunshot') continue
            const age = t - sh.t
            if (age > 6.5) break
            if (age < 0) continue
            const d3 = Math.hypot(st!.x - sh.at[0], st!.z - sh.at[2], (st!.y + 9) - sh.at[1])
            const close = sh.radius * 2.5 + 10
            if (d3 < close) {
              const held = 4.4 + 1.4 * chance(seed, 31)
              if (age < held) shockDown = Math.max(shockDown, ease(age / 0.3) * (1 - ease((age - held + 1.2) / 1.2)))
            }
          }
        }
        const effDown = Math.max(down, shockDown)

        // Check active nearby blast/crash/gunshot threat for divergent crowd reactions (with perimeter hysteresis so fleeing
        // pedestrians never oscillate back and forth across `th.radius` against the nominal-route pull, #255).
        let perimeterWait = false
        if (activeThreats.length && effDown <= 0.3) {
          let bestTh: ActiveThreat | null = null, bestRatio = 1, bestDist = Infinity
          const hysteresisPad = st!.panicAt !== undefined ? 32 : 0
          for (let ti = 0; ti < activeThreats.length; ti++) {
            const th = activeThreats[ti]
            const d = Math.hypot(st!.x - th.x, st!.z - th.z)
            if (d < th.radius + hysteresisPad && Math.abs(st!.y - th.y) < 80) {
              const ratio = d / (th.radius + hysteresisPad)
              if (ratio < bestRatio) { bestRatio = ratio; bestTh = th; bestDist = d }
            }
          }
          if (bestTh) {
            const wasShot = down > 0.05 || Boolean(o.injured?.(seed))
            panicThreat = bestTh
            const maxAge = bestTh.maxAge
            panicEnv = ease(bestTh.age / 0.25) * (1 - ease((bestTh.age - (maxAge - 3)) / 3))
            const u = chance(seed, 513)
            panicRole = wasShot
              ? (u < 0.35 ? 'shelter' : 'flee')
              : (u < 0.45 ? 'flee' : u < 0.65 ? 'shelter' : u < 0.90 ? 'film' : 'glance')
            mode = panicRole
            panicCounts[panicRole]++
            st!.panicAt ??= seconds

            if (panicRole === 'flee') {
              st!.crouched = false
              if (bestDist >= bestTh.radius) {
                // Reached safe perimeter outside `th.radius`: hold breath / watch from safety instead of walking back into danger.
                prefVx = 0; prefVz = 0; maxSpeed = 10
                flags = 0
                perimeterWait = true
              } else {
                const [fx, fz] = sampleFlow(st!.x, st!.y, st!.z, bestTh)
                maxSpeed = Math.max(25, ev.speed * 1.7)
                prefVx = fx * maxSpeed
                prefVz = fz * maxSpeed
                // Use cached NavTile wall/crater awareness while fleeing blasts.
                flags = flowSpansActive > 0 ? 0 : CROWD_FLAG_IGNORE_WORLD
              }
            } else if (panicRole === 'shelter') {
              flags = 0
              if (st!.coverSpot === undefined) {
                st!.coverSpot = findAwningNear(Math.round(st!.x), Math.round(st!.y), Math.round(st!.z))
              }
              if (st!.coverSpot) {
                const cdx = st!.coverSpot.x - st!.x, cdz = st!.coverSpot.z - st!.z, cd = Math.hypot(cdx, cdz)
                // Hysteresis: enter crouch within 5 cells of cover, exit only if pushed past 10 cells so RVO nudges never pop standing/crouching.
                const stayCrouched = st!.crouched ? cd <= 10 : cd <= 5
                st!.crouched = stayCrouched
                if (!stayCrouched) {
                  maxSpeed = Math.max(20, ev.speed * 1.4)
                  const spd = rvoDt > 0 ? Math.min(maxSpeed, cd / rvoDt) : 0
                  prefVx = (cdx / cd) * spd
                  prefVz = (cdz / cd) * spd
                } else {
                  prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true
                }
              } else {
                prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true; st!.crouched = true
              }
            } else if (panicRole === 'film') {
              flags = 0
              st!.crouched = false
              const fdx = st!.x - bestTh.x, fdz = st!.z - bestTh.z, fd = Math.hypot(fdx, fdz) || 1
              if (fd < 72) {
                maxSpeed = 18
                prefVx = (fdx / fd) * 16
                prefVz = (fdz / fd) * 16
              } else {
                prefVx = 0; prefVz = 0; maxSpeed = 10
              }
            } else {
              // 'glance': startle/freeze briefly for 3.5s, then resume walking while glancing back.
              flags = 0
              st!.crouched = false
              if (bestTh.age < 3.5) {
                prefVx = 0; prefVz = 0; maxSpeed = 10
              } else {
                const routeVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
                const routeVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
                prefVx = routeVx + (nomX - st!.x) * 2.5
                prefVz = routeVz + (nomZ - st!.z) * 2.5
              }
            }
          } else {
            st!.coverSpot = undefined
            st!.panicAt = undefined
            st!.crouched = false
          }
        } else {
          st!.coverSpot = undefined
          st!.panicAt = undefined
          st!.crouched = false
        }

        // Driveway/pavement yield for slow-rolling vehicles (Ring 1, non-panicking, upright, #738).
        const prevYieldAction = st!.yieldAction
        if (!panicRole && effDown <= 0.3 && lod === 1 && rollingCars.length > 0) {
          const nomRouteVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
          const nomRouteVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
          const wantVx = nomRouteVx + (nomX - st!.x) * YIELD_ROUTE_PULL_PER_S
          const wantVz = nomRouteVz + (nomZ - st!.z) * YIELD_ROUTE_PULL_PER_S
          carYield = evaluateRollingCarYield(
            st!.x, st!.y, st!.z, wantVx, wantVz, PED_RVO_RADIUS, rollingCars,
            st!.yieldCarId, st!.yieldSide, st!.yieldAction,
            probeYieldClearance,
          )
          if (carYield) {
            mode = 'yield'
            st!.yieldCarId = carYield.carId
            st!.yieldSide = carYield.side
            st!.yieldAction = carYield.action
            st!.yieldUntil = undefined
            flags = CROWD_FLAG_IGNORE_WORLD
            if (carYield.action === 'step') {
              maxSpeed = Math.max(24, ev.speed * 1.8)
              prefVx = carYield.dirX * maxSpeed
              prefVz = carYield.dirZ * maxSpeed
            } else {
              prefVx = 0; prefVz = 0; maxSpeed = 10
            }
          } else {
            st!.yieldCarId = undefined
            st!.yieldSide = undefined
            st!.yieldAction = undefined
          }
        } else {
          st!.yieldCarId = undefined
          st!.yieldSide = undefined
          st!.yieldAction = undefined
        }

        // Rain-awning shelter seeking when rain > 0.3 (Ring 1 & Ring 2, non-panicking, non-yielding, off crosswalks).
        if (!panicRole && !carYield && rain > 0.3 && down <= 0.3 && !ev.crossing && ev.kind !== 1 && !rtReact && chance(seed, 521) < 0.82) {
          if (st!.rainSpot === undefined) {
            const baseAwning = findAwningNear(Math.round(nomX), Math.round(y), Math.round(nomZ))
            if (baseAwning) {
              // Deterministic small spread under wide awnings so sheltering crowds distribute naturally.
              const ang = chance(seed, 523) * Math.PI * 2
              const offR = 3 + chance(seed, 524) * 7
              const sx = Math.round(baseAwning.x + Math.cos(ang) * offR)
              const sz = Math.round(baseAwning.z + Math.sin(ang) * offR)
              const sy = !inLane(sx, sz, 6) ? hasAwningAt(sx, sz, baseAwning.y) : null
              st!.rainSpot = sy !== null ? { x: sx, z: sz, y: sy } : baseAwning
            } else {
              st!.rainSpot = null
            }
          }
          if (st!.rainSpot) {
            mode = 'rain'
            flags = 0
            const adx = st!.rainSpot.x - st!.x, adz = st!.rainSpot.z - st!.z, ad = Math.hypot(adx, adz)
            if (ad > 6 && hasAwningAt(st!.x, st!.z, st!.y) === null) {
              maxSpeed = Math.max(16, ev.speed * 1.25)
              const spd = rvoDt > 0 ? Math.min(maxSpeed, ad / rvoDt) : 0
              prefVx = (adx / ad) * spd
              prefVz = (adz / ad) * spd
            } else {
              prefVx = 0; prefVz = 0; maxSpeed = 10
              rainSheltered = true
              rainShelteredNow++
            }
          }
        } else if (rain <= 0.3) {
          st!.rainSpot = undefined
        }

        // Standard route tracking with smooth pull back onto sidewalk after local avoidance.
        if (mode === 'walk') {
          if (effDown > 0.3) {
            prefVx = 0; prefVz = 0; maxSpeed = 0; flags = CROWD_FLAG_STATIC
          } else {
            // Never walk straight back into an active blast perimeter when standing safely outside it (#255).
            let holdOutsideThreat = false
            for (let ti = 0; ti < activeThreats.length; ti++) {
              const th = activeThreats[ti]
              if (Math.abs(st!.y - th.y) >= 80) continue
              const dSelf = Math.hypot(st!.x - th.x, st!.z - th.z)
              const dNomTh = Math.hypot(nomX - th.x, nomZ - th.z)
              if (dSelf < th.radius + 45 && dNomTh < th.radius + 16 && dNomTh < dSelf) {
                holdOutsideThreat = true
                break
              }
            }
            if (holdOutsideThreat) {
              prefVx = 0; prefVz = 0; maxSpeed = 10
            } else {
              // Shift a walker's target clear of settled café patrons / gathering crowds so nobody pushes into a patron forever (#255).
              let goalX = nomX, goalZ = nomZ
              const keepR = SETTLED_APART + 0.6
              for (let si = 0; si < settled.length; si++) {
                const b = settled[si].at
                if (Math.abs(st!.y - b[1]) > 12) continue
                const gdx = goalX - b[0], gdz = goalZ - b[2], gd = Math.hypot(gdx, gdz)
                if (gd < keepR) {
                  let ux = st!.x - b[0], uz = st!.z - b[2]
                  const ul = Math.hypot(ux, uz)
                  if (ul > 1e-3) { ux /= ul; uz /= ul }
                  else if (gd > 1e-3) { ux = gdx / gd; uz = gdz / gd }
                  else { ux = Math.cos(seed); uz = Math.sin(seed) }
                  let candX = b[0] + ux * keepR, candZ = b[2] + uz * keepR
                  const cfy = feetAt(candX, candZ)
                  if (cfy > -25 && (o.land.world_kind(Math.round(candX), cfy + 6, Math.round(candZ)) !== 0 || o.land.world_kind(Math.round(candX), cfy + 14, Math.round(candZ)) !== 0)) {
                    for (const [px, pz] of [[-uz, ux], [uz, -ux], [-ux, -uz]] as const) {
                      const tx = b[0] + px * keepR, tz = b[2] + pz * keepR
                      const tfy = feetAt(tx, tz)
                      if (tfy > -25 && o.land.world_kind(Math.round(tx), tfy + 6, Math.round(tz)) === 0 && o.land.world_kind(Math.round(tx), tfy + 14, Math.round(tz)) === 0) {
                        candX = tx; candZ = tz; break
                      }
                    }
                  }
                  goalX = candX; goalZ = candZ
                }
              }
              const routeVx = !ev.frozen && !rtReact && ev.walking > 0.05 ? hx * ev.speed : 0
              const routeVz = !ev.frozen && !rtReact && ev.walking > 0.05 ? hz * ev.speed : 0
              const pull = ev.crossing || ev.kind === 1 ? 5.0 : 3.2
              prefVx = routeVx + (goalX - st!.x) * pull
              prefVz = routeVz + (goalZ - st!.z) * pull
              maxSpeed = distNom > 450 ? Math.max(26, ev.speed * 1.8) : rtReact ? Math.max(22, ev.speed * 1.6) : Math.max(16, ev.speed * 1.4)
              if (lod === 1 && (distNom > 3 || st!.avoidSign !== undefined)) flags = 0

              // Proactive Ring-1 sidewalk obstacle lookahead & multi-angle detour steering (#1133, #1177):
              // Detects low fire-escape overhangs, building corners, parked cars, and props ahead before impact,
              // commits smoothly to the clearer side with hysteresis, passes parallel along long obstacles, and
              // rejoins the sidewalk only once the return path is clear.
              const wantSpd = Math.hypot(prefVx, prefVz)
              if (lod === 1 && !ev.frozen && !rtReact && wantSpd > 2.5 && (st!.yieldUntil === undefined || seconds >= st!.yieldUntil)) {
                const routeSpd = Math.hypot(routeVx, routeVz)
                // Base forward direction: when already detouring around a long obstacle, steer along route heading
                // rather than letting the lateral pull back onto `goalX, goalZ` yank us into the obstacle's flank.
                let baseUx = prefVx / wantSpd, baseUz = prefVz / wantSpd
                if (st!.avoidSign !== undefined && routeSpd > 1.5) {
                  baseUx = routeVx / routeSpd
                  baseUz = routeVz / routeSpd
                }
                const directUx = prefVx / wantSpd, directUz = prefVz / wantSpd
                const probeRay = (ux: number, uz: number, maxD: number, stepD = 4): number => {
                  let clearD = 0
                  let prevY = st!.y
                  for (let d = stepD; d <= maxD; d += stepD) {
                    const px = st!.x + ux * d, pz = st!.z + uz * d
                    if (!isPedSpotClear(px, prevY, pz, true, 1.4)) break
                    prevY = feetAt(px, pz)
                    clearD = d
                  }
                  return clearD
                }
                const directClear = probeRay(directUx, directUz, 16, 4)
                const fwdClear = st!.avoidSign !== undefined ? probeRay(baseUx, baseUz, 16, 4) : directClear
                const needAvoid = fwdClear < 16 || (st!.avoidSign !== undefined && directClear < 16)
                if (needAvoid) {
                  flags = 0
                  st!.avoidClearS = 0
                  if (fwdClear < 16) {
                    // Score candidate steering angles on both sides (`±30..125 deg`) for clearance + wrap-around forward progress.
                    let bestScore = -1e9
                    let bestAng = st!.avoidAngle ?? 0
                    let bestSign: 1 | -1 = st!.avoidSign ?? (chance(seed, 611) < 0.5 ? 1 : -1)
                    let bestFree = 0
                    const mags = [0.52, 0.90, 1.28, 1.66, 2.08]
                    for (const sign of [1, -1] as const) {
                      for (let mi = 0; mi < mags.length; mi++) {
                        const mag = mags[mi]
                        const ang = sign * mag
                        const ca = Math.cos(ang), sa = Math.sin(ang)
                        const dx = baseUx * ca - baseUz * sa
                        const dz = baseUx * sa + baseUz * ca
                        const freeD = probeRay(dx, dz, 32, 4)
                        if (freeD < 4) continue
                        // Check if stepping out to `stepOut` cells along this angle opens a clear forward lane past the obstacle!
                        const stepOut = Math.min(20, freeD)
                        const ox = st!.x + dx * stepOut, oz = st!.z + dz * stepOut
                        const oy = feetAt(ox, oz)
                        let wrapBonus = 0
                        if (oy > -25 && isPedSpotClear(ox + baseUx * 10, oy, oz + baseUz * 10, true, 1.4)) wrapBonus += 10
                        if (wrapBonus > 0) {
                          const oy1 = feetAt(ox + baseUx * 10, oz + baseUz * 10)
                          if (oy1 > -25 && isPedSpotClear(ox + baseUx * 20, oy1, oz + baseUz * 20, true, 1.4)) wrapBonus += 12
                        }
                        // Also check deeper lateral escape (e.g. stepping around a full car width ~28 cells).
                        if (freeD >= 24) {
                          const ox2 = st!.x + dx * 28, oz2 = st!.z + dz * 28
                          const oy2 = feetAt(ox2, oz2)
                          if (oy2 > -25 && isPedSpotClear(ox2 + baseUx * 12, oy2, oz2 + baseUz * 12, true, 1.4)) wrapBonus += 14
                        }
                        const hyst = st!.avoidSign === sign && freeD >= 8 ? 10 : 0
                        const fwdDot = dx * baseUx + dz * baseUz
                        const score = freeD + wrapBonus + hyst + fwdDot * 6 - mag * 3.5
                        if (score > bestScore) {
                          bestScore = score
                          bestAng = ang
                          bestSign = sign
                          bestFree = freeD
                        }
                      }
                    }
                    if (bestFree >= 4) {
                      st!.avoidSign = bestSign
                      const prevAng = st!.avoidAngle ?? 0
                      const maxTurn = Math.max(0.15, 5.5 * Math.max(dt, 1 / 60))
                      const dAng = Math.max(-maxTurn, Math.min(maxTurn, bestAng - prevAng))
                      st!.avoidAngle = prevAng + dAng
                      const ca = Math.cos(st!.avoidAngle), sa = Math.sin(st!.avoidAngle)
                      const cruise = Math.min(maxSpeed, Math.max(ev.speed, 13))
                      prefVx = (baseUx * ca - baseUz * sa) * cruise
                      prefVz = (baseUx * sa + baseUz * ca) * cruise
                    }
                  } else {
                    // Forward parallel lane is clear while direct return to sidewalk is still blocked by the obstacle's flank:
                    // ease `avoidAngle` toward 0 relative to route direction `(baseUx, baseUz)` and walk cleanly past it!
                    const prevAng = st!.avoidAngle ?? 0
                    const maxTurn = Math.max(0.15, 5.5 * Math.max(dt, 1 / 60))
                    st!.avoidAngle = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
                    const ca = Math.cos(st!.avoidAngle), sa = Math.sin(st!.avoidAngle)
                    const cruise = Math.min(maxSpeed, Math.max(ev.speed, 13))
                    prefVx = (baseUx * ca - baseUz * sa) * cruise
                    prefVz = (baseUx * sa + baseUz * ca) * cruise
                  }
                } else if (st!.avoidSign !== undefined) {
                  // Both forward and return-to-sidewalk rays are clear: smoothly rejoin sidewalk with hysteresis.
                  st!.avoidClearS = (st!.avoidClearS ?? 0) + dt
                  const prevAng = st!.avoidAngle ?? 0
                  const maxTurn = Math.max(0.15, 5.5 * Math.max(dt, 1 / 60))
                  st!.avoidAngle = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
                  if (st!.avoidClearS >= 0.45 && Math.abs(st!.avoidAngle) < 0.08) {
                    st!.avoidSign = undefined
                    st!.avoidAngle = 0
                    st!.avoidClearS = 0
                  }
                }
              }
            }
          }
        }

        // Reset progress window on mode transitions (and wait <-> step yield transitions) so starting to step never lags.
        if (st!.mode !== mode || (mode === 'yield' && st!.yieldAction !== prevYieldAction)) {
          st!.anchorX = st!.x
          st!.anchorZ = st!.z
          st!.anchorAt = seconds
          st!.netSpeed = Math.hypot(prefVx, prefVz) > 2 ? Math.min(maxSpeed, Math.hypot(prefVx, prefVz)) : 0
          st!.stuckS = 0
          st!.yieldUntil = undefined
        }

        // Stuck recovery: sidestep around blocking patios/cars/corners first, then yield/idle cleanly if boxed in (#255).
        if (mode !== 'yield' && (flags & CROWD_FLAG_STATIC) === 0 && !perimeterWait) {
          if (st!.yieldUntil !== undefined && seconds < st!.yieldUntil) {
            prefVx = 0; prefVz = 0; maxSpeed = 10
          } else {
            if (st!.yieldUntil !== undefined) st!.yieldUntil = undefined
            const pMag = Math.hypot(prefVx, prefVz)
            if (st!.stuckS >= 2.2 && pMag > 2.0) {
              st!.yieldUntil = seconds + 2.5
              st!.stuckS = 0
              prefVx = 0; prefVz = 0; maxSpeed = 10
            } else if (st!.stuckS >= 0.9 && pMag > 2.0 && st!.avoidSign === undefined) {
              if (st!.detourSign === undefined) {
                const ux = prefVx / pMag, uz = prefVz / pMag
                // Probe left vs right 8 cells laterally with full height & vehicle clearance (#1133).
                const lClear = isPedSpotClear(st!.x - uz * 8, st!.y, st!.z + ux * 8, true, 1.4)
                const rClear = isPedSpotClear(st!.x + uz * 8, st!.y, st!.z - ux * 8, true, 1.4)
                st!.detourSign = !lClear && rClear ? -1 : !rClear && lClear ? 1 : (chance(seed, 611) < 0.5 ? 1 : -1)
              } else if (st!.stuckS >= 1.65) {
                st!.detourSign = -st!.detourSign
              }
              const sign = st!.detourSign
              const ang = sign * 1.25 // ~72 deg tangential steer around obstacle
              const ca = Math.cos(ang), sa = Math.sin(ang)
              const nvx = prefVx * ca - prefVz * sa
              const nvz = prefVx * sa + prefVz * ca
              prefVx = nvx; prefVz = nvz
            } else if (st!.stuckS < 0.3) {
              st!.detourSign = undefined
            }
          }
        }

        // Smooth preferred-velocity acceleration during normal walk so avoidance never phase-shifts sideways in 1 frame (#1177).
        if (mode === 'walk' && dt > 1e-4 && (flags & CROWD_FLAG_STATIC) === 0 && st!.prefVx !== undefined && st!.prefVz !== undefined) {
          const pMag = Math.hypot(prefVx, prefVz)
          const cPrefVx = pMag > maxSpeed && pMag > 1e-4 ? (prefVx * maxSpeed) / pMag : prefVx
          const cPrefVz = pMag > maxSpeed && pMag > 1e-4 ? (prefVz * maxSpeed) / pMag : prefVz
          const dvx = cPrefVx - st!.prefVx, dvz = cPrefVz - st!.prefVz
          const dv = Math.hypot(dvx, dvz)
          const maxDv = 68 * dt
          if (dv > maxDv && dv > 1e-4) {
            prefVx = st!.prefVx + (dvx * maxDv) / dv
            prefVz = st!.prefVz + (dvz * maxDv) / dv
          } else {
            prefVx = cPrefVx
            prefVz = cPrefVz
          }
        }
        st!.prefVx = prefVx
        st!.prefVz = prefVz

        // When frame dt == 0 (static snapshot), zero preferred velocity so RVO still resolves overlaps without forward drift.
        if (dt <= 1e-4 && (flags & CROWD_FLAG_STATIC) === 0) {
          prefVx = 0; prefVz = 0
        }

        let movedSpeed = ev.speed
        const prevMode = st!.mode
        st!.mode = mode
        if (wasmRvo && rvoIndices.length < maxRvoPeds) {
          rvoSlot = rvoIndices.length
          rvoIndices.push(preps.length)
        } else if (!wasmRvo) {
          // Graceful non-WASM fallback: smooth kinematic integration for panic/rain/yield, existing `held` smoothing for normal walk.
          if (mode !== 'walk') {
            if (dt > 1e-4) {
              const prevX = st!.x, prevZ = st!.z
              const pLen = Math.hypot(prefVx, prefVz)
              const clamped = pLen > maxSpeed && pLen > 1e-4 ? maxSpeed / pLen : 1
              st!.vx = prefVx * clamped; st!.vz = prefVz * clamped
              const [tx, tz] = separateFromBodies(st!.x + st!.vx * dt, st!.y, st!.z + st!.vz * dt, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
              const ng = groundAt(tx, tz)
              const nfy = Number.isFinite(ng) && ng > -25 ? surfaceFoot(o.land.feet_at(Math.round(tx), Math.round(tz)), ng) : -29
              let hitWall = false
              if (mode === 'yield' && Number.isFinite(ng) && ng > -25 && nfy > -25) {
                const steps = Math.max(1, Math.ceil(Math.hypot(tx - prevX, tz - prevZ)))
                for (let s = 1; s <= steps; s++) {
                  const sx = Math.round(prevX + ((tx - prevX) * s) / steps)
                  const sz = Math.round(prevZ + ((tz - prevZ) * s) / steps)
                  const sfy = surfaceFoot(o.land.feet_at(sx, sz), groundAt(sx, sz))
                  if (o.land.world_kind(sx, sfy + 6, sz) !== 0 || o.land.world_kind(sx, sfy + 14, sz) !== 0) { hitWall = true; break }
                }
              }
              if (Number.isFinite(ng) && ng > -25 && !hitWall) {
                st!.x = tx; st!.z = tz
                st!.y = nfy
              } else {
                st!.vx = 0; st!.vz = 0
              }
              movedSpeed = Math.hypot(st!.x - prevX, st!.z - prevZ) / dt
            }
            x = st!.x; z = st!.z; y = st!.y
          } else if (dt <= 1e-4 && !stale) {
            st!.y = clampPedY(st!.y, st!.x, st!.z, 10)
            x = st!.x; z = st!.z; y = st!.y
          } else if (lod === 1) {
            const prevX = st!.x, prevZ = st!.z
            // Preserve kinematic yield displacement when returning to normal walk so non-WASM walkers glide back instead of jumping.
            if (prevMode === 'yield' && !stale) {
              held.set(seed, { x: prevX - x, z: prevZ - z, at: seconds })
            }
            let a = held.get(seed)
            if (want || hdx || hdz || rtdx || rtdz || a) {
              if (!a) held.set(seed, a = { x: 0, z: 0, at: seconds })
              if (seconds - a.at > 1) { a.x = 0; a.z = 0 }
              const tx = -hz * want + hdx + rtdx, tz = hx * want + hdz + rtdz, k = 1 - Math.exp(-dt * 9), dx = (tx - a.x) * k, dz = (tz - a.z) * k, d = Math.hypot(dx, dz), most = (hdx || hdz || rtdx || rtdz ? 18 : 11) * dt
              a.x += d > most ? (dx * most) / d : dx; a.z += d > most ? (dz * most) / d : dz; a.at = seconds
              x += a.x; z += a.z
              if (!want && !hdx && !hdz && !rtdx && !rtdz && Math.abs(a.x) + Math.abs(a.z) < 0.05) held.delete(seed)
            }
            ;[x, z] = separateFromBodies(x, y, z, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
            y = smoothFeetAt(x, z, hx, hz, feetAt(x, z))
            st!.x = x; st!.z = z; st!.y = y
            if (dt > 1e-4) {
              st!.vx = (x - prevX) / dt
              st!.vz = (z - prevZ) / dt
              movedSpeed = Math.hypot(st!.vx, st!.vz)
            }
          } else {
            const prop = o.pushOutProps?.(x, y, z, PED_RVO_RADIUS, propPush)
            if (prop) {
              x += prop[0]
              z += prop[2]
              y = feetAt(x, z)
            }
            st!.x = x; st!.z = z; st!.y = y
          }
        }

        preps.push({
          ev, st, x, y, z, yaw, nomX, nomZ, prefVx, prefVz, maxSpeed, flags,
          mode, panicRole, panicThreat, panicEnv, crouched, rainSheltered, carYield,
          hornFlinch, hornTurn, hornToward, hornGlance, rtReact, shockDown, glance: 0, rvoSlot, movedSpeed,
        })
      } else {
        preps.push({
          ev, st, x, y, z, yaw, nomX, nomZ, prefVx, prefVz, maxSpeed, flags,
          mode, panicRole, panicThreat, panicEnv, crouched, rainSheltered, carYield: null,
          hornFlinch, hornTurn, hornToward, hornGlance, rtReact, shockDown, glance: 0, rvoSlot, movedSpeed: ev.speed,
        })
      }
    }

    // Batched WASM ORCA/RVO2 step across all Ring 1 & Ring 2 pedestrians + player/vehicle static obstacle agents.
    let rvoStepMs = 0
    const rvoPedCount = rvoIndices.length
    if (wasmRvo && rvoPedCount > 0 && rvoDt > 0) {
      // Subtract a local integer cell origin before writing f32 positions/segments so SF-scale coords (~516k, ~664k)
      // keep full f32 sub-cell precision (#381), and add all obstacle segments BEFORE taking the SoA buffer view so
      // wasm memory growth inside `crowd_add_obstacle` can never detach the view (#398).
      const useOrigin = typeof o.land.crowd_set_origin === 'function'
      const ox = useOrigin ? Math.floor(eye[0] / 64) * 64 : 0
      const oz = useOrigin ? Math.floor(eye[2] / 64) * 64 : 0
      o.land.crowd_clear_obstacles?.()
      o.land.crowd_set_origin?.(ox, oz)

      const carCircles: { x: number; y: number; z: number; vx: number; vz: number; rad: number }[] = []
      for (let bi = 0; bi < pedCarBoxes.length; bi++) {
        const b = pedCarBoxes[bi]
        const rx = -b.fz, rz = b.fx
        if (o.land.crowd_add_obstacle) {
          const hl = b.hl + 0.8, hw = b.hw + 0.8
          const lcx = b.cx - ox, lcz = b.cz - oz
          const flx = lcx + b.fx * hl - rx * hw, flz = lcz + b.fz * hl - rz * hw
          const frx = lcx + b.fx * hl + rx * hw, frz = lcz + b.fz * hl + rz * hw
          const rrx = lcx - b.fx * hl + rx * hw, rrz = lcz - b.fz * hl + rz * hw
          const rlx = lcx - b.fx * hl - rx * hw, rlz = lcz - b.fz * hl - rz * hw
          o.land.crowd_add_obstacle(flx, flz, frx, frz)
          o.land.crowd_add_obstacle(frx, frz, rrx, rrz)
          o.land.crowd_add_obstacle(rrx, rrz, rlx, rlz)
          o.land.crowd_add_obstacle(rlx, rlz, flx, flz)
        }
        const rad = Math.max(8, b.hw * 1.05)
        const count = b.hl > 38 ? 3 : 2
        const span = Math.max(0, b.hl - rad * 0.72)
        for (let k = 0; k < count; k++) {
          const off = (-1 + (2 * k) / (count - 1)) * span
          carCircles.push({ x: b.cx + b.fx * off - ox, y: b.cy, z: b.cz + b.fz * off - oz, vx: b.vx, vz: b.vz, rad })
        }
      }

      const mem = o.land.memory!
      let soa = wasmView(Float32Array, mem, o.land.crowd_agents_ptr!(), cap * 10)
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], st = pr.st!
        soa[CROWD_POS_X * cap + i] = st.x - ox
        soa[CROWD_POS_Z * cap + i] = st.z - oz
        soa[CROWD_POS_Y * cap + i] = st.y
        soa[CROWD_VEL_X * cap + i] = st.vx
        soa[CROWD_VEL_Z * cap + i] = st.vz
        soa[CROWD_PREF_VX * cap + i] = pr.prefVx
        soa[CROWD_PREF_VZ * cap + i] = pr.prefVz
        soa[CROWD_RADIUS * cap + i] = PED_RVO_RADIUS
        soa[CROWD_MAX_SPEED * cap + i] = pr.maxSpeed
        soa[CROWD_FLAGS * cap + i] = pr.flags
      }
      let totalSlots = rvoPedCount
      // Include player & world bodies as kinematic/static obstacle agents so pedestrians glide cleanly around them.
      for (let bi = 0; bi < bodies.length && totalSlots < cap; bi++) {
        const b = bodies[bi]
        if (Math.hypot(b[0] - eye[0], b[2] - eye[2]) > 1160) continue
        soa[CROWD_POS_X * cap + totalSlots] = b[0] - ox
        soa[CROWD_POS_Z * cap + totalSlots] = b[2] - oz
        soa[CROWD_POS_Y * cap + totalSlots] = b[1]
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = activeThreats.length ? 10.0 : 6.0
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }
      // Settled people (seated patrons, gathering crowds) are still agents a walker's own size: walkers step round them
      // and one whose walk stops where a patron sits stands beside them instead (#255).
      for (let si = 0; si < settled.length && totalSlots < cap; si++) {
        const b = settled[si].at
        if (Math.abs(b[0] - eye[0]) > RING2_RADIUS + 60 || Math.abs(b[2] - eye[2]) > RING2_RADIUS + 60) continue
        soa[CROWD_POS_X * cap + totalSlots] = b[0] - ox
        soa[CROWD_POS_Z * cap + totalSlots] = b[2] - oz
        soa[CROWD_POS_Y * cap + totalSlots] = b[1]
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = PED_RVO_RADIUS
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }
      for (let ci = 0; ci < carCircles.length && totalSlots < cap; ci++) {
        const cc = carCircles[ci]
        soa[CROWD_POS_X * cap + totalSlots] = cc.x
        soa[CROWD_POS_Z * cap + totalSlots] = cc.z
        soa[CROWD_POS_Y * cap + totalSlots] = cc.y
        soa[CROWD_VEL_X * cap + totalSlots] = cc.vx
        soa[CROWD_VEL_Z * cap + totalSlots] = cc.vz
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = cc.rad
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }

      const tRvo0 = performance.now()
      o.land.crowd_step!(totalSlots, rvoDt, 1.4)
      rvoStepMs = performance.now() - tRvo0

      const yBlend = Math.min(1, 1 - Math.exp(-rvoDt * 14))
      soa = wasmView(Float32Array, mem, o.land.crowd_agents_ptr!(), cap * 10)
      let anyClamped = false
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], st = pr.st!
        const prevX = st.x, prevZ = st.z
        const nx = soa[CROWD_POS_X * cap + i] + ox, nz = soa[CROWD_POS_Z * cap + i] + oz
        const vx = soa[CROWD_VEL_X * cap + i], vz = soa[CROWD_VEL_Z * cap + i]
        if (Number.isFinite(nx) && Number.isFinite(nz)) {
          const minSep = pr.panicRole || activeThreats.length ? 9.5 : 7.0
          let [tx, tz] = separateFromBodies(nx, st.y, nz, pr.ev.seed, minSep, Math.max(1.5, 22 * rvoDt))
          // Iterative hard vehicle OBB & prop push-out so sustained pushes never clip a walker inside cars or props (#1134).
          for (let pass = 0; pass < 2; pass++) {
            if (pedCarBoxPushOut(tx, st.y, tz, PED_RVO_RADIUS)) {
              tx += pedCarPush[0]
              tz += pedCarPush[1]
            }
            const prop = o.pushOutProps?.(tx, st.y, tz, PED_RVO_RADIUS, propPush)
            if (prop) {
              tx += prop[0]
              tz += prop[2]
            }
          }
          // Strict swept solid collision clamping (full 1.8 m height + shoulders + vehicles + props): prevents clipping or
          // tunneling through low overhangs, thin walls, and parked cars even under sustained push (#1134).
          const ix = Math.round(tx), iz = Math.round(tz)
          const ng = o.land.ground_at(ix, iz)
          const nfy = Number.isFinite(ng) && ng > -25 ? surfaceFoot(o.land.feet_at(ix, iz), ng) : -29
          const unloadedDest = !Number.isFinite(ng) || ng <= -25 || nfy <= -25
          let acceptX = tx, acceptZ = tz, acceptFy = nfy, acceptNg = ng, accepted = false, usedDepen = false
          const originCarPen = pedCarMaxPen(prevX, st.y, prevZ, PED_RVO_RADIUS - 0.35)
          if (!unloadedDest) {
            const stepOk = isPedStepClear(prevX, st.y, prevZ, tx, nfy, tz, true)
            if (stepOk) {
              accepted = true
            } else if (originCarPen > 0) {
              // Walker is already embedded inside a vehicle OBB (e.g. a slow car stopped over them):
              // allow stepping strictly outward to increase clearance without entering any wall, prop, or other car (#1134).
              const tryDepen = (cx: number, cz: number): boolean => {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) return false
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedDepenetrationClear(prevX, st.y, prevZ, cx, cnfy, cz)) {
                  acceptX = cx; acceptZ = cz; acceptFy = cnfy; acceptNg = cng; accepted = true; usedDepen = true
                  return true
                }
                return false
              }
              if (!tryDepen(tx, tz)) {
                const dx = tx - prevX, dz = tz - prevZ
                const candA: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [tx, prevZ] : [prevX, tz]
                const candB: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [prevX, tz] : [tx, prevZ]
                if (!tryDepen(candA[0], candA[1]) && !tryDepen(candB[0], candB[1])) {
                  // Try direct escape to each clear face of the overlapping vehicle box (handles side pinned against a wall).
                  const carR = PED_RVO_RADIUS - 0.35
                  for (let bi = 0; bi < pedCarBoxes.length && !accepted; bi++) {
                    const b = pedCarBoxes[bi]
                    if (pedCarBoxPen(b, prevX, st.y, prevZ, carR) <= 0) continue
                    const rx = -b.fz, rz = b.fx
                    const rdx = prevX - b.cx, rdz = prevZ - b.cz
                    const lx = rdx * b.fx + rdz * b.fz
                    const lz = rdx * rx + rdz * rz
                    const padOut = PED_RVO_RADIUS + 0.25
                    const escapes: [number, number][] = [
                      [b.cx + b.fx * lx + rx * (b.hw + padOut), b.cz + b.fz * lx + rz * (b.hw + padOut)],
                      [b.cx + b.fx * lx - rx * (b.hw + padOut), b.cz + b.fz * lx - rz * (b.hw + padOut)],
                      [b.cx + b.fx * (b.hl + padOut) + rx * lz, b.cz + b.fz * (b.hl + padOut) + rz * lz],
                      [b.cx - b.fx * (b.hl + padOut) + rx * lz, b.cz - b.fz * (b.hl + padOut) + rz * lz],
                    ]
                    escapes.sort((a, c) => Math.hypot(a[0] - prevX, a[1] - prevZ) - Math.hypot(c[0] - prevX, c[1] - prevZ))
                    for (const [ex, ez] of escapes) {
                      if (tryDepen(ex, ez)) break
                    }
                  }
                }
              }
              if (!accepted) anyClamped = true
            } else if (pr.ev.lod === 1) {
              anyClamped = true
              // Try tangential axis slides so walkers glide smoothly along an obstacle face instead of pinning or clipping (#1133, #1134).
              const dx = tx - prevX, dz = tz - prevZ
              const candA: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [tx, prevZ] : [prevX, tz]
              const candB: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [prevX, tz] : [tx, prevZ]
              for (const [cx, cz] of [candA, candB] as const) {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) continue
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedStepClear(prevX, st.y, prevZ, cx, cnfy, cz, true)) {
                  acceptX = cx; acceptZ = cz; acceptFy = cnfy; acceptNg = cng; accepted = true
                  break
                }
              }
            } else {
              anyClamped = true
            }
          } else {
            anyClamped = true
          }
          if (!accepted) {
            st.vx = 0; st.vz = 0
            const curG = groundAt(st.x, st.z)
            if (Number.isFinite(curG) && curG > -25) {
              const curFy = feetAt(st.x, st.z)
              if (!Number.isFinite(st.y) || st.y < curG || st.y > curFy + 10) st.y = Math.max(curG + 1, curFy)
              else if (rvoDt > 0) st.y += (curFy - st.y) * yBlend
            }
          } else {
            st.x = acceptX; st.z = acceptZ
            if (usedDepen) {
              const dvx = (acceptX - prevX) / Math.max(rvoDt, 1e-4)
              const dvz = (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)
              const dspd = Math.hypot(dvx, dvz)
              const capV = Math.min(dspd, 14)
              st.vx = dspd > 1e-3 ? (dvx / dspd) * capV : 0
              st.vz = dspd > 1e-3 ? (dvz / dspd) * capV : 0
            } else {
              st.vx = Number.isFinite(vx) ? (acceptX === tx ? vx : (acceptX - prevX) / Math.max(rvoDt, 1e-4)) : 0
              st.vz = Number.isFinite(vz) ? (acceptZ === tz ? vz : (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)) : 0
            }
            st.y = Math.abs(acceptFy - st.y) > 10 ? acceptFy : st.y + (acceptFy - st.y) * yBlend
            if (st.y < acceptNg) st.y = Math.max(acceptNg + 1, acceptFy)
          }
        }
        pr.movedSpeed = dt > 1e-4 ? Math.hypot(st.x - prevX, st.z - prevZ) / dt : Math.hypot(st.vx, st.vz)
        // Update rolling net-displacement progress window so sub-frame oscillation or obstacle pinning cannot keep walking=1 (#255).
        if (dt > 1e-4) {
          const winDt = seconds - st.anchorAt
          const winDist = Math.hypot(st.x - st.anchorX, st.z - st.anchorZ)
          if (winDt >= 0.45) {
            st.netSpeed = winDist / Math.max(0.05, winDt)
            st.anchorX = st.x; st.anchorZ = st.z; st.anchorAt = seconds
          } else if (winDist >= 1.5 && winDt > 0.05) {
            st.netSpeed = Math.max(st.netSpeed, winDist / winDt)
          }
          const wantsMove = Math.hypot(pr.prefVx, pr.prefVz) > 2.5 && (pr.flags & CROWD_FLAG_STATIC) === 0
          if (wantsMove && st.netSpeed < 1.2) {
            st.stuckS += dt
          } else if (st.netSpeed >= 1.5 || !wantsMove) {
            st.stuckS = Math.max(0, st.stuckS - dt * 2)
          }
        }
        pr.x = st.x; pr.z = st.z
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(st.vx, st.vz)
          const sx = spd > 1.5 ? st.vx / spd : pr.ev.hx
          const sz = spd > 1.5 ? st.vz / spd : pr.ev.hz
          pr.y = smoothFeetAt(pr.x, pr.z, sx, sz, st.y)
        } else {
          pr.y = clampPedY(st.y, pr.x, pr.z, 4)
        }
        if (pr.mode === 'rain' && !pr.rainSheltered && st.rainSpot && Math.hypot(st.rainSpot.x - st.x, st.rainSpot.z - st.z) <= 6) {
          pr.rainSheltered = true
          rainShelteredNow++
        }
      }
      // If solid clamping held or slid any pedestrian after `crowd_step`, re-separate any resulting ped-ped overlap
      // into clear space so dense crowds maintain zero overlap without pushing anyone into a solid obstacle (#1134).
      if (anyClamped && rvoPedCount > 1) {
        const syncSeparatedY = (p: PedPrep, s: CrowdAgentState) => {
          const g = groundAt(s.x, s.z)
          if (!Number.isFinite(g) || g <= -25) return
          const fy = Math.max(g + 1, feetAt(s.x, s.z))
          s.y = fy
          if (p.ev.lod === 1) {
            const spd = Math.hypot(s.vx, s.vz)
            const sx = spd > 1.5 ? s.vx / spd : p.ev.hx
            const sz = spd > 1.5 ? s.vz / spd : p.ev.hz
            p.y = smoothFeetAt(p.x, p.z, sx, sz, s.y)
          } else {
            p.y = fy
          }
        }
        const minPedDist = PED_RVO_RADIUS * 2 + 0.02
        const minPedDistSq = minPedDist * minPedDist
        for (let pass = 0; pass < 2; pass++) {
          let movedAny = false
          for (let i = 0; i < rvoPedCount; i++) {
            const pa = preps[rvoIndices[i]], sta = pa.st!
            if ((pa.flags & CROWD_FLAG_STATIC) !== 0) continue
            for (let j = i + 1; j < rvoPedCount; j++) {
              const pb = preps[rvoIndices[j]], stb = pb.st!
              if ((pb.flags & CROWD_FLAG_STATIC) !== 0) continue
              if (Math.abs(sta.y - stb.y) >= 18) continue
              const dx = stb.x - sta.x, dz = stb.z - sta.z
              const d2 = dx * dx + dz * dz
              if (d2 >= minPedDistSq) continue
              const d = Math.sqrt(d2)
              const ux = d > 1e-4 ? dx / d : Math.cos(pa.ev.seed)
              const uz = d > 1e-4 ? dz / d : Math.sin(pa.ev.seed)
              const pen = minPedDist - d
              const half = pen * 0.5
              const ax = sta.x - ux * half, az = sta.z - uz * half
              const bx = stb.x + ux * half, bz = stb.z + uz * half
              const aOk = isPedSpotClear(ax, sta.y, az, true, 1.3)
              const bOk = isPedSpotClear(bx, stb.y, bz, true, 1.3)
              if (aOk && bOk) {
                sta.x = ax; sta.z = az; pa.x = ax; pa.z = az; syncSeparatedY(pa, sta)
                stb.x = bx; stb.z = bz; pb.x = bx; pb.z = bz; syncSeparatedY(pb, stb)
                movedAny = true
              } else if (bOk && isPedSpotClear(stb.x + ux * pen, stb.y, stb.z + uz * pen, true, 1.3)) {
                stb.x += ux * pen; stb.z += uz * pen; pb.x = stb.x; pb.z = stb.z; syncSeparatedY(pb, stb)
                movedAny = true
              } else if (aOk && isPedSpotClear(sta.x - ux * pen, sta.y, sta.z - uz * pen, true, 1.3)) {
                sta.x -= ux * pen; sta.z -= uz * pen; pa.x = sta.x; pa.z = sta.z; syncSeparatedY(pa, sta)
                movedAny = true
              }
            }
          }
          if (!movedAny) break
        }
      }
    } else if (wasmRvo && rvoPedCount > 0) {
      // Time stopped (`dt === 0`): skip `crowd_step` and hold every walker at its frozen `CrowdAgentState` (#379).
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], st = pr.st!
        pr.x = st.x; pr.z = st.z
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(st.vx, st.vz)
          const sx = spd > 1.5 ? st.vx / spd : pr.ev.hx
          const sz = spd > 1.5 ? st.vz / spd : pr.ev.hz
          pr.y = smoothFeetAt(pr.x, pr.z, sx, sz, st.y)
        } else {
          pr.y = clampPedY(st.y, pr.x, pr.z, 4)
        }
        pr.movedSpeed = Math.hypot(st.vx, st.vz)
        if (pr.mode === 'rain' && !pr.rainSheltered && st.rainSpot && Math.hypot(st.rainSpot.x - st.x, st.rainSpot.z - st.z) <= 6) {
          pr.rainSheltered = true
          rainShelteredNow++
        }
      }
    }

    crowdStats.rvoAgents = rvoPedCount
    crowdStats.rvoStepMs = rvoStepMs
    crowdStats.flowActive = flowSpansActive > 0 && activeThreats.length > 0
    crowdStats.panicRoles = panicCounts
    crowdStats.rainSheltered = rainShelteredNow

    // Pass 2: finalize orientation, gaze, animation state, and emit Person records.
    let filmersNow = 0, yellersNow = 0
    let n = 0
    crossing.length = 0
    nearPeds.length = 0
    for (let idx = 0; idx < preps.length; idx++) {
      const pr = preps[idx]
      const ev = pr.ev
      const { seed, down, flinch, turned, frozen, lod } = ev
      const { x, z, rtReact, hornFlinch, hornTurn, hornToward, hornGlance, panicRole, panicThreat, panicEnv } = pr
      const gFinal = groundAt(x, z)
      if (!Number.isFinite(gFinal) || gFinal <= -25 || !Number.isFinite(pr.y) || pr.y <= -25) {
        crowdAgents.delete(seed)
        continue
      }
      const y = clampPedY(pr.y, x, z, 10)
      if (y <= -25) {
        crowdAgents.delete(seed)
        continue
      }
      if (pr.st && y !== pr.y) pr.st.y = y
      let yaw = pr.yaw
      let glance = 0

      if (panicRole && panicThreat) {
        const towardThreat = Math.atan2(panicThreat.x - x, -(panicThreat.z - z))
        if (panicRole === 'flee' && pr.st && Math.hypot(pr.st.vx, pr.st.vz) > 1.5) {
          yaw = Math.atan2(pr.st.vx, -pr.st.vz)
        } else if (panicRole === 'film') {
          let by = towardThreat - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw += by * Math.min(1, panicEnv * 1.15)
        } else if (panicRole === 'shelter' && pr.st && Math.hypot(pr.st.vx, pr.st.vz) > 1.5) {
          yaw = Math.atan2(pr.st.vx, -pr.st.vz)
        } else if (panicRole === 'glance') {
          let to = towardThreat - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
          glance = Math.max(-1, Math.min(1, to)) * panicEnv
        }
      } else if (pr.mode === 'yield' && pr.carYield) {
        const cy = pr.carYield
        if (cy.action === 'step' && pr.st && Math.hypot(pr.st.vx, pr.st.vz) > 1.5) {
          yaw = Math.atan2(pr.st.vx, -pr.st.vz)
          let to = cy.towardCar - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
          glance = Math.max(-1, Math.min(1, to)) * (0.55 + 0.45 * cy.urgency)
        } else {
          let by = cy.towardCar - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw += by * (0.55 + 0.35 * cy.urgency)
          let to = cy.towardCar - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
          glance = Math.max(-1, Math.min(1, to))
        }
      } else if (pr.mode === 'rain' && pr.st && Math.hypot(pr.st.vx, pr.st.vz) > 1.5) {
        yaw = Math.atan2(pr.st.vx, -pr.st.vz)
      } else if (lod === 1 || rtReact) {
        if (!turned && !rtReact && !hornTurn && pr.st && pr.mode === 'walk') {
          const vSpd = Math.hypot(pr.st.vx, pr.st.vz)
          const targetYaw = vSpd > 2.5 ? Math.atan2(pr.st.vx, -pr.st.vz) : yaw
          const curYaw = pr.st.yaw ?? yaw
          let dyaw = targetYaw - curYaw
          dyaw -= Math.round(dyaw / (Math.PI * 2)) * Math.PI * 2
          const maxTurn = (vSpd > 2.5 ? 8.0 : 4.0) * Math.max(dt, 1 / 60)
          pr.st.yaw = curYaw + Math.max(-maxTurn, Math.min(maxTurn, dyaw))
          yaw = pr.st.yaw
        } else if (!turned) {
          if (rtReact) { let by = rtReact.toward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * Math.min(1, rtReact.env * 1.15) }
          else if (hornTurn) { let by = hornToward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * hornTurn }
          if (pr.st) pr.st.yaw = yaw
        }
        // They look at whoever is within three metres and not behind them, or glance toward a nearby honking car.
        if (lod === 1 && !rtReact) {
          for (const b of bodies) {
            const dx = b[0] - x, dz = b[2] - z, d = Math.hypot(dx, dz)
            if (d > 32 || d < 1 || Math.abs(b[1] - y) > 25) continue
            let to = Math.atan2(dx, -dz) - yaw
            to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
            const keen = (1 - ease((d - 12) / 20)) * (1 - ease((Math.abs(to) - 1.3) / 0.9))
            if (Math.abs(to * keen) > Math.abs(glance)) glance = Math.max(-1, Math.min(1, to)) * keen
          }
          if (hornGlance && Math.abs(glance) < 0.2) {
            let to = hornToward - yaw
            to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
            glance = Math.max(-1, Math.min(1, to)) * hornGlance
          }
        }
      }

      const actualSpeed = pr.st ? Math.min(Math.hypot(pr.st.vx, pr.st.vz), pr.movedSpeed) : ev.speed
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = (p.at as [number, number, number])
      at[0] = x; at[1] = y; at[2] = z
      p.yaw = yaw; p.seed = seed
      p.sfResident = true
      p.sfSpecialist = undefined
      p.carEntry = undefined
      p.inCar = undefined
      p.cabinHeight = undefined
      p.cabinHalfW = undefined
      p.frame = undefined
      p.stride = ev.stride
      let walkingVal = frozen || pr.shockDown > 0.3 ? 0 : rtReact ? (actualSpeed > 2.0 ? 0.65 : 0) : ev.walking
      let paceVal = ev.speed
      let activityVal = ev.activity
      if (panicRole === 'flee') {
        walkingVal = actualSpeed > 1.5 ? 1 : 0
        paceVal = Math.max(24, actualSpeed)
        activityVal = walkingVal > 0 ? 'fleeing' : 'startled'
      } else if (panicRole === 'shelter') {
        walkingVal = pr.crouched ? 0 : (actualSpeed > 2 ? 1 : 0)
        paceVal = Math.max(ev.speed, actualSpeed)
        activityVal = 'sheltering'
      } else if (panicRole === 'film') {
        walkingVal = actualSpeed > 2 ? 0.6 : 0
        activityVal = 'filming_incident'
      } else if (panicRole === 'glance') {
        walkingVal = panicThreat && panicThreat.age < 3.5 ? 0 : ev.walking
        activityVal = 'startled'
      } else if (pr.mode === 'yield' && pr.carYield) {
        walkingVal = pr.carYield.action === 'step' && actualSpeed > 1.5 ? 1 : 0
        paceVal = walkingVal > 0 ? Math.max(ev.speed, actualSpeed) : ev.speed
        activityVal = walkingVal > 0 ? 'yielding_step' : 'yielding_wait'
      } else if (pr.mode === 'rain') {
        walkingVal = pr.rainSheltered ? 0 : (actualSpeed > 1.5 ? 1 : 0)
        activityVal = pr.rainSheltered ? 'sheltering' : 'seeking_shelter'
      }
      if (pr.st) {
        const yielding = pr.st.yieldUntil !== undefined && seconds < pr.st.yieldUntil
        const stalled = (dt > 1e-4 && actualSpeed < 1.5) || pr.st.netSpeed < 1.2 || pr.st.stuckS >= 1.0 || yielding
        if (stalled) walkingVal = 0
      }
      p.walking = walkingVal
      p.pace = paceVal
      p.running = paceVal > 16.5 && walkingVal > 0.2 ? Math.min(1, (paceVal - 16.5) / 8) : 0
      // Ring 3 skips phone reading & micro-animations; Ring 1 & 2 show posture/reading/umbrella cleanly.
      p.reading = lod <= 2 && !rtReact && !panicRole && pr.mode !== 'yield' && ev.still && ev.far && chance(seed, 29) < 0.45 && !hornFlinch ? ease((ev.stood - 2.5) / 1.2) : 0
      const wasShot = Math.max(down, pr.shockDown) > 0.05 || Boolean(o.injured?.(seed))
      p.filming = !wasShot && panicRole === 'film' ? panicEnv : 0
      p.robotaxiId = rtReact?.car.id
      p.move = panicRole === 'shelter' && pr.crouched ? { move: NAMED_MOVES.duck, t: Math.max(0.2, seconds - (pr.st?.panicAt ?? seconds)) } : undefined
      p.name = undefined
      p.says = undefined
      if (rtReact && !panicRole && pr.mode !== 'yield' && !wasShot && activeThreats.length === 0) {
        const svc = serviceOf(rtReact.car)
        const isFilmer = chance(seed, 71) < 0.54
        const phaseIdx = Math.floor((nowPerf + chance(seed, 72) * 10) / 5.5)
        if (isFilmer) {
          p.filming = rtReact.env
          filmersNow++
          if (rtReact.dist < 260 && chance(seed, 75 + (phaseIdx % 4)) < 0.72 && svc.filmLines.length) {
            const bp = bubblePos(x, at[1], z)
            if (bp) {
              p.says = svc.filmLines[Math.abs(mix(seed, phaseIdx)) % svc.filmLines.length]
              bubblePts.push([x, z, bp[0], bp[1]])
            }
          }
        } else {
          p.move = { move: NAMED_MOVES.yell, t: (seconds + chance(seed, 73) * 5) % 120 }
          yellersNow++
          const line = svc.yellLines[Math.abs(mix(seed, phaseIdx)) % svc.yellLines.length] ?? 'MOVE IT!'
          if (rtReact.dist < 265 && chance(seed, 76 + (phaseIdx % 4)) < 0.88) {
            const bp = bubblePos(x, at[1], z)
            if (bp) {
              p.says = line
              bubblePts.push([x, z, bp[0], bp[1]])
            }
          }
          const shoutSlot = Math.floor(nowPerf / 2.8)
          if (o.onShout && nowPerf - lastCrowdShout > 2.4 && Math.hypot(x - eye[0], z - eye[2]) < 360 && chance(seed, 79 + (shoutSlot & 15)) < 0.78) {
            lastCrowdShout = nowPerf
            crowdShoutsStat++
            o.onShout({ service: svc.id, serviceName: svc.name, name: `Bystander ${(seed >>> 0) % 64}`, text: line, at: [x, at[1] + 15, z] })
          }
        }
      }
      // Fold umbrella while dryly sheltered under a geometric overhead awning.
      p.umbrella = pr.rainSheltered ? false : ev.umbrella
      p.time = seconds
      const panicFlinch = panicRole === 'shelter' ? 0.75 * panicEnv : panicRole === 'glance' ? 0.65 * panicEnv : panicRole === 'flee' ? 0.35 * panicEnv : 0
      p.flinch = Math.max(flinch, hornFlinch, panicFlinch)
      p.down = Math.max(down, pr.shockDown)
      p.struck = undefined
      p.glance = glance
      const q = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      q.waiting = ev.waiting; q.crossing = ev.crossing || undefined; q.sig = ev.sig; q.cdx = ev.cdx; q.cdz = ev.cdz
      q.lod = lod; q.archetype = ev.archetype; q.activity = activityVal; q.phase = ev.phase
      q.panicRole = panicRole ?? undefined
      q.sheltered = pr.rainSheltered || undefined
      const divergedOffRoute = !!(panicRole || (pr.st && Math.hypot(x - ev.x, z - ev.z) > 6))
      if (ev.crossing || ev.kind === 1 || (divergedOffRoute && inLane(x, z, 3))) crossing.push([x, at[1], z])
      else if (lod === 1 && !p.down) nearPeds.push([x, z])
      n++
    }
    const emitCarDriver = (c: Car) => {
      if (c.driverEjected || c.model.kind === 'robotaxi' || c.hasGround === false) return
      if (c.thing && c.thing === o.alive.riding) return
      const cab = driverCabinOf(c.model)
      if (!cab) return
      let wx = c.x, wy = c.y, wz = c.z
      let q: readonly [number, number, number, number]
      const w = !c.landing && c.thing?.alive ? o.alive.where(c.thing) : null
      if (w) {
        if (Math.hypot(w.at[0] - eye[0], w.at[2] - eye[2]) > REACH) return
        const com = w.com ?? [c.model.size[0] * 0.5, c.model.size[1] / 3, c.model.size[2] * 0.5]
        q = w.rot
        const off = rotate(q, [cab.seat[0] - com[0], cab.seat[1] - com[1], cab.seat[2] - com[2]])
        wx = w.at[0] + off[0]; wy = w.at[1] + off[1]; wz = w.at[2] + off[2]
      } else {
        if (Math.hypot(c.x - eye[0], c.z - eye[2]) > REACH) return
        q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
        const off = rotate(q, [cab.seat[0] - c.model.size[0] * 0.5, cab.seat[1], cab.seat[2] - c.model.size[2] * 0.5])
        wx = c.x + off[0]; wy = c.y + off[1]; wz = c.z + off[2]
      }
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = p.at as [number, number, number]
      at[0] = wx; at[1] = wy; at[2] = wz
      p.yaw = cab.localYaw
      const fr = (p.frame as [number, number, number, number] | undefined) ?? [0, 0, 0, 1]
      fr[0] = q[0]; fr[1] = q[1]; fr[2] = q[2]; fr[3] = q[3]
      p.frame = fr
      p.seed = trafficDriverSeed(c.id)
      p.sfResident = true
      p.sfSpecialist = c.emergency === 'police' ? SF_SPECIALIST_SKINS.patrol : undefined
      p.carEntry = undefined
      p.inCar = true
      p.cabinHeight = cab.cabinHeight
      p.cabinHalfW = cab.cabinHalfW
      p.move = DRIVE_MOVE
      p.time = seconds
      p.stride = 0
      p.walking = 0
      p.running = 0
      p.pace = 0
      p.reading = 0
      p.filming = 0
      p.robotaxiId = undefined
      p.name = undefined
      p.says = undefined
      p.umbrella = false
      p.flinch = 0
      p.down = 0
      p.glance = 0
      p.struck = undefined
      const qp = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      qp.waiting = undefined; qp.crossing = undefined; qp.sig = undefined; qp.cdx = undefined; qp.cdz = undefined
      qp.lod = undefined; qp.archetype = 'driver'; qp.activity = 'driving'; qp.phase = undefined
      qp.panicRole = undefined; qp.sheltered = undefined
      n++
    }
    for (let ti = 0; ti < traffic.length; ti++) emitCarDriver(traffic[ti])
    for (const c of living) {
      if (!(c.driven || c.seated) || c.thrown || !c.thing?.alive) continue
      emitCarDriver(c)
    }
    for (let ei = 0; ei < ejectedDrivers.length; ei++) {
      const ed = ejectedDrivers[ei]
      if (Math.hypot(ed.x - eye[0], ed.z - eye[2]) > REACH) continue
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = p.at as [number, number, number]
      at[0] = ed.x; at[1] = ed.y; at[2] = ed.z
      // Turn over the left support in 0.56 seconds. Turning the other
      // way would sweep that foot across the road as the right comes through.
      const turn = ed.fall ? 1 : Math.min(1, ed.age / 0.56)
      p.yaw = ed.yaw - Math.PI * (1 - turn * turn * (3 - 2 * turn))
      p.frame = undefined
      p.seed = ed.seed
      p.sfResident = true
      p.sfSpecialist = ed.sfSpecialist
      p.carEntry = undefined
      p.inCar = undefined
      p.cabinHeight = undefined
      p.cabinHalfW = undefined
      p.move = undefined
      p.time = seconds
      const reeling = ed.age < (ed.fall ? DRIVER_RECOVERY_SECONDS : DRIVER_STUMBLE_SECONDS)
      p.stride = ed.stride
      p.walking = reeling ? 0 : 1
      p.running = reeling ? 0 : 1
      p.pace = reeling ? 0 : 30
      p.reading = 0
      p.filming = 0
      p.robotaxiId = undefined
      p.name = undefined
      p.says = undefined
      p.umbrella = false
      p.flinch = reeling ? 0.75 : 0.35
      p.down = 0
      p.glance = 0
      p.struck = reeling && !ed.rise && !ed.fall ? { t: ed.age, way: ed.struckWay, catchAt: ed.catchAt } : undefined
      const sinceRelease = ed.rise ? ed.rise.pull.elapsed - DRIVER_RISE_SECONDS : ed.age
      const footing = ed.fall ? driverFooting(at, ed.struckWay, sinceRelease) : undefined
      if (ed.rise) {
        const { seat, rot, cab, doorYaw, pull } = ed.rise
        const t = pull.elapsed
        const frac = 1 - t / DRIVER_RISE_SECONDS
        const { frame, seatBlend } = seatTransfer(at, at, seat, rot, ed.fall ? ed.yaw : doorYaw, cab, frac, true)
        // Leave the final standing frames in world yaw for the turn into the run.
        p.frame = frac > 0.28 ? frame : undefined
        p.yaw = p.frame ? 0 : ed.fall ? ed.yaw : doorYaw
        p.cabinHeight = cab.cabinHeight
        p.cabinHalfW = cab.cabinHalfW
        p.carEntry = { phase: 'enter', t: DRIVER_RISE_SECONDS - t, duration: DRIVER_RISE_SECONDS, seatBlend, grip: pull.grip, steps: footing }
      }
      if (ed.fall && reeling && sinceRelease >= -0.31) {
        const pronePhase = driverLanding(sinceRelease)
        p.struck = { t: sinceRelease, way: ed.struckWay, pronePhase, steps: footing }
        p.down = Math.min(1, Math.max(0, (0.67 - pronePhase) / 0.46))
      }
      const qp = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      qp.waiting = undefined; qp.crossing = undefined; qp.sig = undefined; qp.cdx = undefined; qp.cdz = undefined
      qp.lod = 1; qp.archetype = 'driver'; qp.activity = reeling ? 'startled' : 'fleeing'; qp.phase = undefined
      qp.panicRole = 'flee'; qp.sheltered = undefined
      n++
    }
    shown.length = n
    rtFilmersStat = filmersNow
    rtYellersStat = yellersNow
    if (held.size > 600) for (const [seed, a] of held) if (seconds - a.at > 5) held.delete(seed)
    if (crowdAgents.size > 400) for (const [seed, st] of crowdAgents) if (seconds - st.seen > 4) crowdAgents.delete(seed)
    for (const [seed, watch] of watching) if (seconds - watch.seen > 5) watching.delete(seed)
    peopleMs += (performance.now() - t0 - peopleMs) * 0.1
    return shown
  }

  // ── The kept vehicles ──
  const models = new Map<string, Promise<Model | null>>(), ready = new Map<string, Model>()
  /** The police car, for traffic and `spawnEmergency` alike: the Caliber Interceptor once it is loaded, else the Richter K3. */
  const patrolCar = () => ready.get('patrol') ?? ready.get('suv')
  let library: { id: string; kind: string }[] = []
  // Register every active robotaxi service from `ROBOTAXI_SERVICES` procedurally (zero extra fetches, works on every SF release).
  // When `o.robotaxis` is provided (built off the main thread in robotaxi-maker.ts), models arrive asynchronously without stalling boot.
  const serviceById = new Map<string, RobotaxiService>()
  const robotaxiModels = new Map<string, Model>()
  for (const svc of ROBOTAXI_SERVICES) serviceById.set(svc.id, svc)
  if (o.robotaxis) {
    for (const svc of ROBOTAXI_SERVICES) {
      models.set(svc.id, o.robotaxis.then((made) => made.find((m) => m.id === svc.id) ?? null))
    }
  } else {
    for (const svc of ROBOTAXI_SERVICES) {
      const built: Model = buildRobotaxiModel(svc)
      robotaxiModels.set(svc.id, built)
      ready.set(svc.id, built)
      models.set(svc.id, Promise.resolve(built))
    }
  }
  const serviceOf = (c: Car): RobotaxiService => serviceById.get(c.model.serviceId ?? '') ?? ROBOTAXI_SERVICES[0]
  const lidarBorn = (svc: RobotaxiService, stuck: boolean) => buildLidarDomeBorns(svc)[stuck ? 'stuck' : 'normal']
  const carsPackUrl = carsPackUrlFor(o.cars, lifePacks)
  const carsJson = async <T>(relPath: string): Promise<T | null> => {
    if (carsPackUrl) {
      const packed = await readPackedJson<T>(carsPackUrl, `cars/${relPath}`)
      if (packed) return packed
    }
    return fetchStored(new URL(relPath, o.cars)).then((r) => (r.ok ? (r.json() as Promise<T>) : null), () => null)
  }
  /** The kept vehicles' listing, and each of them: as the life files are, the first time street life is on (#81). */
  const EXCLUDED_STREET_CARS = new Set(['rove'])
  let carsAsked = false
  const askCars = () => {
    if (carsAsked) return
    carsAsked = true
    void carsJson<{ cars: { id: string; kind: string }[] }>('index.json').then((l) => {
      if (!l) return
      library = l.cars.filter((c) => !EXCLUDED_STREET_CARS.has(c.id))
      for (const c of library) if (!serviceById.has(c.id)) model(c.id)
      for (const svc of ROBOTAXI_SERVICES) {
        if (!library.some((c) => c.id === svc.id)) library = [...library, { id: svc.id, kind: 'robotaxi' }]
      }
    }, () => {})
  }
  const model = (id: string) => {
    let m = models.get(id)
    if (!m) models.set(id, m = carsJson<Omit<Model, 'id' | 'front' | 'long' | 'wide'>>(`${id}.json`).then((m) => {
      if (!m) return null
      // Fine-skin-free mesh cars ship `looks: []` (#1213); synthesize an in-memory per=1 fallback look from `body`
      // so sleeping cars enter `drawn`, cast shadows/lamps while HMS1/HSK1 loads, and ship zero redundant look bytes.
      const synthLooks = (!m.looks || m.looks.length === 0) && m.body?.runs
      const looks = synthLooks
        ? [{ size: [...m.size] as [number, number, number], per: 1, low: [0, 0, 0] as [number, number, number], palette: m.body.palette, runs: m.body.runs, ...(m.body.roles ? { roles: m.body.roles } : {}) }]
        : (m.looks ?? [])
      const variants = synthLooks
        ? (m.variants ?? []).map((v) => ({ ...v, looks: [v.body] }))
        : (m.variants ?? [])
      const front = m.motor?.front ?? 0, done = { ...m, looks, variants, id, front, long: (front < 2 ? m.size[0] : m.size[2]), wide: (front < 2 ? m.size[2] : m.size[0]) }
      ready.set(id, done)
      // Its detail atlas, once the picture is read: its looks are drawn without it meanwhile.
      if (done.detail) void detailImage(done.detail.png).then((image) => { done.detailId = o.pieces.detail(id, image) }, () => {})
      if (prewarmOn) enqueueModelWarm(done)
      return done
    }, () => null))
    return m
  }
  /** The looks a vehicle is drawn in from far to near: its outside only (a car's inside is a look of its own, finer). */
  // (A body is cut to the cells it fills, so its look may start a cell under it: only its width and length say it is the whole outside.)
  const lodsKept = new Map<Model, { l: Look; i: number }[]>()
  const lods = (m: Model) => { let l = lodsKept.get(m); if (!l) lodsKept.set(m, l = m.looks.map((l, i) => ({ l, i })).filter(({ l }) => Math.abs(l.low[0]) < 0.5 && Math.abs(l.low[2]) < 0.5 && Math.abs(l.size[0] / l.per - m.size[0]) < 2.5 && Math.abs(l.size[2] / l.per - m.size[2]) < 2.5).sort((a, b) => a.l.per - b.l.per)); return l }
  // Faces, made off the page's thread (streetfaces.ts) and kept (LRU-bounded by `BUDGET.maxStreetFaces`, #255):
  // one for each model, colour and look; evicts off-screen variants so CPU `faces`+`smooth` ArrayBuffers stay flat.
  const faces = new Map<string, Born | 'asked'>()
  const evictedFaceUntil = new Map<string, number>()
  const activeFaceScratch = new Set<string>()
  const heavyFaceCap = () => (DEVICE === 'phone' ? 2 : Math.floor(BUDGET.maxStreetFaces / 3))
  const isHeavyFace = (v: Born) => v.faces.byteLength + (v.smooth?.byteLength ?? 0) >= 262_144
  const syncActiveFaces = (protectKey?: string) => {
    activeFaceScratch.clear()
    for (const c of drawn) if (c.shown) activeFaceScratch.add(`${c.model.id}/${c.paint}/${c.shown}`)
    for (const c of pending.keys()) {
      if (c.shown) activeFaceScratch.add(`${c.model.id}/${c.paint}/${c.shown}`)
      for (const { i } of wakeParts(c.model, true)) activeFaceScratch.add(`${c.model.id}/${c.paint}/${i}`)
    }
    if (protectKey) activeFaceScratch.add(protectKey)
    return activeFaceScratch
  }
  const carvedProfiles = new Map<string, WheelProfile>()
  const noteFaceEvicted = (k: string, now: number) => {
    carvedProfiles.delete(k)
    if (DEVICE !== 'phone') return
    evictedFaceUntil.set(k, now + 5000)
    if (evictedFaceUntil.size > 128) {
      for (const [ek, until] of evictedFaceUntil) if (until <= now || evictedFaceUntil.size > 128) evictedFaceUntil.delete(ek)
    }
  }
  const trimFaces = (protectKey?: string) => {
    const cap = BUDGET.maxStreetFaces
    if (!Number.isFinite(cap)) return
    const heavyCap = heavyFaceCap()
    const active = syncActiveFaces(protectKey)
    const now = performance.now()
    let heavyCount = 0
    for (const v of faces.values()) if (v !== 'asked' && isHeavyFace(v)) heavyCount++
    if (heavyCount > heavyCap) {
      for (const [k, v] of faces) {
        if (heavyCount <= heavyCap) break
        if (v === 'asked' || !isHeavyFace(v) || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
        heavyCount--
      }
      // On phones, if active drawn sleeping cars still pin > heavyCap heavy smooth face buffers (e.g. when
      // hovering over a dense street during settling), downgrade the oldest active heavy key back to coarse lod-0
      // so its GPU `piece faces` buffer drops to refcount 0 and destroys (#544).
      if (DEVICE === 'phone' && heavyCount > heavyCap) {
        for (const [k, v] of faces) {
          if (heavyCount <= heavyCap) break
          if (v === 'asked' || !isHeavyFace(v) || k === protectKey) continue
          let pinnedByPending = false
          for (const c of pending.keys()) {
            if (`${c.model.id}/${c.paint}/${c.shown}` === k) { pinnedByPending = true; break }
          }
          if (pinnedByPending) continue
          for (const c of [...drawn]) {
            if (`${c.model.id}/${c.paint}/${c.shown}` !== k) continue
            const lod = lods(c.model)
            const coarse = lod.length ? faces.get(`${c.model.id}/${c.paint}/${lod[0].i}`) : undefined
            if (coarse && coarse !== 'asked') {
              c.piece?.destroy()
              c.piece = o.pieces.add(coarse, true)
              c.shown = `${lod[0].i}`
              c.placed = false
            } else {
              hide(c)
            }
          }
          faces.delete(k)
          noteFaceEvicted(k, now)
          heavyCount--
        }
      }
    }
    if (faces.size > cap) {
      // Evict inactive heavy smooth looks before tiny coarse lod-0 looks so passing traffic does not repeatedly
      // re-spawn the lent `streetfaces.ts` worker for small coarse silhouettes (#544).
      for (const [k, v] of faces) {
        if (faces.size <= cap) break
        if (v === 'asked' || !isHeavyFace(v) || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
      }
      for (const [k, v] of faces) {
        if (faces.size <= cap) break
        if (v === 'asked' || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
      }
    }
  }
  // Had only while a look is owed (lent.ts): its core was left holding 111 MB once the street's looks were made.
  let asking = 0
  const madeFaces = (e: MessageEvent<{ key: string | number; faces?: Uint32Array<ArrayBuffer>; smooth?: Uint32Array<ArrayBuffer>; filled?: number; cells?: Uint16Array; wheelProfile?: WheelProfile; carvedSurface?: Uint32Array<ArrayBuffer>; kit?: LookKit; error?: string }>) => {
    if (typeof e.data?.key !== 'string') return
    if (e.data.error) {
      const req = cellsAsked.get(e.data.key)
      if (req) {
        cellsAsked.delete(e.data.key)
        fineKept.delete(e.data.key)
        fineKeptAt.delete(e.data.key)
        req.fail(new Error(e.data.error))
        maker.rest()
        return
      }
      if (faces.get(e.data.key) === 'asked') { faces.delete(e.data.key); asking = Math.max(0, asking - 1) }
      if (warmQueue.length) drainWarm()
      maker.rest()
      return
    }
    if (e.data.cells) {
      const k = e.data.key
      const result: FineCells = {
        cells: e.data.cells,
        ...(e.data.wheelProfile ? { wheelProfile: e.data.wheelProfile } : {}),
        ...(e.data.carvedSurface ? { carvedSurface: e.data.carvedSurface } : {}),
        ...(e.data.kit ? { kit: e.data.kit } : {}),
      }
      fineKept.delete(k)
      fineKeptAt.delete(k)
      fineKeptSync.delete(k)
      while (fineKept.size >= fineKeptCap) {
        const dropKey = fineKept.keys().next().value!
        fineKept.delete(dropKey)
        fineKeptAt.delete(dropKey)
        fineKeptSync.delete(dropKey)
      }
      fineKept.set(k, Promise.resolve(result))
      fineKeptAt.set(k, performance.now())
      fineKeptSync.set(k, result)
      if (result.kit) {
        kitStats.made++
        const bytes = kitBytes(result.kit) + result.cells.byteLength + (result.carvedSurface?.byteLength ?? 0)
        kitStats.mostBytes = Math.max(kitStats.mostBytes, bytes)
      }
      countKept()
      const req = cellsAsked.get(k)
      cellsAsked.delete(k)
      req?.done(result)
      maker.rest()
      return
    }
    asking = Math.max(0, asking - 1)
    const look = lookOf(e.data.key)
    if (look) {
      faces.delete(e.data.key)
      evictedFaceUntil.delete(e.data.key)
      if (e.data.wheelProfile) carvedProfiles.set(e.data.key, e.data.wheelProfile)
      else carvedProfiles.delete(e.data.key)
      faces.set(e.data.key, { id: 0, cells: e.data.filled!, size: look.size, com: [0, 0, 0], low: [0, 0, 0], faces: e.data.faces!, smooth: e.data.smooth })
      trimFaces(e.data.key)
    } else if (faces.get(e.data.key) === 'asked') {
      faces.delete(e.data.key)
    }
    if (warmQueue.length) drainWarm()
    maker.rest()
  }
  const resetMaker = () => {
    asking = 0
    for (const [k, v] of faces) if (v === 'asked') faces.delete(k)
    for (const [k, req] of [...cellsAsked.entries()]) {
      if (req.retries < 1) {
        req.retries++
        queueMicrotask(() => {
          if (cellsAsked.get(k) !== req) return
          try { req.retry() } catch (err) {
            cellsAsked.delete(k)
            fineKept.delete(k)
            fineKeptAt.delete(k)
            fineKeptSync.delete(k)
            req.fail(err instanceof Error ? err : new Error(String(err)))
            maker.rest()
          }
        })
      } else {
        cellsAsked.delete(k)
        fineKept.delete(k)
        fineKeptAt.delete(k)
        fineKeptSync.delete(k)
        req.fail(new Error('streetfaces worker reset'))
      }
    }
  }
  const maker = o.facePool
    ? o.facePool.attach({ busy: () => asking > 0 || cellsAsked.size > 0, onMessage: madeFaces, onError: resetMaker })
    : lent(() => { const w = shareCore(new Worker(new URL(`./streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' })); w.onmessage = madeFaces; w.onerror = (ev) => { ev.preventDefault?.(); maker.end(); resetMaker() }; return w }, () => asking > 0 || cellsAsked.size > 0, DEVICE === 'phone' ? 350 : undefined)
  let prewarmOn = false
  const warmQueue: { m: Model; paint: number; i: number }[] = []
  const warmQueued = new Set<string>()
  const drainWarm = () => {
    if (!prewarmOn || asking >= 1) return
    while (warmQueue.length && asking < 1) {
      const next = warmQueue.shift()!
      const key = `${next.m.id}/${next.paint}/${next.i}`
      if (faces.has(key)) continue
      bornOf(next.m, next.paint, next.i)
    }
  }
  const isHuskModel = (id: string) => Boolean(huskStreet()?.names.includes(id))
  const huskWheelCache = new WeakMap<Model, WheelProfile | null>()
  const huskWheelsOf = (m: Model): WheelProfile | undefined => {
    const cached = huskWheelCache.get(m)
    if (cached !== undefined) return cached ?? undefined
    let profile = ownWheelsOf(m)
    let failed = false
    if (!profile && m.heroWheels !== undefined && m.motor) {
      try {
        const parsed = parseHeroWheels(m.heroWheels, new URL(`${m.id}.json`, o.cars).href)
        if (parsed && parsed.feet.length === m.motor.feet.length) profile = parsed
      } catch (error) { failed = true; console.warn(`${m.id}: ${String(error)}`) }
    }
    if (profile || (m.motor && !failed)) huskWheelCache.set(m, profile ?? null)
    return profile
  }
  const enqueueModelWarm = (m: Model) => {
    const huskHandles = isHuskModel(m.id)
    if (!huskHandles && streetMeshOn() && DEVICE !== 'phone' && m.heroMesh && m.motor) streetMesh?.warm(m, -1)
    const ext = lods(m)
    if (!ext.length) return
    // Mesh cars never decode 2.5 cm fine voxel LODs; warm only the coarsest sleeping fallback while HMS1/HSK1 loads (#1141).
    const indices = (DEVICE === 'phone' || huskHandles || (m.heroMesh && streetMeshOn())) ? [ext[0].i] : ext.length > 1 ? [ext[ext.length - 1].i, ext[0].i] : [ext[0].i]
    const paints = m.variants.length > 0 ? (DEVICE === 'phone' ? [0] : [0, ...(m.variants.length > 1 ? [1] : [])]) : [-1]
    for (const i of indices) for (const paint of paints) {
      const key = `${m.id}/${paint}/${i}`
      if (faces.has(key) || warmQueued.has(key)) continue
      warmQueued.add(key)
      warmQueue.push({ m, paint, i })
    }
    drainWarm()
  }
  const prewarm = () => {
    if (prewarmOn) return
    prewarmOn = true
    for (const svc of ROBOTAXI_SERVICES) buildLidarDomeBorns(svc)
    for (const m of ready.values()) enqueueModelWarm(m)
  }
  /**
   * A look's palette in a colour, with what the library says is the vehicle's paint (sf/cars.mjs `rolesOf`) marked
   * polished (kinds.rs POLISHED): pieces.ts draws it as car paint, and its hubs, poles and brass as they were.
   */
  /** The street's car each woken thing is (`carOf`). */
  const carByThing = new WeakMap<Thing, Car>()
  const paletteOf = (m: Model, paint: number, i: number) => {
    const p = paint >= 0 ? m.variants[paint].looks[i] : m.looks[i].palette, roles = m.looks[i].roles
    return roles ? p.map((k, j) => (roles[j] === 'paint' ? k | POLISHED : k)) : p
  }
  const bodyPaletteOf = (m: Model, paint: number) => {
    const p = paint >= 0 ? m.variants[paint].body : m.body.palette, roles = m.body.roles
    return roles ? p.map((k, j) => (roles[j] === 'paint' ? k | POLISHED : k)) : p
  }
  /** Hero and HSK1 mesh cars wake directly on their 10 cm coarse body core with zero 2.5 cm fine face generation (#1141). */
  const wakesCoarseHero = (m: Model): boolean => Boolean(m.heroMesh || huskStreet()?.names.includes(m.id))
  const lookOf = (key: string) => { const [id, , i] = key.split('/'); return ready.get(id)?.looks[Number(i)] }
  const bornOf = (m: Model, paint: number, i: number, urgent = false): Born | null => {
    const key = `${m.id}/${paint}/${i}`, f = faces.get(key)
    if (f && f !== 'asked') { faces.delete(key); faces.set(key, f); return f }
    // A look's faces come smooth (#38), measured over as much of the car whatever its cells' size: 12.5 cm. The kept
    // cars' finer look of their cabin too (sf/cabin.mjs, #257): its seats and dash are solids made to be smooth, and
    // square they read as stairs of cubes from the seat.
    if (!f && (urgent || asking < 2)) {
      // On phones, do not ask `streetfaces.ts` for non-urgent finer exterior LODs when all `heavyCap` slots are
      // already occupied by active drawn cars or this key was just evicted, preventing a 37 Hz eviction/re-ask loop
      // that pins the lent worker alive at settle and churns hundreds of MB of smooth/faces buffers (#544).
      if (!urgent && Number.isFinite(BUDGET.maxStreetFaces)) {
        const ext = lods(m)
        const isFiner = ext.length > 1 && i !== ext[0].i
        if (isFiner) {
          if (DEVICE === 'phone' && (evictedFaceUntil.get(key) ?? 0) > performance.now()) return null
          const active = syncActiveFaces()
          let activeHeavy = 0
          for (const [fk, fv] of faces) if (fv !== 'asked' && isHeavyFace(fv) && active.has(fk)) activeHeavy++
          if (activeHeavy + asking >= heavyFaceCap() || active.size + asking >= BUDGET.maxStreetFaces) return null
        }
      }
      faces.set(key, 'asked')
      asking++
      const l = m.looks[i]
      // Carve wheel wells on sleeping non-mesh cars' finest exterior LOD so 3D wheels draw before wake
      // and waking/sleeping never pops between static voxel wheels and 3D alloy wheels (zero extra VRAM).
      const ext = lods(m)
      const carveSleeping = !m.heroMesh && ext.length > 0 && i === ext[ext.length - 1].i ? carveSpecOf(m, i) : undefined
      try {
        maker.get().postMessage({ key, runs: l.runs, kinds: paletteOf(m, paint, i), size: l.size, reach: Math.max(2, Math.round((5 * l.per) / 4)), ...(l.surface ? { surface: l.surface } : {}), ...(carveSleeping ? { carve: carveSleeping } : {}) })
      } catch {
        faces.delete(key)
        asking = Math.max(0, asking - 1)
        maker.rest()
      }
    }
    return null
  }

  // ── Placing a vehicle ──
  /** The turn of a vehicle heading a way (radians: its front at cos, 0, sin) with its nose up by `pitch` and right side up by `roll`. */
  const turnOf = (m: Model, heading: number, pitch: number, roll = 0): [number, number, number, number] => {
    // Its own front: +x (0), -x (1), +z (2), -z (3); turned about y so that front is the heading, then pitched and rolled about its own axes.
    const own = m.front === 0 ? 0 : m.front === 1 ? Math.PI : m.front === 2 ? -Math.PI / 2 : Math.PI / 2
    const yaw = (own - heading) * 0.5
    const p = (m.front === 1 ? -pitch : m.front === 0 ? pitch : m.front === 2 ? -roll : roll) * 0.5
    const r = (m.front === 2 ? -pitch : m.front === 3 ? pitch : m.front === 0 ? -roll : roll) * 0.5
    const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(p), cp = Math.cos(p), sr = Math.sin(r), cr = Math.cos(r)
    const yzX = sy * sp, yzY = sy * cp, yzZ = cy * sp, yzW = cy * cp
    return [yzW * sr + yzX * cr, yzY * cr + yzZ * sr, yzZ * cr - yzY * sr, yzW * cr - yzX * sr]
  }
  const rotate = (q: readonly number[], v: readonly number[]) => {
    const [x, y, z, w] = q, ix = w * v[0] + y * v[2] - z * v[1], iy = w * v[1] + z * v[0] - x * v[2], iz = w * v[2] + x * v[1] - y * v[0], iw = -x * v[0] - y * v[1] - z * v[2]
    return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x]
  }
  /** Spring equilibrium constants matching `engine/core/src/bodies/living.rs` (`SAG`, `STOP`) and `kinds.rs` (`weighs_own`). */
  const SAG = 0.4, STOP = 0.05
  const WEIGHS = [0, 1.6, 2.6, 1.0, 1.6, 1.0, 2.2, 2.4, 1.9, 1.6, 0.6, 2.4, 7.8, 0.15, 1.6, 1.9]
  interface StanceFoot { lx: number; ly: number; lz: number; along: number; right: number; comAlong: number; comRight: number; reach: number; ride: number }
  interface Stance { feet: StanceFoot[]; fit: [number, number, number][] }
  /** Solves a 3x3 linear system `A x = b` with partial pivoting; returns null if singular. */
  const solve3 = (a: number[][], b: readonly number[]): [number, number, number] | null => {
    const m = [[a[0][0], a[0][1], a[0][2], b[0]], [a[1][0], a[1][1], a[1][2], b[1]], [a[2][0], a[2][1], a[2][2], b[2]]]
    for (let c = 0; c < 3; c++) {
      let piv = c
      for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r
      if (Math.abs(m[piv][c]) < 1e-12) return null
      if (piv !== c) { const t = m[c]; m[c] = m[piv]; m[piv] = t }
      for (let r = c + 1; r < 3; r++) {
        const f = m[r][c] / m[c][c]
        for (let k = c + 1; k < 4; k++) m[r][k] -= f * m[c][k]
      }
    }
    const x2 = m[2][3] / m[2][2], x1 = (m[1][3] - m[1][2] * x2) / m[1][1], x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0]
    return Number.isFinite(x0) && Number.isFinite(x1) && Number.isFinite(x2) ? [x0, x1, x2] : null
  }
  const stances = new WeakMap<Model, Stance | null>()
  /** Precomputes a motorized model's center of mass, wheel geometry and linear plane-fit weights for zero-jump settling. */
  const stanceOf = (m: Model): Stance | null => {
    const cached = stances.get(m)
    if (cached !== undefined) return cached
    const feetIn = m.motor?.feet
    if (!feetIn || feetIn.length < 3) { stances.set(m, null); return null }
    const [sx, sy, sz] = m.size
    const body = unrun(m.body.runs, sx * sy * sz, m.body.palette)
    let mass = 0, cx = 0, cy = 0, cz = 0
    for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
      const k = body[x + sx * (z + sz * y)]
      if (!k) continue
      const w = WEIGHS[k & 15] || 1
      mass += w; cx += (x + 0.5) * w; cy += (y + 0.5) * w; cz += (z + 0.5) * w
    }
    const com: [number, number, number] = mass > 0 ? [cx / mass, cy / mass, cz / mass] : [sx / 2, sy / 3, sz / 2]
    const toLocal = (dx: number, dz: number): [number, number] => (
      m.front === 0 ? [dx, dz] : m.front === 1 ? [-dx, -dz] : m.front === 2 ? [dz, -dx] : [-dz, dx]
    )
    const feet: StanceFoot[] = feetIn.map((f) => {
      const lx = f.at[0] - sx / 2, ly = f.at[1], lz = f.at[2] - sz / 2
      const [along, right] = toLocal(lx, lz)
      const [comAlong, comRight] = toLocal(f.at[0] - com[0], f.at[2] - com[2])
      return { lx, ly, lz, along, right, comAlong, comRight, reach: f.reach, ride: (1 - SAG) * f.reach - ly }
    })
    // Least-squares plane-fit weights: given target heights `h[i]`, `[y0, sp, sr] = sum_i fit[i] * h[i]`.
    let s00 = 0, s01 = 0, s02 = 0, s11 = 0, s12 = 0, s22 = 0
    for (const f of feet) { s00++; s01 += f.along; s02 += f.right; s11 += f.along * f.along; s12 += f.along * f.right; s22 += f.right * f.right }
    const normal = [[s00, s01, s02], [s01, s11, s12], [s02, s12, s22]]
    const fit: [number, number, number][] = []
    for (const f of feet) {
      const w = solve3(normal, [1, f.along, f.right])
      if (!w) { stances.set(m, null); return null }
      fit.push(w)
    }
    const st: Stance = { feet, fit }
    stances.set(m, st)
    return st
  }
  /**
   * Solves the exact static 4-wheel spring+bump-stop equilibrium (`living.rs`: `SAG = 0.4`, `STOP = 0.05`) using
   * damped Newton with backtracking line search so a parked car stands where the solver will hold it with zero jump.
   */
  const stanceM = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]
  const stanceStep: [number, number, number] = [0, 0, 0]
  const solve3InPlace = (a0: number[], a1: number[], a2: number[], b0: number, b1: number, b2: number, out: [number, number, number]): boolean => {
    const m = stanceM
    m[0][0] = a0[0]; m[0][1] = a0[1]; m[0][2] = a0[2]; m[0][3] = b0
    m[1][0] = a1[0]; m[1][1] = a1[1]; m[1][2] = a1[2]; m[1][3] = b1
    m[2][0] = a2[0]; m[2][1] = a2[1]; m[2][2] = a2[2]; m[2][3] = b2
    for (let c = 0; c < 3; c++) {
      let piv = c
      for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r
      if (Math.abs(m[piv][c]) < 1e-12) return false
      if (piv !== c) { const t = m[c]; m[c] = m[piv]; m[piv] = t }
      for (let r = c + 1; r < 3; r++) {
        const f = m[r][c] / m[c][c]
        for (let k = c + 1; k < 4; k++) m[r][k] -= f * m[c][k]
      }
    }
    const x2 = m[2][3] / m[2][2], x1 = (m[1][3] - m[1][2] * x2) / m[1][1], x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0]
    if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return false
    out[0] = x0; out[1] = x1; out[2] = x2
    return true
  }
  const stanceA0 = [0, 0, 0], stanceA1 = [0, 0, 0], stanceA2 = [0, 0, 0]
  const stanceRes = { r0: 0, r1: 0, r2: 0, merit: 0 }
  const solveStance = (st: Stance, g: readonly number[], yInit: number, pInit: number, rInit: number, cosTilt = 1): [number, number, number] => {
    const n = st.feet.length, invC = 1 / Math.max(0.2, cosTilt), target = invC
    let y = yInit, sp = pInit, sr = rInit
    const evalRes = (yy: number, pp: number, rr: number, buildA: boolean) => {
      let r0 = -target, r1 = 0, r2 = 0
      if (buildA) {
        stanceA0[0] = 0; stanceA0[1] = 0; stanceA0[2] = 0
        stanceA1[0] = 0; stanceA1[1] = 0; stanceA1[2] = 0
        stanceA2[0] = 0; stanceA2[1] = 0; stanceA2[2] = 0
      }
      for (let i = 0; i < n; i++) {
        const f = st.feet[i]
        const p = f.reach - f.ly - (yy + f.along * pp + f.right * rr - g[i]) * invC
        if (p <= 0) continue
        const k = 1 / (n * SAG * f.reach), more = Math.max(0, p - SAG * f.reach)
        const force = k * (p + (more * more) / (STOP * f.reach))
        r0 += force; r1 += force * f.comAlong; r2 += force * f.comRight
        if (buildA) {
          const dfdp = k * (1 + (2 * more) / (STOP * f.reach)) * invC
          stanceA0[0] += dfdp; stanceA0[1] += dfdp * f.along; stanceA0[2] += dfdp * f.right
          stanceA1[0] += dfdp * f.comAlong; stanceA1[1] += dfdp * f.comAlong * f.along; stanceA1[2] += dfdp * f.comAlong * f.right
          stanceA2[0] += dfdp * f.comRight; stanceA2[1] += dfdp * f.comRight * f.along; stanceA2[2] += dfdp * f.comRight * f.right
        }
      }
      stanceRes.r0 = r0; stanceRes.r1 = r1; stanceRes.r2 = r2; stanceRes.merit = r0 * r0 + r1 * r1 + r2 * r2
      return stanceRes.merit
    }
    for (let iter = 0; iter < 12; iter++) {
      const curMerit = evalRes(y, sp, sr, true)
      if (curMerit < 1e-10) break
      const r0 = stanceRes.r0, r1 = stanceRes.r1, r2 = stanceRes.r2
      stanceA0[0] += 1e-6; stanceA1[1] += 1e-6; stanceA2[2] += 1e-6
      if (!solve3InPlace(stanceA0, stanceA1, stanceA2, r0, r1, r2, stanceStep)) break
      let alpha = 1, accepted = false
      for (let ls = 0; ls < 8; ls++) {
        const ny = y + alpha * stanceStep[0], np = sp + alpha * stanceStep[1], nr = sr + alpha * stanceStep[2]
        if (evalRes(ny, np, nr, false) < curMerit) { y = ny; sp = np; sr = nr; accepted = true; break }
        alpha *= 0.5
      }
      if (!accepted || (Math.abs(alpha * stanceStep[0]) < 1e-5 && Math.abs(alpha * stanceStep[1]) < 1e-6 && Math.abs(alpha * stanceStep[2]) < 1e-6)) break
    }
    return [y, sp, sr]
  }
  /**
   * The road's top under a wheel: the town's footing (feetAt), lowered to what the world has there now if something
   * took the top away (a blast's hole, the cutter's slot). The footing is a rule and knows nothing of either: a car
   * set by it alone stood on air over a hole. Nothing solid within 3 m under it (the world not made there yet): the rule.
   * Asked of the world only near where a blast or the cutter changed it (asking under every wheel cost a millisecond a
   * frame): elsewhere the world is the rule's.
   */
  const changedNear = (x: number, z: number) => {
    for (const s of o.shocks) if (s.kind !== 'gunshot' && Math.abs(s.at[0] - x) < s.radius * 2 + 80 && Math.abs(s.at[2] - z) < s.radius * 2 + 80) return true
    for (const s of o.cuts ?? []) if (Math.abs(s.at[0] - x) < s.radius + 60 && Math.abs(s.at[2] - z) < s.radius + 60) return true
    return false
  }
  /** Elevation of an excavated underground tunnel roadbed at `(x, z)` (#352). */
  const tunnelSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    if (!o.land.bay_tunnel_y || !r?.excavatedTunnel) return -1_000_000_000
    const ty = o.land.bay_tunnel_y(Math.round(x), Math.round(z))
    return ty > -1_000_000 ? ty : -1_000_000_000
  }
  /** Elevation of a road surface at `(x, z)` accounting for elevated highway bridges & untagged overpasses (#228). */
  const bridgeSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    if (!o.land.bay_bridge_y || !r || r.tunnel || r.hasBridge === false) return -1_000_000_000
    const by = o.land.bay_bridge_y(Math.round(x), Math.round(z), r.layer)
    return by > -1_000_000 ? by : -1_000_000_000
  }
  const specialSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    const ty = tunnelSurfaceAt(r, x, z)
    return ty > -1_000_000 ? ty : bridgeSurfaceAt(r, x, z)
  }
  const roadSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    const sy = specialSurfaceAt(r, x, z)
    return sy > -1_000_000 ? sy : feetAt(x, z)
  }
  const wheelAt = (x: number, z: number, r?: Road | null, r2?: Road | null) => {
    let f = roadSurfaceAt(r, x, z)
    if (r2 && r2 !== r) {
      const s2 = specialSurfaceAt(r2, x, z)
      if (s2 > -1_000_000 && (r2.excavatedTunnel || s2 > f)) f = s2
    }
    const ix = Math.round(x), iz = Math.round(z)
    if (!changedNear(x, z)) return f
    if (o.land.world_kind(ix, f - 1, iz)) return f
    for (let y = f - 2; y >= f - 30; y--) if (o.land.world_kind(ix, y, iz)) return y + 1
    return f
  }
  /** Exact surface height under a wheel ray using `floor` cell coordinates and `world_under`, matching `living.rs::ray`. */
  const roadAt = (x: number, z: number, fromY?: number, r?: Road | null) => {
    const ix = Math.floor(x), iz = Math.floor(z)
    const sy = specialSurfaceAt(r, x, z)
    const base = sy > -1_000_000 ? sy : surfaceFoot(o.land.feet_at(ix, iz), o.land.ground_at(ix, iz))
    if (o.land.world_under) {
      const top = fromY !== undefined ? Math.floor(fromY) : base + 12
      const hit = o.land.world_under(ix, top, iz, 36)
      if (hit > -1_000_000) return hit
      return base
    }
    if (!changedNear(x, z)) return base
    if (o.land.world_kind(ix, base - 1, iz)) return base
    for (let y = base - 2; y >= base - 30; y--) if (o.land.world_kind(ix, y, iz)) return y + 1
    return base
  }
  /** Whether main-core ground (or an elevated bridge/tunnel deck) is loaded at `(x, z)` (`ground_at <= -25` is unloaded `BED = -30`, #255). */
  const hasLoadedGround = (x: number, z: number, r?: Road | null, r2?: Road | null): boolean => {
    if (specialSurfaceAt(r, x, z) > -1_000_000) return true
    if (r2 && r2 !== r && specialSurfaceAt(r2, x, z) > -1_000_000) return true
    const g = o.land.ground_at(Math.round(x), Math.round(z))
    return Number.isFinite(g) && g > -25
  }
  const settleGScratch: number[] = []
  /** Sets a car on the road under it: motorized vehicles match their 4-wheel spring equilibrium (pitch and roll); others use 2-point centerline footing. */
  const settle = (c: Car, exact = false) => {
    if (!exact && c.kind === 'parked' && c.hasGround && c.settledAt !== undefined && simTime - c.settledAt < 0.5 && !changedNear(c.x, c.z)) return
    const st = stanceOf(c.model)
    const fx = Math.cos(c.heading), fz = Math.sin(c.heading)
    const cr = c.road ?? null
    const cAlt = c.road && c.s !== undefined
      ? (c.next && c.s > c.road.len - 40 ? c.next : c.prev && c.s < 40 ? c.prev : null)
      : null
    if (!st) {
      const hl = c.model.long * 0.32
      const fx0 = c.x + fx * hl, fz0 = c.z + fz * hl
      const bx0 = c.x - fx * hl, bz0 = c.z - fz * hl
      if (!hasLoadedGround(fx0, fz0, cr, cAlt) || !hasLoadedGround(bx0, bz0, cr, cAlt)) {
        if (!c.hasGround) c.hasGround = false
        c.placed = false
        return
      }
      const front = wheelAt(fx0, fz0, cr, cAlt), back = wheelAt(bx0, bz0, cr, cAlt)
      if (!Number.isFinite(front) || !Number.isFinite(back) || front <= -25 || back <= -25) {
        if (!c.hasGround) c.hasGround = false
        c.placed = false
        return
      }
      c.y = (front + back) / 2 - 0.5
      c.pitch = Math.atan2(front - back, 2 * hl)
      c.roll = 0
      c.hasGround = true
      c.settledAt = simTime
      c.placed = false
      return
    }
    const rx = -fz, rz = fx
    settleGScratch.length = st.feet.length
    const g = settleGScratch
    let y0 = 0, sp = 0, sr = 0
    for (let i = 0; i < st.feet.length; i++) {
      const f = st.feet[i]
      const wx = c.x + fx * f.along + rx * f.right, wz = c.z + fz * f.along + rz * f.right
      if (!hasLoadedGround(wx, wz, cr, cAlt)) {
        // Hold last good height/pitch/roll when crossing unloaded ground (`BED = -30`) so traffic never sinks or pops (#255).
        if (!c.hasGround) c.hasGround = false
        c.placed = false
        return
      }
      const gi = exact ? roadAt(wx, wz, undefined, cr) : wheelAt(wx, wz, cr, cAlt)
      if (!Number.isFinite(gi) || gi <= -25) {
        if (!c.hasGround) c.hasGround = false
        c.placed = false
        return
      }
      g[i] = gi
      const h = gi + f.ride
      y0 += st.fit[i][0] * h; sp += st.fit[i][1] * h; sr += st.fit[i][2] * h
    }
    if (exact) {
      ;[y0, sp, sr] = solveStance(st, g, y0, sp, sr, 1)
      // Re-sample wheel rays along the tilted body's `down` vector to match `living.rs::ray` on hills and cross-slopes.
      const q = turnOf(c.model, c.heading, Math.atan(sp), Math.atan(sr))
      const down = rotate(q, [0, -1, 0])
      const cosTilt = Math.max(0.2, -down[1])
      let changed = cosTilt < 0.999
      for (let i = 0; i < st.feet.length; i++) {
        const f = st.feet[i]
        const start = rotate(q, [f.lx, f.ly, f.lz])
        const sx = c.x + start[0], sy = y0 + start[1], sz = c.z + start[2]
        const estDist = Math.max(0, (sy - g[i]) / cosTilt)
        const gi = roadAt(sx + down[0] * estDist, sz + down[2] * estDist, sy, cr)
        if (Number.isFinite(gi) && gi > -25 && gi !== g[i]) { g[i] = gi; changed = true }
      }
      if (changed) {
        ;[y0, sp, sr] = solveStance(st, g, y0, sp, sr, cosTilt)
      }
    }
    c.y = y0
    c.pitch = Math.atan(sp)
    c.roll = Math.atan(sr)
    c.hasGround = true
    c.settledAt = simTime
    c.placed = false
  }
  const mulQ = (a: readonly number[], b: readonly number[]): [number, number, number, number] => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
  const drawn = new Set<Car>()
  const show = (c: Car, view: View, nowShow = simTime) => {
    const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
    const dFlat = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
    const isMoving = c.kind === 'traffic' || c.kind === 'tram' || c.kind === 'cable'
    const isTransit = c.kind === 'tram' || c.kind === 'cable' || c.model.kind === 'bus' || c.model.kind === 'trolley'
    const huskHandles = isHuskModel(c.model.id)
    const meshMaxDist = DEVICE === 'phone' ? STREET_MESH_CONSTRAINED_DIST : STREET_MESH_DIST
    // Prewarm hero-mesh skins & paint ahead of the draw horizon (including on phones, where model-wide prewarming is
    // off and `meshCars` only sees `drawn`) so incoming cars never flash voxels while loading.
    if (!huskHandles && streetMesh && c.model.heroMesh && streetMeshOn() && c.model.motor && d < meshMaxDist * 1.4 && (!c.thing || c.landing)) {
      streetMesh.warm(c.model, c.paint)
    }
    const heroHorizon = !huskHandles && c.model.heroMesh && streetMeshOn()
      ? meshMaxDist * (c.piece?.meshDrawn ? STREET_MESH_HYSTERESIS : 1)
      : CAR_DRAWN
    const classMax = isTransit ? TRANSIT_DRAWN : heroHorizon
    const maxDraw = Math.min(isMoving ? TRAFFIC_DRAWN : DRAWN, classMax)
    const lod = lods(c.model)
    let wantIdx = -1
    if (d < maxDraw && (!isMoving || (dFlat <= TRAFFIC_DRAWN && c.hasGround !== false)) && (!c.thing || c.landing)) {
      // In view, or so near that its back may be: the eye's cone, widened by the car's own length.
      const dx = c.x - view.eye[0], dy = c.y - view.eye[1], dz = c.z - view.eye[2], ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
      const side = Math.hypot(dx - view.forward[0] * ahead, dy - view.forward[1] * ahead, dz - view.forward[2] * ahead)
      if (ahead > -c.model.long && side < (ahead + c.model.long) * view.tanHalf * 1.9 + c.model.long && lod.length) {
        const fineDist = DEVICE === 'phone' ? 200 : 450
        const medDist = DEVICE === 'phone' ? 360 : 700
        const curIdx = c.shown ? lod.findIndex((x) => `${x.i}` === c.shown) : -1
        const fineExit = curIdx === lod.length - 1 ? fineDist + 50 : fineDist
        const medExit = curIdx >= 1 ? medDist + 100 : medDist
        wantIdx = d < fineExit ? lod.length - 1 : d < medExit ? Math.min(lod.length - 1, 1) : 0
        // Hero-mesh and HSK1 cars draw via poly mesh (never 2.5 cm fine voxel skins), so keep any sleeping fallback on lod[0] (#1141, #961).
        const polyMesh = huskHandles || Boolean(c.model.heroMesh && streetMeshOn())
        if (polyMesh) wantIdx = 0
        // Prefetch the next finer LOD before crossing the switch distance so exterior resolution upgrades silently.
        if (wantIdx < lod.length - 1 && !polyMesh) {
          const prefetchAt = wantIdx === 0 && lod.length > 2 ? medDist + 200 : fineDist + 160
          if (d < prefetchAt) bornOf(c.model, c.paint, lod[wantIdx + 1].i)
        }
      }
    }
    // The finest that is made, by way of coarser ones while it is made.
    let born: Born | null = null, key = ''
    for (let k = wantIdx; k >= 0 && !born; k--) {
      const idx = lod[k].i
      born = bornOf(c.model, c.paint, idx)
      key = `${idx}`
    }
    if (!born) { hide(c); return }
    if (c.kind === 'parked' && !c.landing && c.shown === key && c.piece && c.placed && c.model.kind !== 'robotaxi' && !c.beamFlash) return
    if (c.shown !== key || !c.piece) { c.piece?.destroy(); c.piece = o.pieces.add(born, true); c.shown = key; drawn.add(c) }
    const look = c.model.looks[Number(key)], q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
    // Its look's low corner, from the middle of its foot.
    const off = rotate(q, [look.low[0] - c.model.size[0] / 2, look.low[1], look.low[2] - c.model.size[2] / 2])
    c.piece.born.com = [0, 0, 0]
    c.piece.pos = [c.x + off[0], c.y + off[1], c.z + off[2]]
    c.piece.rot = q
    c.piece.cell = 1 / look.per
    // (The atlas has four texels to a cell of 2.5 cm: sixteen over this look's cells to the 10 cm.)
    c.piece.detail = c.model.detailId ? c.model.detailId + Math.round(16 / look.per) : 0
    c.placed = true
    // Dynamic vehicle lamps: robotaxi brake/headlight/4-way amber hazard blinkers, plus annoyed high-beam flashes on blocked cars.
    const ls = carLampState(c, nowShow)
    if (c.model.kind === 'robotaxi') {
      c.piece.lamps = [ls.brake, -ls.hazard, ls.head, c.model.front + 1]
      // Spinning 360° roof LiDAR turret on nearby robotaxis (< 140 m): calm brand spin vs amber hazard alert when stuck!
      if (d < 1400 && c.model.domeOffset) {
        const stuck = !!c.rtStuck
        const wantMode = stuck ? 'stuck' : 'normal'
        if (!c.dome || c.domeMode !== wantMode) {
          c.dome?.destroy()
          c.dome = o.pieces.add(lidarBorn(serviceOf(c), stuck), true)
          c.domeMode = wantMode
        }
        const spin = c.lidarAngle ?? (c.seed * 0.7)
        const domeOff = rotate(q, c.model.domeOffset)
        c.dome.pos = [c.x + domeOff[0], c.y + domeOff[1], c.z + domeOff[2]]
        c.dome.rot = mulQ(q, [0, Math.sin(spin / 2), 0, Math.cos(spin / 2)])
        c.dome.cell = 0.25
      } else if (c.dome) {
        c.dome.destroy(); c.dome = null; c.domeMode = ''
      }
    } else {
      // Always pass lampAxis (`front + 1`) even when off so pieces.ts keeps parked-car lamp voxels dark and skips generic LAMP spotlights.
      c.piece.lamps = [ls.brake, 0, ls.head, c.model.front + 1]
    }
    if (c.beamFlash && nowShow >= c.beamFlash) c.beamFlash = undefined
  }
  const isDarkNow = () => {
    if (o.lights) return o.lights() > 0.2
    const hourNow = ((o.hour() % 24) + 24) % 24
    return hourNow < 6.5 || hourNow > 19.2
  }
  const carLampState = (c: Car, nowSec: number): { head: number; brake: number; hazard: number } => {
    if (c.kind === 'parked' && !c.depot && !c.driven && c.racer === undefined) return { head: 0, brake: 0, hazard: 0 }
    const darkNow = isDarkNow()
    const beamFlashing = !!c.beamFlash && nowSec < c.beamFlash
    if (c.model.kind === 'robotaxi') {
      const stuck = !!c.rtStuck
      const hazard = stuck && (((nowSec - c.rtStuck!.at) * 2.2) % 1) < 0.65 ? 1.0 : 0.0
      const brake = stuck ? 1.0 : c.depot?.phase === 'charging' ? 0.25 : c.v < 12 ? 0.85 : 0.0
      const head = darkNow ? 1.0 : 0.0
      return { head, brake, hazard }
    }
    if (beamFlashing || (c.kind === 'traffic' && (darkNow || c.v < 8))) {
      return { head: beamFlashing ? 1.8 : darkNow ? 1.0 : 0, brake: c.kind === 'traffic' && c.v < 8 ? 0.65 : 0, hazard: 0 }
    }
    if ((c.kind === 'tram' || c.kind === 'cable') && darkNow) {
      return { head: 1.0, brake: 0, hazard: 0 }
    }
    return { head: 0, brake: 0, hazard: 0 }
  }
  const hide = (c: Car) => { if (c.piece && (c.racer !== undefined || c.emergency)) mark(BODY_SPAWN); streetMesh?.release(c.id); c.piece?.destroy(); c.piece = null; c.shown = ''; c.placed = false; c.dome?.destroy(); c.dome = null; c.domeMode = ''; drawn.delete(c) }

  // ── Signal heads ──
  /**
   * A post with a signal head, in cells of 2.5 cm, its lamps facing +x: a dark housing with its backplate, three lamps
   * under hoods, red at the top; the one of the phase lit (the core's lamp glows its colour), the others their own colour
   * dimmed. One look for each phase, made once.
   */
  const HEAD_PER = 4, HEAD_POLE: [number, number] = [7, 8]
  const headLooks = (['red', 'amber', 'green'] as const).map((phase) => {
    const W = 26, D = 16, H = 160, cells = new Uint16Array(W * H * D)
    const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => { for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells[x + W * (z + D * y)] = v }
    const k = (material: number, colour: number) => material | (colour << 8), hue = (h: number, tone: number) => 16 + h * 10 + tone
    const METAL = k(12, 1 + 9), HOUSING = k(12, 1 + 12), BLACK = k(14, 1 + 13)
    box(2, 13, 0, 2, 3, 14, METAL)
    box(4, 10, 0, 150, 5, 11, METAL)
    box(10, 12, 112, 116, 6, 10, METAL); box(10, 12, 140, 144, 6, 10, METAL)
    box(12, 13, 100, 156, 0, 16, BLACK)
    box(13, 21, 104, 152, 2, 14, HOUSING)
    const lamps: [number, number, number][] = [[143, 0, phase === 'red' ? 1 : 0], [128, 3, phase === 'amber' ? 1 : 0], [113, 8, phase === 'green' ? 1 : 0]]
    for (const [y, h, on] of lamps) {
      for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) if (dy * dy + dz * dz <= 26) box(21, 22, y + dy, y + dy + 1, 8 + dz, 8 + dz + 1, on ? k(15, hue(h, 4)) : k(12, hue(h, 6)))
      box(21, 25, y + 6, y + 7, 2, 14, HOUSING); box(21, 24, y - 2, y + 6, 2, 3, HOUSING); box(21, 24, y - 2, y + 6, 13, 14, HOUSING)
    }
    let n = 0
    for (const c of cells) if (c) n++
    return { id: 0, cells: n, size: [W, H, D] as [number, number, number], com: [0, 0, 0] as [number, number, number], low: [0, 0, 0] as [number, number, number], faces: facesOf(cells, [W, H, D]) } satisfies Born
  })
  const headsShown = new Set<NonNullable<(typeof heads)[number]>>()
  const headsSeenScratch = new Set<NonNullable<(typeof heads)[number]>>()
  const HEAD_FRONT = { front: 0 } as Model
  /** The heads within 220 m (140 m phone) and in view, each showing its road's lights as they are now. */
  const showHeads = (view: View, t: number) => {
    const eye = view.eye, R = DEVICE === 'phone' ? 1400 : 2200, R2 = R * R, keepR2 = (R + 150) * (R + 150), seen = headsSeenScratch
    seen.clear()
    for (let gx = Math.floor((eye[0] - (R + 150)) / GRID); gx <= Math.floor((eye[0] + (R + 150)) / GRID); gx++) for (let gz = Math.floor((eye[2] - (R + 150)) / GRID); gz <= Math.floor((eye[2] + (R + 150)) / GRID); gz++) for (const i of headGrid.get(cell(gx, gz)) ?? []) {
      const h = heads[i]
      if (!h) continue
      const dx = h.x - eye[0], dz = h.z - eye[2]
      if (dx * dx + dz * dz > (h.piece ? keepR2 : R2)) continue
      const r = roads.get(h.key)
      if (!r) continue
      const ahead = dx * view.forward[0] + dz * view.forward[2]
      if (ahead < -20 || Math.abs(dx * view.forward[2] - dz * view.forward[0]) > (ahead + 20) * view.tanHalf * 2 + 40) continue
      along(r.p, r.cum, r.len, P)
      const ax = P.tx, az = P.tz, phase = lightFor(junctionOf(r.b), ax, az, t), key = phase
      // Keep every signal post off the asphalt carriageway and railbed onto the nearest sidewalk corner once ground tiles are loaded.
      if (!h.curbed && o.land.top_at) {
        const m0 = o.land.top_at(Math.round(h.x), Math.round(h.z)) & 15
        if (m0 !== 4) {
          if (m0 === 6 || m0 === 12) {
            const rx = -az, rz = ax
            const isSidewalk = (px: number, pz: number) => { const m = o.land.top_at!(px, pz) & 15; return m !== 6 && m !== 12 && m !== 4 }
            let placed = false
            // First try stepping right and back along the approach (handles wide cross-street intersections).
            for (const back of [0, 40, 80, 120, 160]) {
              for (let step = 4; step <= 130; step += 4) {
                const px = Math.round(h.x - ax * back + rx * step), pz = Math.round(h.z - az * back + rz * step)
                if (isSidewalk(px, pz)) {
                  const nx = px + Math.round(rx * 5), nz = pz + Math.round(rz * 5)
                  h.x = isSidewalk(nx, nz) ? nx : px; h.z = isSidewalk(nx, nz) ? nz : pz
                  placed = true
                  break
                }
              }
              if (placed) break
            }
            // Fallback: radial search to nearest sidewalk within 14 m.
            if (!placed) {
              for (let rad = 8; rad <= 140 && !placed; rad += 4) {
                for (let a = 0; a < 16; a++) {
                  const ang = (a * Math.PI * 2) / 16
                  const px = Math.round(h.x + Math.cos(ang) * rad), pz = Math.round(h.z + Math.sin(ang) * rad)
                  if (isSidewalk(px, pz)) {
                    const nx = px + Math.round(Math.cos(ang) * 4), nz = pz + Math.round(Math.sin(ang) * 4)
                    h.x = isSidewalk(nx, nz) ? nx : px; h.z = isSidewalk(nx, nz) ? nz : pz
                    placed = true
                    break
                  }
                }
              }
            }
            h.curbed = placed
          } else {
            h.curbed = true
          }
        }
      }
      seen.add(h)
      if (h.shown !== key || !h.piece) {
        h.piece?.destroy()
        const born = headLooks[phase === 'red' ? 0 : phase === 'amber' ? 1 : 2]
        h.piece = o.pieces.add(born, true); h.shown = key; headsShown.add(h)
        // Facing whoever comes along the road: its lamps (+x) the other way to the road's end.
        const q = turnOf(HEAD_FRONT, Math.atan2(-az, -ax), 0), off = rotate(q, [-HEAD_POLE[0] / HEAD_PER, 0, -HEAD_POLE[1] / HEAD_PER])
        h.piece.pos = [h.x + off[0], feetAt(h.x, h.z) + off[1], h.z + off[2]]
        h.piece.rot = q
        h.piece.cell = 1 / HEAD_PER
      }
    }
    for (const h of headsShown) if (!seen.has(h)) { h.piece?.destroy(); h.piece = null; h.shown = ''; headsShown.delete(h) }
  }

  // ── Parked ──
  const parked = new Map<number, Car>(), gone = new Set<number>()
  /** Detaches a parked car from its kerb slot, recording permanent removal (`takenSlots`) across eviction/reload (#255). */
  const releaseParkedSlot = (c: Car, permanent: boolean) => {
    if (permanent) markSlotTaken(c.slotKey)
    if (c.slot !== undefined) {
      gone.add(c.slot)
      if (parked.get(c.slot) === c) parked.delete(c.slot)
      c.slot = undefined
    }
  }
  let ids = 1
  /** Proximity factor 0..1 to a robotaxi station: 1 inside its core radius, smoothly falling off to 0 at its outer reach. */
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
    return library
      .filter((c) => c.kind === 'car')
      .map((c) => ready.get(c.id))
      .filter((m): m is Model => {
        if (!m) return false
        const livery = policeLiveryName(m)
        return !livery || m.variants.some((v) => v.name !== livery)
      })
  }
  /** What drives a road: registered robotaxi services (surging around each service's own depot), vans/trucks off small streets, and everyday SF cars. */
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
    if (r.cls >= 1 && !(r.flags & 4)) { if (roll > 0.88 && get('van')) return get('van')!; if (roll > 0.85 && get('truck')) return get('truck')! }
    return cars[Math.floor(random() * cars.length)]
  }
  const parkedFill = (s: Slot, hour: number) => (s.mapped ? 0.8 : 0.6) * (hour < 7 || hour > 20 ? 1.15 : 1)
  let parkAt = -Infinity, parkEyeX = 0, parkEyeZ = 0
  const park = (eye: readonly number[], hour: number) => {
    const cars = carModels()
    if (!cars.length) return
    const now = o.clock() * 1000
    if (filled && Math.hypot(eye[0] - parkEyeX, eye[2] - parkEyeZ) < 40 && now >= parkAt && now - parkAt < 250) return
    parkAt = now; parkEyeX = eye[0]; parkEyeZ = eye[2]
    const liveBoxes: { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[] = []
    for (const th of o.alive.things) {
      if (!th.alive) continue
      const w = o.alive.where(th)
      if (!w) continue
      const fl = Math.hypot(w.front[0], w.front[2]) || 1
      liveBoxes.push({
        x: w.at[0],
        z: w.at[2],
        fx: w.front[0] / fl,
        fz: w.front[2] / fl,
        halfL: Math.max(th.size[0], th.size[2]) * 0.5,
        halfW: Math.min(th.size[0], th.size[2]) * 0.5,
      })
    }
    const seen = new Set<number>()
    const parkedKeep = PARKED + 300
    let fineSettleBudget = filled ? 12 : Infinity
    for (let gx = Math.floor((eye[0] - parkedKeep) / GRID); gx <= Math.floor((eye[0] + parkedKeep) / GRID); gx++) for (let gz = Math.floor((eye[2] - parkedKeep) / GRID); gz <= Math.floor((eye[2] + parkedKeep) / GRID); gz++) {
      for (const i of slotGrid.get(cell(gx, gz)) ?? []) {
        const s = slots.get(i)
        if (!s || gone.has(i) || takenSlots.has(s.key)) continue
        const existing = parked.get(i)
        const dSlot = Math.hypot(s.x - eye[0], s.z - eye[2])
        if (dSlot > (existing ? parkedKeep : PARKED)) continue
        seen.add(i)
        const isFine = o.fine ? o.fine(s.x, s.z) : true
        if (existing) {
          if (!existing.fineGround && !existing.thing && !existing.waking && isFine && fineSettleBudget > 0) {
            fineSettleBudget--
            settle(existing, true)
            existing.fineGround = true
            const eg = o.land.ground_at(Math.round(s.x), Math.round(s.z))
            if (eg <= -25 || Math.abs(existing.y + (existing.model.looks[0]?.low[1] ?? 0) - eg) > 8) {
              hide(existing); parked.delete(i)
              if (eg > -25) gone.add(i)
              continue
            }
          }
          continue
        }
        if (chance(s.seed, 3) >= parkedFill(s, hour)) continue
        if (!s.aligned) {
          s.aligned = true
          const aligned = alignParkedSlot(s.x, s.z, s.yaw, s.mapped, roadsAroundSlot(s.x, s.z, 240))
          if (!aligned.keep) { gone.add(i); continue }
          s.yaw = aligned.yaw
        }
        const g = o.land.ground_at(Math.round(s.x), Math.round(s.z))
        if (g <= -25) continue
        const van = o.onlyModel ? undefined : ready.get('van'), m = van && chance(s.seed, 8) < 0.08 ? van : cars[Math.floor(chance(s.seed, 4) * cars.length)], paint = pickCivilianPaint(m, () => chance(s.seed, 5), () => chance(s.seed, 6))
        if (liveBoxes.length && overlapsLiveVehicle({ x: s.x, z: s.z, yaw: s.yaw, long: m.long, wide: m.wide }, liveBoxes)) continue
        const c: Car = { id: ids++, model: m, paint, kind: 'parked', seed: s.seed, x: s.x, y: 0, z: s.z, heading: s.yaw, pitch: 0, roll: 0, fineGround: isFine, v: 0, piece: null, shown: '', slot: i, slotKey: s.key, square: s.square }
        settle(c, true)
        // Not on a roof, in an unloaded hole, or on a stair (the footing there is not the street's), and not in what the survey left standing at the kerb.
        if (Math.abs(c.y + (m.looks[0]?.low[1] ?? 0) - g) > 8 || Math.abs(c.pitch) > 0.25 || Math.abs(c.roll ?? 0) > 0.22) { if (isFine) gone.add(i); continue }
        // Never in a road lane or a streetcar / cable-car track envelope (#304).
        if (inLane(s.x, s.z, m.wide / 2) || carInTrack(s.x, s.z, s.yaw, m.long, m.wide)) { gone.add(i); inLanes++; continue }
        parked.set(i, c)
      }
    }
    if (parkedTrackGen !== trackGen) {
      parkedTrackGen = trackGen
      for (const [i, c] of parked) {
        if (!c.thing && !c.waking && carInTrack(c.x, c.z, c.heading, c.model.long, c.model.wide)) {
          hide(c); parked.delete(i); gone.add(i); inLanes++
        }
      }
    }
    for (const [i, c] of parked) if (!seen.has(i) && !c.thing) { if (c.waking) { c.evicted = true; pending.delete(c) } hide(c); parked.delete(i) }
  }

  // ── Brought to life: what someone on foot can reach ──
  const living = new Set<Car>()
  /** A car the game drives (`drive`) by its id. */
  const drivenCar = (id: number): Car | undefined => { for (const c of living) if (c.driven && c.id === id) return c; return undefined }
  /** Makes a car a living thing where it stands (the solver's, living.ts), and says when it is. */
  /**
   * Makes a car a living thing where it stands (the solver's, living.ts). Its look's faces are made first, off the
   * page's thread, and handed to the page's keeping (`faces`), so that coming to life makes none on it: until they
   * are, it is asked again later (false). `inside`: with the look of its inside, for whoever will sit in it; `push`:
   * the speed it is given once it lives (thrown by a blast, struck by a car); `asked`: when it was struck.
   *
   * The solver makes a body square to the world at a low corner, and only its next message turns and places it: steps
   * may run between the two, with the car lying across the street in whatever is there. So it is born `SKY` over its
   * place, where nothing is, and comes down in one move with its push. And where it was drawn is by then where
   * whatever struck it is: the solver's `place` moves it clear of every vehicle standing there (core hull.rs
   * `clear`), by where they are in that step, which the page learns only an answer later.
   */
  const SKY = 3000
  const wakeParts = (m: Model, inside: boolean) => {
    const outside = new Set(lods(m).map((x) => x.i))
    return m.looks.map((l, i) => ({ l, i })).filter(({ l, i }) => isWornLook(l) && (inside || outside.has(i)))
  }
  /** Queues any unbuilt fine looks for `c` and returns whether all parts needed by `wake` are ready. */
  const wakeReady = (c: Car, inside: boolean): boolean => {
    if (!c.model.motor) return false
    if (wakesCoarseHero(c.model)) return true
    const parts = wakeParts(c.model, inside)
    return parts.every(({ i }) => bornOf(c.model, c.paint, i, true) !== null)
  }
  const buildFineParts = (m: Model, paint: number, parts: readonly { l: Look; i: number }[], looks: readonly FineCells[], outside: ReadonlySet<number>): Fine[] => {
    return parts.map(({ l, i }, k) => {
      const got = looks[k]
      const pre = bornOf(m, paint, i, true)
      let carvedFallback: Uint16Array | undefined
      if (pre) {
        if (got.wheelProfile && carvedProfiles.has(`${m.id}/${paint}/${i}`)) {
          // The sleeping look's faces are already wheel-well carved: register them directly for the carved cells so wake
          // reuses the identical GPU mesh buffer with zero re-mesh stutter or visual pop.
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
    if (c.evicted || c.thing || c.waking || !motor) return !!c.thing
    c.waking = true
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
        // Mesh cars wake directly on their 10 cm coarse body core with zero 2.5 cm fine voxel decode/bake (#1141, #1213).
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
        // HSK1 mesh cars also wake directly on their 10 cm coarse body core with zero 2.5 cm fine voxel decode (#1141, #1213).
        const primaryMeta = m.heroRestBox ?? wakeParts(m, false)[0]?.l
        coarseMesh = primaryMeta
          ? { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
          : { size: [m.size[0] * 4, m.size[1] * 4, m.size[2] * 4], per: 4, low: [0, 0, 0] }
      }
      if (!hero && !coarseMesh) {
        const parts = wakeParts(m, o2.inside)
        // Kick off urgent off-thread face generation immediately without blocking the physics spawn.
        for (let k = 0; k < parts.length; k++) bornOf(m, c.paint, parts[k].i, true)
        const outside = new Set(lods(m).map((x) => x.i))
        const extPartIdx = parts.findIndex(({ i }) => outside.has(i))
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
          ? Promise.all(parts.map(({ i }) => fineCells(m, c.paint, i))).then((looks) => {
              if (c.evicted) return []
              return buildFineParts(m, c.paint, parts, looks, outside)
            })
          : undefined
      }
      const isParked = c.kind === 'parked' && !c.toDrive
      const wakeWheels = ownWheelsOf(m) ?? (huskModel ? huskWheelsOf(m) : undefined)
      const thing = await o.alive.spawn({
        hero, ...(coarseMesh ? { coarseMesh } : {}), name: carName(m, c.paint), modelId: m.id, powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
        cells: Int32Array.from(body), size: m.size, low, motor, controls: m.controls ?? 'drive',
        seats: m.seats, eye: m.eye,
        ...(fine ? { fine } : {}),
        ...(finePending ? { finePending } : {}),
        ambient: !c.toDrive, parked: isParked, strobes: !!(c.emergency && c.sirenActive),
        ...(wakeWheels ? { ownWheels: wakeWheels } : {}),
      })
      if (c.evicted || !thing.alive) {
        if (thing.alive) o.alive.vanish(thing)
        hide(c)
        if (c.toDrive) { c.toDrive(null); c.toDrive = undefined }
        return false
      }
      // Turned as it stood: placed directly at its solved 4-wheel spring equilibrium with no upward hop.
      const at = o.alive.where(thing), com = at ? [at.at[0] - low[0], at.at[1] - low[1], at.at[2] - low[2]] : [m.size[0] / 2, m.size[1] / 3, m.size[2] / 2]
      const q = turnOf(m, c.heading, c.pitch, c.roll ?? 0), off = rotate(q, [com[0] - m.size[0] / 2, com[1], com[2] - m.size[2] / 2])
      o.alive.place(thing, [c.x + off[0], c.y + off[1], c.z + off[2]], q)
      // (Where the solver put it is not known yet, `followed`: it goes as it was pushed.)
      if (o2.push) { o.alive.kick(thing, o2.push); c.thrown = true; c.going = { x: NaN, z: NaN, vx: o2.push[0], vz: o2.push[2], dt: 0 } }
      if (o2.asked !== undefined) {
        wakeLags.push(Math.min(0.25, Math.max(0.02, performance.now() / 1000 - o2.asked)))
        if (wakeLags.length > 8) wakeLags.shift()
        const sorted = [...wakeLags].sort((a, b) => a - b)
        wakeLag = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75))]
      }
      c.thing = thing
      // Drawn as its mesh while asleep: its own look waits for its own hero, so waking changes nothing on screen.
      // (Not one struck away: it leaves where it stood at once, and the street's mesh would stay behind.)
      if (c.piece?.meshDrawn && !o2.push) thing.lookHeld = true
      carByThing.set(thing, c)
      if (c.toDrive) {
        // The game's from now (`drive`): out of the street's traffic, going as it was, not thrown.
        const i = traffic.indexOf(c)
        if (i >= 0) traffic.splice(i, 1)
        letGo(c)
        c.driven = true; c.thrown = false; c.going = undefined
      }
      // (Still drawn where it stood until its body is seen on the road, `landed`: the page sees it in the sky for an
      // answer or two yet, and put away now the car was not there at all for those frames.)
      c.landing = true
      c.then = o2.then ?? c.then
      living.add(c)
      return true
    } catch {
      if (c.evicted || c.slot === undefined) hide(c)
      if (c.toDrive) { c.toDrive(null); c.toDrive = undefined }
      return false
    } finally {
      c.waking = false
      pending.delete(c)
    }
  }
  /** Cars on their way to life, drawn where they stand meanwhile, and asked again each frame. */
  const pending = new Map<Car, Waking>()
  /**
   * How long a car takes to come to life once it is struck (seconds): the faces, the solver's answer. Measured at each
   * waking (66 to 150 ms and more in one pileup, in Chrome on the M1 Pro), and the shortest of the last four kept: a
   * touch is looked for this far ahead of whatever moves (`reaches`), so that the car lives as it is reached. The
   * shortest, because a car that wakes late is put clear ahead of what is in its place by the solver, exactly, while
   * one that wakes early leaps away before it is touched (by 2.6 and 3.7 m, when the mean was looked ahead by).
   */
  let wakeLag = 0.05
  const wakeLags: number[] = []
  /** A look's cells in a colour, made once and kept: the page's faces for a look are kept by its cells (main.ts), so a second car of a kind makes nothing. */
  /** Kits (look-kit.ts, #958) on the desktop memory tier only, and the parts' cells kept there (`KITS_KEPT`). */
  const KITS_ON = DEVICE !== 'phone' && TIER === 'desktop'
  const fineKeptCap = KITS_ON ? Math.max(BUDGET.maxFineKept, KITS_KEPT) : BUDGET.maxFineKept
  /** The parts asked ahead (`warmKits`), and when: to say at a wake whether its kit was dropped since or never asked. */
  const askedAhead = new Map<string, number>()
  type FineCells = { cells: Uint16Array; wheelProfile?: WheelProfile; carvedSurface?: Uint32Array<ArrayBuffer>; /** Its look kit (look-kit.ts, #958): not on a phone. */ kit?: LookKit }
  type CellsReq = { done: (res: FineCells) => void; fail: (err: Error) => void; retry: () => void; retries: number }
  const preFallbackKeys = new WeakMap<Born, Uint16Array>()
  const fineKept = new Map<string, Promise<FineCells>>(), fineKeptSync = new Map<string, FineCells>(), fineKeptAt = new Map<string, number>(), cellsAsked = new Map<string, CellsReq>()
  let lastFineTrimAt = 0
  const trimIdleFineKept = (now = performance.now()) => {
    if (DEVICE !== 'phone' || !fineKept.size) return
    for (const [k, at] of fineKeptAt) {
      if (cellsAsked.has(k)) continue
      if (now - at > 5000) {
        fineKept.delete(k)
        fineKeptSync.delete(k)
        fineKeptAt.delete(k)
      }
    }
  }
  /** A record's own wheels (`wheelProfile`, a body baked from a wheel manifest, #961), checked as a hero's are. */
  const ownWheelsOf = (m: Model): WheelProfile | undefined => {
    if (m.wheelProfile === undefined || !m.motor) return undefined
    try {
      const own = parseHeroWheels(m.wheelProfile, new URL(`${m.id}.json`, o.cars).href)
      return own && own.feet.length === m.motor.feet.length ? own : undefined
    } catch (error) { console.warn(`${m.id}: ${String(error)}`); return undefined }
  }
  const carveSpecOf = (m: Model, i: number): WorkerCarveSpec | undefined => {
    const l = m.looks[i]
    const interior = i > 0 && l.per > 4
    if (!m.motor || interior || !rollsOnCarWheels(m.motor, m.controls ?? 'drive')) return undefined
    let heroFeet: WheelProfile | undefined
    if (m.heroWheels !== undefined) {
      try { heroFeet = parseHeroWheels(m.heroWheels, new URL(`${m.id}.json`, o.cars).href) } catch {}
    }
    const ownFeet = ownWheelsOf(m)
    return {
      per: l.per,
      low: l.low,
      motor: {
        front: m.motor.front,
        upright: m.motor.upright,
        feet: m.motor.feet.map((f) => ({ at: f.at, reach: f.reach })),
      },
      thingSize: m.size,
      ...(heroFeet ? { heroFeet } : {}),
      ...(ownFeet ? { ownFeet } : {}),
      ...(l.surface ? { surface: l.surface } : {}),
    }
  }
  const fineCells = (m: Model, paint: number, i: number): Promise<FineCells> => {
    const key = `${m.id}/${paint}/${i}`
    let k = fineKept.get(key)
    if (k) { fineKept.delete(key); fineKept.set(key, k); fineKeptAt.set(key, performance.now()); return k }
    if (!k) {
      const l = m.looks[i]
      const carve = carveSpecOf(m, i)
      // With its look kit (#958), on the desktop memory tier only: a kit holds a byte a cell of outside air beside the cells.
      const kit = KITS_ON && m.motor ? { per: l.per, front: m.motor.front, outside: l.per <= 4 } : undefined
      const post = () => maker.get().postMessage({ key, runs: l.runs, kinds: paletteOf(m, paint, i), size: l.size, cells: true, ...(carve ? { carve } : {}), ...(kit ? { kit } : {}) })
      fineKept.set(key, k = new Promise((done, fail) => { cellsAsked.set(key, { done, fail, retry: post, retries: 0 }) }))
      fineKeptAt.set(key, performance.now())
      try {
        post()
      } catch (err) {
        const req = cellsAsked.get(key)
        cellsAsked.delete(key)
        fineKept.delete(key)
        fineKeptAt.delete(key)
        maker.rest()
        req?.fail(err instanceof Error ? err : new Error(String(err)))
      }
    }
    return k
  }
  /** What the kept cells and their kits hold now (`kitStats`, read by the play gate). */
  const countKept = () => {
    let kept = 0, bytes = 0
    for (const f of fineKeptSync.values()) if (f.kit) { kept++; bytes += kitBytes(f.kit) + f.cells.byteLength + (f.carvedSurface?.byteLength ?? 0) }
    kitStats.kept = kept; kitStats.keptBytes = bytes
  }
  /**
   * Looks made ahead of a crash (#958): the cells and kit of the cars nearest the eye, within `KIT_REACH`, so that a car
   * struck as it wakes puts its look on as it is born (`wake` finds them in `fineKeptSync`) and is never drawn as its own
   * cells. Measured from where the eye will be in a second. One at a time, `KITS_PER_SECOND` at most, the nearest first, and only the nearest `fineKeptCap` parts,
   * so that what was made for a near car is not dropped for a farther one. Not on a phone (no kits there).
   */
  const kitPace = kitPacer(KITS_PER_SECOND, () => performance.now())
  let kitsLookedAt = -Infinity, kitsEye: number[] | null = null
  const warmKits = (eye: readonly number[]) => {
    if (!KITS_ON || !kitPace.due()) return
    // (Looked for as often as one may be asked, not every frame.)
    const now = performance.now()
    if (now - kitsLookedAt < 1000 / KITS_PER_SECOND) return
    // Measured from where the eye will be in a second, as it goes now: a chase strikes what is ahead of it.
    const lead = kitsEye && now - kitsLookedAt < 1000 ? 1000 / (now - kitsLookedAt) : 0
    const at = kitsEye ? [eye[0] + (eye[0] - kitsEye[0]) * lead, eye[1], eye[2] + (eye[2] - kitsEye[2]) * lead] : eye
    kitsEye = [eye[0], eye[1], eye[2]]
    kitsLookedAt = now
    const cars = [...parked.values(), ...traffic].filter((c) => !c.thing && !c.evicted && c.model.motor && !wakesCoarseHero(c.model))
    const keyOf = (m: Model, paint: number, i: number) => `${m.id}/${paint}/${i}`
    const partsOf = (c: Car) => wakeParts(c.model, false).map(({ i }) => keyOf(c.model, c.paint, i))
    // First the looks the city sends into a chase on demand (its police liveries): those cars are put on the road and
    // struck within a second, with no time to make theirs (in a night chase on a ROG Ally they were every street look
    // that arrived late). Then the nearest cars'.
    const sent: string[] = []
    for (const m of ready.values()) {
      if (m.heroMesh) continue
      const livery = m.motor ? policeLiveryName(m) : null, paint = livery ? m.variants.findIndex((v) => v.name === livery) : -1
      if (paint >= 0) for (const { i } of wakeParts(m, false)) sent.push(keyOf(m, paint, i))
    }
    const near = kitsWanted(cars, at, KIT_REACH, fineKeptCap, (c) => [c.x, c.y, c.z], partsOf)
    const want = [...sent, ...near.filter((k) => !sent.includes(k))].slice(0, fineKeptCap)
    if (want.length >= fineKeptCap) kitStats.inReach = Math.max(kitStats.inReach, kitsWanted(cars, at, KIT_REACH, Infinity, (c) => [c.x, c.y, c.z], partsOf).length)
    else kitStats.inReach = Math.max(kitStats.inReach, want.length)
    // Those kept already are kept longest, the nearest last of all: the least lately used is what is dropped.
    for (let k = want.length - 1; k >= 0; k--) {
      const v = fineKept.get(want[k])
      if (v) { fineKept.delete(want[k]); fineKept.set(want[k], v) }
    }
    for (const key of want) {
      if (fineKept.has(key)) continue
      const [id, paintText, partText] = key.split('/'), m = ready.get(id)
      if (!m) continue
      kitStats.asked++
      kitPace.asked()
      askedAhead.set(key, now)
      void fineCells(m, Number(paintText), Number(partText)).then(() => { kitStats.slowestMs = Math.max(kitStats.slowestMs, Math.round(performance.now() - now)); kitPace.answered() }, kitPace.answered)
      return
    }
  }
  /** Sleeping cars of a mesh model drawn as their hero mesh (street-mesh.ts, #584, #1141 coarse-only). */
  const streetMesh = o.heroRenderer ? createStreetMesh({ renderer: o.heroRenderer, cars: o.cars,
    primary: (m) => wakeParts(m as Model, false)[0]?.i,
    cells: (m, paint, i) => fineCells(m as Model, paint, i),
    body: (m, paint) => {
      const full = m as Model
      return unrun(full.body.runs, full.size[0] * full.size[1] * full.size[2], bodyPaletteOf(full, paint))
    } }) : undefined
  /** Lets a living car go back to being drawn where it stands, if it was never moved and nobody is near it. */
  const sleep = (c: Car) => {
    if (!c.thing) return
    o.alive.vanish(c.thing)
    c.thing = null
    const wasLanding = !!c.landing
    c.landing = false; c.then = undefined
    living.delete(c)
    // Detached/thrown/evicted or still-landing cars no longer belong to `parked` or `traffic`: destroy their static
    // piece immediately so sleeping them never leaves a permanent ghost car in `drawn` (#255).
    if (wasLanding || c.slot === undefined || c.evicted || parked.get(c.slot) !== c) hide(c)
    trimIdleFineKept()
  }
  /** Draws each car that has just come to life where it stood, until its body is seen on the road: then it is the body that is drawn. */
  const landed = (view: View) => {
    for (const c of living) {
      if (!c.landing) continue
      const w = c.thing?.alive ? o.alive.where(c.thing) : null
      if (w && w.at[1] - c.y > SKY / 2) { show(c, view); continue }
      // Held while its own hero loads (the GPU asset is the street's, already resident), for at most 1.5 s.
      if (c.thing?.lookHeld) {
        const status = o.alive.heroStatus(c.thing).status
        c.heldSince ??= simTime
        if (status !== 'ready' && status !== 'failed' && status !== 'legacy' && simTime - c.heldSince < 1.5) { show(c, view); continue }
        // Its own look shows from the next frame (living.ts places it before this runs): this one is still the street's.
        c.thing.lookHeld = false
        show(c, view)
        continue
      }
      c.heldSince = undefined
      // (What was to be done with it, now that it is where it is: whoever took it is sat in it on the road, not in the sky.)
      const then = c.then
      c.landing = false; c.then = undefined
      hide(c)
      if (w && c.thing) then?.(c.thing)
    }
    // A woken car the street no longer draws whose look has not come is drawn as its own cells this frame (#961): counted
    // for the play gate (look-kit.ts `kitStats`), each frame and each car.
    for (const c of living) {
      const t = c.thing
      if (c.landing || !t?.alive || !t.finePending || o.alive.carved(t)) continue
      kitStats.coarseFrames++
      if (!coarseCars.has(t)) { coarseCars.add(t); kitStats.coarseCars++ }
    }
  }
  const coarseCars = new WeakSet<Thing>()
  const reachable = (feet: readonly number[] | null) => {
    for (const c of living) {
      if (!c.thing) { living.delete(c); continue }
      const w = c.thing.alive ? o.alive.where(c.thing) : null
      if (!w) {
        const retiredUnmoved = c.thing.retired && !c.thrown
        if (!retiredUnmoved && c.crashed !== undefined) brokeStat++
        const wasLanding = !!c.landing
        c.landing = false; c.then = undefined
        c.thing = null
        living.delete(c)
        if (!retiredUnmoved) releaseParkedSlot(c, true)
        if (wasLanding || !retiredUnmoved || c.slot === undefined || c.evicted) hide(c)
        continue
      }
      if (c.driven) continue
      if (c.thrown) {
        // In a race a wreck goes a second after it was last in sight (#704): kept until the eye was 180 m off, one in the
        // Broadway Tunnel stood across the racing line for two minutes while the player kept backing off it in view.
        if (racing && c.crashed !== undefined && lastView) {
          if (c.seenAt === undefined || !unseen(w.at[0], w.at[2], lastView)) c.seenAt = simTime
          else if (simTime - c.seenAt > RACE_WRECK_GONE) { sleep(c); raceWrecksStat++; continue }
          // One in sight in the race's way is shoved aside once it has come to rest, and cleared if it is still there.
          if (racing.line) {
            if (!c.raceRest || Math.hypot(w.at[0] - c.raceRest.x, w.at[2] - c.raceRest.z) > 3) c.raceRest = { x: w.at[0], z: w.at[2], at: simTime }
            const inWay = raceLineNear(racing.line, w.at[0], w.at[2], RACE_WRECK_LINE, RN)
            const act = raceWreckRule(simTime - c.raceRest.at, c.raceAside === undefined ? null : simTime - c.raceAside, inWay)
            if (act === 'aside') {
              c.raceAside = simTime
              const k = RN.side >= 0 ? 1 : -1
              o.alive.kick(c.thing, [-RN.tz * k * RACE_WRECK_SHOVE, 12, RN.tx * k * RACE_WRECK_SHOVE])
              raceWreckShoves++
            } else if (act === 'clear') { sleep(c); raceWrecksStat++; raceWrecksCleared++; continue }
          }
        }
        if (lastEye && Math.hypot(w.at[0] - lastEye[0], w.at[2] - lastEye[2]) > (c.crashed ? 1800 : DRIVEN * 1.5)) sleep(c)
        continue
      }
      // A car cut where it stands (#332) is let go of its slot as one driven off is: put to sleep in it, the slot drew
      // the whole car there again.
      const moved = Math.hypot(w.at[0] - c.x, w.at[2] - c.z) > 25 || o.alive.carved(c.thing)
      if (moved || o.alive.riding === c.thing) {
        releaseParkedSlot(c, true)
        // Once the player leaves an ambient street car and moves far away, retire it back to sleep (#255).
        if (o.alive.riding !== c.thing) {
          const ref = feet ?? lastEye
          const retireDist = Number.isFinite(BUDGET.maxLiving) ? DRIVEN : DRAWN * 1.5
          if (ref && Math.hypot(w.at[0] - ref[0], w.at[2] - ref[2]) > retireDist) sleep(c)
        }
        continue
      }
      if (!feet || Math.hypot(w.at[0] - feet[0], w.at[2] - feet[2]) > 260) sleep(c)
    }
    // Keep simultaneously awake thrown/crashed traffic cars bounded so multi-car pileups don't stall the mover worker (#155).
    const thrown = [...living].filter((l) => l.thrown && l.thing && l.thing !== o.alive.riding)
    const maxThrown = DEVICE === 'phone' ? 3 : (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0 ? 4 : 6)
    if (thrown.length > maxThrown && lastEye) {
      thrown.sort((a, b) => {
        const wa = o.alive.where(a.thing!), wb = o.alive.where(b.thing!)
        const da = wa ? Math.hypot(wa.at[0] - lastEye![0], wa.at[2] - lastEye![2]) : Infinity
        const db = wb ? Math.hypot(wb.at[0] - lastEye![0], wb.at[2] - lastEye![2]) : Infinity
        return db - da
      })
      for (let k = 0; k < thrown.length - maxThrown; k++) sleep(thrown[k])
    }
    if (!feet || o.alive.riding) return
    // The nearest parked cars within 16 m come to life in their own bounded pool (separate from distant crashed/thrown
    // or driven-away vehicles), evicting farther unmoved parked cars behind the player when walking along a dense block.
    activeFootScratch.length = 0
    for (const l of living) {
      if (l.kind !== 'parked' || l.thrown || l.slot === undefined || !l.thing || l.thing === o.alive.riding) continue
      const lw = o.alive.where(l.thing)
      activeFootScratch.push({ car: l, x: lw ? lw.at[0] : l.x, z: lw ? lw.at[2] : l.z })
    }
    let wakingFoot = 0
    nearbyUnwokenScratch.length = 0
    for (const c of parked.values()) {
      if (c.waking && !c.thrown) wakingFoot++
      if (c.thing || c.waking || pending.has(c) || !c.model.motor) continue
      if (Math.abs(c.y - feet[1]) >= FOOT_PARKED_WAKE_Y) continue
      const dx = c.x - feet[0], dz = c.z - feet[2]
      if (Math.abs(dx) >= FOOT_PARKED_WAKE_RADIUS || Math.abs(dz) >= FOOT_PARKED_WAKE_RADIUS) continue
      if (dx * dx + dz * dz < FOOT_PARKED_WAKE_RADIUS * FOOT_PARKED_WAKE_RADIUS) nearbyUnwokenScratch.push(c)
    }
    nearbyUnwokenScratch.sort((a, b) => ((a.x - feet[0]) ** 2 + (a.z - feet[2]) ** 2) - ((b.x - feet[0]) ** 2 + (b.z - feet[2]) ** 2))
    if (nearbyUnwokenScratch.length > FOOT_PARKED_CAP) nearbyUnwokenScratch.length = FOOT_PARKED_CAP
    // Pre-warm interior/exterior fine faces off-thread without blocking coarse physics body wake.
    for (let k = 0; k < nearbyUnwokenScratch.length; k++) wakeReady(nearbyUnwokenScratch[k], true)
    const plan = planParkedWakes(feet, activeFootScratch, nearbyUnwokenScratch, wakingFoot)
    for (const c of plan.evict) sleep(c)
    for (const c of plan.wake) void wake(c, { inside: true })
  }
  const activeFootScratch: { car: Car; x: number; z: number }[] = []
  const nearbyUnwokenScratch: Car[] = []

  // ── Traffic ──
  const traffic: Car[] = []
  const passKind = (car: Car, kmh: number): 'car' | 'truck' | 'tram' | 'train' => {
    // Express light-rail stretches (>= 32 km/h) use the heavier train pass-by; slower city streetcar and cable-car segments stay 'tram'.
    if (car.kind === 'tram') return kmh >= 32 ? 'train' : 'tram'
    if (car.kind === 'cable' || car.model.kind === 'trolley') return 'tram'
    if (car.model.kind === 'truck' || car.model.kind === 'bus') return 'truck'
    return 'car'
  }
  const passBy = (car: Car, eye: readonly number[], listen: boolean) => {
    const d2 = (car.x - eye[0]) ** 2 + (car.z - eye[2]) ** 2
    const prior = car.passDistance
    car.passDistance = d2
    const kmh = car.v * 0.36
    const minKmh = car.kind === 'tram' || car.kind === 'cable' ? 12 : 20
    if (!listen || d2 > 200 ** 2) car.passHeard = false
    else if (prior !== undefined && d2 > prior && prior < 125 ** 2 &&
             !car.passHeard && kmh >= minKmh && Math.abs(car.y - eye[1]) < 45) {
      car.passHeard = true
      o.onPass?.([car.x, car.y + 8, car.z], kmh, passKind(car, kmh))
    }
  }
  let rng = 0x2545f491
  const random = () => { rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5; return (rng >>> 0) / 4294967296 }
  /** Who is crossing each junction now, and the way each came in and goes out: cars that cross no one's path (straight on, from the same way or the opposite one) share it. */
  const holds = new Map<number, Map<Car, { ax: number; az: number; straight: boolean }>>()
  const letGo = (c: Car) => { for (const [n, h] of holds) { h.delete(c); if (!h.size) holds.delete(n) } }
  const P = { x: 0, z: 0, tx: 0, tz: 0 }, Q = { x: 0, z: 0, tx: 0, tz: 0 }
  /**
   * Runtime fallback clearance for opposing parallel streetcar rails (#72): keeps lane 0 at least 2.8 m clear of
   * oncoming streetcar tracks even when loading older un-rebuilt life squares (shifted squares evaluate to 0).
   */
  const railShiftOf = (r: Road): number => {
    if (r.railShift !== undefined) return r.railShift
    if (r.tunnel || r.layer < 0) { r.railShift = 0; return 0 }
    if (!tramLines.length) return 0
    r.railShift = railShiftFor(r, tramLines)
    return r.railShift
  }
  const laneOff = (r: Road, lane: number) => laneOffset(r.lanes, r.flags, lane, railShiftOf(r))
  /** A lane's middle at a distance along a road. */
  const lanePoint = (r: Road, lane: number, s: number, into: { x: number; z: number; tx: number; tz: number }) => { along(r.p, r.cum, s, into); const off = laneOff(r, Math.min(lane, r.lanes - 1)); into.x -= into.tz * off; into.z += into.tx * off }
  /** Whether cars may go along a road: not where its line runs under a roof (a tunnel, or a building over it: the footing there is the roof's). */
  /** How many roads may be looked over in a frame: each costs a few dozen questions of the land. Unknown, a road is not taken this frame. */
  let probes = 0
  /** Whether `(x, z)` with half-width `half` (cells) intrudes into any streetcar or cable-car track envelope. */
  const inTrack = (x: number, z: number, half = 10) => {
    if (!trackGrid.size) return false
    const list = trackGrid.get(cell(Math.floor(x / GRID), Math.floor(z / GRID)))
    return Boolean(list && inTrackEnvelope(x, z, half, list))
  }
  /** Checks a car's full capsule (center + front/rear bumpers) against streetcar and cable-car track envelopes. */
  const carInTrack = (x: number, z: number, yaw: number, long: number, wide: number) => {
    if (!trackGrid.size) return false
    const halfW = wide * 0.5
    if (inTrack(x, z, halfW)) return true
    const reach = Math.max(0, long * 0.5 - halfW)
    if (reach < 2) return false
    const fx = Math.cos(yaw) * reach, fz = Math.sin(yaw) * reach
    return inTrack(x + fx, z + fz, halfW) || inTrack(x - fx, z - fz, halfW)
  }
  /** Whether something this wide (half its width, cells) standing at a place reaches into any ground-level road's lanes or rail tracks. */
  const inLane = (x: number, z: number, half: number) => {
    if (inTrack(x, z, half)) return true
    for (const r of roadGrid.get(cell(Math.floor(x / GRID), Math.floor(z / GRID))) ?? []) {
      // Overhead elevated viaducts/bridges and underground tunnels never occupy ground-level street parking lanes (#249).
      if (r.layer > 0 || r.bridge || r.tunnel || r.layer < 0) continue
      for (let i = 0; i + 3 < r.p.length; i += 2) {
        const ax = r.p[i], az = r.p[i + 1], bx = r.p[i + 2] - ax, bz = r.p[i + 3] - az, l2 = bx * bx + bz * bz
        if (!l2) continue
        const t = ((x - ax) * bx + (z - az) * bz) / l2
        if (t < 0 || t > 1) continue
        const l = Math.sqrt(l2), right = ((x - ax) * -bz + (z - az) * bx) / l
        // A two-way road's lanes are to its right of the middle line; a one-way's either side of it.
        let lo = Infinity, hi = -Infinity
        for (let lane = 0; lane < r.lanes; lane++) { const off = laneOff(r, lane); lo = Math.min(lo, off - 16.5); hi = Math.max(hi, off + 16.5) }
        if (right + half > lo + 2 && right - half < hi - 2) return true
      }
    }
    return false
  }
  let inLanes = 0, signStops = 0
  const isSolidBuildingMat = (m: number) => m === 8 || m === 9 || m === 11 || m === 14
  const W = { x: 0, z: 0, tx: 1, tz: 0 }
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
      // Continue across short straight OSM micro-segments on the same corridor so wall checks cover the full pass distance.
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
  const open = (r: Road) => {
    if (r.blocked || (!r.excavatedTunnel && (r.tunnel || r.layer < 0))) return false
    if (r.open !== null) return r.open
    if (probes <= 0) return false
    probes--
    // Verify centerline and full lane width (±0.9 m) across the entire segment including its endpoint `s = r.len`
    // against roofs and solid building walls; never cache `open = true` while a tile is unloaded (`ground_at <= -25` BED = -30) (#129).
    // On elevated bridge decks (`bay_bridge_y`) and excavated tunnels (`bay_tunnel_y`), check clearance along the deck/bore (#228, #352).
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
    // Trimming `r.lanes` on a one-way road shifts its symmetric `laneOff`, so re-verify until stable.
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
        // Reject unnavigable cliff-grade paper streets (>38% longitudinal) or sheer highway embankment cut-slopes (>42% lateral).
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
  /** The road a vehicle takes next at a road's end: liking a straight way and a wide one; detours locally around blocked/congested outgoing roads. */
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
      let like = (0.3 + Math.max(0, straight) * 2) * (n.flags & 4 ? 0.3 : 1) * (n.lanes)
      if (kind === 'trolley') like *= n.wired ? 50 : 0.02
      else if (kind === 'bus') like *= n.cls >= 3 ? 8 : n.cls === 2 ? 1 : 0.05
      else if (kind === 'truck') like *= n.cls >= 2 ? 3 : n.flags & 4 ? 0.02 : 0.5
      // Prefer open continuations over closed tunnel dead-ends, bounded cul-de-sacs, or canopy-blocked toll lanes
      // when an alternate exit exists, while keeping fallback continuations for cars already inside one (#249, #255).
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
    // Avoid sharp hairpin/acute turns (> ~115°, e.g. diagonal Columbus Ave turn-backs across adjacent lanes) whenever any gentler continuation exists.
    const gentle = pool.filter(([, , straight]) => straight >= -0.42)
    const options = gentle.length ? gentle : pool
    for (const [, like] of options) total += like
    let pick = random() * total
    for (const [n, like] of options) { pick -= like; if (pick <= 0) return n }
    return options[options.length - 1][0]
  }
  /**
   * Of the roads on from `r`, the open one whose first 30 m keeps nearest a line (x, z cells): null where none is within
   * 15 m of it. A line has no heights, and where a ramp runs over a street both are under it: a road on another layer
   * than `r`'s counts as `LINE_LAYER` cells further off a layer (#712: a racer on the I-80 to 101 ramp went down to the
   * street beneath), so the deck it is on is kept wherever it goes on along the line.
   */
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
  /** The road a vehicle takes next: a bus its route's next road (detouring if blocked/congested), anything else as `choose` likes. */
  const nextOf = (c: Car, r: Road): Road | null => {
    if (c.macro && streetMacro) {
      // A routed car is one of a few: it may look at the clearance of its route's road even when this frame's probes are spent.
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
  /** Which way a road turns into the next at its end: 1 left, -1 right, 0 on (in the frame, x east and z south, a left turn is a negative cross). */
  const turning = (r: Road, n: Road) => { along(r.p, r.cum, r.len, P); along(n.p, n.cum, 0, Q); const cross = P.tx * Q.tz - P.tz * Q.tx, dot = P.tx * Q.tx + P.tz * Q.tz; return dot > 0.8 ? 0 : cross < 0 ? 1 : -1 }
  /** Where a driving car is and which way it faces: along its lane plus smooth lateral lane-change, overtake, and emergency kerb-yield offsets. */
  const pose = (c: Car) => {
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
      // On multi-lane turns, intersect the incoming and outgoing lane lines so outer lanes turn concentrically
      // instead of bowing across inner lanes.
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
  }
  const limit = (r: Road) => (r.highway === 'motorway' ? 240 : r.highway === 'motorway_link' ? 140 : r.flags & 4 ? SLOW : r.lanes >= 2 ? FAST : ORDINARY)
  /** Whether a junction asks everyone to take a turn: three ways or more meet there. */
  /** A junction as its approaches say: three neighbours or more (two through-ways crossing share one way id each way). */
  interface Junction { x: number; z: number; ax: number; az: number; axes: [number, number][]; phases: number; offset: number; lights: boolean; stops: boolean; allway: boolean; size: number }
  const junctions = new Map<number, Junction>()
  const junctionOf = (node: number): Junction => {
    let j = junctions.get(node)
    if (j) return j
    const ins = roadsTo.get(node) ?? [], outs = roadsFrom.get(node) ?? [], near = new Set<number>()
    for (const r of ins) near.add(r.a)
    for (const r of outs) near.add(r.b)
    // Shared conflict-free 2- or 3-phase signal axes (identical to sf-walks.mjs, #379).
    const main = [...ins].sort((a, b) => b.cls - a.cls || b.len - a.len || a.way - b.way || a.a - b.a)[0]
    const approaches = ins.map((r) => {
      along(r.p, r.cum, r.len, P)
      return { cls: r.cls, len: r.len, way: r.way, a: r.a, tx: P.tx, tz: P.tz }
    })
    const axes = buildSignalAxes(approaches)
    let x = 0, z = 0
    if (main) { along(main.p, main.cum, main.len, P); x = P.x; z = P.z }
    j = { x, z, ax: axes[0][0], az: axes[0][1], axes, phases: Math.max(2, axes.length), offset: chance(idSeed(node), 11) * CYCLE, lights: ins.some((r) => r.ctl >= 2), stops: ins.some((r) => r.ctl === 1), allway: ins.length > 0 && ins.every((r) => r.ctl === 1), size: near.size }
    // (Cached only once its squares are in: a junction on a seam is asked again when the next square comes.)
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) junctions.set(node, j)
    return j
  }
  const busyJunction = (node: number) => junctionOf(node).size >= 3
  const unseen = (x: number, z: number, view: View) => {
    const dx = x - view.eye[0], dz = z - view.eye[2], d = Math.hypot(dx, dz)
    if (d > 1500) return true
    const ahead = (dx * view.forward[0] + dz * view.forward[2]) / (Math.hypot(view.forward[0], view.forward[2]) || 1)
    return ahead < -60 || Math.abs(dx * view.forward[2] - dz * view.forward[0]) / (Math.hypot(view.forward[0], view.forward[2]) || 1) > ahead * view.tanHalf * 2 + 80
  }
  let filled = false, lastEye: number[] | null = null
  /** The last view a frame was drawn with: what a race's car coming back (`spawnRacer` `hidden`) must not appear in. */
  let lastView: View | null = null
  /**
   * Whether a vehicle set down at a place, heading a way, half so long and so wide, would be within `room` cells of
   * any vehicle that drives or lives there. Traffic was set down clear only of the cars in its own lane and streetcars
   * of other streetcars, and on the first frame after the street was filled a streetcar stood 2.6 m into a car that
   * waited behind another. (Parked
   * cars are not asked about: they stand beside the lanes, some a little into them, and a bus has 35 cm to spare
   * each side.)
   */
  const taken = (x: number, z: number, hx: number, hz: number, halfL: number, halfW: number, room: number, cars = true, y?: number, ignore?: Car) => {
    const far = halfL + 160
    const near = (cx: number, cy: number, cz: number, fx: number, fz: number, long: number, wide: number) => (y === undefined || Math.abs(cy - y) <= 25) && Math.abs(cx - x) < far && Math.abs(cz - z) < far && obbOverlap(x, z, hx, hz, halfL, halfW, cx, cz, fx, fz, long / 2, wide / 2) < room
    for (const list of cars ? [traffic, depotCars, trams, cables] : [depotCars, trams, cables]) for (const c of list) if (c !== ignore && near(c.x, c.y, c.z, Math.cos(c.heading), Math.sin(c.heading), c.model.long, c.model.wide)) return true
    for (const c of pending.keys()) if (c !== ignore && near(c.x, c.y, c.z, Math.cos(c.heading), Math.sin(c.heading), c.model.long, c.model.wide)) return true
    for (const t of o.alive.things) { const w = o.alive.where(t); if (w && near(w.at[0], w.at[1], w.at[2], w.front[0], w.front[2], Math.max(t.size[0], t.size[2]), Math.min(t.size[0], t.size[2]))) return true }
    return false
  }
  let spawnAt = -Infinity, spawnEyeX = Infinity, spawnEyeZ = Infinity
  const spawn = (view: View, any: boolean) => {
    const eye = view.eye
    const nowSpawn = o.clock() * 1000
    if (!any && Math.hypot(eye[0] - spawnEyeX, eye[2] - spawnEyeZ) < 100 && nowSpawn >= spawnAt && nowSpawn - spawnAt < 200) return
    spawnAt = nowSpawn; spawnEyeX = eye[0]; spawnEyeZ = eye[2]
    const near: Road[] = [], seen = new Set<Road>()
    for (let gx = Math.floor((eye[0] - TRAFFIC_DRIVEN) / GRID); gx <= Math.floor((eye[0] + TRAFFIC_DRIVEN) / GRID); gx++) for (let gz = Math.floor((eye[2] - TRAFFIC_DRIVEN) / GRID); gz <= Math.floor((eye[2] + TRAFFIC_DRIVEN) / GRID); gz++) for (const r of roadGrid.get(cell(gx, gz)) ?? []) if (!seen.has(r)) { seen.add(r); near.push(r) }
    // How many cars the roads round here carry: each road's share by its length and how busy it is.
    let want = 0
    const shares: number[] = []
    for (const r of near) { const w = Math.hypot(r.mx - eye[0], r.mz - eye[2]) < TRAFFIC_DRIVEN ? r.len * r.weight : 0; want += w; shares.push(want) }
    const total = want
    const stationBoost = maxStationFactor(eye[0], eye[2])
    const cap = Math.round(70 + 18 * stationBoost)
    want = Math.min(cap, Math.round(want * (1 + 0.35 * stationBoost) * hourly(TRAFFIC, o.hour())))
    if (racing) want = Math.round(want * racing.density)
    const cars = carModels()
    const firstRobotaxi = ROBOTAXI_SERVICES.length ? robotaxiModels.get(ROBOTAXI_SERVICES[0].id) : undefined
    if ((!cars.length && !firstRobotaxi) || !total) return
    const hasEscapeRoad = near.some((cand) => cand.open !== false && !cand.blocked && !cand.tunnel && cand.layer >= 0 && !leadsToDeadEnd(cand))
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
      if (traffic.some((c) => c.road === r && c.lane === lane && Math.abs(c.s! - s) < 120)) continue
      const m0 = cars.length ? mixOf(r, cars) : firstRobotaxi!
      let emergency: EmergencyKind | undefined
      let m = m0
      if (m.kind !== 'robotaxi' && m.kind !== 'truck' && random() < EMERGENCY_SPAWN_SHARE && traffic.filter((t2) => !!t2.emergency).length < 3) {
        emergency = random() < 0.58 ? 'police' : 'ambulance'
        if (emergency === 'ambulance' && ready.get('van')) m = ready.get('van')!
        else if (emergency === 'police') m = patrolCar() ?? m
      }
      const paint = emergency ? -1 : pickCivilianPaint(m, random, random)
      if (taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 40, m.wide / 2, 2, true, spawnY)) continue
      const seedId = ids + 1
      const prof = driverProfile(seedId, m.kind, emergency)
      // Ambient patrolling police cruisers obey traffic calmly with sirens off until PoliceSystem engages them.
      const c: Car = { id: ids++, model: m, paint, kind: 'traffic', seed: seedId, x: P.x, y: 0, z: P.z, heading: 0, pitch: 0, v: limit(r) * prof.speedBias * (0.5 + random() * 0.4), piece: null, shown: '', road: r, prev: null, next: null, lane, s, hold: null, stuck: 0, lidarAngle: random() * Math.PI * 2, profile: prof, emergency, sirenActive: emergency === 'ambulance' }
      c.next = choose(r, m.kind)
      pose(c)
      traffic.push(c)
    }
  }
  /** Whether anything comes the other way into a junction (about to cross it, or crossing it now) and goes on or turns right: what a car turning left waits for. */
  const oncoming = (c: Car, r: Road, ax: number, az: number) => {
    for (const o of traffic) {
      if (o === c || !o.road) continue
      const or = o.road
      if (or.b === r.b && or !== r) {
        along(or.p, or.cum, or.len, Q)
        if (Q.tx * ax + Q.tz * az > -0.7) continue
        const left = or.len - o.s!
        // Near enough to be at the junction in 4 s, and not standing at its own line.
        if (left > 60 + o.v * 4 || (o.v < 2 && left > 25)) continue
        if (o.next && turning(or, o.next) === 1) continue
        return true
      }
      if (o.prev && o.prev.b === r.b && o.s! < 70) {
        along(o.prev.p, o.prev.cum, o.prev.len, Q)
        if (Q.tx * ax + Q.tz * az > -0.7 || turning(o.prev, or) === 1) continue
        return true
      }
    }
    return false
  }
  let leftTurns = 0, leftConflicts = 0, yieldLeft = true, cableLights = true
  /**
   * Buses and trolleybuses on their routes: along each piece they come a headway apart (a rule of the clock: where the
   * n-th would be at its timetable's speed), and one is set down where a rule's bus is near the eye and none of the
   * piece's is near it; then it is driven as any vehicle is, keeping to the kerb lane, stopping at its stops. In its
   * hours only: an owl line at night, a peak line at its peak.
   */
  let busStops = 0, busLooked = -Infinity
  const busSpawn = (view: View, any: boolean, t: number) => {
    if (!any && Math.abs(t - busLooked) < 0.5) return
    busLooked = t
    const hour = ((o.hour() % 24) + 24) % 24, eye = view.eye
    for (const p of busPieces) {
      const [from, to] = p.hours
      if (!((hour >= from && hour < to) || (hour + 24 >= from && hour + 24 < to))) continue
      const m = ready.get(p.kind)
      if (!m) continue
      // Its roads as far as they are here, and where along the piece each begins.
      const { here, end: s0 } = busRoutes.of(p)
      if (!here.length) continue
      const offset = chance(p.seed, 1) * p.apart, moved = (t * 70 + offset) % p.apart
      // (The road each place is on: the last that begins at or before it, `at` and the beginnings both rising.)
      let onAt = 0
      for (let at = moved; at < s0; at += p.apart) {
        while (onAt + 1 < here.length && here[onAt + 1].s0 <= at) onAt++
        const on = here[onAt].s0 <= at ? here[onAt] : null
        if (!on || at - on.s0 > on.r.len || roadHeld(on.r.key) || !open(on.r)) continue
        const s = at - on.s0, lane = on.r.lanes - 1
        lanePoint(on.r, lane, s, P)
        const d = Math.hypot(P.x - eye[0], P.z - eye[2])
        if (d > TRAFFIC_DRIVEN || (!any && (d < 1200 || !unseen(P.x, P.z, view)))) continue
        if (traffic.some((c) => c.route?.piece === p && Math.hypot(c.x - P.x, c.z - P.z) < p.apart / 2)) continue
        if (traffic.some((c) => c.road === on.r && Math.abs(c.s! - s) < 150)) continue
        // Clear of all traffic (including intersecting & opposite-direction roads), streetcars, cable cars, and living bodies at this elevation.
        const bsg = o.land.ground_at(Math.round(P.x), Math.round(P.z))
        const bby = bridgeSurfaceAt(on.r, P.x, P.z)
        if (bby <= -1_000_000 && bsg <= -25) continue
        const busY = bby > -1_000_000 ? bby : bsg + 1
        if (taken(P.x, P.z, P.tx, P.tz, m.long / 2 + 40, m.wide / 2, 2, true, busY)) continue
        const c: Car = { id: ids++, model: m, paint: -1, kind: 'traffic', seed: ids, x: P.x, y: 0, z: P.z, heading: 0, pitch: 0, v: limit(on.r) * 0.5, piece: null, shown: '', road: on.r, prev: null, next: null, lane, s, hold: null, stuck: 0, route: { piece: p, i: on.i, served: s } }
        c.next = nextOf(c, on.r)
        pose(c)
        traffic.push(c)
      }
    }
  }
  // ── Multi-service robotaxi charging stations & bay circulation (#57) ──
  const depotCars: Car[] = []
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
  if (o.robotaxis) {
    void o.robotaxis.then((made) => {
      for (const built of made) {
        robotaxiModels.set(built.id, built)
        ready.set(built.id, built)
        const depot = depotByService.get(built.id)
        if (depot) depot.model = built
        if (prewarmOn) enqueueModelWarm(built)
      }
    })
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
      tw(b.u, b.w),
      tw(b.u * 0.45, b.w - 4.6),
      tw(3.2, Math.min(b.w - 6.8, -10.5)),
      tw(4.6, -13.5),
      tw(4.6, -18.5),
      tw(4.9, -24.5),
      tw(5.4, -29.5),
    ]
    return smoothWaypoints(ctrl)
  }
  const enterPathFor = (st: RobotaxiService['station'], bayIdx: number, fromX?: number, fromZ?: number) => {
    const b = st.bays[bayIdx], tw = st.toWorld
    const turnW = b.w + 5.8
    const ctrl: [number, number][] = [
      fromX !== undefined && fromZ !== undefined ? [fromX, fromZ] : tw(-5.0, -29.5),
      tw(-4.8, -24.5),
      tw(-4.6, -18.5),
      tw(-3.6, -11.5),
      tw(-1.2, Math.min(turnW, 14.5)),
      tw(b.u * 0.72, Math.min(turnW, 15.2)),
      tw(b.u, b.w + 3.2),
      tw(b.u, b.w),
    ]
    return smoothWaypoints(ctrl)
  }
  const attachToCityRoad = (c: Car): boolean => {
    let bestR: Road | null = null, bestS = 0, bestLane = 0, bestD = 260
    const fx = Math.cos(c.heading), fz = Math.sin(c.heading)
    for (let gx = Math.floor((c.x - 300) / GRID); gx <= Math.floor((c.x + 300) / GRID); gx++) {
      for (let gz = Math.floor((c.z - 300) / GRID); gz <= Math.floor((c.z + 300) / GRID); gz++) {
        for (const r of roadGrid.get(cell(gx, gz)) ?? []) {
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
    c.kind = 'traffic'; c.depot = undefined; c.stuck = 0; c.held = 0; c.v = Math.max(c.v, 22)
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
    const c: Car = {
      id: ids++, model: depot.model!, paint: -1, kind: phase === 'charging' ? 'parked' : 'traffic', seed: ids,
      x: bx, y: 0, z: bz, heading: b.heading, pitch: 0, v: phase === 'charging' ? 0 : 28, piece: null, shown: '',
      lidarAngle: random() * Math.PI * 2,
      depot: { serviceId: depot.service.id, phase, bay: bayIdx, until: now + 9 + random() * 18, pts: path.pts, cum: path.cum, s },
    }
    if (phase !== 'charging') {
      const sp = sampleDepotPath(path.pts, path.cum, s)
      c.x = sp.x; c.z = sp.z; c.heading = sp.heading
    }
    settle(c)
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
  const depotStep = (dt: number, view: View) => {
    if (dt <= 0) return
    const now = simTime
    for (const depot of depots) {
      if (!depot.model) continue
      const st = depot.service.station, sid = depot.service.id
      const dist = Math.hypot(view.eye[0] - st.cx, view.eye[2] - st.cz)
      if (dist > st.drawReach) {
        for (let i = depotCars.length - 1; i >= 0; i--) {
          if (depotCars[i].depot?.serviceId === sid) { hide(depotCars[i]); depotCars.splice(i, 1) }
        }
        continue
      }
      const own = depotCars.filter((c) => c.depot?.serviceId === sid)
      // Initial seeding when approaching a service's charging station: 4 charging across both canopies + 1 exiting + 1 entering!
      if (!own.length) {
        spawnDepotRobotaxi(depot, 0, 'charging', now + 12)
        spawnDepotRobotaxi(depot, 1, 'charging', now + 24)
        spawnDepotRobotaxi(depot, 3, 'charging', now + 18)
        spawnDepotRobotaxi(depot, 5, 'charging', now + 30)
        spawnDepotRobotaxi(depot, 4, 'exiting', now, 0.28)
        spawnDepotRobotaxi(depot, 2, 'entering', now, 0.16)
        depot.lastSpawn = now
      }
      const ownNow = depotCars.filter((c) => c.depot?.serviceId === sid)
      const occupiedBays = new Set(ownNow.map((c) => c.depot!.bay))
      const hasExiting = ownNow.some((c) => c.depot!.phase === 'exiting')
      const hasEntering = ownNow.some((c) => c.depot!.phase === 'entering')
      if (!hasEntering && occupiedBays.size < Math.max(1, st.bays.length - 1) && now - depot.lastSpawn > 8) {
        const freeBays = st.bays.filter((b) => !occupiedBays.has(b.id))
        const [ix, iz] = st.inRoad
        const clear = !obstacles.some((ob) => Math.hypot(ob.x - ix, ob.z - iz) < 65)
        if (freeBays.length && clear) {
          const pickBay = freeBays[Math.floor(random() * freeBays.length)]
          spawnDepotRobotaxi(depot, pickBay.id, 'entering', now, 0)
          occupiedBays.add(pickBay.id)
          depot.lastSpawn = now
        }
      }
      for (let i = depotCars.length - 1; i >= 0; i--) {
        const c = depotCars[i], d = c.depot!
        if (d.serviceId !== sid) continue
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (d.phase === 'charging' ? 1.2 : 4.6)
        if (c.entryHold) { c.v = 0; continue }
        if (d.phase === 'charging') {
          c.v = 0
          if (now >= d.until && !hasExiting && !depotCars.some((o2) => o2 !== c && o2.depot?.serviceId === sid && o2.depot.phase === 'exiting')) {
            const p = exitPathFor(st, d.bay)
            d.phase = 'exiting'; d.pts = p.pts; d.cum = p.cum; d.s = 0; c.kind = 'traffic'
          }
          continue
        }
        const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        let gap = Infinity
        for (const ob of obstacles) {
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
          } else {
            // The street graph can still be loading when a car first reaches the gate.
            const [x, z] = d.pts[d.pts.length - 1]
            c.x = x; c.z = z; c.v = 0; d.s = total
            if (now >= (d.retryRoadAt ?? 0)) {
              if (attachToCityRoad(c)) { depotCars.splice(i, 1); depot.departures++ }
              else { d.retryRoadAt = now + 0.5; settle(c) }
            }
          }
          continue
        }
        const sp = sampleDepotPath(d.pts, d.cum, d.s)
        c.x = sp.x; c.z = sp.z; c.heading = sp.heading
        settle(c)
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
      const placeStatic = (cur: Piece | null, born: Born, uM: number, wM: number, q: [number, number, number, number], cellSize: number, yAdd = -0.2): Piece => {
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
        const active = depotCars.some((c) => c.depot?.serviceId === sid && c.depot.bay === b.id && c.depot.phase === 'charging')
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
        for (const c of depotCars) if (c.depot?.phase !== 'charging' && Math.hypot(c.x - pt[0], c.z - pt[1]) < 95) return true
        for (const c of traffic) if (Math.hypot(c.x - pt[0], c.z - pt[1]) < 75) return true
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

  /** The things in the way of cars: other cars, people on crossings and anyone standing in a lane, living things, cable cars. */
  const obstacles: { x: number; y?: number; z: number; long: number; wide: number; v: number; hx: number; hz: number; id?: number; car?: Car; alive?: boolean; offLane?: boolean; isCrater?: boolean; isPedestrian?: boolean; stalled?: boolean }[] = []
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
  const meCarScratch = { x: 0, y: 0, z: 0, hx: 0, hz: 0, halfL: 0, halfW: 0, v: 0, id: 0, offLane: false }
  const isOffLane = (c: Car) => !!(c.overtake || Math.abs(c.overtakeShift ?? 0) > 4 || Math.abs(c.laneShift ?? 0) > 4)
  /** Roads the street's own traffic is kept off (a race's grid and the road ahead of it, `holdGrid`): none spawns on
   * them, none turns onto them; a race's cars and routed cars go as they would. */
  const heldRoads = new Set<string>()
  /** The race on now (`raceTraffic`): how many of its cars the street makes (0 to 1), and the roads held race-long (the tunnels on its line). */
  let racing: { density: number; held: Set<string>; line: RaceLine | null; ways: Map<string, number>; nodes: Map<number, boolean> } | null = null
  /** The racers this frame (the player and a race's cars), x, z cells in pairs: who a junction on the line is marshalled for. */
  const racers: number[] = []
  const RS = { x: 0, z: 0, tx: 0, tz: 0 }, RN = { d: 0, side: 0, tx: 0, tz: 0 }
  /** Which way road `r` runs along the race's line: 1 the race's way, -1 against it, 0 not along it (most of three points of it agree). */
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
  /** Whether the race's line goes through junction `node` (a road into it or out of it runs along the line). */
  const raceNode = (node: number): boolean => {
    if (!racing?.line) return false
    let on = racing.nodes.get(node)
    if (on !== undefined) return on
    on = (roadsTo.get(node) ?? []).some((r) => raceWay(r) !== 0) || (roadsFrom.get(node) ?? []).some((r) => raceWay(r) !== 0)
    racing.nodes.set(node, on)
    return on
  }
  /** Whether a racer is within RACE_MARSHAL_REACH of (x, z): a junction there on the line is marshalled. */
  const marshalled = (x: number, z: number) => {
    for (let i = 0; i + 1 < racers.length; i += 2) if (Math.abs(racers[i] - x) < RACE_MARSHAL_REACH && Math.abs(racers[i + 1] - z) < RACE_MARSHAL_REACH && Math.hypot(racers[i] - x, racers[i + 1] - z) < RACE_MARSHAL_REACH) return true
    return false
  }
  /**
   * What a race's marshal at the junction road `r` ends in says to the street's own car `c` on it: 'go' along the line
   * either way (or turning off it), 'hold' crossing it or turning across the race's way, '' where no racer is near or
   * the line does not go through (the junction's own sign, lights and turns).
   */
  const raceMarshal = (c: Car, r: Road): '' | 'go' | 'hold' => {
    if (!raceNode(r.b)) return ''
    along(r.p, r.cum, r.len, RS)
    if (!marshalled(RS.x, RS.z)) return ''
    const way = raceWay(r)
    if (way === 1) return 'go'
    if (way === -1) return c.next && turning(r, c.next) === 1 ? 'hold' : 'go'
    return 'hold'
  }
  /** Seconds a race's wreck stays once out of sight (`raceTraffic`): a second, so a glance back still finds it. */
  const RACE_WRECK_GONE = 1.0
  /** Cells either side of a race's line within which a tunnel road is the race's (the bores lie 15 m or more apart). */
  const RACE_BORE_REACH = 60
  let raceWrecksStat = 0, raceWreckShoves = 0, raceWrecksCleared = 0
  /** Whether the street's own cars are kept off a road: a race's grid and the road ahead (`holdGrid`), or a race's tunnels (`raceTraffic`). */
  const roadHeld = (key: string) => heldRoads.has(key) || (racing !== null && racing.held.has(key))
  const civilHeld = (c: Car, r: Road | null | undefined) => !!r && roadHeld(r.key) && c.racer === undefined && !c.macro
  /** Roads with a line within `reach` cells of (x, z), from the road grid. */
  const roadsNearPoint = (x: number, z: number, reach: number): Road[] => {
    const out = new Set<Road>()
    for (let gx = Math.floor((x - reach) / GRID); gx <= Math.floor((x + reach) / GRID); gx++) for (let gz = Math.floor((z - reach) / GRID); gz <= Math.floor((z + reach) / GRID); gz++) for (const r of roadGrid.get(cell(gx, gz)) ?? []) out.add(r)
    return [...out]
  }
  // One `roads()` ask (the checks' drivers), its state hoisted so the grid walk makes no closures.
  const roadAsk = { scanned: 0, probed: 0, unknown: 0 }
  let askOut: RoadView[] | null = null, askX = 0, askZ = 0, askR = 0, askBudget = 0, askGen = 0, askAt = 0
  const askTake = (road: Road) => {
    roadAsk.scanned++
    if (road.askGen === askGen) return
    road.askGen = askGen
    if (Math.hypot(road.mx - askX, road.mz - askZ) > askR + road.len / 2) return
    let ok: boolean | null
    // A road already known (or closed outright) costs nothing to ask; a new one is a probe of the land along it.
    if (road.open !== null || road.blocked || (!road.excavatedTunnel && (road.tunnel || road.layer < 0))) ok = open(road)
    // With a budget, a road whose land was not loaded a moment ago is closed for now, as a probe would find it, and
    // is probed again after a second: it must not take every ask's budget while the land streams in.
    else if (askBudget !== Infinity && road.dryAt !== undefined && askAt - road.dryAt < 1000) ok = false
    else if (roadAsk.probed < askBudget) {
      roadAsk.probed++; probes = Math.max(probes, 1); ok = open(road)
      if (road.open === null) road.dryAt = askAt
    } else { roadAsk.unknown++; ok = null }
    if (askBudget === Infinity) {
      // No budget (the game's callers): a fresh record each time, as they have always had.
      askOut!.push({ key: road.key, name: road.way, a: road.a, b: road.b, ctl: road.ctl, lanes: road.lanes, flags: road.flags, next: road.next, line: Array.from(road.p), open: ok })
      return
    }
    const v = road.view ??= { key: road.key, name: road.way, a: road.a, b: road.b, ctl: road.ctl, lanes: road.lanes, flags: road.flags, next: road.next, line: Array.from(road.p), open: ok }
    v.lanes = road.lanes; v.next = road.next; v.open = ok
    askOut!.push(v)
  }
  const askCell = (gx: number, gz: number, gx0: number, gx1: number, gz0: number, gz1: number) => {
    if (gx < gx0 || gx > gx1 || gz < gz0 || gz > gz1) return
    const bucket = roadGrid.get(cell(gx, gz))
    if (bucket) for (let i = 0; i < bucket.length; i++) askTake(bucket[i])
  }
  /** The asphalt test a race's grid stands by (the core's ground top; anywhere when the land cannot say). */
  const asphaltAt = (x: number, z: number) => !o.land.top_at || (o.land.top_at(Math.round(x), Math.round(z)) & 15) === ASPHALT_TOP
  /** A driving car of model `m` put in a lane of a road (the one named, or the open one nearest `at` or the eye), clear of others; returns null when no clear (and optionally hidden) slot exists. */
  /** How many rings of grid squares round the place are looked over before every loaded road is. */
  const PUT_RINGS = 24
  const putOnRoad = (m: Model, opts: { at?: readonly [number, number]; roadKey?: string; lane?: number; s?: number; hidden?: boolean; minDist?: number }, role: EmergencyKind | undefined, dress: (c: Car) => void): Car | null => {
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
      // The 48 open roads nearest, nearest first (#958: not a sort of every loaded road).
      nearestRoads({
        k: 48, x: refX, z: refZ, grid: GRID, maxRing: PUT_RINGS, bucket: (gx, gz) => roadGrid.get(cell(gx, gz)), all: () => roads.values(),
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
    const c: Car = {
      id: ids++, model: m, paint: -1, kind: 'traffic', seed: seedId,
      x: P.x, y: 0, z: P.z, heading: 0, pitch: 0,
      v: limit(r) * prof.speedBias * 0.75,
      piece: null, shown: '', road: r, prev: null, next: null, lane, s,
      hold: null, stuck: 0, profile: prof,
    }
    dress(c)
    c.next = nextOf(c, r)
    pose(c)
    traffic.push(c)
    if (c.racer !== undefined || c.emergency) mark(BODY_SPAWN)
    return c
  }
  /** Retires a stalled/deadlocked/stubbed car immediately when unseen or beyond retire range, or marks it `retiring` while visible so it never pops out onscreen (#379). */
  const retireOrRemove = (c: Car, i: number, view: View, d: number): boolean => {
    if (d > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) {
      letGo(c); hide(c); traffic.splice(i, 1); return true
    }
    // A race's car is never frozen to retire in sight (the race carries it on when the street lets it go, #704): it
    // waits where it is until it is out of sight.
    if (c.racer !== undefined) return false
    letGo(c)
    c.retiring = true
    c.v = 0
    c.stuck = 0
    c.holdStall = 0
    c.queued = true
    c.wait = 'queue'
    c.waitReason = undefined
    c.overlapTime = 0
    return false
  }
  /** Turns a car onto the reverse road: snaps only when unseen, or eases `(x, z, heading)` smoothly over 1.8 s when visible (#379). */
  const startUTurn = (c: Car, back: Road, backLane: number, ns: number, view: View) => {
    const fromX = c.x, fromZ = c.z, fromHeading = c.heading
    c.prev = null; c.road = back; c.s = ns; c.v = 0; c.lane = backLane
    c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0; c.route = undefined
    c.next = choose(back, c.model.kind); c.stuck = 0; c.holdStall = 0; c.blockedAheadTime = 0; c.retiring = false
    letGo(c)
    lanePoint(back, backLane, ns, Q)
    const toX = Q.x, toZ = Q.z, toHeading = Math.atan2(Q.tz, Q.tx)
    if (unseen(fromX, fromZ, view) && unseen(toX, toZ, view)) {
      c.uturn = undefined
      pose(c)
    } else {
      c.uturn = { fromX, fromZ, fromHeading, toX, toZ, toHeading, t: 0, dur: 1.8 }
      c.x = fromX; c.z = fromZ; c.heading = fromHeading
      c.queued = true; c.wait = 'queue'
    }
  }
  /**
   * Whether any of an obstacle's outline lies in the path straight ahead of a vehicle at a place heading a way, a
   * path `half` wide each side of its middle line; and if so how far ahead of the vehicle's middle that part of it
   * begins (`PATH.near`). By its sides, not its middle: each of its four edges cut to the path.
   */
  const PATH = { near: 0 }
  const inPath = (x: number, z: number, hx: number, hz: number, half: number, ob: (typeof obstacles)[number]) => {
    PATH.near = sweptPathNear(x, z, hx, hz, half, ob)
    return PATH.near < Infinity
  }
  /** How long a vehicle is, halved, from which it is a streetcar, a cable car or a bus (cells): in the way by where its sides are (`inPath`), not its middle. */
  const LONG = 40
  const drive = (dt: number, view: View, t: number) => {
    if (dt <= 0) return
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
    for (const k of blockedRoads) activeCongested.add(k)

    let rtStuckCount = 0
    for (const c of traffic) {
      const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      if (c.rtStuck) rtStuckCount++
      const stalled = !!c.rtStuck || !!c.retiring || (c.v < 2 && !c.queued && (c.stuck ?? 0) > 1.2)
      obstacles.push({ x: c.x, y: c.y, z: c.z, long: c.model.long / 2, wide: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id, car: c, stalled, offLane: isOffLane(c) })
      aiObstacles.push({ x: c.x, y: c.y, z: c.z, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id, stalled })
      // Reserve destination lane slot for cars mid-lane-change or mid-overtake so queued cars never merge into the same spot.
      if (c.road && (Math.abs(c.laneShift ?? 0) > 2 || c.overtake)) {
        lanePoint(c.road, c.lane!, c.s!, P)
        const targetSh = c.overtake ? c.overtake.shiftTarget : 0
        aiObstacles.push({
          x: P.x - P.tz * targetSh, y: c.y, z: P.z + P.tx * targetSh,
          halfL: c.model.long / 2 + 4, halfW: c.model.wide / 2 + 1,
          v: c.v, hx: P.tx, hz: P.tz, id: c.id,
        })
      }
      if (c.emergency && c.sirenActive) {
        emitters.push({ id: c.id, kind: c.emergency, x: c.x, y: c.y, z: c.z, hx: ch, hz: sh, v: c.v, active: true })
      }
      if (c.road) {
        if (c.rtStuck) {
          if (c.road.lanes === 1) activeCongested.add(c.road.key)
          else stalledPerRoad.set(c.road.key, (stalledPerRoad.get(c.road.key) ?? 0) + 2)
        } else if (c.blockedByObstruction && c.v < 4) {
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
      obstacles.push({ x: c.x, y: c.y, z: c.z, long: c.model.long / 2, wide: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      aiObstacles.push({ x: c.x, y: c.y, z: c.z, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id })
    }
    // Parked cars, which no place puts in a lane (inLane); and the holes blasts made in the road.
    for (const c of parked.values()) if (!c.thing) {
      const ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      obstacles.push({ x: c.x, y: c.y, z: c.z, long: c.model.long / 2, wide: c.model.wide / 2, v: 0, hx: ch, hz: sh })
      aiObstacles.push({ x: c.x, y: c.y, z: c.z, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: 0, hx: ch, hz: sh })
    }
    for (const h of craters) {
      obstacles.push({ x: h.x, z: h.z, long: h.r, wide: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
      aiObstacles.push({ x: h.x, z: h.z, halfL: h.r, halfW: h.r, v: 0, hx: 1, hz: 0, isCrater: true })
    }
    for (let j = 0; j < cables.length; j++) {
      const c = cables[j], ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      obstacles.push({ x: c.x, y: c.y, z: c.z, long: c.model.long / 2, wide: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      aiObstacles.push({ x: c.x, y: c.y, z: c.z, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id })
    }
    for (let j = 0; j < trams.length; j++) {
      const c = trams[j], ch = Math.cos(c.heading), sh = Math.sin(c.heading)
      obstacles.push({ x: c.x, y: c.y, z: c.z, long: c.model.long / 2, wide: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id, car: c })
      aiObstacles.push({ x: c.x, y: c.y, z: c.z, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, hx: ch, hz: sh, id: c.id })
    }
    aliveBoxes.length = 0
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (w) {
        const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
        const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
        obstacles.push({ x: w.at[0], y: w.at[1], z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], alive: true, stalled: v < 2.5 })
        aiObstacles.push({ x: w.at[0], y: w.at[1], z: w.at[2], halfL: hl, halfW: hw, v, hx: w.front[0], hz: w.front[2], stalled: v < 2.5 })
        aliveBoxes.push({ x: w.at[0], y: w.at[1], z: w.at[2], heading: Math.atan2(w.front[2], w.front[0]), halfL: hl, halfW: hw })
      }
    }
    let pedPtIdx = 0
    for (const [x, y, z] of crossing) {
      obstacles.push({ x, y, z, long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true })
      pushPedPt(x, z, pedPtIdx++)
    }
    for (const b of o.bodies()) {
      obstacles.push({ x: b[0], y: b[1], z: b[2], long: 3, wide: 3, v: 0, hx: 1, hz: 0, isPedestrian: true })
      pushPedPt(b[0], b[2], pedPtIdx++)
    }
    let nearMissPeds = pedPts
    if (nearPeds.length) {
      nearMissPedsScratch.length = 0
      for (let k = 0; k < pedPts.length; k++) nearMissPedsScratch.push(pedPts[k])
      for (let k = 0; k < nearPeds.length; k++) nearMissPedsScratch.push(nearPeds[k])
      nearMissPeds = nearMissPedsScratch
    }
    // Who a race's junctions are marshalled for this frame: the player (the eye when nobody rides) and a race's cars.
    racers.length = 0
    if (racing?.line) {
      const me = o.alive.riding ? o.alive.where(o.alive.riding) : null
      if (me) racers.push(me.at[0], me.at[2])
      else racers.push(view.eye[0], view.eye[2])
      for (const t of traffic) if (t.racer !== undefined) racers.push(t.x, t.z)
    }

    for (let i = traffic.length - 1; i >= 0; i--) {
      const c = traffic[i], r = c.road!
      if (c.retiring) {
        const dRet = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (dRet > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
        // Frozen to retire out of sight, but a racer who stops here keeps it in sight for good, and it is a wall: near
        // a racer it goes after RACE_GRIDLOCK_S, in sight, the cars queued behind it with it (#704 Gate 3).
        c.gridS = (c.gridS ?? 0) + dt
        if (racing?.line && c.racer === undefined && !c.macro && c.gridS > RACE_GRIDLOCK_S && marshalled(c.x, c.z)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
        c.v = 0; c.stuck = 0; c.queued = true; c.wait = 'queue'
        continue
      }
      // A race's car held on its grid (`pace` 0 before GO) stands in its slot: it neither drives nor goes round the car
      // ahead, and the one behind queues for it rather than taking it for a stall (#704).
      if (c.racer === 0) { c.v = 0; c.stuck = 0; c.queued = true; c.wait = 'queue'; c.laneShift = 0; c.laneShiftVel = 0; c.overtake = undefined; c.overtakeShift = 0; c.overtakeShiftVel = 0; c.sirenYieldVel = 0; c.steerYaw = 0; continue }
      // Held while the player is opening the driver's door / pulling the occupant out (#1279).
      if (c.entryHold) { c.v = 0; c.stuck = 0; c.queued = true; c.wait = 'entry'; continue }
      if (c.uturn) {
        const u = c.uturn
        u.t += dt
        const f = Math.min(1, u.t / u.dur)
        const e = f * f * (3 - 2 * f)
        let dH = u.toHeading - u.fromHeading
        while (dH > Math.PI) dH -= Math.PI * 2
        while (dH < -Math.PI) dH += Math.PI * 2
        c.x = u.fromX + (u.toX - u.fromX) * e
        c.z = u.fromZ + (u.toZ - u.fromZ) * e
        c.heading = u.fromHeading + dH * e
        c.v = 0; c.stuck = 0; c.queued = true; c.wait = 'queue'
        settle(c)
        if (f >= 1) {
          c.uturn = undefined
          c.queued = false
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
      for (let oi = 0; oi < obstacles.length; oi++) {
        const ob = obstacles[oi]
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
          c.dmgHit = false
          const d1 = c.model.long * 0.5 + 4
          const d2 = c.model.long * 0.5 + 14
          for (let di = 0; di < 2; di++) {
            const dProbe = di === 0 ? d1 : d2
            const px = c.x + hx * dProbe, pz = c.z + hz * dProbe
            const pg = o.land.ground_at(Math.round(px), Math.round(pz))
            const wy = Math.floor(Math.max(c.y, pg > -25 ? pg : c.y) + 8)
            if (isSolidBuildingMat(o.land.world_kind(Math.floor(px), wy, Math.floor(pz)) & 15)) {
              c.dmgHit = true
              if (!craters.some((h) => Math.hypot(h.x - px, h.z - pz) < 24)) craters.push({ x: px, z: pz, r: 24 })
              break
            }
          }
        }
        if (c.dmgHit) {
          gap = 0; lead = 0; why = 'blast'; hitCrater = true; r.blocked = true; blockedRoads.add(r.key)
        }
      }
      // Emergency acoustic siren yielding (#164 Phase 3A): regular vehicles in the forward siren cone pull smoothly toward right kerb and slow down.
      const sy = emitters.length ? evaluateSirenYield({ id: c.id, x: c.x, y: c.y, z: c.z, hx, hz, lane: c.lane, lanes: r.lanes, emergency: c.emergency }, emitters) : null
      const syYielding = sy?.yielding ?? false
      if (syYielding && !c.sirenYielding) {
        c.sirenYielding = true
        aiStats.sirenYields++
      } else if (!syYielding && c.sirenYielding) {
        c.sirenYielding = false
      }
      let safeSirenTarget = sy ? sy.targetShift : 0
      if (safeSirenTarget > 0.5) {
        const deltaNeed = safeSirenTarget - (c.sirenYieldShift ?? 0)
        if (deltaNeed > 0.5 && !isLaneClear({ id: c.id, x: c.x, y: c.y, z: c.z, hx, hz, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, lateralShift: deltaNeed, forwardClear: 12, rearClear: 8, margin: 2 }, aiObstacles)) {
          safeSirenTarget = Math.max(c.sirenYieldShift ?? 0, safeSirenTarget * 0.45)
        }
        if (safeSirenTarget > 0.5 && !isLateralPathClearOfWalls(r, c.lane!, c.s!, 40, safeSirenTarget, Math.max(9, c.model.wide * 0.45))) {
          safeSirenTarget = 0
        }
      }
      const isEmergencyActive = !!(c.emergency && c.sirenActive) || c.racer !== undefined
      // At a junction of three ways or more: as its lights say, after a full stop at a sign, or by turns where nothing
      // controls it. Emergency vehicles with active siren slow briefly for caution then proceed through red lights.
      const left = r.len - c.s!
      let held = false
      let emergencyCaution = false
      let leftTurnCheck: { ax: number; az: number } | null = null
      const line = (at: number, because: string) => { if (left - at < gap) { gap = left - at; lead = 0; why = because } held = true }
      // A race's marshal at a junction on its line, while a racer is near (#704 Gate 3): the street's own cars along the
      // line go through its sign or lights and do not stop for a turn (a queue at a sign on the line pinned the player
      // between a bus and the kerb at Gate 1 and Gate 2); one crossing the line, or turning across it, waits at its line.
      // (A racer who stops near it, stuck in a queue itself, would keep the cross traffic there for good: after
      // RACE_MARSHAL_WAIT_S the junction's own rules take it again.)
      let marshal = left < 150 && racing?.line && !isEmergencyActive && busyJunction(r.b) ? raceMarshal(c, r) : ''
      if (marshal === 'hold' && (c.held ?? 0) > RACE_MARSHAL_WAIT_S) marshal = ''
      if (marshal === 'hold' && left > 25) line(30, 'marshal')
      if (left < 150 && busyJunction(r.b) && !marshal) {
        const j = junctionOf(r.b)
        along(r.p, r.cum, r.len, P)
        const ax = P.tx, az = P.tz
        if (r.ctl >= 2) {
          // Lights: through on green; on amber only if it cannot stop short of the line (rain elongates stopping distance).
          const light = lightFor(j, ax, az, t)
          const effBrakeStop = (BRAKE / rf.brakeMult) * 0.8
          if (isEmergencyActive) {
            if (light === 'red' && left < 95 && left > 12) emergencyCaution = true
          } else if (light === 'red' || (light === 'amber' && left - 35 > (c.v * c.v) / (2 * effBrakeStop))) {
            line(35, 'lights')
          } else if ((light === 'green' || light === 'amber') && yieldLeft && left > 29.5 && c.next && turning(r, c.next) === 1 && (c.held ?? 0) < 90 && oncoming(c, r, ax, az)) {
            line(35, 'oncoming')
          }
          // Record candidate left-turn crossing on green/amber; evaluated right after post-braking step update.
          if (!isEmergencyActive && light !== 'red' && left >= 30 && c.next && turning(r, c.next) === 1) {
            leftTurnCheck = { ax, az }
          }
        } else {
          if (r.ctl === 1 && c.stopped !== r.b) {
            if (isEmergencyActive) {
              if (left < 60 && left > 10) emergencyCaution = true
              c.stopped = r.b
            } else {
              // A stop sign: a full stop at the line first.
              if (c.v < 1.5 && left < 60) { c.stopped = r.b; signStops++ }
              else line(30, 'stop sign')
            }
          }
          if (!held && !isEmergencyActive) {
            let h = holds.get(r.b)
            if (!h) holds.set(r.b, h = new Map())
            if (h.has(c)) {
              // Release unsignalled junction hold if queued/stopped > 40 cells back for > 2 s (#379).
              if (c.v < 2 && left > 40) {
                c.holdStall = (c.holdStall ?? 0) + dt
                if (c.holdStall > 2) { letGo(c); c.holdStall = 0 }
              } else {
                c.holdStall = 0
              }
            } else if (gap > left - 35 || left <= 40) {
              // Only claim a junction hold when first in lane / clear to the stop bar (not sitting back in a queue, #379).
              let straight = true
              if (c.next) { along(c.next.p, c.next.cum, 0, Q); straight = ax * Q.tx + az * Q.tz > 0.8 }
              for (const k of h.keys()) if (!traffic.includes(k)) h.delete(k)
              // On the way with no sign where others have one, it goes and they wait: it only says it is crossing.
              const priority = j.stops && r.ctl === 0
              const clear = priority || [...h.values()].every((o2) => straight && o2.straight && Math.abs(o2.ax * ax + o2.az * az) > 0.8)
              // A sign's way yields to anyone on the way without one who is about to cross.
              const yielding = !priority && j.stops && !j.allway && traffic.some((o2) => o2 !== c && o2.road && o2.road.b === r.b && o2.road.ctl === 0 && o2.road.len - o2.s! < 200 && o2.v > 5)
              // Waited long (whoever holds it is held up in turn): it goes when it can.
              if ((clear && !yielding) || (c.held ?? 0) > 25) { h.set(c, { ax, az, straight }); c.holdStall = 0 }
              else line(30, 'its turn')
            }
          }
        }
      }
      // A bus pulls up at each of its route's stops on this road and stands there a while for whoever gets on and off.
      // (Not on a race's line, the race's way: a bus standing at a stop there is a wall, #704 Gate 3.)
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
      // Budgeted local junction detour (#164 Phase 3A): if our planned outgoing road became blocked or congested, re-plan before entering it!
      if (c.next && left > 14 && left < 240 && (c.next.blocked || activeCongested.has(c.next.key))) {
        const detour = planLocalDetour(detourGraph, r, activeCongested, { kind: c.model.kind, cache: detourCache, blockedSignature: activeBlockedSig })
        if (detour) {
          const alt = roads.get(detour.nextKey)
          if (alt && alt !== c.next) {
            c.next = alt
            if (c.route) c.route = undefined
            if (c.macro && streetMacro) streetMacro.detoured(c.macro)
            c.resolvingBlock = true
            aiStats.detours++
          }
        }
      }
      // A race holds this road ahead (`holdGrid`): the street's own car takes another way, or waits at the line.
      if (civilHeld(c, c.next)) c.next = choose(r, c.model.kind)
      if (!c.next && left < 220) {
        if (c.route && c.route.i + 1 >= c.route.piece.keys.length) c.route = undefined
        c.next = nextOf(c, r)
        // Cruise smoothly into closed tunnel portals (vanishing at the mouth below) instead of braking to a stop mid-freeway (#249).
        if (!c.next && !isImmediateTunnelMouth(r) && left - 10 < gap) { gap = left - 10; lead = 0; why = 'end' }
      }
      // Individualized driver speed, rain wet-surface scaling, cornering slowdown, siren yield cap, and blast shock.
      let v0 = c.racer ?? limit(r) * profile.speedBias * rf.topSpeedScale
      const nowDrive = simTime
      const isRT = c.model.kind === 'robotaxi'
      const nudged = !!c.honked && nowDrive - c.honked < 2.5
      if (nudged && c.shaken !== undefined) c.shaken = undefined
      if (c.shaken !== undefined && simTime - c.shaken < 5) { v0 = 0.01; gap = Math.min(gap, 1); why = why || 'blast' }
      // (A racer kept to a line goes on at speed where its next road keeps to that line: a motorway's pieces can meet at
      // a sharp angle in the graph where the carriageway does not turn, #712.)
      const onLine = !!c.racerLine && !!c.next && (along(c.next.p, c.next.cum, Math.min(c.next.len, 100), Q), offLine(c.racerLine, Q.x, Q.z) < 60)
      if (c.next && left < 200 && !onLine) {
        along(r.p, r.cum, r.len, P); along(c.next.p, c.next.cum, 0, Q)
        if (P.tx * Q.tx + P.tz * Q.tz < 0.8) {
          v0 = Math.min(v0, 45 * rf.cornerSpeedScale * Math.max(0.75, 1.12 - 0.14 * profile.caution))
        }
      }
      if (sy?.yielding) v0 = Math.min(v0, Math.max(6, limit(r) * sy.speedCapScale))
      if (emergencyCaution) v0 = Math.min(v0, 46)
      if (isRT) {
        // Autonomous robotaxi driving: extra smooth & polite — usually! Sometimes freezes at intersections or on narrow streets.
        c.lidarAngle = (c.lidarAngle ?? 0) + dt * (c.rtStuck ? Math.sin(nowDrive * 5.2 + c.seed) * 7.5 + 1.5 : 4.8)
        const dEye = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        const rtPos: [number, number, number] = [c.x, c.y + 11, c.z]
        if (c.rtStuck) {
          if (nowDrive >= c.rtStuck.until || racing) {
            c.rtStuck = undefined
            c.rtCool = nowDrive + 45
            if (dEye < 420) o.onRobotaxiAudio?.({ kind: 'yield', at: rtPos })
          } else {
            if (dEye < 260) {
              const beat = Math.floor((nowDrive - c.rtStuck.at) * 2.2)
              if (beat >= 0 && beat % 2 === 0 && c.rtStuck.lastHazard !== beat) {
                c.rtStuck.lastHazard = beat
                o.onRobotaxiAudio?.({ kind: 'hazard', at: rtPos })
              }
            }
            if (dEye < 420 && nowDrive >= (c.rtStuck.nextChime ?? c.rtStuck.at + 4.5)) {
              const step = c.rtStuck.chimeStep ?? 0
              c.rtStuck.chimeStep = step + 1
              c.rtStuck.nextChime = nowDrive + 6.5 + random() * 3.5
              o.onRobotaxiAudio?.({ kind: step % 2 === 0 ? 'support' : 'reverse', at: rtPos })
            }
            if (nowDrive >= c.rtStuck.stutter && gap > 14) {
              c.rtStuck.microEnd = nowDrive + 0.45
              c.rtStuck.stutter = nowDrive + 4.4 + random() * 3.0
              if (dEye < 340) o.onRobotaxiAudio?.({ kind: 'lidar', at: rtPos })
            }
            if (nowDrive < c.rtStuck.microEnd) {
              c.rtStuck.wasMicro = true
              v0 = 9
              gap = Math.min(gap, 14)
            } else {
              if (c.rtStuck.wasMicro) {
                c.rtStuck.wasMicro = false
                if (dEye < 340) o.onRobotaxiAudio?.({ kind: 'brake', at: rtPos })
              }
              v0 = 0.01
              gap = 0
              why = 'robotaxi-stuck'
            }
          }
        } else if (!racing && dEye < 1300 && nowDrive > (c.rtCool ?? 0) && rtStuckCount < 2 && !traffic.some((o2) => o2 !== c && o2.rtStuck && Math.hypot(o2.x - c.x, o2.z - c.z) < 450)) {
          if (left > 14 && left < 78 && busyJunction(r.b) && c.rtNode !== r.b) {
            c.rtNode = r.b
            const nearOtherRT = traffic.some((o2) => o2 !== c && o2.model.kind === 'robotaxi' && Math.hypot(o2.x - c.x, o2.z - c.z) < 180)
            if (random() < (nearOtherRT ? 0.42 : 0.15)) {
              c.rtStuck = { at: nowDrive, until: nowDrive + 24 + random() * 14, kind: 'intersection', stutter: nowDrive + 3.2 + random() * 2.4, microEnd: 0, nextChime: nowDrive + 5.2 }
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
            }
          } else if ((r.lanes === 1 || (r.flags & 4) !== 0) && c.s! > 55 && left > 55 && c.rtRoadKey !== r.key) {
            c.rtRoadKey = r.key
            const tight = traffic.some((o2) => o2 !== c && Math.hypot(o2.x - c.x, o2.z - c.z) < 180)
            if (random() < (tight ? 0.24 : 0.14)) {
              c.rtStuck = { at: nowDrive, until: nowDrive + 22 + random() * 14, kind: 'narrow', stutter: nowDrive + 3.6 + random() * 2.6, microEnd: 0, nextChime: nowDrive + 5.2 }
              rtStuckCount++
              v0 = 0.01; gap = 0; why = 'robotaxi-stuck'
              if (dEye < 480) o.onRobotaxiAudio?.({ kind: 'stuck', at: rtPos })
            }
          }
        }
      }
      if (nudged && !c.rtStuck && why !== 'lights' && gap > 6) v0 *= 1.18
      const effBrake = BRAKE / rf.brakeMult
      // A race's car with a siren (a police car in a chase, #712) pulls like a pursuit car (about 4.5 m/s²), one going to a call a little harder than traffic.
      const effGather = (isRT ? GATHER * 0.86 : GATHER * (0.82 + 0.36 * profile.aggression)) * (c.racer !== undefined && c.emergency ? 2.5 : isEmergencyActive ? 1.25 : 1)
      const headway = (0.95 + 0.55 * profile.caution) * rf.gapMult
      // Vehicle-following minGap scales with rain/caution, but stopping at a static road end should pull close to
      // the end node so turnaround/retirement always triggers instead of stranding 4–7 m short (#255).
      // During an active verified lane-change or overtake pull-out, ease forward along a natural curved arc
      // During an active verified lane-change or overtake pull-out, ease forward along a natural curved arc
      // instead of staying frozen at `v = 0` while sliding sideways (#1177).
      const pullingOut = !c.rtStuck && !held && (why === 'car' || why === 'vehicle' || why === 'crater') && gap > 5 && (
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
      if (nudged && !c.rtStuck && why !== 'lights' && gap > 8 && c.v < 18) c.v = Math.min(gap * 1.4, c.v + GATHER * 1.6 * dt)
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
        if (oncoming(c, r, leftTurnCheck.ax, leftTurnCheck.az)) leftConflicts++
      }

      // Pedestrian near-miss emission (#164 Phase 3A): close fast passes emit structured cues so nearby pedestrians flinch/step back.
      if (c.v >= 28 && nearMissPeds.length) {
        const cues = detectPedestrianNearMiss(
          { id: c.id, x: c.x, z: c.z, hx, hz, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v },
          nearMissPeds, simTime, pedNearMissCool, () => nextNearMissCueId++,
        )
        for (const cue of cues) {
          nearMissCues.push(cue)
          if (nearMissCues.length > 32) nearMissCues.shift()
        }
      }

      // Waiting on a control — or queued behind a vehicle waiting on one (red light, stop sign, bus stop, turn, crosswalk pedestrian, blast, or frozen robotaxi) — is not stuck.
      const prevStuck = c.stuck ?? 0
      const leadYielding = !!(leadCar?.queued || leadCar?.rtStuck || leadCar?.wait === 'person' || leadCar?.wait === 'blast')
      const queued = held || why === 'bus stop' || why === 'lights' || why === 'stop sign' || why === 'oncoming' || why === 'its turn' || (why === 'car' && leadYielding)
      c.queued = c.v < 2 && queued
      c.held = held && c.v < 2 ? (c.held ?? 0) + dt : 0
      const movingLat = Math.abs(c.laneShiftVel ?? 0) > 1.0 || Math.abs(c.overtakeShiftVel ?? 0) > 1.0
      c.stuck = c.v < 2 && !movingLat && !queued && !c.rtStuck ? prevStuck + dt : 0
      c.wait = c.v < 2 ? (why === 'car' && leadYielding ? 'queue' : why) : ''
      c.gridS = c.wait === 'queue' ? (c.gridS ?? 0) + dt : 0

      // Pedestrian crosswalk impatience: hurried drivers honk earlier when held up by pedestrians.
      if (!c.rtStuck && why === 'person' && c.v < 8) {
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

      // Annoyed nearby cars honk and flash high beams when blocked behind or around a stuck robotaxi (respects per-driver hornImpatience)!
      if (!c.rtStuck && c.v < 10) {
        const blockedByRT = traffic.some((sc) => {
          if (sc === c || !sc.rtStuck || nowDrive - sc.rtStuck.at < 0.9) return false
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

      // Returning city robotaxi turns cleanly into its own service's charging station when a bay is free!
      const homeDepot = isRT && !c.rtStuck && c.model.serviceId ? depotByService.get(c.model.serviceId) : undefined
      if (homeDepot?.shown && Math.hypot(c.x - homeDepot.service.station.inRoad[0], c.z - homeDepot.service.station.inRoad[1]) < 95 && !depotCars.some((dc) => dc.depot?.serviceId === homeDepot.service.id && dc.depot.phase === 'entering')) {
        const sid = homeDepot.service.id, st = homeDepot.service.station
        const usedBays = new Set(depotCars.filter((dc) => dc.depot?.serviceId === sid).map((dc) => dc.depot!.bay))
        const freeBay = st.bays.find((b) => !usedBays.has(b.id))
        if (freeBay) {
          const p = enterPathFor(st, freeBay.id, c.x, c.z)
          c.depot = { serviceId: sid, phase: 'entering', bay: freeBay.id, until: nowDrive + 20, pts: p.pts, cum: p.cum, s: 0 }
          c.road = undefined; c.prev = null; c.next = null; c.v = Math.min(c.v, 28)
          letGo(c)
          traffic.splice(i, 1)
          depotCars.push(c)
          continue
        }
      }

      // ── Dynamic Obstruction Detection, Smooth Adjacent Lane-Changing & Single-Lane Overtaking (#164 Phase 3A) ──
      // (A car waiting to retire out of sight stands where it is for good: one behind it goes round it, #704.)
      const leadIsObstruction = !!(leadCar && (leadCar.retiring || (leadCar.wait !== 'end' && leadCar.wait !== 'person' && leadCar.wait !== 'blast' && (leadCar.rtStuck || leadCar.blockedByObstruction || (leadCar.v < 2.5 && !leadCar.queued && (leadCar.stuck ?? 0) > 1.8)))))
      const craterObstruction = (r.blocked && (hitCrater || c.v < 12 || gap < 150)) || (hitCrater && gap < 160)
      const livingObstruction = why === 'vehicle' && leadAlive && lead < 2.5 && c.v < 6 && gap < 85
      const laneObstructed = !c.rtStuck && !held && !syYielding && why !== 'lights' && why !== 'stop sign' && why !== 'bus stop' && why !== 'oncoming' && why !== 'its turn' && (
        craterObstruction ||
        (why === 'car' && leadIsObstruction && gap < 185) ||
        (why === 'vehicle' && lead < 2.5 && c.v < 6 && gap < 85)
      )
      c.blockedByObstruction = laneObstructed && (c.v < 16 || gap < 130)
      if (laneObstructed) c.blockedAheadTime = (c.blockedAheadTime ?? 0) + dt
      else c.blockedAheadTime = Math.max(0, (c.blockedAheadTime ?? 0) - dt * 1.5)
      if (c.v >= 2 || (!livingObstruction && !(why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass'))) {
        c.waitReason = undefined
      }

      const reactDelay = isEmergencyActive ? 0.2 : 0.25 + (1 - profile.laneChangeWillingness) * 0.95
      // Allow lane changes and overtakes across short straight OSM micro-segments (len < 30 cells, e.g. Vallejo St),
      // while still prohibiting lateral maneuvers inside actual junction turns or right on top of a controlled stop bar.
      const inStartTurn = !!(c.prev && c.s! < Math.min(CURVE, r.len / 2) && turning(c.prev, r) !== 0)
      const inEndTurn = !!(c.next && left < Math.min(CURVE, r.len / 2) && turning(r, c.next) !== 0)
      const nearControlledStop = busyJunction(r.b) && left < 40
      const onStraightSegment = !inStartTurn && !inEndTurn && !nearControlledStop
      let triedBypass = false
      let shifted = false
      if (!c.rtStuck && !syYielding && onStraightSegment && Math.abs(c.laneShift ?? 0) < 2 && !c.overtake && (c.blockedAheadTime ?? 0) >= reactDelay && simTime >= (c.laneChangeCoolAt ?? 0)) {
        triedBypass = true
        // 1) Multi-lane adjacent lane change with smooth lateral interpolation (ZERO snapping, ZERO overlaps).
        if (r.lanes > 1) {
          for (const delta of [-1, 1]) {
            const alt = c.lane! + delta
            if (alt < 0 || alt >= r.lanes) continue
            const deltaOff = laneOff(r, alt) - laneOff(r, c.lane!)
            if (isLaneClear({
              id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: deltaOff, margin: 4.5,
            }, aiObstacles)) {
              c.lane = alt
              c.laneShift = (c.laneShift ?? 0) - deltaOff
              c.blockedAheadTime = 0
              c.stuck = 0
              c.waitReason = undefined
              c.resolvingBlock = true
              c.laneChangeCoolAt = simTime + 1.3
              aiStats.laneChanges++
              letGo(c)
              // Reserve new lane spot immediately for trailing cars evaluated later in the same tick.
              lanePoint(r, alt, c.s!, Q)
              aiObstacles.push({ x: Q.x, y: c.y, z: Q.z, halfL: c.model.long / 2 + 4, halfW: c.model.wide / 2 + 1, v: c.v, hx: Q.tx, hz: Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
        // 2) Single-lane or all-lanes-obstructed smooth lateral overtake around stalled PayMo, crater, or parked/woken vehicle.
        if (!shifted && (r.lanes === 1 || leadCar?.rtStuck || craterObstruction || why === 'vehicle')) {
          const obS = leadCar && leadCar.road === r ? (leadCar.s! + leadCar.model.long * 0.5) : (c.s! + Math.min(Math.max(gap, 25), 95) + 25)
          const passDist = Math.max(68, (obS - c.s!) + c.model.long + 26)
          const candShifts = !(r.flags & 1) ? [-33, 26] : [-28, 28]
          for (const shiftCand of candShifts) {
            const opposing = !(r.flags & 1) && shiftCand < 0
            if (isLaneClear({
              id: c.id, x: c.x, y: c.y, z: c.z, hx, hz,
              halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v,
              lateralShift: shiftCand, forwardClear: passDist, opposingLane: opposing, margin: 4,
            }, aiObstacles) && isLateralPathClearOfWalls(r, c.lane!, c.s!, passDist, shiftCand, Math.max(9, c.model.wide * 0.45))) {
              c.overtake = { shiftTarget: shiftCand, clearS: obS + c.model.long * 0.5 + 24, roadKey: r.key, aroundId: leadCar?.id, startedAt: simTime }
              c.blockedAheadTime = 0
              // Avoid resetting `stuck` on repeated failed overtake retries so stall-recovery timers still fire (#1177).
              if (c.overtakeFailedAt === undefined || simTime - c.overtakeFailedAt > 5) c.stuck = 0
              c.waitReason = undefined
              c.resolvingBlock = true
              c.laneChangeCoolAt = simTime + 1.4
              aiStats.laneChanges++
              lanePoint(r, c.lane!, c.s!, Q)
              aiObstacles.push({ x: Q.x - Q.tz * shiftCand, y: c.y, z: Q.z + Q.tx * shiftCand, halfL: c.model.long / 2 + 6, halfW: c.model.wide / 2 + 1, v: c.v, hx: Q.tx, hz: Q.tz, id: c.id })
              shifted = true
              break
            }
          }
        }
      }
      // Distinguish a legitimate queue behind a stopped living/player obstruction with no safe way around (e.g. walled
      // 1-lane alley, busy opposing lane, or right inside a controlled junction approach) from an unexplained stall.
      if (!shifted && !c.overtake && c.v < 2) {
        if (livingObstruction && (c.blockedAheadTime ?? 0) >= reactDelay && (triedBypass || !onStraightSegment)) {
          c.waitReason = 'obstruction-no-bypass'
        } else if (why === 'car' && leadCar?.waitReason === 'obstruction-no-bypass') {
          c.waitReason = 'obstruction-no-bypass'
        }
      }

      // Smoothly interpolate lateral offsets (`laneShift`, `overtakeShift`, `sirenYieldShift`) coupled to forward
      // speed (Ackermann: no sideways crab-strafing at standstill!) with bounded lateral acceleration (#1177).
      // When actively pulling out of a tight stop behind an obstruction (`gap <= 6`, `v < 6`, where IDM holds forward
      // speed near zero), allow a controlled low-speed crawl rate (still acceleration-smoothed from 0) so a stopped
      // bypass never deadlocks at `v == 0`.
      const ackermannRate = Math.min(18, Math.max(0, c.v) * 0.40)
      const closeBypassActive = !c.rtStuck && !held && (why === 'car' || why === 'vehicle' || why === 'crater') && gap <= 6 && c.v < 6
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
        const aroundCar = c.overtake.aroundId !== undefined ? traffic.find((o2) => o2.id === c.overtake!.aroundId) : undefined
        const aroundGone = c.overtake.aroundId !== undefined && (
          !aroundCar ||
          Math.hypot(aroundCar.x - c.x, aroundCar.z - c.z) > 190 ||
          ((aroundCar.x - c.x) * hx + (aroundCar.z - c.z) * hz) < -(c.model.long * 0.5 + aroundCar.model.long * 0.5 + 18)
        )
        const pastOb = c.overtake.roadKey !== r.key || c.s! >= c.overtake.clearS || blockedOvertake || aroundGone
        if (pastOb) {
          const retShift = -(c.overtakeShift ?? 0)
          if (Math.abs(retShift) < 1 || isLaneClear({ id: c.id, x: c.x, y: c.y, z: c.z, hx, hz, halfL: c.model.long / 2, halfW: c.model.wide / 2, v: c.v, lateralShift: retShift, forwardClear: 28, rearClear: 18, margin: 3.5 }, aiObstacles)) {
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

      // Credit deadlock resolution once a vehicle that was blocked smoothly clears and resumes cruising.
      if (c.resolvingBlock && !c.blockedByObstruction && c.v > 16 && Math.abs(c.laneShift ?? 0) < 4 && !c.overtake) {
        c.resolvingBlock = false
        aiStats.deadlocksResolved++
      }

      // A hole ahead in its road that cannot be bypassed laterally: turn round onto the reverse way if the exit path ahead of us is clear of craters.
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
          } else if (unseen(c.x, c.z, view)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
        } else if (unseen(c.x, c.z, view)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
      }
      // At the end of a road that goes nowhere it may (mapping ends there, or the way on is closed): it turns round,
      // cruises into and retires cleanly at closed tunnel mouths (#249), or retires out of sight on one-way stubs (#129, #379).
      const endLeft = c.road!.len - c.s!
      const dNow = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      if (!c.next && (endLeft < 40 || (why === 'end' && c.v < 2))) {
        if (isImmediateTunnelMouth(c.road!) && (endLeft < 14 || c.stuck! > 0.5)) {
          letGo(c); hide(c); traffic.splice(i, 1); continue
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
            // Preserve active overtake smoothly across straight OSM micro-segments on the same corridor.
            c.overtake.clearS -= prevLen
            c.overtake.roadKey = c.road.key
          } else {
            c.overtake = undefined
          }
        }
        if (c.route) { c.route.i++; c.route.served = -Infinity; c.route.dwell = undefined; c.lane = c.road.lanes - 1 }
        c.next = nextOf(c, c.road)
      }
      // Past the junction it held by 8 m: it is free for the next.
      if (c.prev && c.s! > 80) { const h = holds.get(c.prev.b); if (h?.delete(c) && !h.size) holds.delete(c.prev.b) }
      const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      // Gone where nobody sees: too far, at a road's end, or stuck a long while out of sight; visible mutual deadlocks
      // or unbypassable stalls mark `retiring` and wait until `unseen` instead of popping out onscreen (#379).
      const deadCar = why === 'car' ? leadCar : c.sweptCar
      // Of two cars stuck on each other the later one gives way; a race's car never does (it is not retired in sight), so
      // the street's own car facing it gives way instead, whichever came first (#704).
      const mutualDeadlock = c.stuck! > 9.5 && !!deadCar && deadCar.v < 2 && !deadCar.queued && !deadCar.rtStuck && (deadCar.stuck ?? 0) > 8 && c.racer === undefined && (deadCar.racer !== undefined || c.id > deadCar.id)
      const vehicleStall = !c.rtStuck && why === 'vehicle' && c.stuck! > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
      if (d > TRAFFIC_RETIRE || (!c.next && c.s! >= c.road!.len - 12 && unseen(c.x, c.z, view)) || (c.stuck! > 10 && unseen(c.x, c.z, view))) { letGo(c); hide(c); traffic.splice(i, 1); continue }
      // Locked with a race's car for 10 s, the street's own car goes even in sight: frozen there to retire, it would
      // hold the race's car (never retired in sight) for good (#704).
      if (mutualDeadlock && deadCar!.racer !== undefined) { letGo(c); hide(c); traffic.splice(i, 1); continue }
      // A ring of queued cars through a junction waits on itself for good, since a queued car is never stuck: near a racer
      // the street's own cars in it go, in sight too, as in the lock above, so the race's car is not held by a wall (#704).
      if (racing?.line && c.racer === undefined && !c.macro && (c.gridS ?? 0) > RACE_GRIDLOCK_S && marshalled(c.x, c.z)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
      if (mutualDeadlock || vehicleStall) { retireOrRemove(c, i, view, d); continue }
      // Someone held a junction a long time without moving (a person stands in front of them): let it go.
      if (c.stuck! > 6) letGo(c)
      const movedPose = c.s !== prevPose.s || c.road !== prevPose.road || c.lane !== prevPose.lane
        || (c.laneShift ?? 0) !== prevPose.laneShift || (c.overtakeShift ?? 0) !== prevPose.overtakeShift
        || (c.sirenYieldShift ?? 0) !== prevPose.sirenYieldShift || (c.steerYaw ?? 0) !== prevPose.steerYaw
        || Math.abs(c.latVel ?? 0) >= 1e-4
        || c.y === 0 || c.y <= -25 || !c.hasGround || changedNear(c.x, c.z)
      if (movedPose) pose(c)
      // Corner-sweep & lateral-shift OBB guard (#155, #164): if advancing or shifting laterally deepens an OBB overlap
      // with an adjacent traffic vehicle, streetcar, cable car, or living/player vehicle, hold lateral merge first so
      // forward passing never locks up beside an overtaken car; revert the full step only if forward motion collides.
      if (movedPose && (c.v > 0.1 || Math.abs(c.latVel ?? 0) > 0.1)) {
        const pBox = { x: prevPose.x, z: prevPose.z, heading: prevPose.heading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        const findSweptBlocker = () => {
          const nBox = { x: c.x, z: c.z, heading: c.heading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
          for (const list of [traffic, trams, cables]) {
            for (let j = 0; j < list.length; j++) {
              const oCar = list[j]
              if (oCar === c || Math.abs(oCar.y - c.y) > 25) continue
              if (stepDeepensOverlap(pBox, nBox, { x: oCar.x, z: oCar.z, heading: oCar.heading, halfL: oCar.model.long / 2, halfW: oCar.model.wide / 2 })) {
                return { wait: oCar.kind === 'tram' || oCar.kind === 'cable' ? 'tram' : 'car', car: oCar.kind === 'traffic' ? oCar : undefined }
              }
            }
          }
          for (let j = 0; j < aliveBoxes.length; j++) {
            const ab = aliveBoxes[j]
            if (Math.abs(ab.y - c.y) > 25) continue
            if (stepDeepensOverlap(pBox, nBox, ab)) return { wait: 'vehicle' as const, car: undefined }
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
          const sweptQueued = !!(swept.car && (swept.car.queued || swept.car.rtStuck || swept.car.wait === 'person' || swept.car.wait === 'blast'))
          c.v = 0
          c.queued = sweptQueued
          c.wait = sweptQueued ? 'queue' : swept.wait
          c.sweptCar = swept.car
          if (swept.car?.waitReason === 'obstruction-no-bypass') c.waitReason = 'obstruction-no-bypass'
          c.stuck = sweptQueued || c.rtStuck ? 0 : prevStuck + dt
          // Mirror the pre-sweep vehicle-stall recycle check so cars repeatedly reverted by `findSweptBlocker`
          // against a stationary living/parked vehicle do not accumulate `stuck` past the threshold forever (#347).
          const sweptVehicleStall = !c.rtStuck && c.wait === 'vehicle' && c.stuck > (c.waitReason === 'obstruction-no-bypass' ? 42 : 11.5)
          if (c.stuck > 10 && unseen(c.x, c.z, view)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
          if (sweptVehicleStall) { retireOrRemove(c, i, view, d); continue }
        } else {
          c.sweptCar = undefined
        }
      } else if (c.v >= 2) {
        c.sweptCar = undefined
      }
      // Persistent overlap recovery (runs even while `queued` at a stop sign/light, so two stopped or creeping vehicles
      // overlapping across a junction seam or against a crashed living car never remain fused into a HIGH overlap alarm).
      if (c.v < 6) {
        const cfx = Math.cos(c.heading), cfz = Math.sin(c.heading)
        const hl = c.model.long / 2, hw = c.model.wide / 2
        let overlapping = false
        for (let j = 0; j < trams.length && !overlapping; j++) {
          const oRail = trams[j]
          if (Math.abs(oRail.x - c.x) > 180 || Math.abs(oRail.z - c.z) > 180 || Math.abs(oRail.y - c.y) > 25) continue
          if (boxGap(c.x, c.z, cfx, cfz, hl, hw, oRail.x, oRail.z, Math.cos(oRail.heading), Math.sin(oRail.heading), oRail.model.long / 2, oRail.model.wide / 2) < -2) overlapping = true
        }
        for (let j = 0; j < cables.length && !overlapping; j++) {
          const oRail = cables[j]
          if (Math.abs(oRail.x - c.x) > 180 || Math.abs(oRail.z - c.z) > 180 || Math.abs(oRail.y - c.y) > 25) continue
          if (boxGap(c.x, c.z, cfx, cfz, hl, hw, oRail.x, oRail.z, Math.cos(oRail.heading), Math.sin(oRail.heading), oRail.model.long / 2, oRail.model.wide / 2) < -2) overlapping = true
        }
        for (let j = 0; j < aliveBoxes.length && !overlapping; j++) {
          const ab = aliveBoxes[j]
          if (Math.abs(ab.x - c.x) > 180 || Math.abs(ab.z - c.z) > 180 || Math.abs(ab.y - c.y) > 25) continue
          if (boxGap(c.x, c.z, cfx, cfz, hl, hw, ab.x, ab.z, Math.cos(ab.heading), Math.sin(ab.heading), ab.halfL, ab.halfW) < -2) overlapping = true
        }
        if (!overlapping) {
          for (let j = 0; j < traffic.length; j++) {
            const oCar = traffic[j]
            if (oCar === c || oCar.v >= 12 || c.id <= oCar.id || Math.abs(oCar.x - c.x) > 150 || Math.abs(oCar.z - c.z) > 150 || Math.abs(oCar.y - c.y) > 25) continue
            const g = boxGap(c.x, c.z, cfx, cfz, hl, hw, oCar.x, oCar.z, Math.cos(oCar.heading), Math.sin(oCar.heading), oCar.model.long / 2, oCar.model.wide / 2)
            if (g < -2) { overlapping = true; break }
          }
        }
        if (overlapping) {
          c.overlapTime = (c.overlapTime ?? 0) + dt
          if (c.overlapTime >= 0.28) {
            if (d > TRAFFIC_RETIRE || unseen(c.x, c.z, view)) { letGo(c); hide(c); traffic.splice(i, 1); continue }
            // Visible overlap: back gently along the lane if possible, then mark retiring until unseen (never pop out onscreen, #379).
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
    // Report nearest active robotaxi (in traffic or maneuvering at a depot) for spatialized exterior AVAS hum.
    if (o.onWaymoNear) {
      let best: { at: [number, number, number]; speed: number; stuck: boolean } | null = null
      let bestD = 420
      for (const c of traffic) {
        if (c.model.kind !== 'robotaxi' || c.thing) continue
        if (c.v < 1 && !c.rtStuck) continue
        const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [c.x, c.y + 8, c.z], speed: c.v, stuck: !!c.rtStuck } }
      }
      for (const dc of depotCars) {
        if (dc.model.kind !== 'robotaxi' || dc.thing || dc.depot?.phase === 'charging') continue
        const d = Math.hypot(dc.x - view.eye[0], dc.z - view.eye[2])
        if (d < bestD) { bestD = d; best = { at: [dc.x, dc.y + 8, dc.z], speed: Math.max(12, dc.v), stuck: false } }
      }
      o.onWaymoNear(best)
    }
    // Report nearest active emergency vehicle (police cruiser or ambulance in traffic/driven) for spatialized ambient & intro chase sirens.
    if (o.onEmergencySiren) {
      let bestD = 2200
      let bx = 0, by = 0, bz = 0, byelp = false
      for (let i = 0; i < traffic.length; i++) {
        const c = traffic[i]
        if (!c.emergency || !c.sirenActive || c.thing) continue
        const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = c.x; by = c.y + 10; bz = c.z
          byelp = d < 450 || Math.abs(c.v) > 140
        }
      }
      for (const c of living) {
        if (!c.emergency || !c.sirenActive || !c.thing?.alive || !c.thing.strobes || c.landing || c.thing === o.alive.riding) continue
        const w = o.alive.where(c.thing)
        if (!w) continue
        const d = Math.hypot(w.at[0] - view.eye[0], w.at[1] - view.eye[1], w.at[2] - view.eye[2])
        if (d < bestD) {
          bestD = d
          bx = w.at[0]; by = w.at[1] + 10; bz = w.at[2]
          byelp = Boolean(c.driven) || d < 450 || Math.abs(c.v) > 140
        }
      }
      if (bestD < 2200) {
        o.onEmergencySiren({ at: [bx, by, bz], intensity: Math.max(0.18, Math.min(1, 1 - bestD / 2200)), yelp: byelp })
      } else {
        o.onEmergencySiren(null)
      }
    }
  }

  // ── Cable cars: a rule of the line and the clock ──
  // Every line leaves on a shared cycle-aligned period (CABLE_EVERY = 2 * CYCLE = 120 s) with phases coordinated across
  // all lines (`coordinateCablePhases`) so Powell–Hyde and Powell–Mason never drift into each other on shared tracks
  // and California St clears Powell St crossings. Each departure obeys red lights along the line (`lightsOf`). Because
  // CABLE_EVERY is a multiple of CYCLE, every car on a line hits lights at the same phase and stays a rule of the clock.
  const cables: Car[] = []
  let cableBases = new Map<Line, number>()
  let cableDirty = false
  let cableWarmIdx = 0
  let cableWarmLeft = 0
  let cableCoordAt = -1
  let cableWaitSince = -1
  const ensureCablePhases = () => {
    const now = performance.now()
    // While life squares are actively streaming in, wait briefly (up to 1.2 s) for the batch to settle so we
    // coordinate cable phases once on a quiet frame instead of 4x stacked on square-ingest work (#255).
    let streaming = false
    for (const v of squares.values()) { if (v === 'asked') { streaming = true; break } }
    if (streaming) {
      if (cableWaitSince < 0) cableWaitSince = now
      if (now - cableWaitSince < 1200) return
    }
    for (const ln of lines) freshLights(ln)
    if (!cableDirty && cableBases.size === lines.length) return
    if (cableCoordAt >= 0 && now - cableCoordAt < 350 && cableWarmIdx === 0 && cableWarmLeft === 0) return
    // Pre-warm uncached 0.25 s timetables across frames (<= 2 ms/frame) so streaming street squares never stall one frame.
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
  /** A line's departures: shared cycle-aligned period, and its coordinated phase offset. */
  const departures = (l: Line) => { ensureCablePhases(); return { every: CABLE_EVERY, base: cableBases.get(l) ?? 0 } }
  /** Cells along the line each quarter second after leaving, for a car leaving at a second of the minute. */
  const timetables = new Map<Line, Map<number, Float32Array>>()
  const STEP = 0.25, CABLE_GATHER = 9, CABLE_BRAKE = 14
  const ttScratch = new Float32Array(40001)
  const timetable = (l: Line, left: number): Float32Array => {
    let kept = timetables.get(l)
    if (!kept) timetables.set(l, kept = new Map())
    let tt = kept.get(left)
    if (tt) return tt
    // Pre-resolve each light's junction offset, phase shift & green window ONCE outside the 0.25 s loop (avoids ~360K uncached junctionOf calls while squares stream, #255, #379).
    const rawLights = cableLights ? lightsOf(l as SignalledLine) : []
    const nL = rawLights.length
    const lS = new Float64Array(nL), lOff = new Float64Array(nL), lShift = new Float64Array(nL), lGreen = new Float64Array(nL)
    for (let k = 0; k < nL; k++) {
      const L = rawLights[k]
      const j = junctionOf(L.node)
      const timing = phaseTiming(j)
      lS[k] = L.s
      lOff[k] = j.offset
      lShift[k] = phaseOf(j, L.dx, L.dz) * timing.slot
      lGreen[k] = timing.green
    }
    let s = 0, v = CABLE_SPEED, tau = 0, braking = -1, lightIdx = 0, len = 0
    while (s < l.len && len < 40000) {
      ttScratch[len++] = s
      // The nearest light ahead that holds the car at its line (red, or amber where it can stop): every one within
      // reach, since two junctions may stand a few metres apart. Once it brakes for an amber it stops: asked again as
      // it slows, the step it goes in a quarter second would have it run the light.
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
      // Gathers to the cable's speed, and brakes to stand at the line.
      const most = stop === Infinity ? CABLE_SPEED : Math.sqrt(2 * CABLE_BRAKE * Math.max(0, stop - 2))
      v = Math.min(CABLE_SPEED, most, v + CABLE_GATHER * STEP)
      s += v * STEP; tau += STEP
    }
    ttScratch[len++] = l.len
    kept.set(left, tt = ttScratch.slice(0, len))
    return tt
  }
  /**
   * A line's timetables are made again when its lights change: while squares come, a light may be found, or a
   * junction's main way (whose lights go green first) may change. Once every square near it is in, they are kept.
   */
  const lightsSeen = new WeakMap<Line, string>()
  const freshLights = (l: Line) => {
    if (!cableLights || lightsDone.has(l)) return
    const sig = lightsOf(l as SignalledLine).map((L) => { const j = junctionOf(L.node); return `${L.node}:${L.s}:${j.phases}:${phaseOf(j, L.dx, L.dz)}:${j.offset}` }).join()
    if (lightsSeen.get(l) !== sig) { lightsSeen.set(l, sig); timetables.delete(l); cableDirty = true; cableWarmIdx = 0; cableWarmLeft = 0 }
  }
  /** Each car on a line at a moment: how far along it is, how fast it goes, and its departure index `n`. */
  const cableAt = (l: Line, t: number, each: (s: number, v: number, dep: number) => void) => {
    const { every, base } = departures(l), most = (2 * l.len) / CABLE_SPEED + 300
    for (let n = Math.ceil((t - most - base) / every); n <= Math.floor((t - base) / every); n++) {
      const t0 = base + n * every, tt = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE), f = (t - t0) / STEP, i = Math.floor(f)
      if (i < 0 || i + 1 >= tt.length) continue
      each(tt[i] + (tt[i + 1] - tt[i]) * (f - i), (tt[i + 1] - tt[i]) / STEP, n)
    }
  }
  /** Live obstacle-aware position along the line per active cable-car departure so cable cars yield instead of ghosting through vehicles. */
  const cableLive = new Map<string, { s: number; v: number }>()
  const cableCars = (dt: number, t: number, view: View) => {
    const m = ready.get('cable-car')
    if (!m) return
    ensureCablePhases()
    if (cableBases.size !== lines.length) return
    const halfL = m.long / 2, halfW = m.wide / 2
    // Collect live post-drive() vehicles (living cars, traffic, depot cars, trams) so cable cars yield cleanly to blocked tracks.
    const railObs: { x: number; z: number; hx: number; hz: number; long: number; wide: number }[] = []
    for (const list of [traffic, depotCars, trams]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        railObs.push({ x: vCar.x, z: vCar.z, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), long: vCar.model.long / 2, wide: vCar.model.wide / 2 })
      }
    }
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      railObs.push({ x: w.at[0], z: w.at[2], hx: w.front[0], hz: w.front[2], long: hl, wide: hw })
    }
    const cableBlockedAt = (x: number, z: number, tx: number, tz: number, margin: number): boolean => {
      for (let j = 0; j < railObs.length; j++) {
        const ob = railObs[j]
        if (Math.abs(ob.x - x) > 160 || Math.abs(ob.z - z) > 160) continue
        if (obbOverlap(x, z, tx, tz, halfL + margin, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide) < 0) return true
      }
      return false
    }
    const seenKeys = new Set<string>()
    let n = 0
    for (const l of lines) {
      // (Not near the eye at all: its timetables are not made.)
      along(l.p, l.cum, l.len / 2, P)
      if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > l.len / 2 + TRAFFIC_DRAWN) continue
      cableAt(l, t, (schedS, schedV, dep) => {
        const key = `${l.seed}:${dep}`
        let st = cableLive.get(key)
        let s = schedS
        let v = schedV
        if (st) {
          seenKeys.add(key)
          const stepS = dt > 0
            ? Math.min(schedS, st.s + Math.max(schedV, CABLE_SPEED) * dt)
            : Math.min(schedS, st.s)
          along(l.p, l.cum, st.s, Q)
          along(l.p, l.cum, stepS, P)
          const prevBox = { x: Q.x, z: Q.z, heading: Math.atan2(Q.tz, Q.tx), halfL, halfW }
          const nextBox = { x: P.x, z: P.z, heading: Math.atan2(P.tz, P.tx), halfL, halfW }
          let blocked = false
          // Check both forward stopping probe (1.4 m ahead) and exact step-deepens-overlap guard against every live vehicle.
          const probeS = Math.min(l.len, stepS + 14)
          along(l.p, l.cum, probeS, Q)
          for (let j = 0; j < railObs.length; j++) {
            const ob = railObs[j]
            if (Math.abs(ob.x - P.x) > 180 || Math.abs(ob.z - P.z) > 180) continue
            const obBox = { x: ob.x, z: ob.z, heading: Math.atan2(ob.hz, ob.hx), halfL: ob.long, halfW: ob.wide }
            if (stepDeepensOverlap(prevBox, nextBox, obBox)) { blocked = true; break }
            const gapProbe = obbOverlap(Q.x, Q.z, Q.tx, Q.tz, halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
            if (gapProbe < 2) {
              const gapNow = obbOverlap(prevBox.x, prevBox.z, Math.cos(prevBox.heading), Math.sin(prevBox.heading), halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
              if (gapProbe <= gapNow) { blocked = true; break }
            }
          }
          if (blocked) {
            s = st.s
            v = 0
          } else {
            s = stepS
            v = dt > 0 ? Math.min(CABLE_SPEED, (s - st.s) / dt) : schedV
          }
          st.s = s; st.v = v
        } else {
          along(l.p, l.cum, schedS, P)
          if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > TRAFFIC_DRAWN || !hasLoadedGround(P.x, P.z)) return
          // Never spawn a newly visible cable car on top of a living or traffic vehicle.
          if (cableBlockedAt(P.x, P.z, P.tx, P.tz, 6)) return
          st = { s: schedS, v: schedV }
          cableLive.set(key, st)
          seenKeys.add(key)
        }
        along(l.p, l.cum, s, P)
        if (Math.hypot(P.x - view.eye[0], P.z - view.eye[2]) > TRAFFIC_DRAWN) return
        // Hard invariant: never emit two cable cars overlapping on a shared track or crossing.
        for (let k = 0; k < n; k++) {
          const prev = cables[k]
          if (Math.abs(P.x - prev.x) > 140 || Math.abs(P.z - prev.z) > 140) continue
          if (obbOverlap(P.x, P.z, P.tx, P.tz, halfL, halfW, prev.x, prev.z, Math.cos(prev.heading), Math.sin(prev.heading), prev.model.long / 2, prev.model.wide / 2) < 1) return
        }
        const c = (cables[n] ??= { id: ids++, model: m, paint: -1, kind: 'cable', seed: n, x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0, piece: null, shown: '' })
        if (c.routeKey !== key) { c.routeKey = key; c.passDistance = undefined; c.passHeard = false }
        c.x = P.x; c.z = P.z; c.heading = Math.atan2(P.tz, P.tx); c.v = v
        settle(c)
        n++
      })
    }
    for (const key of cableLive.keys()) {
      if (!seenKeys.has(key)) cableLive.delete(key)
    }
    for (let i = cables.length - 1; i >= n; i--) { hide(cables[i]); cables.pop() }
  }

  // ── Streetcars: driven along their routes, stopping at lights, behind cars and for whatever stands on the rails ──
  const trams: (Car & { track: TramLine; trip: number; s: number })[] = []
  const TRAM_SPEED = 100
  // F Market & Wharves: representative midday/evening service every 12 minutes.
  // About 8 km in 45 minutes including stops, or 30 cells/s averaged over the route.
  const TRAM_EVERY = 12 * 60, TRAM_APART = TRAM_EVERY * 30
  const forgetTrams = () => {
    for (const c of trams) hide(c)
    trams.length = 0
    for (const l of tramLines) l.admitted.clear()
  }
  /** The lights a line passes: junctions with lights within 10 m of it, where along it, and which way it goes there. */
  const lightsDone = new WeakSet<Line>()
  const lightsOf = (l: SignalledLine) => {
    if (lightsDone.has(l)) return l.lights
    l.lights.length = 0
    const seen = new Set<number>()
    for (let s = 0; s < l.len; s += 40) {
      along(l.p, l.cum, s, P)
      for (const r of roadGrid.get(cell(Math.floor(P.x / GRID), Math.floor(P.z / GRID))) ?? []) {
        if (r.ctl < 2 || seen.has(r.b)) continue
        const j = junctionOf(r.b)
        // (Two junctions within 15 m along the line, as a divided street's two, are one light: the first's.)
        if (Math.hypot(j.x - P.x, j.z - P.z) < 100) { seen.add(r.b); if (!l.lights.some((L) => Math.abs(L.s - Math.max(0, s - 60)) < 150)) l.lights.push({ s: Math.max(0, s - 60), node: r.b, dx: P.tx, dz: P.tz }) }
      }
    }
    l.lights.sort((a, b) => a.s - b.s)
    // (Kept once every square near it is in: a junction on a seam is whole only then.)
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) lightsDone.add(l)
    return l.lights
  }
  /**
   * How far a streetcar may go along its rails before its body would be in a vehicle's (cells; Infinity if it never
   * is within 40 m): the streetcar as it will stand every 2.4 m of the way, a cell wider each side, against the
   * vehicle's outline. Its path is its rails, not the line straight ahead of its middle, and they turn across the
   * lanes of the traffic: so whatever drives or lives is looked for along them whichever way it heads. (Left out
   * for coming the other way, as cars leave each other out, cars were driven through: of eight found in a streetcar
   * in twelve fillings of the street, 0.5 to 3.5 m deep, three headed the other way to it; the other five were in
   * one that stood, from the first frames after the street was filled. test/crash-stack.mjs.) One already in it that
   * it would leave by going on is not waited for.
   */
  const RAIL_STEP = 12, RAIL_AHEAD = 400
  const rail: { x: number; z: number; tx: number; tz: number }[] = []
  /** Where a streetcar will stand along its rails from here, every `RAIL_STEP`: made once for it, for every vehicle near (`railGap`). */
  const railAhead = (c: Car) => {
    const l = c.track!
    let n = 0
    for (let d = 0; d <= RAIL_AHEAD && c.s! + d <= l.len; d += RAIL_STEP, n++) { along(l.p, l.cum, c.s! + d, Q); (rail[n] ??= { x: 0, z: 0, tx: 1, tz: 0 }); rail[n].x = Q.x; rail[n].z = Q.z; rail[n].tx = Q.tx; rail[n].tz = Q.tz }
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
      // In it already and behind its middle: going on leaves it.
      if (k === 1 && inNow && (ob.x - c.x) * rail[0].tx + (ob.z - c.z) * rail[0].tz < 0) return Infinity
      return (k - 1) * RAIL_STEP
    }
    return Infinity
  }
  const tramsDrive = (dt: number, view: View, t: number, any: boolean) => {
    const m = ready.get('streetcar') ?? ready.get('cable-car')
    if (!m) return
    if (dt <= 0 && trams.length) return
    const eye = view.eye
    // Each departure has one nominal position until it reaches local, loaded track.
    // Then the live car drives independently, even if a signal holds it behind schedule.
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
        const c = { id: ids++, model: m, paint: -1, kind: 'tram' as const, seed: ids, x: P.x, y: 0, z: P.z, heading: Math.atan2(P.tz, P.tx), pitch: 0, v: TRAM_SPEED * 0.6, piece: null, shown: '', track: l, trip, s, stuck: 0 }
        settle(c)
        trams.push(c)
        // A faster live car can leave the simulation before its nominal position does.
        l.admitted.add(trip)
      }
    }
    // Check live post-drive() positions of all moving/parked/living vehicles so trams never use stale pre-drive() obstacles.
    const liveVehicles: { x: number; y: number; z: number; long: number; wide: number; v: number; hx: number; hz: number; heading: number; car?: Car }[] = []
    for (const list of [traffic, depotCars, trams, cables]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        liveVehicles.push({ x: vCar.x, y: vCar.y, z: vCar.z, long: vCar.model.long / 2, wide: vCar.model.wide / 2, v: vCar.v, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), heading: vCar.heading, car: vCar })
      }
    }
    for (const th of o.alive.things) {
      const w = o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
      liveVehicles.push({ x: w.at[0], y: w.at[1] - th.size[1] / 2, z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], heading: Math.atan2(w.front[2], w.front[0]) })
    }
    for (let i = trams.length - 1; i >= 0; i--) {
      const c = trams[i], l = c.track, hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      let gap = Infinity, lead = 0, held = false
      const poses = railAhead(c)
      for (let j = 0; j < liveVehicles.length; j++) {
        const ob = liveVehicles[j]
        if (ob.car === c) continue
        if (Math.abs(ob.x - c.x) > 520 || Math.abs(ob.z - c.z) > 520 || Math.abs(ob.y - c.y) > 25) continue
        const g = railGap(c, poses, ob)
        if (g < gap) { gap = g; lead = Math.max(0, ob.v * (ob.hx * hx + ob.hz * hz)) }
      }
      for (const ob of obstacles) {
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
        // (Every light within reach: two junctions may stand a few metres apart.)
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
      // Hard OBB guard: never allow a streetcar step to deepen an overlap with any live traffic/depot/rail/living vehicle.
      if (c.v > 0.1) {
        const pBox = { x: prevX, z: prevZ, heading: prevHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        const nBox = { x: P.x, z: P.z, heading: nextHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        let blocked = false
        for (let j = 0; j < liveVehicles.length; j++) {
          const ob = liveVehicles[j]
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
      // Keep liveVehicles entry in sync for subsequent trams evaluated in the same tick.
      for (let j = 0; j < liveVehicles.length; j++) {
        if (liveVehicles[j].car === c) {
          liveVehicles[j].x = c.x; liveVehicles[j].z = c.z; liveVehicles[j].heading = c.heading
          liveVehicles[j].hx = Math.cos(c.heading); liveVehicles[j].hz = Math.sin(c.heading); liveVehicles[j].v = c.v
          break
        }
      }
      if (c.s !== prevS || c.y === 0 || !c.hasGround || changedNear(c.x, c.z)) settle(c)
      // At its line's end (a terminus, or where the squares here end) or far off, out of sight, it is taken off.
      const tramRetire = DEVICE === 'phone' ? TRAFFIC_DRAWN : DRIVEN * 1.3
      if (Math.hypot(c.x - eye[0], c.z - eye[2]) > tramRetire || (c.s! >= l.len - 40 && unseen(c.x, c.z, view)) || (c.stuck! > 60 && unseen(c.x, c.z, view))) { hide(c); trams.splice(i, 1) }
    }
  }

  /** The line-up's vehicles (`lineup`). */
  const showcase: Car[] = []

  // ── Holes in the road ──
  /** Where blasts broke the road (cells): a hole, or rubble on it. Asked of the world itself (world_kind), not the blast. */
  const craters: { x: number; z: number; r: number }[] = []
  const looks: { at: readonly [number, number, number]; radius: number; when: number; retries?: number }[] = []
  const probe = () => {
    for (let n = looks.length - 1; n >= 0; n--) {
      const s = looks[n]
      if (simTime < s.when) continue
      looks.splice(n, 1)
      const reach = Math.max(s.radius * 3 + 90, 180)
      const seen = new Set<Road>()
      for (let gx = Math.floor((s.at[0] - reach) / GRID); gx <= Math.floor((s.at[0] + reach) / GRID); gx++) for (let gz = Math.floor((s.at[2] - reach) / GRID); gz <= Math.floor((s.at[2] + reach) / GRID); gz++) for (const r of roadGrid.get(cell(gx, gz)) ?? []) seen.add(r)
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
            // The road's own top gone (and what was under it), or something fallen on it a car cannot go over.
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
      // Parked cars there settle on what is left under them.
      for (const c of parked.values()) if (!c.thing && Math.hypot(c.x - s.at[0], c.z - s.at[2]) < reach + c.model.long) settle(c, true)
    }
  }

  // ── Blasts ──
  /** How many of the shocks this has answered. A blast throws the few cars nearest it (they come to life, pushed away from it) and stops the traffic round it a while. */
  let heard = o.shocks.length, cutsHeard = o.cuts?.length ?? 0
  const shaken = (view: View) => {
    // The cutter's cuts: the road there is looked at once the world has been changed, as a blast's is.
    if (o.cuts) { if (o.cuts.length < cutsHeard) cutsHeard = 0; for (; cutsHeard < o.cuts.length; cutsHeard++) looks.push({ at: o.cuts[cutsHeard].at, radius: o.cuts[cutsHeard].radius, when: simTime + 1.0, retries: 4 }) }
    if (o.shocks.length < heard) heard = 0
    for (; heard < o.shocks.length; heard++) {
      const s = o.shocks[heard], reach = s.radius * 3 + 40
      if (s.kind === 'gunshot') {
        // Acoustic/visual gunfire panic: alert/brake nearby traffic without tossing cars, hiding buses, or probing craters (#859).
        const alertReach = Math.max(220, Math.min(520, s.radius * 10 + 180))
        for (const c of traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < alertReach) c.shaken = Math.max(c.shaken ?? -Infinity, simTime - 1.5)
        continue
      }
      // Whatever stands in the blast itself goes, whatever it is (a bus is too big to throw: it is taken off, broken);
      // of the rest, the three nearest that can be are thrown.
      const inside = (c: Car) => Math.hypot(c.x - s.at[0], c.z - s.at[2]) < s.radius + c.model.long / 2 && Math.abs(c.y - s.at[1]) < s.radius + 20
      for (const c of [...traffic, ...parked.values()]) if (!c.thing && !c.model.motor && inside(c)) { hide(c); if (c.kind === 'traffic') { traffic.splice(traffic.indexOf(c), 1); letGo(c) } releaseParkedSlot(c, true) }
      const candidates = [...parked.values(), ...traffic].filter((c) => !c.thing && !!c.model.motor && Math.hypot(c.x - s.at[0], c.z - s.at[2]) < reach && Math.abs(c.y - s.at[1]) < reach).sort((a, b) => Math.hypot(a.x - s.at[0], a.z - s.at[2]) - Math.hypot(b.x - s.at[0], b.z - s.at[2]))
      const near = candidates.filter((c, i) => i < 3 || inside(c))
      for (const c of near) {
        const dx = c.x - s.at[0], dz = c.z - s.at[2], d = Math.hypot(dx, dz) || 1, k = 1 - d / reach
        if (c.kind === 'traffic') { traffic.splice(traffic.indexOf(c), 1); letGo(c); c.kind = 'parked' }
        releaseParkedSlot(c, true)
        pending.set(c, { inside: false, push: [(dx / d) * 160 * k, 60 + 80 * k, (dz / d) * 160 * k] })
      }
      for (const c of traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < 800) c.shaken = simTime
      looks.push({ at: s.at, radius: s.radius, when: simTime + 1.5, retries: 4 })
      // Where it broke the road is known once the world has been changed: looked at in a moment.
    }
    void view
  }

  // ── Ejected NPC drivers pulled out of occupied traffic cars (#1279) ──
  // Both actors share the rise clock until the shove releases the driver.
  interface EjectedDriver {
    rise?: { seat: [number, number, number]; rot: [number, number, number, number]; cab: TrafficDriverCabin; doorYaw: number; pull: DriverPull }
    seed: number
    sfSpecialist?: Person['sfSpecialist']
    x: number; y: number; z: number
    yaw: number
    age: number
    maxAge: number
    fleeDirX: number; fleeDirZ: number
    struckWay: [number, number, number]
    catchAt?: [number, number, number]
    fall: boolean
    stride: number
  }
  const ejectedDrivers: EjectedDriver[] = []
  const ejectDriver = (car: Car, worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose, pull: DriverPull): boolean => {
    if (car.driverEjected || car.model.kind === 'robotaxi' || car.model.kind === 'cable' || car.model.kind === 'tram') return false
    car.driverEjected = true
    car.driven = false
    car.seated = false
    // The wheel left with them: a pilot the game gave this car (the intro's police) must not go on steering it.
    if (car.thing) o.alive.unpilot?.(car.thing)
    const seed = trafficDriverSeed(car.id)
    for (let i = ejectedDrivers.length - 1; i >= 0; i--) if (ejectedDrivers[i].seed === seed) ejectedDrivers.splice(i, 1)
    const ol = Math.hypot(outDir[0], outDir[2]) || 1
    const ox = outDir[0] / ol, oz = outDir[2] / ol
    const g = feetAt(worldAt[0], worldAt[2])
    const y = Number.isFinite(g) && Math.abs(g - worldAt[1]) <= 25 ? g : worldAt[1]
    // Capture the seat at release. A disappearing car must never take the pedestrian with it.
    const cab = driverCabinOf(car.model)
    // A prone body needs a wider, flatter patch than a standing person.
    // Keep the catch step next to a kerb, wall or drop.
    let fall = Boolean(cab?.enclosed)
    for (let along = -4; fall && along <= 14; along++) {
      for (const side of [-3, 0, 3]) {
        const x = worldAt[0] + ox * along - oz * side, z = worldAt[2] + oz * along + ox * side
        const ground = feetAt(x, z)
        if (!Number.isFinite(ground) || Math.abs(ground - y) > 0.75 ||
            o.land.world_kind(Math.round(x), Math.round(y + 2), Math.round(z))) { fall = false; break }
      }
    }
    for (const box of pedCarBoxes) {
      if (!fall) break
      for (let d = -3; d <= 10; d += 3) {
        if (pedCarBoxPen(box, worldAt[0] + d*ox, y, worldAt[2] + d*oz, 3.5) > 0) { fall = false; break }
      }
    }
    // The left shoe lands 9 cm ahead and 2.5 cm left of release. Sample
    // that patch once so a wall redirecting the driver cannot drag it.
    let catchAt: EjectedDriver['catchAt']
    if (!fall) {
      const x = worldAt[0] + 0.9*ox + 0.25*oz, z = worldAt[2] + 0.9*oz - 0.25*ox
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
        // Only an interrupted pull needs the street to finish the transfer.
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
      const step = travel(ed.age) - travel(ed.age - elapsed)
        + 30 * Math.max(0, Math.min(elapsed, ed.age - recovery))
      if (step <= 0) continue
      let dx = reeling ? ed.struckWay[0] : ed.fleeDirX
      let dz = reeling ? ed.struckWay[2] : ed.fleeDirZ
      const probeDist = reeling ? 3.5 : 6.0
      if (o.land.world_kind(Math.round(ed.x + dx * probeDist), Math.round(ed.y + 8), Math.round(ed.z + dz * probeDist))) {
        // Steer cleanly around buildings/walls along the street instead of running into a facade.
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
        ed.x = nx
        ed.z = nz
        const g = feetAt(nx, nz)
        if (Number.isFinite(g) && Math.abs(g - ed.y) <= 18) ed.y = g
        if (!reeling) ed.stride += step / 20
      }
      if (!reeling) ed.yaw = Math.atan2(dx, -dz)
    }
  }

  /** Builds a `CarEntryTarget` for a street car (sleeping, waking, or already living) for `car-entry.ts` (#1279). */
  const makeEntryTarget = (car: Car, source: 'parked' | 'depot' | 'traffic'): CarEntryTarget => {
    const cab = driverCabinOf(car.model)
    const m = car.model
    const front = m.motor?.front ?? m.front
    const hadOccupant = !car.driverEjected && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (source === 'traffic' || Boolean(car.driven || car.seated))
    /** This entry set `driven` on a car that traffic drove, so an abort must give it up. */
    let tookWheel = false
    const ensureAwake = () => {
      if (car.evicted || car.thing?.alive || car.waking || pending.has(car)) return
      const ti = traffic.indexOf(car), di = depotCars.indexOf(car)
      if (ti >= 0) traffic.splice(ti, 1)
      if (di >= 0) depotCars.splice(di, 1)
      letGo(car)
      car.depot = undefined
      car.rtStuck = undefined
      car.kind = 'parked'
      if (hadOccupant && !car.driverEjected && !car.driven) { car.driven = true; tookWheel = true }
      pending.set(car, { inside: true })
    }
    return {
      id: `street:${car.id}`,
      spec: {
        size: m.size,
        front,
        seats: m.seats,
        door: huskStreet()?.driverDoorFor?.(m.id, m.size) ?? (car.thing && o.alive.driverDoor?.(car.thing)) ?? streetMesh?.driverDoor(m),
        kind: m.kind,
        ...(cab ? { cabin: { seat: cab.seat, enclosed: cab.enclosed, floorY: cab.seat[1], ceilY: cab.seat[1] + cab.cabinHeight, halfW: cab.cabinHalfW } } : {}),
      },
      powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
      sample() {
        if (car.evicted) return null
        if (!car.landing && car.thing?.alive) {
          const w = o.alive.where(car.thing)
          if (!w) return null
          const center = o.alive.placeLocal?.(car.thing, [m.size[0] * 0.5, m.size[1] * 0.5, m.size[2] * 0.5]) ?? w.at
          const speed = car.thing.state?.horizontalSpeed ?? Math.abs(car.thing.state?.speed ?? 0)
          return {
            alive: true,
            center,
            rot: w.rot,
            speed,
            placeLocal(local) {
              const p = o.alive.placeLocal?.(car.thing!, local)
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
        return !car.driverEjected && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (hadOccupant || Boolean(car.driven || car.seated))
      },
      setHold(hold) {
        car.entryHold = hold
        // Released with nobody pulled out: with no driver controller the car must be free to sleep again,
        // and the driver is still in it.
        if (!hold && tookWheel) {
          tookWheel = false
          if (car.driven) { car.driven = false; car.seated = !car.driverEjected }
        }
      },
      setDoorAngle(rad) {
        car.doorFL = rad > 0.001 ? rad : 0
        if (car.thing) car.thing.doorFL = car.doorFL
      },
      ejectOccupant(worldAt, outDir, sample, pull) {
        return ejectDriver(car, worldAt, outDir, sample, pull)
      },
      ensureAwake,
      completeMount() {
        if (car.evicted) return 'failed'
        if (car.thing?.alive && !car.landing) {
          car.entryHold = false
          car.doorFL = 0
          car.thing.doorFL = 0
          car.driven = false
          car.seated = false
          o.alive.unpilot?.(car.thing)
          o.alive.mount(car.thing, { byPlayer: true })
          return 'mounted'
        }
        if (car.waking || pending.has(car) || car.landing) return 'waiting'
        ensureAwake()
        return 'waiting'
      },
    }
  }

  // ── Taking a parked car, charging robotaxi, or stopped traffic car ──
  let cue: Car | null = null, beside: (() => void) | null = null
  const dropCue = () => { if (!cue) return; cue = null; beside?.(); beside = null; offerEnter('take', null) }
  /** A car's outline from above, written over for each car looked at. */
  const outline: Footprint = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 }
  const gapTo = (c: Car, feet: readonly number[], look: readonly number[]) => {
    outline.x = c.x; outline.y = c.y; outline.z = c.z; outline.fx = Math.cos(c.heading); outline.fz = Math.sin(c.heading)
    outline.halfLong = c.model.long / 2; outline.halfWide = c.model.wide / 2
    return enterGap(feet, look[0], look[2], outline)
  }
  const offer = (feet: readonly number[] | null, look: readonly number[]) => {
    const wheelOpen = document.documentElement.classList.contains('choosing')
    if (o.suppressEnter?.()) { dropCue(); return }
    // The nearest car within two metres of the player that is looked at (hud-enter.ts, #1277).
    let best: Car | null = null, bestSource: 'none' | 'parked' | 'depot' | 'traffic' = 'none', far = Infinity
    if (on && feet && !o.alive.riding && !o.alive.near && !wheelOpen) {
      for (const c of parked.values()) {
        if (c.thing || !c.model.motor) continue
        const d = gapTo(c, feet, look)
        if (d !== null && d < far) { far = d; best = c; bestSource = 'parked' }
      }
      for (const c of depotCars) {
        if (!c.model.motor || c.v >= 25) continue
        const d = gapTo(c, feet, look)
        if (d !== null && d < far) { far = d; best = c; bestSource = 'depot' }
      }
      for (const c of traffic) {
        if (!c.model.motor || c.v >= 25) continue
        const d = gapTo(c, feet, look)
        if (d !== null && d < far) { far = d; best = c; bestSource = 'traffic' }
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
        if (car.thing?.alive) sit(car.thing)
        else if (car.waking) car.then = sit
        else pending.set(car, { inside: true, then: sit })
        dropCue()
        return
      }
      const ti = traffic.indexOf(car), di = depotCars.indexOf(car)
      if (ti < 0 && di < 0) return
      if (ti >= 0) traffic.splice(ti, 1)
      if (di >= 0) depotCars.splice(di, 1)
      letGo(car)
      car.depot = undefined
      car.rtStuck = undefined
      car.kind = 'parked'
      pending.set(car, { inside: true, then: sit })
      dropCue()
    }
    cue = car
    offerEnter('take', { verb: source === 'parked' ? 'drive' : 'take', name: carName(car.model, car.paint), enter: takeIt })
    beside = o.input.push({ name: 'take', keepHeld: true, key: (code) => { if (!actions.matches('vehicle', code)) return false; takeIt(); return true } })
  }

  // ── Reactive driving: crash waking on impact, horn reactions, and high-speed near-miss detection ──
  const MAX_CRASH_LIVING = 6
  const CRASH_SCAN = 120 // 12 m proximity radius (cells)
  const HORN_CAR_REACH = 260 // 26 m traffic reaction radius (cells)
  const NEAR_MISS_MIN_KMH = 65
  const NEAR_MISS_MAX_GAP = 20 // 2.0 m clearance on any axis (cells)
  const NEAR_MISS_COOL = 3.0 // seconds per car
  const ROLLS = 60 // a thrown car closing on a drawn one slower than this (cells a second: 22 km/h) is stopped by it, and wakes nothing
  let nearMissCb = o.onNearMiss
  let prevRideId = 0, prevRideAt: [number, number, number] | null = null, rideDt = 0
  const rideVel: [number, number, number] = [0, 0, 0]
  let hornWas = false, lastHornPulse = -99, lastTrafficHorn = -99
  const nearMissAt = new Map<number, number>()
  const hornQueue: { at: [number, number, number]; pitch: number; annoyed: boolean; when: number }[] = []
  let crashCountStat = 0, nearMissCountStat = 0, hornResponsesStat = 0
  /** Of the cars a crash woke: how many were sent away to make room, and how many broke or were lost (for the checks). */
  let sentAwayStat = 0, brokeStat = 0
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
  const activeCrashLiving = () => {
    let n = 0
    for (const c of living) if (c.crashed !== undefined) n++
    for (const c of pending.keys()) if (c.crashed !== undefined) n++
    return n
  }
  /**
   * Room for one more car woken by a crash (`MAX_CRASH_LIVING` live at once): one goes back to nothing, but for
   * `spare` (the one that is striking). One that has come to rest before any still thrown, and of those the one
   * furthest from a place and longest awake. False if none can go.
   */
  const makeCrashRoom = (rx: number, rz: number, riding: Thing | null, spare: Thing | null, now: number) => {
    while (activeCrashLiving() >= MAX_CRASH_LIVING) {
      let victim: Car | null = null, worst = -Infinity
      for (const c of living) {
        if (c.crashed === undefined || !c.thing || c.thing === riding || c.thing === spare) continue
        const w = o.alive.where(c.thing)
        const d = w ? Math.hypot(w.at[0] - rx, w.at[2] - rz) : 9999
        const still = !c.going || Number.isNaN(c.going.x) ? 0 : Math.hypot(c.going.vx, c.going.vz) < 5 ? 1000 : 0
        const score = still + d * 0.05 + (now - c.crashed)
        if (score > worst) { worst = score; victim = c }
      }
      if (victim) { sleep(victim); sentAwayStat++; continue }
      let pendVictim: Car | null = null, oldest = Infinity
      for (const c of pending.keys()) if (c.crashed !== undefined && c.crashed < oldest) { oldest = c.crashed; pendVictim = c }
      if (pendVictim) { pendVictim.evicted = true; pending.delete(pendVictim); hide(pendVictim); sentAwayStat++; continue }
      return false
    }
    return true
  }
  /**
   * Whatever may strike a drawn car: the vehicle ridden, every car a crash or a blast threw (the solver moves those),
   * and every car struck and still on its way to life, which will leave where it is drawn with its push. A thrown
   * car went through the drawn cars round it and came to rest in one, and the next struck came to life inside it:
   * so each is looked at as the ridden one is, and what it reaches comes to life before it is in it.
   */
  interface Mover { thing: Thing | null; car: Car | null; how: Waking | null; ridden: boolean; x: number; y: number; z: number; fx: number; fz: number; halfL: number; halfW: number; vx: number; vz: number; mass: number }
  const movers: Mover[] = []
  /**
   * How fast a thrown car goes over the ground, from where it was last seen (the solver answers some frames and not
   * others). One just come to life goes as it was pushed until it has been seen twice where the solver put it: that
   * is not where it was drawn (the solver moves it clear, `wake`), and taken for a move, those two or three metres
   * in a frame were 2,000 cells a second. Nor is any move a car cannot make taken for its speed.
   */
  const followed = (c: Car, x: number, z: number, dt: number) => {
    const g = (c.going ??= { x, z, vx: 0, vz: 0, dt: 0 })
    if (Number.isNaN(g.x)) { g.x = x; g.z = z; g.dt = 0; return g }
    g.dt += dt
    const mx = x - g.x, mz = z - g.z
    if (Math.hypot(mx, mz) > 1e-3 && g.dt > 1e-4) { if (Math.hypot(mx, mz) / g.dt < 900) { g.vx = mx / g.dt; g.vz = mz / g.dt } g.x = x; g.z = z; g.dt = 0 }
    else if (g.dt > 0.08) { g.vx = 0; g.vz = 0 }
    return g
  }
  /**
   * How near a mover's outline is to a drawn car's now (cells; `OBB` then says which way the car is from it), and
   * whether it touches it now or will within `ahead` seconds as the two are going: looked for every ten cells of the
   * way, since a car at 200 km/h covers nine in a frame.
   */
  const TOUCH = { gap: 0, touches: false, nx: 1, nz: 0 }
  const reaches = (m: Mover, c: Car, cfx: number, cfz: number, cHalfL: number, cHalfW: number, ahead: number) => {
    TOUCH.gap = obbOverlap(m.x, m.z, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW)
    TOUCH.touches = TOUCH.gap <= 1.0
    TOUCH.nx = OBB.nx; TOUCH.nz = OBB.nz
    if (TOUCH.touches) return
    const vx = m.vx - cfx * c.v, vz = m.vz - cfz * c.v, far = Math.hypot(vx, vz) * ahead
    // (Only what closes on it: the way it is from the mover, and the mover's way.)
    if (far <= 1 || vx * OBB.nx + vz * OBB.nz <= 0) return
    const steps = Math.min(8, Math.ceil(far / 10))
    for (let k = 1; k <= steps; k++) {
      const t = (ahead * k) / steps
      if (obbOverlap(m.x + vx * t, m.z + vz * t, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW) <= 1.0) { TOUCH.touches = true; TOUCH.nx = OBB.nx; TOUCH.nz = OBB.nz; return }
    }
  }
  /** A push on a mover: on the solver's body, or on the push a car on its way to life will be given. */
  const shove = (m: Mover, x: number, y: number, z: number) => {
    if (m.thing) o.alive.kick(m.thing, [x, y, z])
    else if (m.how?.push) { m.how.push[0] += x; m.how.push[2] += z }
    m.vx += x; m.vz += z
    // (Until the solver's answers show it: its next touch this frame or the next is reckoned from what it has left.)
    if (m.car?.going) { m.car.going.vx = m.vx; m.car.going.vz = m.vz }
  }
  const reactiveDrive = (dt: number) => {
    if (dt <= 0) return
    const now = simTime
    // Drain scheduled traffic horn responses even right after horn release.
    for (let i = hornQueue.length - 1; i >= 0; i--) {
      if (now < hornQueue[i].when) continue
      const h = hornQueue.splice(i, 1)[0]
      hornResponsesStat++
      o.onHorn?.({ at: h.at, pitch: h.pitch, annoyed: h.annoyed })
    }
    movers.length = 0
    const riding = o.alive.riding, rw = riding && o.alive.where(riding)
    if (!riding && prevRideId) { prevRideId = 0; prevRideAt = null; rideDt = 0; rideVel[0] = 0; rideVel[1] = 0; rideVel[2] = 0; hornWas = false }
    let speedKmh = 0, vDirX = 1, vDirZ = 0
    if (riding && rw) {
      const rx = rw.at[0], ry = rw.at[1], rz = rw.at[2]
      const rfx = rw.front[0], rfz = rw.front[2]
      // Track driven vehicle velocity smoothly across 60/120 Hz frames and async solver ticks.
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
      speedKmh = Math.max(speedCells * 0.36, o.alive.telemetry?.kmh ?? 0)
      const vLen = Math.hypot(rvx, rvz)
      vDirX = vLen > 8 ? rvx / vLen : rfx; vDirZ = vLen > 8 ? rvz / vLen : rfz
      const isDrive = (riding.controls ?? 'drive') === 'drive'
      movers.push({ thing: riding, car: null, how: null, ridden: true, x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, halfL: (riding.motor.front < 2 ? riding.size[0] : riding.size[2]) * 0.5, halfW: (riding.motor.front < 2 ? riding.size[2] : riding.size[0]) * 0.5, vx: rvx, vz: rvz, mass: Math.max(1, riding.size[0] * riding.size[1] * riding.size[2]) })

      // 1. Horn reactions (H): scatter/startle nearby pedestrians & nudge/elicit horn from traffic ahead.
      if (isDrive) {
        const honking = actions.held(o.input, 'horn')
        if (honking && (!hornWas || now - lastHornPulse >= 1.15)) {
          lastHornPulse = now
          hornPulse = { x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, t: now }
          let responder: Car | null = null, bestScore = Infinity
          for (const c of traffic) {
            if (c.thing || c.waking) continue
            const dx = c.x - rx, dz = c.z - rz
            if (Math.abs(dx) > HORN_CAR_REACH || Math.abs(dz) > HORN_CAR_REACH) continue
            const d = Math.hypot(dx, dz)
            if (d > HORN_CAR_REACH || Math.abs(c.y - (ry - riding.size[1] * 0.5)) > 35) continue
            const ahead = dx * rfx + dz * rfz, across = Math.abs(dx * (-rfz) + dz * rfx)
            // Nudge stopped or slow traffic ahead to gently pull forward / clear shake.
            if (ahead > -10 && ahead < 240 && across < 50 && c.v < 22) c.honked = now
            // Candidate for a rate-limited friendly/annoyed horn response within ~18 m.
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
    // Thrown cars the solver moves, and struck cars about to be: each goes on as the ridden one does.
    for (const c of living) {
      if (!c.thing || c.thing === riding || !(c.thrown || c.driven)) continue
      const w = o.alive.where(c.thing)
      if (!w) continue
      // (Born in the sky and put down a message later: until the solver's answers show it on the road, it is not looked at.)
      if (w.at[1] - c.y > SKY / 2) continue
      const g = followed(c, w.at[0], w.at[2], dt)
      if (Math.hypot(g.vx, g.vz) < 3) continue
      movers.push({ thing: c.thing, car: c, how: null, ridden: false, x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], fx: w.front[0], fz: w.front[2], halfL: c.model.long * 0.5, halfW: c.model.wide * 0.5, vx: g.vx, vz: g.vz, mass: Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2]) })
    }
    for (const [c, how] of pending) {
      // (One the game will drive, `drive`, is still the street's traffic until it lives: it drives as traffic does.)
      if (c.toDrive || !how.push || Math.hypot(how.push[0], how.push[2]) < 3) continue
      movers.push({ thing: null, car: null, how, ridden: false, x: c.x, y: c.y, z: c.z, fx: Math.cos(c.heading), fz: Math.sin(c.heading), halfL: c.model.long * 0.5, halfW: c.model.wide * 0.5, vx: how.push[0], vz: how.push[2], mass: Math.max(1, c.model.size[0] * c.model.size[1] * c.model.size[2]) })
    }
    if (!movers.length) return

    // 2. What each reaches (within 12 m and the way it goes while a car wakes): crash waking, and the ridden one's near misses.
    const nearMissEligible = speedKmh > NEAR_MISS_MIN_KMH
    const tryNearMiss = (m: Mover, id: number, cx: number, cy: number, cz: number, cfx: number, cfz: number, cHalfL: number, cHalfW: number, gap: number) => {
      if (!nearMissEligible || gap <= 1.0 || gap > NEAR_MISS_MAX_GAP) return
      if (now - (nearMissAt.get(id) ?? -99) < NEAR_MISS_COOL) return
      const dx = cx - m.x, dz = cz - m.z
      const alongDist = dx * vDirX + dz * vDirZ
      const cAlongHalf = cHalfL * Math.abs(cfx * vDirX + cfz * vDirZ) + cHalfW * Math.abs(-cfz * vDirX + cfx * vDirZ)
      // Fire right as the player passes alongside/past the car (never ahead of a head-on collision).
      if (alongDist > m.halfL + cAlongHalf * 0.45 || alongDist < -(m.halfL + cAlongHalf + 10)) return
      nearMissAt.set(id, now)
      if (nearMissAt.size > 128) for (const [k, atT] of nearMissAt) if (now - atT > 10) nearMissAt.delete(k)
      nearMissCountStat++
      const top = m.y + (m.thing?.size[1] ?? 0) * 0.5
      nearMissCb?.({ speedKmh: Math.round(speedKmh * 10) / 10, clearance: Math.round((gap / 10) * 100) / 100, at: [(m.x + cx) * 0.5, Math.max(top, cy + 8), (m.z + cz) * 0.5] })
    }
    const checkCar = (m: Mover, c: Car) => {
      if (m.car === c || (m.how && m.how === pending.get(c))) return
      const isWaking = Boolean(c.waking || pending.has(c))
      let inSky = false
      if (c.thing) {
        if (!c.landing) return
        const cw = c.thing.alive ? o.alive.where(c.thing) : null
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
      if (isWaking || inSky) {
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
      // Pre-warm only the finest exterior look before impact so crash waking is instant without decoding 3.6M-cell interiors.
      if (c.model.motor && !wakesCoarseHero(c.model) && dist < scan - 10) {
        const ext = lods(c.model)
        if (ext.length) bornOf(c.model, c.paint, ext[ext.length - 1].i, true)
      }
      // A car that wakes is looked for as far ahead as waking takes, when what comes is fast: it then lives, and is
      // pushed, as it is reached. Slowly (under 6 m/s, and by degrees up to 18) it is looked for a frame ahead only: a
      // car nudged at walking pace would leap away half a metre before it was touched, and a slow one a few cells
      // into its place is put clear by the solver. One that only throws the mover back, a frame ahead.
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
      // A thrown car that rolls against a drawn one slowly (under `ROLLS`) is stopped by it and wakes nothing: the
      // blow that woke a row would otherwise run on down it, a car a link, long after it was spent (13 woke in one
      // pileup, with room for six). Unless it is pressed 2 cells into it already, by the pile behind: then nothing
      // but waking it keeps them apart.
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
      // Whatever has a motor wakes, whoever reaches it: the ridden car, a thrown one, one about to be. A drawn car
      // cannot be made solid by pushes: thrown back off one for want of room, a car pressed on by the pile behind it
      // went into it all the same, and stayed (0.66 s and 5.6 s, 2 m deep, in two runs of test/crash-stack.mjs). Room is
      // made by sending away a car that has come to rest, the furthest and oldest, before any still thrown.
      // (A race's car is not woken into a wreck while a race runs: it is struck as a bus is, below, and races on, #704.)
      if (c.model.motor && !(racing && c.racer !== undefined)) {
        const by = movers[0].ridden ? movers[0] : m
        makeCrashRoom(by.x, by.z, riding, m.thing, now)
        if (c.kind === 'traffic') { const idx = traffic.indexOf(c); if (idx >= 0) traffic.splice(idx, 1); letGo(c); c.kind = 'parked' }
        const di = depotCars.indexOf(c)
        if (di >= 0) { depotCars.splice(di, 1); c.depot = undefined; c.kind = 'parked' }
        c.rtStuck = undefined
        releaseParkedSlot(c, true)
        c.crashed = now
        c.thrown = true
        const relTx = relVx - closing * nx, relTz = relVz - closing * nz
        let jNorm: number, recoil: number, carry: number
        if (m.ridden) {
          // Whoever drives ploughs on: the struck car is sent ahead at least as fast as the driver still goes, so the
          // two part and the solver has no second blow to give for the same touch.
          const massShare = Math.max(0.24, Math.min(0.85, (m.mass / (m.mass + cMass)) * 1.4))
          recoil = Math.max(0, closing) * (1 - massShare) * 0.5
          if (recoil <= 4) recoil = 0
          jNorm = Math.max(18, Math.max(closing, relSpeed * 0.45) * 1.15 * massShare, closing - recoil + 4)
          carry = 0.35 * massShare
        } else {
          // Car on car with nobody driving: what one gives the other it loses, by their weights, with a little spring.
          // (No least push: a car that rolls against the next at walking pace gives it that much, and the row beyond it stands.)
          const share = m.mass / (m.mass + cMass), spring = 1.15
          jNorm = Math.max(0, closing) * spring * share
          recoil = Math.max(0, closing) * spring * (1 - share)
          carry = 0.2 * share
        }
        let px = cvx + nx * jNorm + relTx * carry
        let pz = cvz + nz * jNorm + relTz * carry
        const ph = Math.hypot(px, pz)
        if (ph > 420) { px = (px * 420) / ph; pz = (pz * 420) / ph }
        // A little off the road, not a car's height: at 55 cells a second up it came down on the next car's roof.
        const py = Math.min(12, Math.max(3, (relSpeed - 28) * 0.06))
        // Both the striking vehicle and the woken street car dent immediately on impact; keep woken crash cars exterior-only
        // so collisions never decode or draw 3.6M-cell per=8 interiors (reachable on-foot waking still loads interiors).
        if (m.thing) o.alive.hit(m.thing, hitAt, [nx, 0, nz], hitSpeed, hitSpeed * 80)
        c.hitAt = now
        pending.set(c, { inside: false, push: [px, py, pz], asked: performance.now() / 1000, then: (thing: Thing) => o.alive.hit(thing, hitAt, [-nx, 0, -nz], hitSpeed, hitSpeed * 80) })
        void wake(c, pending.get(c)!)
        // Immediate tactile recoil on the striking vehicle.
        if (recoil > 0) shove(m, -nx * recoil, m.ridden ? Math.min(12, recoil * 0.08) : 0, -nz * recoil)
        crashCountStat++
        // Scatter nearby pedestrians & briefly alert nearby traffic.
        crashShocks.push({ at: hitAt, radius: 14 + force * 24, t: o.clock() })
        if (crashShocks.length > 16) crashShocks.shift()
        for (const tCar of traffic) if (Math.hypot(tCar.x - hitAt[0], tCar.z - hitAt[2]) < 260) tCar.shaken = simTime - 2.5
        if (m.ridden || closing > 30) o.onCrash?.({ at: hitAt, speed: relSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: m.ridden, thingId: m.thing?.id })
        if (m.ridden) o.onPlayerCollision?.(closing, [m.x, m.y, m.z], true)
      } else if (m.thing && closing > 0 && now - (c.hitAt ?? -99) > 0.45) {
        // What has no motor does not wake (cable cars, trams, buses): solid. The mover is thrown back off it; whoever
        // drives is dented, with sparks and the sound.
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
    for (const m of movers) {
      const mScan = CRASH_SCAN + Math.hypot(m.vx, m.vz) * wakeLag
      for (const c of pending.keys()) {
        if (c.slot !== undefined && parked.get(c.slot) === c) continue
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
      for (const c of living) {
        if (!c.landing) continue
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
      for (const c of parked.values()) {
        if (Math.abs(c.x - m.x) > mScan || Math.abs(c.z - m.z) > mScan) continue
        checkCar(m, c)
      }
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c && Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
      for (let i = depotCars.length - 1; i >= 0; i--) {
        const c = depotCars[i]
        if (c && Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
      for (let i = 0; i < cables.length; i++) {
        const c = cables[i]
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
      for (let i = 0; i < trams.length; i++) {
        const c = trams[i]
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
    }
    // Also detect high-speed near-misses past already-awake street cars (excluding the player's own vehicle).
    const rider = movers[0]?.ridden ? movers[0] : null
    if (rider && nearMissEligible) {
      for (const c of living) {
        if (!c.thing || c.thing === riding) continue
        const cw = o.alive.where(c.thing)
        if (!cw || Math.abs(cw.at[0] - rider.x) > CRASH_SCAN || Math.abs(cw.at[2] - rider.z) > CRASH_SCAN || Math.abs(cw.at[1] - c.model.size[1] * 0.5 - rider.y) > 35) continue
        const gap = obbOverlap(rider.x, rider.z, rider.fx, rider.fz, rider.halfL, rider.halfW, cw.at[0], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5)
        tryNearMiss(rider, c.id, cw.at[0], cw.at[1], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5, gap)
      }
    }
  }

  let ms = 0, on = true
  /** What street life needs from the network, asked for once it is first on. */
  const begin = () => { askLife(); askCars() }
  const laps: Record<string, number> = {}
  const meshShown: StreetMeshCar[] = []
  const meshWheelList: WheelVehicle[] = []
  const huskWheelLookCache = new WeakMap<Model, { wheelId: string; look: NonNullable<Motor['wheels']> }>()
  const streetHuskWheelLook = (m: Model, motor: Motor, husk: NonNullable<ReturnType<typeof huskStreet>>) => {
    if (motor.wheels?.wheelId) return motor.wheels
    const wid = husk.wheelIdOf?.(m.id)
    if (!wid) return motor.wheels
    const hit = huskWheelLookCache.get(m)
    if (hit && hit.wheelId === wid) return hit.look
    const look = { ...(motor.wheels ?? {}), wheelId: wid }
    huskWheelLookCache.set(m, { wheelId: wid, look })
    return look
  }
  const policeCarsPool: { id: number; x: number; y: number; z: number; heading: number; v: number }[] = []
  const self: Street = {
    folk,
    get people() { return shown },
    meshCars(view) {
      meshShown.length = 0
      meshWheelList.length = 0
      const mesh = streetMesh
      const meshOn = streetMeshOn()
      const husk = huskStreet()
      const meshMaxDist = DEVICE === 'phone' ? STREET_MESH_CONSTRAINED_DIST : STREET_MESH_DIST
      for (const c of drawn) {
        const p = c.piece, m = c.model, motor = m.motor
        if (!p) continue
        if (husk && husk.names.includes(m.id)) {
          // HSK1 owns the body mesh at every distance (no HMS1 double-draw / Z-fighting); wheels.ts draws 3D wheels only
          // while HSK1 actually claims this piece (so voxel fallback before L4 upload or with `off.has('husk')` never doubles wheels, #961).
          if (mesh) mesh.release(c.id)
          if (motor && (husk.ownsPiece ? husk.ownsPiece(p) : p.meshDrawn)) {
            const profile = huskWheelsOf(m)
            meshWheelList.push({ id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot: p.rot, size: m.size, low: [0, 0, 0], bornLow: [0, 0, 0],
              bornCom: [m.size[0] / 2, 0, m.size[2] / 2], front: motor.front, steerLimit: motor.steer, topSpeed: motor.top, feet: motor.feet,
              look: streetHuskWheelLook(m, motor, husk), hasFine: true, ...(profile ? { profile } : {}) })
          }
          continue
        }
        const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
        if (mesh && meshOn && motor && m.heroMesh) {
          const wantMesh = streetMeshWanted(true, d, meshMaxDist, !!p.meshDrawn)
          // Prewarm hero mesh skins & paint ahead of entry distance so cars never pop from voxels to mesh in view.
          if (!wantMesh && d < meshMaxDist * 1.4) mesh.warm(m, c.paint)
          const type = wantMesh ? mesh.type(m, c.paint) : undefined
          const isParked = c.kind === 'parked' && !c.driven && c.racer === undefined
          const pose = type && wantMesh
            ? mesh.pose(c.id, m, c.paint, [c.x, c.y, c.z], p.rot, p.lamps, { parked: isParked, strobes: !!(c.emergency && c.sirenActive), doorFL: c.doorFL })
            : undefined
          p.meshDrawn = !!pose
          if (pose && type) {
            meshShown.push(pose)
            // Its wheels as wheels.ts poses a living car's: the middle of its foot is `pos`, so `bornCom` is that middle.
            meshWheelList.push({ id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot: p.rot, size: m.size, low: [0, 0, 0], bornLow: [0, 0, 0],
              bornCom: [m.size[0] / 2, 0, m.size[2] / 2], front: motor.front, steerLimit: motor.steer, topSpeed: motor.top, feet: motor.feet,
              look: motor.wheels, hasFine: true, ...(type.wheels ? { profile: type.wheels } : {}) })
            continue
          }
          // On phones release immediately once past mesh hysteresis so `activeCars` drops to 0 and idle types can evict (#544).
          if ((!wantMesh && DEVICE === 'phone') || d > meshMaxDist * 1.35) mesh.release(c.id)
        } else {
          if (p.meshDrawn) p.meshDrawn = false
          if (mesh && !meshOn) mesh.release(c.id)
        }
        // Sleeping non-mesh car drawn with its wheel-well-carved finest exterior LOD: give it 3D wheels before wake.
        if (motor && c.shown) {
          const carvedProfile = carvedProfiles.get(`${m.id}/${c.paint}/${c.shown}`)
          if (carvedProfile) {
            meshWheelList.push({ id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot: p.rot, size: m.size, low: [0, 0, 0], bornLow: [0, 0, 0],
              bornCom: [m.size[0] / 2, 0, m.size[2] / 2], front: motor.front, steerLimit: motor.steer, topSpeed: motor.top, feet: motor.feet,
              look: motor.wheels, hasFine: true, profile: carvedProfile })
          }
        }
      }
      return meshShown
    },
    meshWheels: () => meshWheelList,
    huskCars(id, out) {
      out.length = 0
      for (const c of living) {
        const t = c.thing
        if (c.model.id !== id || !t?.alive) continue
        const { body, worn, partMask, shatteredGlass, planes, coarseLive, carved } = o.alive.pieces(t)
        if (!body) continue
        // If a legacy coarse-only body was cut without a crop or Cleave planes, let the cut body show rather than an intact mesh.
        if (carved && !coarseLive && !(planes?.length)) continue
        const b = body.born
        // Hide both worn fine pieces (if any) and the coarse 10 cm body piece while HSK1 mesh draws (#1141).
        const hide = worn.length ? (worn.includes(body) ? worn : [...worn, body]) : [body]
        const doorFL = t.doorFL ?? c.doorFL ?? 0
        out.push({ key: t.id, cabinSeed: c.seed, pos: body.pos, rot: body.rot, size: c.model.size, hide, lamps: body.lamps,
          off: [b.low[0] - t.low[0] + b.com[0], b.low[1] - t.low[1] + b.com[1], b.low[2] - t.low[2] + b.com[2]],
          ...(partMask !== undefined ? { partMask } : {}),
          ...(shatteredGlass ? { shatteredGlass } : {}),
          ...(planes?.length ? { planes } : {}),
          ...(coarseLive ? { coarseLive } : {}),
          ...(carved ? { carved } : {}),
          ...(doorFL > 0 ? { doorFL } : {}) })
      }
      for (const c of drawn) {
        const p = c.piece
        if (c.model.id !== id || !p || c.thing?.alive) continue
        // Drawn standing: the middle of its foot is where it is (meshCars' wheels pose it so).
        out.push({ key: -1 - c.id, cabinSeed: c.seed, pos: [c.x, c.y, c.z], rot: p.rot, size: c.model.size, hide: [p], lamps: p.lamps, off: [c.model.size[0] / 2, 0, c.model.size[2] / 2], ...(c.doorFL && c.doorFL > 0 ? { doorFL: c.doorFL } : {}) })
      }
      return out
    },
    frame(dt, view) {
      if (!on) { for (const c of [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams]) hide(c); hideStations(); for (const h of headsShown) { h.piece?.destroy(); h.piece = null; h.shown = '' } headsShown.clear(); return }
      begin()
      const t0 = performance.now(), eye = view.eye
      lastFrameIngestAt = t0
      if (activeIngest || ingestQueue.length) stepIngest(3.5)
      wanted(eye)
      warmKits(eye)
      // Cap initial road clearance probes per frame so post-reset/teleport frames never stall on 400× land queries (#255).
      probes = filled ? 8 : 48
      // Moved far at once (a jump, a portal, the checks): the traffic round the new place is there already.
      // (A race's cars already put by the new place stay: the race put them there for the eye's arrival, #704.)
      if (lastEye && Math.hypot(eye[0] - lastEye[0], eye[2] - lastEye[2]) > 1500) {
        const kept = traffic.filter((c) => c.racer !== undefined && Math.hypot(c.x - eye[0], c.z - eye[2]) < TRAFFIC_DRIVEN)
        for (const c of [...traffic, ...depotCars]) if (!kept.includes(c)) hide(c)
        traffic.length = 0; depotCars.length = 0; traffic.push(...kept); forgetTrams(); holds.clear(); filled = false; parkAt = -Infinity; spawnAt = -Infinity; wantedAt = -Infinity
      }
      lastEye = [eye[0], eye[1], eye[2]]
      lastView = view
      let tl = performance.now()
      const lap = (n: string) => { const now = performance.now(); laps[n] = (laps[n] ?? 0) + ((now - tl) - (laps[n] ?? 0)) * 0.1; tl = now }
      const simDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.1, dt) : 0
      simTime += simDt
      park(eye, o.hour())
      lap('park')
      if (roads.size && ready.size && (!filled || simDt > 0)) { spawn(view, !filled); busSpawn(view, !filled, o.clock()); filled = true }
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
        for (const car of traffic) passBy(car, listener, listen && !car.thing?.alive)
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
      const nowShow = simTime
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
      showHeads(view, o.clock())
      lap('heads')
      if (DEVICE === 'phone' && fineKept.size > 0 && t0 - lastFineTrimAt >= 2000) {
        lastFineTrimAt = t0
        trimIdleFineKept(t0)
      }
      ms += (performance.now() - t0 - ms) * 0.1
    },
    reset() {
      for (const c of [...traffic, ...depotCars, ...parked.values(), ...cables, ...pending.keys(), ...showcase, ...drawn]) hide(c)
      showcase.length = 0
      hideStations()
      for (const h of headsShown) { h.piece?.destroy(); h.piece = null; h.shown = '' }
      headsShown.clear()
      for (const k of blockedRoads) { const r = roads.get(k); if (r) r.blocked = false }
      blockedRoads.clear()
      craters.length = 0; looks.length = 0; cutsHeard = o.cuts?.length ?? 0
      crashShocks.length = 0; hornPulse = null; hornQueue.length = 0; nearMissAt.clear()
      prevRideId = 0; prevRideAt = null; rideDt = 0; rideVel[0] = 0; rideVel[1] = 0; rideVel[2] = 0
      hornWas = false; lastHornPulse = -99; lastTrafficHorn = -99
      lastCrowdShout = -99; crowdShoutsStat = 0; rtFilmersStat = 0; rtYellersStat = 0; stuckHonksStat = 0; lastStuckHorn = -99; lastPedHorn = -99
      simTime = 0
      lastSeconds = 0; lastFolkClock = 0; hasFolkStep = false
      aiStats.laneChanges = 0; aiStats.detours = 0; aiStats.sirenYields = 0; aiStats.activeEmergency = 0; aiStats.deadlocksResolved = 0
      detourCache.map.clear(); nearMissCues.length = 0; pedNearMissCool.clear(); activeCongested.clear(); activeBlockedSig = ''
      watching.clear(); crowdAgents.clear(); awningCache.clear(); lastFlowSig = ''; lastFlowRefresh = -99; flowSpansActive = 0; lastAwningShockLen = o.shocks.filter((s) => s.kind !== 'gunshot').length
      crowdStats.rvoAgents = 0; crowdStats.rvoStepMs = 0; crowdStats.flowActive = false
      crowdStats.panicRoles = { flee: 0, shelter: 0, film: 0, glance: 0 }; crowdStats.rainSheltered = 0
      if (o.land.nav_flow_clear) o.land.nav_flow_clear()
      for (const depot of depots) { depot.inGateLift = 0; depot.outGateLift = 0; depot.lastSpawn = -99; depot.arrivals = 0; depot.departures = 0 }
      crashCountStat = 0; nearMissCountStat = 0; hornResponsesStat = 0; sentAwayStat = 0; brokeStat = 0
      for (const c of parked.values()) c.evicted = true
      for (const c of pending.keys()) c.evicted = true
      for (const c of living) hide(c)
      traffic.length = 0; depotCars.length = 0; forgetTrams(); parked.clear(); gone.clear(); takenSlots.clear(); holds.clear(); living.clear(); cables.length = 0; pending.clear(); ejectedDrivers.length = 0; pedCarBoxes.length = 0; heard = o.shocks.length
      dropCue()
      o.onEmergencySiren?.(null); o.onWaymoNear?.(null)
      rng = 0x2545f491; filled = false; parkAt = -Infinity; spawnAt = -Infinity; wantedAt = -Infinity
    },
    count(view, r = 1500) {
      const eye = view.eye, seen = (x: number, y: number, z: number) => {
        const dx = x - eye[0], dy = y - eye[1], dz = z - eye[2], ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
        if (ahead <= 0) return false
        const right = dx * view.right[0] + dy * view.right[1] + dz * view.right[2], up = dx * view.up[0] + dy * view.up[1] + dz * view.up[2]
        return Math.abs(up) < ahead * view.tanHalf && Math.abs(right) < ahead * view.tanHalf * (16 / 9)
      }
      const within = (x: number, z: number) => Math.hypot(x - eye[0], z - eye[2]) < r
      const people = shown.filter((p) => within(p.at[0], p.at[2]))
      const v = [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams].filter((c) => within(c.x, c.z))
      return {
        people: people.length, peopleSeen: people.filter((p) => seen(p.at[0], p.at[1] + 9, p.at[2])).length,
        parked: v.filter((c) => c.kind === 'parked').length, traffic: v.filter((c) => c.kind === 'traffic').length, cable: v.filter((c) => c.kind === 'cable').length, tram: v.filter((c) => c.kind === 'tram').length,
        bus: v.filter((c) => c.model.kind === 'bus').length, trolley: v.filter((c) => c.model.kind === 'trolley').length, van: v.filter((c) => c.model.kind === 'van').length, truck: v.filter((c) => c.model.kind === 'truck').length,
        robotaxi: v.filter((c) => c.model.kind === 'robotaxi').length, robotaxiStuck: v.filter((c) => c.model.kind === 'robotaxi' && !!c.rtStuck).length,
        waiting: shown.filter((p) => within(p.at[0], p.at[2]) && (p as { waiting?: boolean }).waiting).length,
        // On a crossing with lights while their way is red (not green, not its amber): what the walking signs forbid.
        crossingRed: shown.filter((p) => { const q = p as { sig?: number; cdx?: number; cdz?: number }; if (!q.sig || !within(p.at[0], p.at[2])) return false; const j = junctionOf(q.sig); return lightFor(j, q.cdx!, q.cdz!, o.clock()) === 'red' }).length,
        crossingLights: shown.filter((p) => within(p.at[0], p.at[2]) && (p as { sig?: number }).sig).length,
        craters: craters.length, blockedRoads: blockedRoads.size, parkedInLane: inLanes, signStops, parkedInLaneNow: [...parked.values()].filter((c) => !c.thing && inLane(c.x, c.z, c.model.wide / 2)).length,
        vehiclesSeen: v.filter((c) => seen(c.x, c.y + 7, c.z)).length, living: living.size,
        heads: heads.length, headsShown: [...headsShown].filter((h) => within(h.x, h.z)).length, headsLit: [...headsShown].filter((h) => within(h.x, h.z)).reduce((n: Record<string, number>, h) => { n[h.shown] = (n[h.shown] ?? 0) + 1; return n }, {}),
      }
    },
    get robotaxis() {
      const now = simTime
      return {
        services: ROBOTAXI_SERVICES.map((s) => ({ id: s.id, name: s.name, badge: s.badge, station: s.station.name })),
        stations: depots.map((depot) => {
          const st = depot.service.station, sid = depot.service.id
          return {
            serviceId: sid,
            serviceName: depot.service.name,
            name: st.name,
            cx: st.cx,
            cz: st.cz,
            visit: st.visit,
            bays: st.bays.length,
            occupied: depotCars.filter((c) => c.depot?.serviceId === sid && c.depot.phase === 'charging').length,
            exiting: depotCars.filter((c) => c.depot?.serviceId === sid && c.depot.phase === 'exiting').length,
            entering: depotCars.filter((c) => c.depot?.serviceId === sid && c.depot.phase === 'entering').length,
            arrivals: depot.arrivals,
            departures: depot.departures,
            shown: depot.shown,
          }
        }),
        stuck: traffic.filter((c) => !!c.rtStuck).map((c) => {
          const svc = serviceOf(c)
          const hazardPhase = ((now - c.rtStuck!.at) * 2.2) % 1
          return { id: c.id, serviceId: svc.id, serviceName: svc.name, kind: c.rtStuck!.kind, x: c.x, y: c.y, z: c.z, heading: c.heading, pitch: c.pitch, age: Math.round((now - c.rtStuck!.at) * 10) / 10, hazardOn: hazardPhase < 0.65, hazardPhase }
        }),
        reactions: { honks: stuckHonksStat, shouts: crowdShoutsStat, filmers: rtFilmersStat, yellers: rtYellersStat },
        triggerStuck(kind: 'intersection' | 'narrow' = 'intersection', serviceId?: string) {
          const svc = serviceId === undefined ? ROBOTAXI_SERVICES[0] : serviceById.get(serviceId)
          if (!svc) return null
          const svcModel = robotaxiModels.get(svc.id)
          if (!svcModel) return null
          const eye = lastEye ?? [svc.station.cx, 50, svc.station.cz]
          const nowT = simTime
          // Prefer a visible, level intersection beside actual non-crossing sidewalk traffic with both filmers and yellers.
          const crowdNear = (x: number, y: number, z: number) => {
            let film = 0, yell = 0, filmN = 0, yellN = 0
            for (const p of shown) {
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
            if (!ok || c.rtStuck || d >= 850) continue
            const crowd = crowdNear(c.x, c.y, c.z), rank = d * 0.35 + 3600 / (1 + crowd) + slopePenalty(c.pitch)
            if (rank < bestD) { bestD = rank; bestCrowd = crowd; target = c }
          }
          if (!target || bestCrowd < 9) {
            let bestR: Road | null = null, bestS = 0, bestRd = bestD
            for (let gx = Math.floor((eye[0] - 950) / GRID); gx <= Math.floor((eye[0] + 950) / GRID); gx++) {
              for (let gz = Math.floor((eye[2] - 950) / GRID); gz <= Math.floor((eye[2] + 950) / GRID); gz++) {
                for (const r of roadGrid.get(cell(gx, gz)) ?? []) {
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
                    chosenS = sCand
                    break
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
              target = { id: ids++, model: svcModel, paint: -1, kind: 'traffic', seed: ids, x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0, piece: null, shown: '', road: bestR, prev: null, next: choose(bestR, 'robotaxi'), lane: 0, s: bestS, hold: null, stuck: 0, lidarAngle: 0 }
              pose(target)
              traffic.push(target)
            }
          }
          if (!target) return null
          const tr = target.road!, ts = target.s!, tl = target.lane ?? 0
          const cars = carModels()
          const sleekCars = cars.filter((m) => m.id !== 'suv')
          const pool = sleekCars.length ? sleekCars : cars
          // Queue up to 2 impatient cars directly behind the frozen robotaxi (at 6.8 m and 13.8 m back) so traffic backups & honking read immediately.
          for (const backOff of [68, 138]) {
            if (!pool.length || ts <= backOff + 6) continue
            const sFollow = ts - backOff
            const taken = traffic.some((c) => c !== target && c.road === tr && c.lane === tl && Math.abs(c.s! - sFollow) < 52)
            if (taken) continue
            const followerM = pool[Math.floor(random() * pool.length)]
            const follower: Car = { id: ids++, model: followerM, paint: followerM.variants.length ? Math.floor(random() * followerM.variants.length) : -1, kind: 'traffic', seed: ids, x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0, piece: null, shown: '', road: tr, prev: null, next: choose(tr, followerM.kind), lane: tl, s: sFollow, hold: null, stuck: 0, annoyedAt: 2.2, laneChangeCoolAt: nowT + 4.8 }
            pose(follower)
            traffic.push(follower)
          }
          const actualSvc = serviceOf(target)
          // Release any competing spontaneously-stuck robotaxi within 45 m so nearby sidewalk bystanders gather at this incident.
          for (const other of traffic) {
            if (other !== target && other.rtStuck && Math.hypot(other.x - target.x, other.z - target.z) < 450) {
              other.rtStuck = undefined
              other.rtCool = nowT + 25
            }
          }
          target.v = 0
          target.rtStuck = { at: nowT - 1.2, until: nowT + 35, kind, stutter: nowT + 3.5, microEnd: 0, nextChime: nowT + 4.8 }
          target.rtCool = 0
          o.onRobotaxiAudio?.({ kind: 'stuck', at: [target.x, target.y + 11, target.z] })
          return { id: target.id, serviceId: actualSvc.id, serviceName: actualSvc.name, kind, x: target.x, y: target.y, z: target.z, heading: target.heading }
        },
      }
    },
    inTrack(x, z, half = 10) {
      return inTrack(x, z, half)
    },
    roads(x, z, r, probeBudget = Infinity) {
      const out: RoadView[] = []
      askOut = out; askX = x; askZ = z; askR = r; askBudget = probeBudget; askGen++; askAt = performance.now()
      roadAsk.scanned = 0; roadAsk.probed = 0; roadAsk.unknown = 0
      const gx0 = Math.floor((x - r) / GRID), gx1 = Math.floor((x + r) / GRID), gz0 = Math.floor((z - r) / GRID), gz1 = Math.floor((z + r) / GRID)
      if (probeBudget === Infinity || (gx1 - gx0 + 1) * (gz1 - gz0 + 1) > roadGrid.size) {
        // No budget (the game's callers and the checks, which keep the order they have always had), or a reach wider
        // than the loaded grid: every loaded road, once each, in the order they were loaded.
        for (const road of roads.values()) askTake(road)
      } else {
        // Nearest squares first, ring by ring, so a probe budget goes to the nearest new roads.
        const cx = Math.floor(x / GRID), cz = Math.floor(z / GRID)
        const rings = Math.max(cx - gx0, gx1 - cx, cz - gz0, gz1 - cz)
        for (let d = 0; d <= rings; d++) {
          if (d === 0) { askCell(cx, cz, gx0, gx1, gz0, gz1); continue }
          for (let i = -d; i <= d; i++) { askCell(cx + i, cz - d, gx0, gx1, gz0, gz1); askCell(cx + i, cz + d, gx0, gx1, gz0, gz1) }
          for (let j = 1 - d; j < d; j++) { askCell(cx - d, cz + j, gx0, gx1, gz0, gz1); askCell(cx + d, cz + j, gx0, gx1, gz0, gz1) }
        }
      }
      askOut = null
      return out
    },
    get roadAsk() { return roadAsk },
    carOf(thing) {
      const c = carByThing.get(thing)
      if (!c || c.thing !== thing) return null
      const roles = c.model.looks[0]?.roles, palette = c.model.looks.length ? paletteOf(c.model, c.paint >= 0 && c.paint < c.model.variants.length ? c.paint : -1, 0) : []
      const at = roles ? roles.indexOf('paint') : -1, coat = at >= 0 ? palette[at] : undefined
      return { model: c.model.id, paint: c.paint >= 0 && c.paint < c.model.variants.length ? c.paint : -1, name: carName(c.model, c.paint).slice(0, 128), ...(coat !== undefined && Number.isInteger(coat) && coat >= 0 ? { coat } : {}), ...(c.emergency ? { emergency: c.emergency } : {}) }
    },
    cars(x, z, r) {
      return [...parked.values(), ...traffic, ...depotCars, ...cables, ...trams].filter((c) => Math.hypot(c.x - x, c.z - z) < r).map((c) => ({ id: c.id, kind: c.kind, model: c.model.kind, service: c.model.serviceId ?? '', x: c.x, y: c.y, z: c.z, heading: c.heading, name: carName(c.model, c.paint), v: c.v, living: !!c.thing, wait: c.wait ?? '', stuck: c.stuck ?? 0 }))
    },
    snapshot(x, z, r, distance) {
      const out: ReturnType<Street['snapshot']> = []
      const push = (c: Car) => {
        // (A driven car, `drive`, is where its body is.)
        const w = c.driven && c.thing?.alive ? o.alive.where(c.thing) : null
        const cx = w ? w.at[0] : c.x, cy = w ? w.at[1] - c.model.size[1] * 0.5 : c.y, cz = w ? w.at[2] : c.z
        const reach = distance === 'extent' ? r + Math.hypot(c.model.long, c.model.wide) / 2 : r
        if (Math.hypot(cx - x, cz - z) >= reach) return
        out.push({
          id: c.id, kind: c.kind, model: c.model.kind, modelId: c.model.id, name: carName(c.model, c.paint),
          x: Math.round(cx * 10) / 10, y: Math.round(cy * 10) / 10, z: Math.round(cz * 10) / 10,
          heading: Math.round((w ? Math.atan2(w.front[2], w.front[0]) : c.heading) * 1000) / 1000, v: Math.round((w ? Math.abs(c.thing!.state?.speed ?? 0) : c.v) * 10) / 10,
          long: c.model.long, wide: c.model.wide,
          road: c.road?.key ?? '', lane: c.lane ?? 0, s: Math.round((c.s ?? 0) * 10) / 10,
          wait: c.wait ?? '', ...(c.waitReason ? { waitReason: c.waitReason } : {}), stuck: Math.round((c.stuck ?? 0) * 10) / 10,
          blocked: !!c.road?.blocked, living: !!c.thing,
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
      for (const c of living) if (c.driven) push(c)
      return out
    },
    policeCars(x, z, r, out) {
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
    pushOutFoot(x, y, z, radius = 3.0, out) {
      if (!on || radius <= 0) return null
      let px = x, pz = z, hitSpeed = 0
      const r2 = radius * radius
      const pushCar = (c: Car) => {
        if (c.evicted) return
        if (c.thing && c.thing.alive) {
          if (!c.landing) return
          const w = o.alive.where(c.thing)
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
      for (const c of parked.values()) pushCar(c)
      for (let i = 0; i < traffic.length; i++) pushCar(traffic[i])
      for (let i = 0; i < depotCars.length; i++) pushCar(depotCars[i])
      for (let i = 0; i < cables.length; i++) pushCar(cables[i])
      for (let i = 0; i < trams.length; i++) pushCar(trams[i])
      for (const c of pending.keys()) pushCar(c)
      if (hitSpeed > 0) o.onPlayerCollision?.(hitSpeed, [x, y, z], false)
      const sepX = px - x, sepZ = pz - z
      if (sepX === 0 && sepZ === 0) return null
      if (out) { out[0] = sepX; out[1] = 0; out[2] = sepZ; return out }
      return [sepX, 0, sepZ]
    },
    macro: {
      get ready() { return streetMacro !== null },
      load: loadJunctions,
      route(carId, toX, toZ, archetype) {
        const c = streetMacro ? traffic.find((t) => t.id === carId) : undefined
        if (!streetMacro || !c || !c.road) return false
        const m = streetMacro.plan(c.macro, carId, c.road, toX, toZ, archetype ?? (c.emergency ? 'emergency' : 'commuter'), simMs())
        c.macro = m ?? undefined
        // Far enough from the junction ahead to turn the way the route says there: the drive picks its road again in
        // the frame (`open` spends that frame's clearance probes, so it is not asked here).
        if (m && c.road.len - (c.s ?? 0) > 60) c.next = null
        return m !== null
      },
      clear(carId) {
        const c = traffic.find((t) => t.id === carId)
        if (c) c.macro = undefined
      },
      get router() { return streetMacro?.router ?? null },
      stats() {
        let routed = 0
        for (const c of traffic) if (c.macro) routed++
        const z = { routes: 0, replans: 0, stranded: 0, handoffs: 0, escapes: 0, fallbacks: 0, arrivals: 0, craters: 0, congestedEdges: 0 }
        return { state: macroState, routed, ...(streetMacro?.stats ?? z) }
      },
    },
    trafficAiStats() {
      return {
        laneChanges: aiStats.laneChanges,
        detours: aiStats.detours,
        sirenYields: aiStats.sirenYields,
        activeEmergency: traffic.filter((c) => !!(c.emergency && c.sirenActive)).length,
        deadlocksResolved: aiStats.deadlocksResolved,
      }
    },
    crowdAiStats() {
      return {
        rvoAgents: crowdStats.rvoAgents,
        rvoStepMs: Math.round(crowdStats.rvoStepMs * 1000) / 1000,
        flowActive: crowdStats.flowActive,
        panicRoles: { ...crowdStats.panicRoles },
        rainSheltered: crowdStats.rainSheltered,
      }
    },
    spawnEmergency(opts = {}) {
      const kind: EmergencyKind = opts.kind ?? 'police'
      const sirenActive = opts.siren ?? true
      const cars = carModels()
      const m = (kind === 'ambulance' ? ready.get('van') : patrolCar() ?? ready.get('saloon')) ?? cars[0] ?? robotaxiModels.values().next().value
      if (!m) return null
      const c = putOnRoad(m, opts, kind, (car) => { car.emergency = kind; car.sirenActive = sirenActive })
      if (!c) return null
      aiStats.activeEmergency = traffic.filter((t2) => !!(t2.emergency && t2.sirenActive)).length
      return { id: c.id, kind, x: c.x, y: c.y, z: c.z, heading: c.heading, road: c.road!.key, sirenActive }
    },
    spawnRacer(opts) {
      const cars = carModels()
      const m = opts.model ? ready.get(opts.model) : ready.get('coupe') ?? ready.get('saloon') ?? cars[0]
      if (!m) return null
      const [x, z] = opts.at
      // (A grid's car is put where the race is putting the eye, which may not have got there yet; one coming back must
      // be in the street's reach and out of sight.)
      if (opts.hidden && lastEye && Math.hypot(x - lastEye[0], z - lastEye[2]) > TRAFFIC_DRIVEN) return null
      if (opts.hidden && lastView && !unseen(x, z, lastView)) return null
      const given = opts.road ? roads.get(opts.road) : undefined
      // (On `layer` when it is said: a deck and the street beneath it are both under a place.)
      const near = roadsNearPoint(x, z, 300), onLayer = opts.layer !== undefined && !introPlant('layerblind') ? near.filter((r) => r.layer === opts.layer) : near
      const under = given ? { road: given, s: opts.s ?? onLine(given, x, z).s, right: onLine(given, x, z).right, against: false } : roadUnder(onLayer.length ? onLayer : near, x, z, Math.cos(opts.heading), Math.sin(opts.heading), laneOff)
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
        // Standing (a grid's car), or already going at `speed` (one joining a chase at its pace).
        const v = Math.max(0, opts.speed ?? 0)
        car.racer = v; car.v = v; car.paint = paint
        if (opts.emergency) { car.emergency = opts.emergency; car.sirenActive = true }
        if (opts.line && opts.line.length >= 4) car.racerLine = opts.line
      })
      return c ? { id: c.id, x: c.x, y: c.y, z: c.z, heading: c.heading, road: c.road!.key, paints: m.variants.length } : null
    },
    racerGrid(at, heading, n) {
      // Not before every square within reach of the grid is in: one a moment later could hold the road under it.
      if (!index) return null
      for (const name of Object.keys(index.life)) {
        const b = lifeSquareBox(name)
        if (at[0] < b[0] - 400 || at[0] > b[2] + 400 || at[1] < b[1] - 400 || at[1] > b[3] + 400) continue
        const held = squares.get(name)
        if (held !== 'held' && held !== 'failed') return null
      }
      const near = roadsNearPoint(at[0], at[1], 400)
      if (!near.length) return null
      // (Not filtered by `open`, which answers false once a frame's probes are spent: the grid stands where every
      // footprint is asphalt, which a closed tunnel or a roofed road is not.)
      const under = roadUnder(near.filter((r) => !r.blocked && !(r.tunnel && !r.excavatedTunnel) && r.layer >= 0), at[0], at[1], Math.cos(heading), Math.sin(heading), laneOff)
      if (!under) return null
      const before = (r: Road) => roadBefore(r, (under.against ? roadsFrom.get(r.b) : roadsTo.get(r.a)) ?? [], under.against)
      // Ground not made yet reads as no asphalt: a grid asked before the tiles under it are in would stand back from them.
      let unmade = false
      const road = (x: number, z: number) => { if (o.land.ground_at(Math.round(x), Math.round(z)) <= -25) unmade = true; return asphaltAt(x, z) }
      const slots = laneGrid(under.road, under.s, n, laneOff, before, under.against, (x, z, h) => footprintOn(x, z, h, road))
      return slots.length && !unmade ? { slots, against: under.against } : null
    },
    holdGrid(grid) {
      heldRoads.clear()
      if (!grid || !grid.slots.length) return []
      // The grid's roads, then on from the front the way the race goes for `ahead` cells.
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
      // Every road out of a junction the held stretch crosses: no car of the street's own goes through it.
      for (const g of grid.slots) { const gr = roads.get(g.road); if (gr) nodes.add(grid.against ? gr.a : gr.b) }
      for (const node of nodes) for (const out of roadsFrom.get(node) ?? []) heldRoads.add(out.key)
      // The street's own cars on it now go (the race has just put the player here: nothing was looked at yet).
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.macro || !c.road || !heldRoads.has(c.road.key)) continue
        letGo(c); hide(c); traffic.splice(i, 1)
      }
      return [...heldRoads]
    },
    holdLine(line, layers) {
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
            // (Under the line: within the road's own width of its middle, running the line's way.)
            if (at.d > r.lanes * LANE_CELLS * 0.5 + 40 || at.tx * dx + at.tz * dz < 0.7) continue
            heldRoads.add(r.key)
          }
        }
      }
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || !c.road || !heldRoads.has(c.road.key)) continue
        if (lastView && lastEye && !unseen(c.x, c.z, lastView) && Math.hypot(c.x - lastEye[0], c.z - lastEye[2]) < HOLD_SEEN) continue
        letGo(c); hide(c); traffic.splice(i, 1)
      }
      return [...heldRoads]
    },
    raceTraffic(race) {
      if (!race) { racing = null; return [] }
      const held = new Set<string>()
      const line = race.line
      if (line) {
        // The tunnels the line runs through: every tunnel road within reach of a point of it (a point every 10 m).
        for (let i = 0; i + 1 < line.length; i += 2) {
          const x0 = line[i], z0 = line[i + 1], x1 = i + 3 < line.length ? line[i + 2] : x0, z1 = i + 3 < line.length ? line[i + 3] : z0
          const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 100))
          for (let k = 0; k < steps; k++) {
            const x = x0 + ((x1 - x0) * k) / steps, z = z0 + ((z1 - z0) * k) / steps
            for (const r of roadsNearPoint(x, z, RACE_BORE_REACH)) if (r.tunnel || r.excavatedTunnel || r.layer < 0) held.add(r.key)
          }
        }
        // And the roads that lead only into them: a car on one would wait at the portal, on the racing line, for good.
        for (let pass = 0, grew = held.size > 0; grew && pass < 4; pass++) {
          grew = false
          for (const r of roads.values()) if (!held.has(r.key) && r.next.length > 0 && r.next.every((k) => held.has(k))) { held.add(r.key); grew = true }
        }
      }
      racing = { density: Math.max(0, Math.min(1, race.density)), held, line: line && line.length >= 4 ? raceLineIndex(line) : null, ways: new Map(), nodes: new Map() }
      // The street's own cars on them now go where nobody sees them; one in sight drives out.
      for (let i = traffic.length - 1; i >= 0; i--) {
        const c = traffic[i]
        if (c.racer !== undefined || c.macro || !c.road || !held.has(c.road.key) || (lastView && !unseen(c.x, c.z, lastView))) continue
        letGo(c); hide(c); traffic.splice(i, 1)
      }
      return [...held]
    },
    hasModel: (id) => ready.has(id),
    pace(carId, cellsPerSecond) {
      const c = traffic.find((t) => t.id === carId)
      if (!c || (c.racer === undefined && !c.emergency)) return false
      c.racer = cellsPerSecond === null ? undefined : Number.isFinite(cellsPerSecond) ? Math.max(0, cellsPerSecond) : 0
      return true
    },
    setSiren(carId, active) {
      const c = traffic.find((t) => t.id === carId) ?? drivenCar(carId)
      if (!c) return false
      c.sirenActive = active
      if (c.thing) c.thing.strobes = active
      if (c.emergency) aiStats.activeEmergency = traffic.filter((t2) => !!(t2.emergency && t2.sirenActive)).length
      return true
    },
    where(carId, out) {
      let c: Car | undefined
      for (let i = 0; i < traffic.length; i++) if (traffic[i].id === carId) { c = traffic[i]; break }
      if (!c) {
        const d = drivenCar(carId), w = d?.thing?.alive ? o.alive.where(d.thing) : null
        if (!d || !w) {
          // (One made where there is no road, `spawnDriven`, on its way to life: where it stands.)
          const p = [...pending.keys()].find((q) => q.id === carId && q.toDrive && !q.road)
          if (!p) return false
          out[0] = p.x; out[1] = p.y; out[2] = p.z; out[3] = p.heading; out[4] = p.v
          return true
        }
        out[0] = w.at[0]; out[1] = w.at[1]; out[2] = w.at[2]; out[3] = Math.atan2(w.front[2], w.front[0]); out[4] = Math.abs(d.thing!.state?.speed ?? 0)
        return true
      }
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.v
      return true
    },
    drive(carId) {
      const c = traffic.find((t) => t.id === carId)
      if (!c || c.racer === undefined || !c.model.motor || c.toDrive || c.thing) return Promise.resolve(null)
      return new Promise<Thing | null>((done) => {
        c.toDrive = done
        const how: Waking = { inside: false, push: [Math.cos(c.heading) * c.v, 0, Math.sin(c.heading) * c.v], asked: performance.now() / 1000, then: (thing) => done(thing) }
        pending.set(c, how)
        void wake(c, how)
      })
    },
    spawnDriven(opts) {
      const m = ready.get(opts.model)
      if (!m?.motor) return null
      const [x, y, z] = opts.at
      if (opts.hidden && lastView && !unseen(x, z, lastView)) return null
      const named = opts.variant !== undefined ? m.variants.findIndex((v) => v.name === opts.variant) : -1
      const seed = ids + 1, v = Math.max(0, opts.speed ?? 0)
      const c: Car = { id: ids++, model: m, paint: named, kind: 'parked', seed, x, y, z, heading: opts.heading, pitch: 0, v, piece: null, shown: '', racer: v, profile: driverProfile(seed, m.kind, opts.emergency) }
      if (opts.emergency) { c.emergency = opts.emergency; c.sirenActive = true }
      mark(BODY_SPAWN)
      const body = new Promise<Thing | null>((done) => {
        c.toDrive = done
        const how: Waking = { inside: false, push: [Math.cos(c.heading) * v, 0, Math.sin(c.heading) * v], asked: performance.now() / 1000, then: (thing) => done(thing) }
        pending.set(c, how)
        void wake(c, how)
      })
      return { id: c.id, body }
    },
    release(carId) {
      const c = drivenCar(carId)
      if (!c) return false
      c.driven = false; c.toDrive = undefined; c.thrown = true; c.crashed = simTime; c.going = undefined
      if (c.thing) { c.thing.parked = true; c.thing.strobes = false }
      return true
    },
    remove(carId) {
      const i = traffic.findIndex((t) => t.id === carId)
      if (i < 0) {
        const d = drivenCar(carId) ?? [...pending.keys()].find((p) => p.id === carId && p.toDrive)
        if (!d) return false
        if (!d.driven) { d.evicted = true; pending.delete(d); d.toDrive?.(null); d.toDrive = undefined; hide(d); return true }
        if (d.thing) { carByThing.delete(d.thing); o.alive.vanish(d.thing) }
        d.thing = null; d.driven = false; d.toDrive = undefined; d.landing = false; d.then = undefined
        living.delete(d); hide(d)
        return true
      }
      const c = traffic[i]
      // (One on its way to being driven goes no further.)
      if (c.toDrive) { c.evicted = true; pending.delete(c); c.toDrive(null); c.toDrive = undefined }
      letGo(c); hide(c); traffic.splice(i, 1)
      if (c.emergency) aiStats.activeEmergency = traffic.filter((t2) => !!(t2.emergency && t2.sirenActive)).length
      return true
    },
    get nearMissCues() { return nearMissCues },
    get rng() { return rng },
    set rng(v: number) { if (Number.isInteger(v) && v !== 0) rng = v | 0 },
    cable(x, z) {
      let best: { in: number; near: number } | null = null
      const t = o.clock()
      for (const l of lines) {
        // The nearest point of the line, then when each of its cars is there.
        let at = 0, near = Infinity
        for (let s = 0; s <= l.len; s += 20) { along(l.p, l.cum, s, P); const d = Math.hypot(P.x - x, P.z - z); if (d < near) { near = d; at = s } }
        // When each car that has left or leaves in the next while comes there, by its timetable.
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
    get debug() {
      const tracked = new Set<Car>([...parked.values(), ...traffic, ...depotCars, ...cables, ...trams, ...pending.keys(), ...showcase, ...living])
      let orphanedDrawn = 0
      for (const c of drawn) if (!tracked.has(c)) orphanedDrawn++
      return { laps: Object.fromEntries(Object.entries(laps).map(([k, v]) => [k, Math.round(v * 100) / 100])), pending: [...pending.keys()].map((c) => ({ name: carName(c.model, c.paint), waking: !!c.waking, thing: !!c.thing })), living: living.size, parked: parked.size, drawn: drawn.size, orphanedDrawn, takenSlots: takenSlots.size, heldSquares: [...squareRecords.keys()], wakeLag, reactive: { sentAway: sentAwayStat, raceWrecks: raceWrecksStat, raceWreckShoves, raceWrecksCleared, broke: brokeStat, crashes: crashCountStat, nearMisses: nearMissCountStat, hornResponses: hornResponsesStat, crashLiving: activeCrashLiving() }, faces: [...faces.entries()].map(([k, v]) => `${k}:${v === 'asked' ? 'asked' : 'made'}`), asking }
    },
    get red() { return shown.filter((p) => { const q = p as { sig?: number; cdx?: number; cdz?: number }; return q.sig && lightFor(junctionOf(q.sig), q.cdx!, q.cdz!, o.clock()) === 'red' }).map((p) => { const q = p as { sig?: number; cdx?: number; cdz?: number }, j = junctionOf(q.sig!); return { seed: p.seed, node: q.sig, u: Math.round(cycleAt(j, o.clock())), phase: phaseOf(j, q.cdx!, q.cdz!), axis: [j.ax, j.az].map((v) => Math.round(v * 100) / 100), dir: [q.cdx!, q.cdz!].map((v) => Math.round(v * 100) / 100), at: [Math.round(p.at[0]), Math.round(p.at[2])], jat: [Math.round(j.x), Math.round(j.z)] } }) },
    lineup(at, heading = 0, gap = 22) {
      for (const c of showcase) hide(c)
      showcase.length = 0
      if (!at) return []
      let along = 0
      const fx = Math.cos(heading), fz = Math.sin(heading), lx = fz, lz = -fx
      for (const m of library.map((c) => ready.get(c.id)).filter((m): m is Model => !!m)) {
        const c: Car = { id: ids++, model: m, paint: -1, kind: 'parked', seed: ids, x: at[0] + lx * (along + m.wide / 2) - fx * m.long / 2, y: 0, z: at[1] + lz * (along + m.wide / 2) - fz * m.long / 2, heading, pitch: 0, v: 0, piece: null, shown: '' }
        settle(c); showcase.push(c); along += m.wide + gap
      }
      return showcase.map((c) => c.model.name)
    },
    get pictured() { const carry = [...ready.values()].filter((m) => m.detail); return { carry: carry.map((m) => m.id), held: carry.filter((m) => m.detailId).map((m) => m.id) } },
    get lod() { return lastLod },
    trace(seed: number, times: number[]) {
      return walkGraph.trace(seed, times, o.hour(), o.rain())
    },
    audit(seconds) {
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
            // (The moment it goes past the line: one standing at it has not crossed.)
            while (lo < hi) { const m = (lo + hi) >> 1; if (tt[m] <= L.s) lo = m + 1; else hi = m }
            const light = lightFor(junctionOf(L.node), L.dx, L.dz, t0 + lo * STEP)
            crossings++; if (light === 'red') { red++; if (redAt.length < 4) redAt.push({ s: Math.round(L.s), len: Math.round(l.len), left: ((t0 % CYCLE) + CYCLE) % CYCLE, at: lo * STEP, u: Math.round(cycleAt(junctionOf(L.node), t0 + lo * STEP)), before: Array.from(tt.slice(Math.max(0, lo - 12), lo + 2)).map((v) => Math.round(v)), done: lightsDone.has(l), fresh: (() => { const kept = timetables.get(l)?.get(((t0 % CYCLE) + CYCLE) % CYCLE); timetables.get(l)?.delete(((t0 % CYCLE) + CYCLE) % CYCLE); const f = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE); if (kept) timetables.get(l)!.set(((t0 % CYCLE) + CYCLE) % CYCLE, kept); let i = 0; while (i < f.length - 1 && f[i] <= L.s) i++; return lightFor(junctionOf(L.node), L.dx, L.dz, t0 + i * STEP) })(), lights: lights.filter((M) => Math.abs(M.s - L.s) < 500).map((M) => Math.round(M.s)) }) } if (light === 'amber') amber++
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
    rules: {
      get yieldLeft() { return yieldLeft }, set yieldLeft(v: boolean) { yieldLeft = v },
      get cableLights() { return cableLights }, set cableLights(v: boolean) { cableLights = v; timetables.clear(); cableBases.clear() },
    },
    get onNearMiss() { return nearMissCb },
    set onNearMiss(fn: ((info: NearMiss) => void) | undefined) { nearMissCb = fn },
    get enabled() { return on },
    set enabled(v: boolean) { on = v; if (v) begin(); else { dropCue(); o.onEmergencySiren?.(null); o.onWaymoNear?.(null) } },
    prewarm() { begin(); prewarm() },
    warmAt(x: number, z: number) {
      pendingWarm = [x, 0, z]
      begin()
      wanted(pendingWarm)
    },
    lights(sink) {
      if (!on) return
      const nowSec = simTime
      // A mesh car's model knows where its lamps are (#961, its mask map): its beams start there.
      const husk = huskStreet()
      const emitList = (list: readonly Car[]) => {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]
          if (c.thing && !c.landing) continue
          if (c.emergency && c.sirenActive) {
            emitEmergencyFlashers(sink, {
              x: c.x, y: c.y, z: c.z, heading: c.heading, height: c.model.size[1],
              emergency: c.emergency, sirenActive: c.sirenActive, seed: c.seed,
            }, simTime)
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
      // A driven police car (`drive`) is drawn as its body: its flashers go where that is.
      for (const c of living) {
        if (!c.driven || !c.emergency || !c.sirenActive || !c.thing?.alive || c.landing) continue
        const w = o.alive.where(c.thing)
        if (!w) continue
        emitEmergencyFlashers(sink, { x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], heading: Math.atan2(w.front[2], w.front[0]), height: c.model.size[1], emergency: c.emergency, sirenActive: true, seed: c.seed }, simTime, c.emergency === 'police')
      }
      emitList(traffic)
      emitList(depotCars)
      emitList(trams)
      emitList(cables)
    },
    get ms() { return ms + peopleMs },
    get ingestErrors() { return ingestErrors },
    get squares() { return squares.size },
    get ready() { return roads.size > 0 && ready.size > 0 && robotaxiModels.size === ROBOTAXI_SERVICES.length },
    get progress() { return roads.size + ready.size + robotaxiModels.size },
    carOfThing(thingId) {
      for (const c of living) if (c.thing?.id === thingId) return { id: c.id, kind: c.kind, ...(c.emergency ? { emergency: c.emergency } : {}) }
      return null
    },
    entryTargetForThing(thing) {
      const c = carByThing.get(thing)
      if (!c || c.thing !== thing) return null
      return makeEntryTarget(c, c.driven || c.seated ? 'traffic' : 'parked')
    },
    raycast(from, dir, maxDist) {
      if (!on || !Number.isFinite(maxDist) || maxDist <= 0) return null
      const lenD = Math.hypot(dir[0], dir[1], dir[2])
      if (!Number.isFinite(lenD) || lenD < 1e-12) return null
      const dx = dir[0] / lenD, dy = dir[1] / lenD, dz = dir[2] / lenD
      const unitDir: [number, number, number] = [dx, dy, dz]
      let best = maxDist
      let hit: StreetCarHit | null = null
      const check = (c: Car) => {
        if (c.evicted || (c.thing && !c.landing)) return
        const sy = c.model.size[1]
        const boundR = 0.5 * Math.hypot(c.model.size[0], sy, c.model.size[2]) + 1
        const cx = c.x - from[0], cy = c.y + sy * 0.5 - from[1], cz = c.z - from[2]
        const along = cx * dx + cy * dy + cz * dz
        if (along < -boundR || along > best + boundR) return
        if (cx * cx + cy * cy + cz * cz - along * along > boundR * boundR) return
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
      for (const c of parked.values()) check(c)
      for (let i = 0; i < traffic.length; i++) check(traffic[i])
      for (let i = 0; i < depotCars.length; i++) check(depotCars[i])
      for (let i = 0; i < cables.length; i++) check(cables[i])
      for (let i = 0; i < trams.length; i++) check(trams[i])
      for (let i = 0; i < showcase.length; i++) check(showcase[i])
      for (const c of pending.keys()) check(c)
      return hit
    },
    hitCar(carId, at, dir, weapon, normal) {
      let c: Car | null = null
      for (const p of parked.values()) if (p.id === carId) { c = p; break }
      if (!c) for (let i = 0; i < traffic.length; i++) if (traffic[i].id === carId) { c = traffic[i]; break }
      if (!c) for (let i = 0; i < depotCars.length; i++) if (depotCars[i].id === carId) { c = depotCars[i]; break }
      if (!c) for (let i = 0; i < cables.length; i++) if (cables[i].id === carId) { c = cables[i]; break }
      if (!c) for (let i = 0; i < trams.length; i++) if (trams[i].id === carId) { c = trams[i]; break }
      if (!c) for (let i = 0; i < showcase.length; i++) if (showcase[i].id === carId) { c = showcase[i]; break }
      if (!c) for (const p of pending.keys()) if (p.id === carId) { c = p; break }
      if (!c) for (const l of living) if (l.id === carId) { c = l; break }
      if (!c || c.evicted) return false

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

      if (c.thing?.alive) {
        o.alive.hit(c.thing, hitAt, norm, hitSpeed, hitPush)
        if (isHeavy) o.alive.kick(c.thing, [d[0] * pushSpeed, pushUp, d[2] * pushSpeed])
        c.thrown = true
        c.crashed = c.crashed ?? simTime
        if (c.slot !== undefined) releaseParkedSlot(c, true)
        o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: false, thingId: c.thing.id })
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
        if (di >= 0) { depotCars.splice(di, 1); c.depot = undefined; c.kind = 'parked' }
        const si = showcase.indexOf(c)
        if (si >= 0) showcase.splice(si, 1)
        c.rtStuck = undefined
        releaseParkedSlot(c, true)
        c.crashed = simTime
        c.thrown = true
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
    },
  }
  return self
}

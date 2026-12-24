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
} from '../../../engine/runtime/place-manifest.ts'
import { DEVICE } from '../../../engine/page/bay.ts'
import type { VehicleHandle, PedHandle, StreetPlaceConfig, StreetPlaceInput, VehicleLifecycleKind, Ring, Model } from '../../../engine/page/street-api.ts'
export type * from '../../../engine/page/street-api.ts'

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

// ── Shared Simulation Constants ──────────────────────────────────────────────

export const TRAFFIC = [0.15, 0.1, 0.07, 0.07, 0.1, 0.25, 0.55, 0.9, 1, 0.85, 0.75, 0.8, 0.85, 0.8, 0.8, 0.85, 0.95, 1, 1, 0.85, 0.65, 0.5, 0.35, 0.22] as const
export const DRAWN = 3600
export const DRIVEN = 2600
export const PARKED = DEVICE === 'phone' ? 2200 : 2800
export const CURVE = 60
/** How far a car is drawn, in cells (160 m off a phone). */
export const CAR_DRAWN = DEVICE === 'phone' ? 1400 : 1600
/**
 * Whether a vehicle `d` cells off is near enough to draw (`most`), with a tenth more for one already drawn: one that keeps
 * pace with the player at the line blinked in and out of a clear view, up to five times a minute (#1924).
 */
export const nearEnough = (d: number, most: number, drawn: boolean): boolean => d < (drawn ? most * 1.1 : most)
export const TRANSIT_DRAWN = DEVICE === 'phone' ? 2000 : 2400
export const BROADWAY_BORE_WAY = 8921175
export const TRAFFIC_DRIVEN = DEVICE === 'phone' ? 1450 : DRIVEN
export const HOLD_SEEN = 4000
export const LINE_LAYER = 120
export const TRAFFIC_DRAWN = DEVICE === 'phone' ? 1500 : DRAWN
export const TRAFFIC_RETIRE = DEVICE === 'phone' ? 1750 : DRIVEN * 1.25
/** Cells of one lane to each car on the player's street at the busiest hour: 32 m, room to steer through. */
export const AHEAD_APART = 320
/** The share of that by the road's class: service, residential, tertiary, secondary, primary, motorway. */
export const AHEAD_SHARE = [0.25, 0.6, 1, 1, 1, 0.5] as const
/** The least between two cars put on that street, along it: in one lane, and in lanes side by side (so two never make a wall). */
export const AHEAD_LANE_GAP = 240
export const AHEAD_SIDE_GAP = 110
/** The most cars it is kept at each way, whatever its lanes: they come out of the same count as the rest. */
export const AHEAD_MOST = 8
/** A car may join it in plain sight only from where cars are not drawn yet (`CAR_DRAWN`), and short of where they are let go. */
export const AHEAD_FROM = CAR_DRAWN + 100
export const AHEAD_TO = TRAFFIC_RETIRE - 100
/** Behind the player, out of view, those that will pass them join between these. */
export const BEHIND_FROM = 800
export const BEHIND_TO = 1500
/** A player this fast (cells/s) is not caught up with from behind: who drives their way then joins ahead too. */
export const AHEAD_FAST = 60
/** The first cars leave this much of the street before the player clear, for a car to be taken out into it. */
export const AHEAD_CLEAR = 300
/** A street where this many cars stand (for longer than `AHEAD_QUEUE_S`) is sent no more until they are through. */
export const AHEAD_QUEUE = 3
export const AHEAD_QUEUE_S = 5
/** A one-way street that leads away is sent cars by the crossing behind the player while fewer than this many are past it
 * and no further than `TURN_IN_REACH` before the player, or about to turn in there. */
export const TURN_IN = 4
export const TURN_IN_REACH = 800
/** How far up the side street from that crossing they start. */
export const TURN_IN_FROM = 300
export const TURN_IN_TO = 900
/** How long the first cars wait for the map's squares about the player (ms): past it they come with what is there. */
export const FILL_WAIT_MS = 4000
/** The first cars are made at most this many a frame, and this many places tried: all sixty at once held a frame up for 4 to 14 ms. */
export const FILL_CARS = 8
export const FILL_TRIES = 40
/** The bus lines are laid over the roads that are in at most this many of their roads a frame: all of the city's took 10 to 23 ms at once. */
export const ROUTE_KEYS = 2500
/** An eye this far over the player's feet is still coming down to them: where it looks says nothing of their street. */
export const LANDING_OVER = 100
/** And no further to the side of them than this: a body further off was left elsewhere. The last swing starts 350 m to the side. */
export const LANDING_SIDE = 4500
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
/** Cells between a stopped car's nose and the lanes that cross in front of it, on top of the gap it leaves by itself. */
export const LINE_CLEAR = 4
export const TRAM_TRACK_HALF = 16
export const CABLE_TRACK_HALF = 15
export const GRID_ROW = 90
export const GRID_END = 60
export const GRID_HALF_L = 26
export const GRID_HALF_W = 12.5
/** Half a kerbside parking slot's car, in cells: 4.6 m by 1.9 m. */
export const SLOT_HALF_L = 23
export const SLOT_HALF_W = 9.5
export const ASPHALT_TOP = 6
/** What the core lays a pavement in (`top_at`): concrete in its own grey. A road's concrete and a yard's are other greys, so all of it is asked. */
export const PAVEMENT_TOP = 1543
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

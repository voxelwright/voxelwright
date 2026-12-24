import type { View } from '../../../engine/page/march.ts'
import type { Shock } from '../../../engine/page/residents.ts'
import type { EvaluatedPedestrian } from '../../../engine/sf-walks.mjs'
import type { CarThreat, RollingCar, RollingCarYield } from '../../../engine/page/vehicle-pedestrian.ts'
import type { PedestrianNearMissCue } from '../../../engine/page/traffic-ai.ts'
import type { ActiveThreat, Car, EjectedDriver, PanicRole, StreetOptions } from './types.ts'
import type { PedTable, PedMode } from './peds.ts'
import type { StreetWorldGraph } from './world-graph.ts'
import type { PedObstacles, bodySeparation } from './ped-obstacles.ts'
import type { PedFlow } from './ped-flow.ts'

export interface PedSystemHooks {
  isEnabled: () => boolean
  begin: () => void
  getSimTime: () => number
  getTraffic: () => readonly Car[]
  getDepotCars: () => readonly Car[]
  getTrams: () => readonly Car[]
  getCables: () => readonly Car[]
  getParked: () => Iterable<Car>
  getLiving: () => Iterable<Car>
  getEjectedDrivers: () => readonly EjectedDriver[]
  getCrashShocks: () => readonly Shock[]
  getHornPulse: () => { x: number; y: number; z: number; fx: number; fz: number; t: number } | null
  clearHornPulse: () => void
  getNearMissCues: () => readonly PedestrianNearMissCue[]
  /** Whether this frame steps the walkers; in the others they go on as they went. */
  walkersStep(): boolean
}

/** They are back with their route this near its pace (cells a second) and its place (cells). Until then their steps are timed
 * to how fast they go. */
export const OFF_PACE = 2, BACK_WITHIN = 4

export interface PedPrep {
  ev: EvaluatedPedestrian
  slot: number
  x: number
  y: number
  z: number
  yaw: number
  nomX: number
  nomZ: number
  prefVx: number
  prefVz: number
  maxSpeed: number
  flags: number
  mode: PedMode
  panicRole: PanicRole | null
  panicThreat: ActiveThreat | null
  panicEnv: number
  crouched: boolean
  rainSheltered: boolean
  carYield: RollingCarYield | null
  threat: CarThreat | null
  hornFlinch: number
  hornTurn: number
  hornToward: number
  hornGlance: number
  rtReact: { car: Car; env: number; toward: number; dist: number } | null
  shockDown: number
  movedSpeed: number
  /** Down in the road, or getting up off it. */
  lies: boolean
}

/** Whose route waits, and since when on it: for a stuck car they watch, or (`car` null) while they are down in the road. */
export interface RouteHold { car: number | null; when: number; seen: number; left?: number; gather?: { path: [number, number][]; dist: number } }

/** One folk pass. Persistent slots and world queries are borrowed, solver inputs and counts belong to this pass. */
export interface PedFrame {
  o: StreetOptions
  graph: StreetWorldGraph
  pedTable: PedTable
  obstacles: PedObstacles
  flow: PedFlow
  held: Map<number, { x: number; z: number; at: number }>
  watching: Map<number, RouteHold>
  eye: View['eye']
  bodies: ReturnType<StreetOptions['bodies']>
  settled: ReturnType<NonNullable<StreetOptions['settled']>>
  separateFromBodies: ReturnType<typeof bodySeparation>

  t: number
  seconds: number
  dt: number
  simTime: number
  prevFolkClock: number
  prevSeconds: number
  pausedGap: boolean
  rewound: boolean
  folkPass: number
  rain: number
  activeThreats: readonly ActiveThreat[]
  activeHorn: ReturnType<PedSystemHooks['getHornPulse']>
  nearMissCues: readonly PedestrianNearMissCue[]
  stuckRT: readonly Car[]
  rollingCars: RollingCar[]
  fastCars: boolean

  wasmRvo: boolean
  rvoDt: number
  cap: number
  maxRvoPeds: number
  preps: PedPrep[]
  rvoIndices: number[]
  panicCounts: Record<PanicRole, number>
  rainShelteredNow: number
}

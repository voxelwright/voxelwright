// Data-Oriented Pedestrian & Crowd Simulation System (`PedSystem`) (#1497 Unit 2).
// Backed by `PedTable` SoA storage + `SpatialHashGrid` (eliminates O(N^2) ped-ped
// separation and O(N_ped * N_car) vehicle-box collision scans) and scaled by
// `PlaceManifest.activityProfile.pedestrianDensity`.
import { DEVICE } from '../../../engine/page/bay.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Person } from '../../../engine/page/people.ts'
import { chance, type Shock } from '../../../engine/page/residents.ts'
import { createNavWarm, warmNav, WARM_TILES, WARM_TILES_PHONE } from '../../../engine/page/nav-warm.ts'
import { DEFAULT_RING_CAPS, REACH, RING2_RADIUS, RING3_RADIUS, type EvaluatedPedestrian, type LodStats } from '../../../engine/sf-walks.mjs'
import { NAMED as NAMED_MOVES } from '../../../engine/page/moves.ts'
import { wasmView } from '../../../engine/page/wasm.ts'
import {
  carThreatFlinch,
  evaluateCarThreat,
  evaluateRollingCarYield,
  goesItsOwnWay,
  ROLL_YIELD_MAX_SPEED,
  rollingCarOf,
  vehicleBoxCenter,
  type CarThreat,
  type RollingCar,
  type RollingCarYield,
} from '../../../engine/page/vehicle-pedestrian.ts'
import { SF_SPECIALIST_SKINS } from '../../../engine/page/sf-resident-roster.ts'
import { DRIVER_RECOVERY_SECONDS, DRIVER_RISE_SECONDS, DRIVER_STUMBLE_SECONDS, driverFooting, driverLanding, seatTransfer } from '../../../engine/page/car-entry.ts'
import type { PedestrianNearMissCue } from '../../../engine/page/traffic-ai.ts'
import {
  CROWD_FLAGS,
  CROWD_FLAG_IGNORE_WORLD,
  CROWD_FLAG_STATIC,
  CROWD_MAX_SPEED,
  CROWD_POS_X,
  CROWD_POS_Y,
  CROWD_POS_Z,
  CROWD_PREF_VX,
  CROWD_PREF_VZ,
  CROWD_RADIUS,
  CROWD_VEL_X,
  CROWD_VEL_Z,
  PED_RVO_RADIUS,
  SETTLED_APART,
  ease,
  mix,
  scaledRingCaps,
  type ActiveThreat,
  type Car,
  type CrowdAiStats,
  type EjectedDriver,
  type Model,
  type PanicRole,
  type PedCarBox,
  type StreetOptions,
  type StreetPlaceConfig,
  type TrafficDriverCabin,
} from './types.ts'
import { followed, trafficDriverCabin, trafficDriverSeed } from './geometry.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import { PedTable, PF_CROUCHED, PF_HAS_PANIC_AT, PF_HAS_YIELD_UNTIL, type PedMode } from './peds.ts'
import {
  isDriven,
  isEvicted,
  isLanding,
  isThrown,
  vehicleRtStuckOf,
  vehicleThingOf,
  type VehicleTable,
} from './vehicles.ts'
import { rotate, turnOf, type StreetModelsRender } from './models-render.ts'
import type { StreetWorldGraph } from './world-graph.ts'

/** Pre-impact threat readability (#1812): stepping out of a brisk oncoming car's path raises a defensive flinch,
 * a fast close shave within 0.5 m (`sideGap < 5` cells) at `>= 2.8 m/s` flinches mildly, and calm passing cars
 * (slow crawl or safe lateral clearance) stay at a glance only (`0`). */
export function carYieldFlinch(cy: Pick<RollingCarYield, 'action' | 'urgency' | 'sideGap' | 'speed'> | null): number {
  if (!cy) return 0
  if (cy.action === 'step') {
    return cy.speed >= 20 && cy.urgency > 0.30 && cy.sideGap < 6 ? Math.min(0.85, 0.38 + cy.urgency * 0.50) : 0
  }
  if (cy.sideGap < 5 && cy.speed >= 28 && cy.urgency > 0.65) {
    const closeness = 1 - Math.max(0, cy.sideGap) / 5
    return Math.min(0.62, (cy.urgency - 0.65) * 1.45 * closeness)
  }
  return 0
}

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
}

const AWNING_DIRS: readonly (readonly [number, number])[] = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707],
]
const YIELD_PROBE_DISTS = [6, 12, 18, 24] as const
const YIELD_ROUTE_PULL_PER_S = 3.2
/** How fast somebody turns to a car, and to get out of its way (radians a second). */
const YIELD_TURN = 5, ESCAPE_TURN = 12
/** How fast somebody walking comes round to the way they go (radians a second). */
const WALK_TURN = 8
/** Up off the road they walk the way they face and come round to their route as they go: how fast they turn (radians a
 * second), how long until they are at their pace (seconds), and the least of it they keep while they turn about. */
const SETS_OFF_TURN = 2.6, SETS_OFF_IN = 0.5, SETS_OFF_LEAST = 0.45
/** This near the way they go (radians) they are on it, or after this long (seconds) whatever is in the way. */
const SET_OFF = 0.12, SETS_OFF_MOST = 3
/** How fast the height somebody near is told at may change where they stand (cells a second), and by half their own pace more. */
const STEPS_UP = 4
/** They are back with their route this near its pace (cells a second) and its place (cells). Until then their steps are timed
 * to how fast they go. */
const OFF_PACE = 2, BACK_WITHIN = 4
/** A place their route waits at that a car stands on: this near (cells), in the middle of it or not, is there. */
const STOP_TAKEN = 28
/** How far round the head goes to watch a car without the body (radians). */
const NECK = 1.1
/** How far round somebody down in the road others walk (cells). */
const LIES_RADIUS = 6
const NOBODY_SETTLED: readonly { readonly at: readonly [number, number, number] }[] = []
const DRIVE_MOVE = { move: NAMED_MOVES.drive, t: 10 } as const

export function pedCarBoxPen(b: PedCarBox, px: number, py: number, pz: number, radius: number): number {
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

interface PedPrep {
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
  glance: number
  rvoSlot: number
  movedSpeed: number
  /** Down in the road, or getting up off it. */
  lies: boolean
}

/** How much faster than others someone goes along their route until they are where they would have been: after watching
 * a stuck car, and after they were knocked down. */
const WATCHED_CATCH_UP = 1.7, LAY_CATCH_UP = 1.2

/** Whose route waits, and since when on it: for a stuck car they watch, or (`car` null) while they are down in the road. */
interface RouteHold { car: number | null; when: number; seen: number; left?: number; gather?: { path: [number, number][]; dist: number } }

/** Advances or pauses a held route's clock without rewinding accumulated recovery progress on shock. */
export function advanceWatchTime(
  watch: RouteHold,
  t: number,
  baseTime: number,
  seconds: number,
  startled: boolean,
  stillStuck: boolean,
): { rt: number; deleteWatch: boolean } {
  if (t < watch.when) return { rt: baseTime, deleteWatch: true }
  // Time wound back to before they went on again: they wait there still.
  if (watch.left !== undefined && t < watch.left) watch.left = undefined
  const pace = watch.car === null ? LAY_CATCH_UP : WATCHED_CATCH_UP
  const currentRt = watch.left === undefined
    ? watch.when
    : Math.min(baseTime, watch.when + (t - watch.left) * pace)
  if (startled) {
    // Preserve any accumulated recovery progress before pausing again on shock/flinch.
    watch.when = Math.min(baseTime, currentRt)
    watch.left = undefined
    watch.seen = seconds
    return { rt: watch.when, deleteWatch: false }
  }
  if (!stillStuck) watch.left ??= t
  const rt = watch.left === undefined ? watch.when : Math.min(baseTime, watch.when + (t - watch.left) * pace)
  if (watch.left !== undefined && rt >= t) return { rt, deleteWatch: true }
  watch.seen = seconds
  return { rt, deleteWatch: false }
}

export function createPedSystem(
  o: StreetOptions,
  placeConfig: StreetPlaceConfig,
  vehicles: VehicleTable,
  graph: StreetWorldGraph,
  render: StreetModelsRender,
  hooks: PedSystemHooks,
) {
  const pedTable = new PedTable(256)
  // Spatial hash grids: eliminate O(N^2) ped-ped separation & O(N_ped * N_car) vehicle OBB checks.
  const pedGrid = new SpatialHashGrid(16, 1024, 512, 512)
  const pedCarGrid = new SpatialHashGrid(64, 1024, 512, 512)
  const pedQueryScratch: number[] = []
  const carQueryScratch: number[] = []
  const carEscapeQueryScratch: number[] = []
  const depenCarQueryScratch: number[] = []

  const pedCarBoxes: PedCarBox[] = []
  /** Cars that knock people down at the speed they go, so that nobody steps out of their way as out of a standing car's. */
  const pedCarsFast: PedCarBox[] = []
  /** How the player's car and the one they left go over the ground, sideways too. */
  const carGoes = new WeakMap<object, NonNullable<Car['going']> & { own?: boolean }>()
  const shown: Person[] = []
  const held = new Map<number, { x: number; z: number; at: number }>()
  const watching = new Map<number, RouteHold>()
  const awningCache = new Map<number, { x: number; z: number; y: number } | null>()
  const propPush: [number, number, number] = [0, 0, 0]
  const crossing: [number, number, number][] = []
  const nearPeds: [number, number][] = []
  const navWarm = createNavWarm()

  let lastFlowSig = '', lastFlowRefresh = -99, flowSpansActive = 0, flowFrames = 0, lastAwningShockLen = 0
  let lastSeconds = 0, lastFolkClock = 0, hasFolkStep = false, folkPass = 0
  let macroAt = -99, macroRing3 = 0
  let lastCrowdShout = -99, crowdShoutsStat = 0, rtFilmersStat = 0, rtYellersStat = 0
  let peopleMs = 0

  const ringCaps = scaledRingCaps(DEFAULT_RING_CAPS, placeConfig.pedestrianDensity)
  let lastLod: LodStats = { ring1: 0, ring2: 0, ring3: 0, total: 0, capped: 0, suppressedTaken: 0, caps: { ...ringCaps } }
  const crowdStats: CrowdAiStats = {
    rvoAgents: 0,
    rvoStepMs: 0,
    flowActive: false,
    panicRoles: { flee: 0, shelter: 0, film: 0, glance: 0 },
    rainSheltered: 0,
  }

  const driverCabins = new WeakMap<Model, TrafficDriverCabin | null>()
  const driverCabinOf = (m: Model): TrafficDriverCabin | null => {
    let cab = driverCabins.get(m)
    if (cab === undefined) {
      cab = trafficDriverCabin(m)
      driverCabins.set(m, cab)
    }
    return cab
  }

  const hasWasmCrowd = (): boolean => !!(o.land.memory && o.land.crowd_step && o.land.crowd_agents_ptr)
  const hasWasmFlow = (): boolean => !!(o.land.memory && o.land.nav_flow_clear && o.land.nav_flow_add_threat && o.land.nav_flow_build && o.land.nav_flow_sample && o.land.nav_flow_vec_ptr)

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

  const hasAwningAt = (cx: number, cz: number, baseY: number): number | null => {
    const ix = Math.round(cx), iz = Math.round(cz), fy = graph.feetAt(ix, iz)
    if (Math.abs(fy - baseY) > 10) return null
    for (const [ox, oz] of [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3]] as const) {
      if (o.land.world_kind(ix + ox, fy + 4, iz + oz) !== 0 || o.land.world_kind(ix + ox, fy + 14, iz + oz) !== 0) return null
    }
    for (let oy = 20; oy <= 56; oy += 4) {
      if (o.land.world_kind(ix, fy + oy, iz) !== 0) return fy
    }
    return null
  }

  const probeYieldClearance = (sx: number, sy: number, sz: number, rx: number, rz: number, sign: 1 | -1): number => {
    let clear = 0
    for (let i = 0; i < YIELD_PROBE_DISTS.length; i++) {
      const d = YIELD_PROBE_DISTS[i]
      const px = sx + rx * sign * d, pz = sz + rz * sign * d
      const ix = Math.round(px), iz = Math.round(pz)
      const g = graph.groundAt(ix, iz)
      if (!Number.isFinite(g) || g <= -25) break
      const fy = graph.surfaceFoot(o.land.feet_at(ix, iz), g)
      if (fy <= -25 || Math.abs(fy - sy) > 10) break
      if (o.land.world_kind(ix, fy + 6, iz) !== 0 || o.land.world_kind(ix, fy + 14, iz) !== 0) break
      if (o.pushOutProps?.(px, fy, pz, PED_RVO_RADIUS - 0.5, propPush)) break
      clear = d
    }
    return clear
  }

  /** Whether they can see a car from where they stand: one of its corners, past walls, decks and the brow of a hill. */
  const seesCar = (x: number, y: number, z: number, c: RollingCar): boolean => {
    const { world_los } = o.land
    if (!world_los) return true
    const front = (side: number): readonly [number, number, number] => [c.cx + c.mx * c.hl - c.mz * c.hw * side, c.cy + (c.climb ?? 0) * c.hl + 9, c.cz + c.mz * c.hl + c.mx * c.hw * side]
    for (const at of c.seen ?? [front(-0.8), front(0.8)]) {
      if (world_los(x, y + 15, z, at[0], at[1], at[2])) return true
    }
    return false
  }

  const findAwningNear = (bx: number, by: number, bz: number): { x: number; z: number; y: number } | null => {
    const gx = Math.floor(bx / 16), gz = Math.floor(bz / 16)
    const key = gx * 100003 + gz
    const cached = awningCache.get(key)
    if (cached !== undefined) return cached
    const here = !graph.inLane(bx, bz, 6) ? hasAwningAt(bx, bz, by) : null
    if (here !== null) {
      const hit = { x: bx, z: bz, y: here }
      awningCache.set(key, hit)
      return hit
    }
    let best: { x: number; z: number; y: number } | null = null
    for (let r = 8; r <= 72 && !best; r += 8) {
      for (let i = 0; i < AWNING_DIRS.length; i++) {
        const tx = Math.round(bx + AWNING_DIRS[i][0] * r), tz = Math.round(bz + AWNING_DIRS[i][1] * r)
        if (graph.inLane(tx, tz, 6)) continue
        const fy = hasAwningAt(tx, tz, by)
        if (fy !== null) { best = { x: tx, z: tz, y: fy }; break }
      }
    }
    if (awningCache.size > 256) awningCache.clear()
    awningCache.set(key, best)
    return best
  }

  const syncPanicFlow = (eye: readonly number[], t: number): ActiveThreat[] => {
    const active: ActiveThreat[] = []
    const crashShocks = hooks.getCrashShocks()
    for (let i = o.shocks.length - 1; i >= 0; i--) {
      const s = o.shocks[i]
      const gunshot = s.kind === 'gunshot'
      const maxAge = gunshot ? 18 : 28
      const age = t - s.t
      if (age < 0 || age > maxAge) continue
      if (Math.hypot(s.at[0] - eye[0], s.at[2] - eye[2]) > 900) continue
      const radius = gunshot ? Math.max(150, Math.min(340, s.radius * 7 + 120)) : Math.max(150, Math.min(300, s.radius * 3.8 + 110))
      active.push({ x: s.at[0], y: s.at[1], z: s.at[2], radius, age, maxAge, crash: false, gunshot })
      if (active.length >= 6) break
    }
    for (let i = crashShocks.length - 1; i >= 0 && active.length < 8; i--) {
      const s = crashShocks[i]
      const age = t - s.t
      if (age < 0 || age > 14) continue
      if (Math.hypot(s.at[0] - eye[0], s.at[2] - eye[2]) > 700) continue
      active.push({ x: s.at[0], y: s.at[1], z: s.at[2], radius: Math.max(120, s.radius * 3.2 + 80), age, maxAge: 14, crash: true, gunshot: false })
    }
    if (!active.length) {
      if (lastFlowSig) {
        lastFlowSig = ''
        flowSpansActive = 0
        o.land.nav_flow_clear?.()
      }
      return active
    }
    const sig = active.map((a) => `${Math.round(a.x / 8)},${Math.round(a.z / 8)},${Math.round(a.radius / 8)}`).join('|')
    const wantRefresh = sig !== lastFlowSig || (t - lastFlowRefresh >= 1.0 && flowSpansActive === 0)
    if (hasWasmFlow() && wantRefresh) {
      lastFlowSig = sig
      lastFlowRefresh = t
      o.land.nav_flow_clear!()
      for (const th of active) {
        o.land.nav_bake_area?.(th.x, th.z, 2, 12)
        o.land.nav_flow_add_threat!(th.x, th.y, th.z, th.radius)
      }
      flowSpansActive = o.land.nav_flow_build!()
    }
    if (flowSpansActive > 0) flowFrames++
    return active
  }

  const sampleFlow = (x: number, y: number, z: number, th: ActiveThreat): [number, number] => {
    if (flowSpansActive > 0 && hasWasmFlow()) {
      const ok = o.land.nav_flow_sample!(x, y, z)
      if (ok) {
        const v = wasmView(Float32Array, o.land.memory!, o.land.nav_flow_vec_ptr!(), 2)
        const vx = v[0], vz = v[1]
        if (vx * vx + vz * vz > 0.04) return [vx, vz]
      }
    }
    const dx = x - th.x, dz = z - th.z, d = Math.hypot(dx, dz) || 1
    return [dx / d, dz / d]
  }

  const pedCarPush: [number, number] = [0, 0]
  const pedCarBoxPushOut = (px: number, py: number, pz: number, radius: number): boolean => {
    const count = pedCarGrid.queryRadius(px, pz, radius + 65, carQueryScratch)
    if (count === 0) {
      pedCarPush[0] = 0; pedCarPush[1] = 0
      return false
    }
    let sx = px, sz = pz, hit = false
    const r2 = radius * radius
    for (let qi = 0; qi < count; qi++) {
      const b = pedCarBoxes[carQueryScratch[qi]]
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
    const count = pedCarGrid.queryRadius(px, pz, radius + 65, carQueryScratch)
    let maxP = 0
    for (let qi = 0; qi < count; qi++) {
      const p = pedCarBoxPen(pedCarBoxes[carQueryScratch[qi]], px, py, pz, radius)
      if (p > maxP) maxP = p
    }
    return maxP
  }

  const carAt = (x: number, y: number, z: number, radius: number, seconds = 0): boolean =>
    carIn(pedCarBoxes, x, y, z, radius, seconds) || carIn(pedCarsFast, x, y, z, radius, seconds)
  const carIn = (cars: readonly PedCarBox[], x: number, y: number, z: number, radius: number, seconds: number): boolean => {
    for (const b of cars) {
      // (As if the place came to the car: it goes as it went, no further at a time than the car is wide, as it may slide.)
      const far = Math.hypot(b.vx, b.vz) * seconds, steps = Math.ceil(far / (Math.min(b.hl, b.hw) * 2 || 1))
      for (let k = 0; k <= steps; k++) {
        const s = steps ? (seconds * k) / steps : 0
        if (pedCarBoxPen(b, x - b.vx * s, y, z - b.vz * s, radius) > 0) return true
      }
    }
    return false
  }

  const pedVoxelBlocked = (px: number, fy: number, pz: number, pad = 1.4): boolean => {
    if (o.land.world_ped_blocked) return o.land.world_ped_blocked(px, fy, pz, pad) !== 0
    const ix = Math.round(px), iz = Math.round(pz)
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
    const nfy = graph.surfaceFoot(o.land.feet_at(ix, iz), ng)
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
      const nfy = graph.surfaceFoot(o.land.feet_at(ix, iz), ng)
      if (nfy <= -25 || Math.abs(nfy - prevY) > 10) return false
      if (pedVoxelBlocked(sx, nfy, sz, 1.3)) return false
      if (o.pushOutProps?.(sx, nfy, sz, PED_RVO_RADIUS - 0.6, propPush)) return false
      if (checkCars && pedCarBoxPushOut(sx, nfy, sz, PED_RVO_RADIUS - 0.35)) return false
      prevY = nfy
    }
    return Math.abs(y1 - prevY) <= 12
  }

  const isPedDepenetrationClear = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean => {
    const carR = PED_RVO_RADIUS - 0.35
    const origMax = pedCarMaxPen(x0, y0, z0, carR)
    if (origMax <= 0) return false
    const destMax = pedCarMaxPen(x1, y1, z1, carR)
    if (destMax > 0 && destMax >= origMax - 0.05) return false
    if (!isPedStepClear(x0, y0, z0, x1, y1, z1, false)) return false
    const dist = Math.hypot(x1 - x0, z1 - z0)
    const steps = Math.max(1, Math.ceil(dist / 1.2))
    const midX = (x0 + x1) * 0.5, midZ = (z0 + z1) * 0.5
    const count = pedCarGrid.queryRadius(midX, midZ, dist * 0.5 + carR + 65, depenCarQueryScratch)
    for (let qi = 0; qi < count; qi++) {
      const b = pedCarBoxes[depenCarQueryScratch[qi]]
      const p0 = pedCarBoxPen(b, x0, y0, z0, carR)
      let prevP = p0
      for (let s = 1; s <= steps; s++) {
        const u = s / steps
        const ps = pedCarBoxPen(b, x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, z0 + (z1 - z0) * u, carR)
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

  const folk = (view: View, seconds: number = hasFolkStep ? lastSeconds : hooks.getSimTime()): readonly Person[] => {
    if (!hooks.isEnabled()) { shown.length = 0; return shown }
    hooks.begin()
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
    graph.wanted(eye)

    const traffic = hooks.getTraffic()
    const depotCars = hooks.getDepotCars()
    const trams = hooks.getTrams()
    const cables = hooks.getCables()
    const living = hooks.getLiving()
    const ejectedDrivers = hooks.getEjectedDrivers()
    const nearMissCues = hooks.getNearMissCues()
    const simTime = hooks.getSimTime()

    // Respect PlaceManifest.activityProfile.pedestrianDensity === 0 (e.g. wilderness / sandbox).
    if (placeConfig.pedestrianDensity <= 0) {
      lastLod = { ring1: 0, ring2: 0, ring3: 0, total: 0, capped: 0, suppressedTaken: 0, caps: { 1: 0, 2: 0, 3: 0 } }
      crowdStats.rvoAgents = 0
      crowdStats.rvoStepMs = 0
      crowdStats.flowActive = false
      crowdStats.panicRoles = { flee: 0, shelter: 0, film: 0, glance: 0 }
      crowdStats.rainSheltered = 0
      crossing.length = 0
      nearPeds.length = 0
      // Still emit seated car drivers and ejected drivers even when sidewalk crowds are disabled.
      let n = 0
      n = emitDriversAndEjected(n, eye, seconds, traffic, living, ejectedDrivers)
      shown.length = n
      peopleMs += (performance.now() - t0 - peopleMs) * 0.1
      return shown
    }

    let blastShockCount = 0
    for (let i = 0; i < o.shocks.length; i++) if (o.shocks[i].kind !== 'gunshot') blastShockCount++
    if (blastShockCount !== lastAwningShockLen) {
      awningCache.clear()
      lastAwningShockLen = blastShockCount
    }
    warmNav(o.land, navWarm, eye[0], eye[2], dt, DEVICE === 'phone' ? WARM_TILES_PHONE : WARM_TILES)
    const activeThreats = syncPanicFlow(eye, t)
    const nowPerf = simTime
    const hp = hooks.getHornPulse()
    const activeHorn = hp && nowPerf - hp.t < 2.6 ? hp : null
    if (hp && !activeHorn) hooks.clearHornPulse()

    const stuckRT: Car[] = []
    for (let i = 0; i < traffic.length; i++) {
      const c = traffic[i]
      const rt = vehicleRtStuckOf(c.lifecycle)
      if (rt && nowPerf - rt.at > 0.6 && Math.hypot(c.x - eye[0], c.z - eye[2]) < REACH + 250) stuckRT.push(c)
    }
    const stuckIds = stuckRT.length ? new Set(stuckRT.map((c) => c.id)) : null
    const nearCars: Car[] = []
    if (stuckRT.length) {
      for (let i = 0; i < traffic.length; i++) if (Math.hypot(traffic[i].x - eye[0], traffic[i].z - eye[2]) < 380) nearCars.push(traffic[i])
      for (let i = 0; i < depotCars.length; i++) if (Math.hypot(depotCars[i].x - eye[0], depotCars[i].z - eye[2]) < 380) nearCars.push(depotCars[i])
      for (const c of hooks.getParked()) if (Math.hypot(c.x - eye[0], c.z - eye[2]) < 380) nearCars.push(c)
    }
    const bubblePts: [number, number, number, number][] = []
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
    const bubblePos = (px: number, py: number, pz: number): [number, number] | null => {
      if (bubblePts.length >= 8) return null
      const dx = px - eye[0], dy = py + 23 - eye[1], dz = pz - eye[2]
      const ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
      if (ahead < 18) return null
      const sx = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (ahead * view.tanHalf * 1.78)
      const sy = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (ahead * view.tanHalf)
      if (Math.abs(sx) > 0.88 || Math.abs(sy) > 0.86) return null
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
        for (const h of graph.headsShown) {
          const th = ((h.x - eye[0]) * dx + (h.z - eye[2]) * dz) / l2
          if (th <= 0.04 || th >= 0.96) continue
          const perp = Math.hypot(h.x - (eye[0] + dx * th), h.z - (eye[2] + dz * th))
          if (perp < 11) return null
        }
      }
      if (!rayFree(px, py + 15, pz, 12)) return null
      for (const oy of [20, 26, 32, 38]) {
        for (const ox of [-2, 0, 2]) {
          if (o.land.world_kind(Math.floor(px + view.right[0] * ox), Math.floor(py + oy), Math.floor(pz + view.right[2] * ox)) !== 0) return null
        }
      }
      const pillTall = Math.max(0.038 * 2 * view.tanHalf * ahead, 2.8) * 1.45
      const pillHalfW = Math.max(16, pillTall * 2.5)
      for (const fy of [0.2, 0.8]) {
        const ty = py + 19.5 + pillTall * fy
        for (const fx of [-0.8, 0, 0.8]) {
          const off = pillHalfW * fx
          const tx = px + view.right[0] * off, tz = pz + view.right[2] * off
          if (!rayFree(tx, ty, tz, 22)) return null
        }
        for (const back of [4, 12]) {
          const bx = Math.floor(px + view.forward[0] * back)
          const by = Math.floor(ty + view.forward[1] * back)
          const bz = Math.floor(pz + view.forward[2] * back)
          if (o.land.world_kind(bx, by, bz) !== 0 && o.land.world_kind(bx, by - 12, bz) === 0) return null
        }
      }
      return [sx, sy]
    }

    // Build spatially-indexed nearby vehicle OBBs once per folk() frame (O(1) per-ped lookup via `pedCarGrid`).
    pedCarBoxes.length = pedCarsFast.length = 0
    pedCarGrid.clear()
    const pushPedCarBox = (cx: number, cy: number, cz: number, fx: number, fz: number, hl: number, hw: number, tall: number, vx: number, vz: number) => {
      if (Math.hypot(cx - eye[0], cz - eye[2]) > 460) return
      const idx = pedCarBoxes.length
      pedCarBoxes.push({ cx, cy, cz, fx, fz, hl, hw, tall, vx, vz })
      pedCarGrid.insertCircle(idx, cx, cz, Math.max(hl, hw) + 4)
    }
    const pushPedCar = (c: Car) => {
      if (isEvicted(c.lifecycle)) return
      const slot = vehicles.slotOfHandle(c.handle)
      const fx = slot >= 0 ? vehicles.cosH[slot] : Math.cos(c.heading)
      const fz = slot >= 0 ? vehicles.sinH[slot] : Math.sin(c.heading)
      pushPedCarBox(c.x, c.y, c.z, fx, fz, c.model.long * 0.5, c.model.wide * 0.5, c.model.size[1], fx * c.v, fz * c.v)
    }
    for (const th of o.alive.things) {
      if (th.alive === false) continue
      const w = o.alive.where(th)
      if (!w) continue
      const spd = th.state?.speed ?? 0
      // At speed, sideways too, the player's car and the one they jumped out of knock people down instead of pushing them along.
      const drives = (th.controls ?? 'drive') === 'drive', knocks = o.vehicleRagdolls && (th === o.alive.riding || th === o.alive.left) && drives
      const box = vehicleBoxCenter(w.at, w.front, w.size ?? th.size, w.com, th.motor?.front)
      if (!box) continue
      const sz = w.size ?? th.size
      let goes = drives ? carGoes.get(th) : undefined
      if (goes) followed(goes, box.cx, box.cz, dt, th.state?.horizontalSpeed)
      else if (drives) carGoes.set(th, goes = { x: box.cx, z: box.cz, vx: box.fx * spd, vz: box.fz * spd, dt: 0 })
      if (knocks && goes && Math.max(Math.abs(spd), th.state?.horizontalSpeed ?? 0) > ROLL_YIELD_MAX_SPEED) pedCarsFast.push({ cx: box.cx, cy: box.cy, cz: box.cz, fx: box.fx, fz: box.fz, hl: box.hl, hw: box.hw, tall: sz[1], vx: goes.vx, vz: goes.vz })
      else pushPedCarBox(box.cx, box.cy, box.cz, box.fx, box.fz, box.hl, box.hw, sz[1], box.fx * spd, box.fz * spd)
    }
    for (let ci = 0; ci < traffic.length; ci++) pushPedCar(traffic[ci])
    for (let ci = 0; ci < depotCars.length; ci++) pushPedCar(depotCars[ci])
    for (let ci = 0; ci < trams.length; ci++) pushPedCar(trams[ci])
    for (let ci = 0; ci < cables.length; ci++) pushPedCar(cables[ci])
    for (const pc of hooks.getParked()) { if (!vehicleThingOf(pc.lifecycle)) pushPedCar(pc) }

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
        const res = advanceWatchTime(
          watch,
          t,
          baseTime,
          seconds,
          Boolean(st.down || st.flinch || st.turned || st.frozen),
          watch.car === null ? Boolean(o.lying?.(seed)) : Boolean(stuckIds && stuckIds.has(watch.car)),
        )
        if (res.deleteWatch) watching.delete(seed)
        return res.rt
      }
      : undefined

    const blastShocks = o.shocks.some((s) => s.kind === 'gunshot')
      ? o.shocks.filter((s) => s.kind !== 'gunshot')
      : o.shocks
    const queried = graph.walkGraph.query([eye[0], eye[2]], {
      reach: REACH,
      t,
      hour,
      rain,
      taken: o.taken,
      shocks: blastShocks,
      crashShocks: hooks.getCrashShocks(),
      feetAt: graph.feetAt,
      ring3Feet: true,
      timeOf,
      caps: ringCaps,
      density: placeConfig.pedestrianDensity,
    })

    if (seconds - macroAt >= 0.5 || seconds < macroAt) {
      macroAt = seconds
      macroRing3 = graph.walkGraph.countRing3([eye[0], eye[2]], {
        reach: RING3_RADIUS,
        hour,
        rain,
        taken: o.taken,
        caps: ringCaps,
        density: placeConfig.pedestrianDensity,
      })
    }
    lastLod = {
      ...queried.stats,
      ring3: Math.max(queried.stats.ring3, macroRing3),
      total: queried.stats.ring1 + queried.stats.ring2 + Math.max(queried.stats.ring3, macroRing3),
    }

    const wasmRvo = hasWasmCrowd()
    const rvoDt = dt > 1e-4 ? dt : 0
    const rollingCars: RollingCar[] = []
    for (let ti = 0; ti < o.alive.things.length; ti++) {
      const th = o.alive.things[ti]
      if (th.alive === false || (th.controls ?? 'drive') !== 'drive') continue
      const w = o.alive.where(th)
      // A fast one is seen coming by everybody in the second ring, from wherever it is.
      const fast = Math.max(Math.abs(th.state?.speed ?? 0), th.state?.horizontalSpeed ?? 0) > ROLL_YIELD_MAX_SPEED
      if (!w || Math.hypot(w.at[0] - eye[0], w.at[2] - eye[2]) > (fast ? RING2_RADIUS + 470 : 470)) continue
      // (Only with the speed it tells: one that has been put somewhere else has not gone there.)
      const goes = th.state?.horizontalSpeed === undefined ? undefined : carGoes.get(th)
      if (goes) goes.own = goesItsOwnWay(goes.own ?? false, th.state!.horizontalSpeed!, goes, w.front)
      const rc = rollingCarOf(th.id ?? (ti + 1), w.at, w.front, w.size ?? th.size, th.state?.speed ?? 0, th.state?.go ?? 0, w.com, th.motor?.front, goes?.own ? goes : undefined)
      if (rc) rollingCars.push(rc)
    }
    const fastCars = rollingCars.some((c) => c.speed > ROLL_YIELD_MAX_SPEED)

    const preps: PedPrep[] = []
    const rvoIndices: number[] = []
    const cap = wasmRvo ? (o.land.crowd_capacity?.() ?? 512) : 0
    const maxRvoPeds = wasmRvo ? Math.max(0, cap - 96) : 0
    const panicCounts = { flee: 0, shelter: 0, film: 0, glance: 0 }
    let rainShelteredNow = 0

    // Pass 1: per-pedestrian micro-reactions, divergent blast roles, rain shelter, and RVO preferred velocities.
    for (let idx = 0; idx < queried.people.length; idx++) {
      const ev = queried.people[idx]
      const { seed, down, flinch, turned, lod } = ev
      let x = ev.x, z = ev.z, y = ev.at[1], yaw = ev.yaw
      const gNom = graph.groundAt(x, z)
      if (!Number.isFinite(y) || y <= -25 || !Number.isFinite(gNom) || gNom <= -25) continue
      y = graph.clampPedY(y, x, z, 10)
      const hx = ev.hx, hz = ev.hz
      const lies = lod <= 2 ? o.lying?.(seed) ?? null : null
      if (lies) {
        // Down in the road, or getting up off it: there they are, whatever goes on about them, and their route waits.
        const hold = watching.get(seed)
        if (!hold || hold.car !== null || hold.left !== undefined) watching.set(seed, { car: null, when: ev.routeTime, seen: seconds })
        held.delete(seed)
        const [lx, , lz] = lies.at, was = pedTable.slotOfSeed(seed)
        const ly = graph.clampPedY(Math.max(graph.groundAt(lx, lz) + 1, Math.min(lies.at[1], graph.feetAt(lx, lz))), lx, lz, 10)
        const facing = lies.yaw ?? (was >= 0 ? pedTable.yaw[was] : yaw)
        const slot = pedTable.upsert({ seed, x: lx, y: ly, z: lz, vx: 0, vz: 0, seen: seconds, clock: t, r2Pass: folkPass, mode: 'walk', yaw: facing, netSpeed: 0, prefVx: 0, prefVz: 0 }).slot
        pedTable.cold[slot].setsOff = { yaw: facing, since: seconds }
        pedTable.cold[slot].behind = true
        preps.push({
          ev, slot, x: lx, y: ly, z: lz, yaw: facing, nomX: x, nomZ: z, prefVx: 0, prefVz: 0, maxSpeed: 0, flags: CROWD_FLAG_STATIC,
          mode: 'walk', panicRole: null, panicThreat: null, panicEnv: 0, crouched: false, rainSheltered: false, carYield: null, threat: null,
          hornFlinch: 0, hornTurn: 0, hornToward: 0, hornGlance: 0, rtReact: null, shockDown: 0, glance: 0, rvoSlot: -1, movedSpeed: 0, lies: true,
        })
        continue
      }
      let hornFlinch = 0, hornTurn = 0, hornToward = 0, hornGlance = 0
      let rtReact: { car: Car; env: number; toward: number; dist: number } | null = null
      let hdx = 0, hdz = 0, rtdx = 0, rtdz = 0
      let want = 0

      if (lod === 1) {
        const high = graph.feetAt(x, z)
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

      if (lod <= 2 && stuckRT.length && !down && !flinch && !ev.crossing && !activeThreats.length) {
        const high = graph.feetAt(x, z)
        let bestD = 280, bestC: Car | null = null
        for (const sc of stuckRT) {
          const d = Math.hypot(sc.x - x, sc.z - z)
          if (d < bestD && Math.abs(sc.y - high) < 40) { bestD = d; bestC = sc }
        }
        if (bestC) {
          const rtSt = vehicleRtStuckOf(bestC.lifecycle)!
          const age = nowPerf - rtSt.at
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
                if (graph.inLane(tx, tz, 7)) return null
                const ix = Math.round(tx), iz = Math.round(tz), fy = graph.feetAt(tx, tz)
                if (Math.abs(fy - curY) > 4 || Math.abs(fy - bestC.y) >= 35) return null
                const groundCell = o.land.world_kind(ix, fy - 1, iz)
                const groundMat = groundCell & 15
                if (groundMat === 6 || groundMat === 12 || groundMat === 5 || groundMat === 4 || (groundCell & 16) !== 0 || (groundMat === 7 && (groundCell >> 8) === 2)) return null
                return o.land.world_kind(ix, fy + 6, iz) === 0
                  && o.land.world_kind(ix, fy + 10, iz) === 0
                  && o.land.world_kind(ix, fy + 14, iz) === 0
                  ? fy
                  : null
              }
              const openSky = (tx: number, tz: number) => {
                const ix = Math.round(tx), iz = Math.round(tz), fy = graph.feetAt(tx, tz)
                for (let yy = 18; yy <= 40; yy += 4) if (o.land.world_kind(ix, fy + yy, iz) !== 0) return false
                return true
              }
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
      const isSlotClockJump = (slotIdx: number): boolean =>
        pausedGap
          ? Math.abs((t - prevFolkClock) - (seconds - prevSeconds)) > 1.5
          : Math.abs((t - pedTable.clock[slotIdx]) - (seconds - pedTable.seen[slotIdx])) > 1.0
      let effLod = lod
      if (effLod === 3) {
        const prevSlot = pedTable.slotOfSeed(seed)
        if (prevSlot >= 0) {
          const prevGap = pausedGap ? prevSeconds - pedTable.seen[prevSlot] : seconds - pedTable.seen[prevSlot]
          const prevDist = Math.hypot(pedTable.x[prevSlot] - nomX, pedTable.z[prevSlot] - nomZ)
          const prevDistEye = Math.hypot(pedTable.x[prevSlot] - eye[0], pedTable.z[prevSlot] - eye[2])
          const prevGround = graph.groundAt(pedTable.x[prevSlot], pedTable.z[prevSlot])
          const prevSettled = pedTable.getMode(prevSlot) === 'walk' && prevDist <= 2.0
          // Keep diverged / visible walkers in Ring 2 across brief stalls, Ring 3 caps, or 1-frame misses; only retire once back on-route or far off-camera.
          const keepSlot = !rewound
            && !isSlotClockJump(prevSlot)
            && seconds >= pedTable.seen[prevSlot] - 0.5
            && !prevSettled
            && Number.isFinite(prevGround) && prevGround > -25
            && (prevDistEye <= 750 || (prevGap <= 4.0 && prevDist <= 800))
          if (keepSlot) {
            effLod = 2
            ev.lod = 2
          } else {
            pedTable.freeSlot(prevSlot)
          }
        }
      }

      let slot = -1
      let mode: PedMode = 'walk'
      let panicRole: PanicRole | null = null
      let panicThreat: ActiveThreat | null = null
      let panicEnv = 0
      let crouched = false
      let rainSheltered = false
      let carYield: RollingCarYield | null = null
      let threat: CarThreat | null = null
      let prefVx = 0, prefVz = 0, maxSpeed = Math.max(16, ev.speed * 1.35)
      let flags = CROWD_FLAG_IGNORE_WORLD
      let rvoSlot = -1
      let shockDown = 0

      if (effLod <= 2) {
        slot = pedTable.slotOfSeed(seed)
        const distNom = slot >= 0 ? Math.hypot(pedTable.x[slot] - nomX, pedTable.z[slot] - nomZ) : 0
        const distEye = slot >= 0 ? Math.hypot(pedTable.x[slot] - eye[0], pedTable.z[slot] - eye[2]) : Infinity
        const clockJump = slot >= 0 ? isSlotClockJump(slot) : false
        const gapSinceSeen = slot >= 0 ? (pausedGap ? prevSeconds - pedTable.seen[slot] : seconds - pedTable.seen[slot]) : Infinity
        const stGround = slot >= 0 ? graph.groundAt(pedTable.x[slot], pedTable.z[slot]) : gNom
        // Never teleport an active nearby walker back to its nominal route across frame-stall gaps or >80 m diversions.
        const farAbandoned = distEye > 750 && (gapSinceSeen > 4.0 || distNom > 800)
        const stale = slot < 0 || rewound || clockJump || seconds < pedTable.seen[slot] - 0.5 || farAbandoned || !Number.isFinite(stGround) || stGround <= -25
        if (stale) {
          let sx = nomX, sz = nomZ
          const gNomPos = graph.groundAt(sx, sz)
          let sy = Number.isFinite(gNomPos) && gNomPos > -25
            ? ((sx === x && sz === z) ? y : Math.max(gNomPos + 1, graph.feetAt(sx, sz)))
            : (sx = x, sz = z, y)
          if (effLod === 1 && !isPedSpotClear(sx, sy, sz, true, 1.3)) {
            outerSpawn: for (const rad of [4, 8, 13, 18]) {
              for (let di = 0; di < AWNING_DIRS.length; di++) {
                const cx = nomX + AWNING_DIRS[di][0] * rad
                const cz = nomZ + AWNING_DIRS[di][1] * rad
                const cg = graph.groundAt(cx, cz)
                if (!Number.isFinite(cg) || cg <= -25) continue
                const cfy = Math.max(cg + 1, graph.feetAt(cx, cz))
                if (Math.abs(cfy - sy) <= 18 && isPedSpotClear(cx, cfy, cz, true, 1.3)) {
                  sx = cx; sz = cz; sy = cfy
                  break outerSpawn
                }
              }
            }
          }
          const initVx = ev.walking > 0.1 ? hx * ev.speed : 0
          const initVz = ev.walking > 0.1 ? hz * ev.speed : 0
          slot = pedTable.upsert({
            seed,
            x: sx,
            y: sy,
            z: sz,
            vx: initVx,
            vz: initVz,
            seen: seconds,
            clock: t,
            r2Pass: folkPass,
            mode: 'walk',
            yaw: ev.yaw,
            netSpeed: ev.walking > 0.1 ? ev.speed : 0,
            prefVx: initVx,
            prefVz: initVz,
          }).slot
        } else {
          pedTable.seen[slot] = seconds
          pedTable.clock[slot] = t
          pedTable.r2Pass[slot] = folkPass
          pedTable.y[slot] = graph.clampPedY(pedTable.y[slot], pedTable.x[slot], pedTable.z[slot], 10)
        }

        const cold = pedTable.cold[slot]
        const sx = pedTable.x[slot], sy = pedTable.y[slot], sz = pedTable.z[slot]

        if (o.shocks.length && down <= 0.3) {
          for (let si = o.shocks.length - 1; si >= 0; si--) {
            const sh = o.shocks[si]
            if (sh.kind === 'gunshot') continue
            const age = t - sh.t
            if (age > 6.5) break
            if (age < 0) continue
            const d3 = Math.hypot(sx - sh.at[0], sz - sh.at[2], (sy + 9) - sh.at[1])
            const close = sh.radius * 2.5 + 10
            if (d3 < close) {
              const heldDur = 4.4 + 1.4 * chance(seed, 31)
              if (age < heldDur) shockDown = Math.max(shockDown, ease(age / 0.3) * (1 - ease((age - heldDur + 1.2) / 1.2)))
            }
          }
        }
        const effDown = Math.max(down, shockDown)

        let perimeterWait = false
        if (activeThreats.length && effDown <= 0.3) {
          let bestTh: ActiveThreat | null = null, bestRatio = 1, bestDist = Infinity
          const hysteresisPad = (pedTable.flags[slot] & PF_HAS_PANIC_AT) !== 0 ? 32 : 0
          for (let ti = 0; ti < activeThreats.length; ti++) {
            const th = activeThreats[ti]
            const d = Math.hypot(sx - th.x, sz - th.z)
            if (d < th.radius + hysteresisPad && Math.abs(sy - th.y) < 80) {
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
            if ((pedTable.flags[slot] & PF_HAS_PANIC_AT) === 0) {
              pedTable.flags[slot] |= PF_HAS_PANIC_AT
              pedTable.panicAt[slot] = seconds
            }

            if (panicRole === 'flee') {
              pedTable.flags[slot] &= ~PF_CROUCHED
              if (bestDist >= bestTh.radius) {
                prefVx = 0; prefVz = 0; maxSpeed = 10
                flags = 0
                perimeterWait = true
              } else {
                const [fx, fz] = sampleFlow(sx, sy, sz, bestTh)
                maxSpeed = Math.max(25, ev.speed * 1.7)
                prefVx = fx * maxSpeed
                prefVz = fz * maxSpeed
                flags = flowSpansActive > 0 ? 0 : CROWD_FLAG_IGNORE_WORLD
              }
            } else if (panicRole === 'shelter') {
              flags = 0
              if (cold.coverSpot === undefined) {
                cold.coverSpot = findAwningNear(Math.round(sx), Math.round(sy), Math.round(sz))
              }
              if (cold.coverSpot) {
                const cdx = cold.coverSpot.x - sx, cdz = cold.coverSpot.z - sz, cd = Math.hypot(cdx, cdz)
                const wasCrouched = (pedTable.flags[slot] & PF_CROUCHED) !== 0
                const stayCrouched = wasCrouched ? cd <= 10 : cd <= 5
                if (stayCrouched) pedTable.flags[slot] |= PF_CROUCHED
                else pedTable.flags[slot] &= ~PF_CROUCHED
                if (!stayCrouched) {
                  maxSpeed = Math.max(20, ev.speed * 1.4)
                  const spd = rvoDt > 0 ? Math.min(maxSpeed, cd / rvoDt) : 0
                  prefVx = (cdx / cd) * spd
                  prefVz = (cdz / cd) * spd
                } else {
                  prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true
                }
              } else {
                prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true
                pedTable.flags[slot] |= PF_CROUCHED
              }
            } else if (panicRole === 'film') {
              flags = 0
              pedTable.flags[slot] &= ~PF_CROUCHED
              const fdx = sx - bestTh.x, fdz = sz - bestTh.z, fd = Math.hypot(fdx, fdz) || 1
              if (fd < 72) {
                maxSpeed = 18
                prefVx = (fdx / fd) * 16
                prefVz = (fdz / fd) * 16
              } else {
                prefVx = 0; prefVz = 0; maxSpeed = 10
              }
            } else {
              flags = 0
              pedTable.flags[slot] &= ~PF_CROUCHED
              if (bestTh.age < 3.5) {
                prefVx = 0; prefVz = 0; maxSpeed = 10
              } else {
                const routeVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
                const routeVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
                prefVx = routeVx + (nomX - sx) * 2.5
                prefVz = routeVz + (nomZ - sz) * 2.5
              }
            }
          } else {
            cold.coverSpot = undefined
            pedTable.flags[slot] &= ~(PF_HAS_PANIC_AT | PF_CROUCHED)
          }
        } else {
          cold.coverSpot = undefined
          pedTable.flags[slot] &= ~(PF_HAS_PANIC_AT | PF_CROUCHED)
        }

        const prevYieldAction = cold.yieldAction
        // A fast car is a threat from further off than the first ring goes: the player's own camera is behind it.
        if (!panicRole && effDown <= 0.3 && (lod === 1 || lod === 2 && (fastCars || cold.threat)) && rollingCars.length > 0) {
          const nomRouteVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
          const nomRouteVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
          const wantVx = nomRouteVx + (nomX - sx) * YIELD_ROUTE_PULL_PER_S
          const wantVz = nomRouteVz + (nomZ - sz) * YIELD_ROUTE_PULL_PER_S
          // No faster than they walk: the pull back to their route from a step aside is not where they will be.
          const walk = Math.min(1, Math.max(16, ev.speed * 1.35) / Math.max(1e-6, Math.hypot(wantVx, wantVz)))
          const known = fastCars || cold.threat ? evaluateCarThreat(
            sx, sy, sz, wantVx * walk, wantVz * walk, pedTable.yaw[slot], PED_RVO_RADIUS, chance(seed, 631), rollingCars,
            seconds, dt, cold.threat, probeYieldClearance, (c) => seesCar(sx, sy, sz, c), (x, z) => graph.inLane(x, z, 0),
          ) : null
          cold.threat = known?.state
          threat = known?.threat ?? null
          const acts = threat !== null && threat.stage !== 'look'
          if (!acts && lod === 1) carYield = evaluateRollingCarYield(
            sx, sy, sz, wantVx, wantVz, PED_RVO_RADIUS, rollingCars,
            cold.yieldCarId, cold.yieldSide, cold.yieldAction,
            probeYieldClearance,
          )
          if (threat && acts) {
            mode = 'yield'
            cold.yieldCarId = threat.carId
            cold.yieldSide = undefined
            cold.yieldAction = threat.stage === 'escape' ? 'step' : 'wait'
            pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
            flags = CROWD_FLAG_IGNORE_WORLD
            prefVx = threat.dirX * threat.pace
            prefVz = threat.dirZ * threat.pace
            maxSpeed = Math.max(10, threat.pace)
          } else if (carYield) {
            mode = 'yield'
            cold.yieldCarId = carYield.carId
            cold.yieldSide = carYield.side
            cold.yieldAction = carYield.action
            pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
            flags = CROWD_FLAG_IGNORE_WORLD
            if (carYield.action === 'step') {
              maxSpeed = Math.max(24, ev.speed * 1.8)
              prefVx = carYield.dirX * maxSpeed
              prefVz = carYield.dirZ * maxSpeed
            } else {
              prefVx = 0; prefVz = 0; maxSpeed = 10
            }
          } else {
            cold.yieldCarId = undefined
            cold.yieldSide = undefined
            cold.yieldAction = undefined
          }
        } else {
          cold.yieldCarId = undefined
          cold.yieldSide = undefined
          cold.yieldAction = undefined
          cold.threat = undefined
        }

        if (!panicRole && mode !== 'yield' && rain > 0.3 && down <= 0.3 && !ev.crossing && ev.kind !== 1 && !rtReact && chance(seed, 521) < 0.82) {
          if (cold.rainSpot === undefined) {
            const baseAwning = findAwningNear(Math.round(nomX), Math.round(y), Math.round(nomZ))
            if (baseAwning) {
              const ang = chance(seed, 523) * Math.PI * 2
              const offR = 3 + chance(seed, 524) * 7
              const rx = Math.round(baseAwning.x + Math.cos(ang) * offR)
              const rz = Math.round(baseAwning.z + Math.sin(ang) * offR)
              const ry = !graph.inLane(rx, rz, 6) ? hasAwningAt(rx, rz, baseAwning.y) : null
              cold.rainSpot = ry !== null ? { x: rx, z: rz, y: ry } : baseAwning
            } else {
              cold.rainSpot = null
            }
          }
          if (cold.rainSpot) {
            mode = 'rain'
            flags = 0
            const adx = cold.rainSpot.x - sx, adz = cold.rainSpot.z - sz, ad = Math.hypot(adx, adz)
            if (ad > 6 && hasAwningAt(sx, sz, sy) === null) {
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
          cold.rainSpot = undefined
        }

        if (mode === 'walk') {
          if (effDown > 0.3) {
            prefVx = 0; prefVz = 0; maxSpeed = 0; flags = CROWD_FLAG_STATIC
          } else {
            let holdOutsideThreat = false
            for (let ti = 0; ti < activeThreats.length; ti++) {
              const th = activeThreats[ti]
              if (Math.abs(sy - th.y) >= 80) continue
              const dSelf = Math.hypot(sx - th.x, sz - th.z)
              const dNomTh = Math.hypot(nomX - th.x, nomZ - th.z)
              if (dSelf < th.radius + 45 && dNomTh < th.radius + 16 && dNomTh < dSelf) {
                holdOutsideThreat = true
                break
              }
            }
            if (holdOutsideThreat) {
              prefVx = 0; prefVz = 0; maxSpeed = 10
            } else {
              let goalX = nomX, goalZ = nomZ
              const keepR = SETTLED_APART + 0.6
              for (let si = 0; si < settled.length; si++) {
                const b = settled[si].at
                if (Math.abs(sy - b[1]) > 12) continue
                const gdx = goalX - b[0], gdz = goalZ - b[2], gd = Math.hypot(gdx, gdz)
                if (gd < keepR) {
                  let ux = sx - b[0], uz = sz - b[2]
                  const ul = Math.hypot(ux, uz)
                  if (ul > 1e-3) { ux /= ul; uz /= ul }
                  else if (gd > 1e-3) { ux = gdx / gd; uz = gdz / gd }
                  else { ux = Math.cos(seed); uz = Math.sin(seed) }
                  let candX = b[0] + ux * keepR, candZ = b[2] + uz * keepR
                  const cfy = graph.feetAt(candX, candZ)
                  if (cfy > -25 && (o.land.world_kind(Math.round(candX), cfy + 6, Math.round(candZ)) !== 0 || o.land.world_kind(Math.round(candX), cfy + 14, Math.round(candZ)) !== 0)) {
                    for (const [px, pz] of [[-uz, ux], [uz, -ux], [-ux, -uz]] as const) {
                      const tx = b[0] + px * keepR, tz = b[2] + pz * keepR
                      const tfy = graph.feetAt(tx, tz)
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
              prefVx = routeVx + (goalX - sx) * pull
              prefVz = routeVz + (goalZ - sz) * pull
              maxSpeed = distNom > 450 ? Math.max(26, ev.speed * 1.8) : rtReact ? Math.max(22, ev.speed * 1.6) : Math.max(16, ev.speed * 1.4)
              if (lod === 1 && (distNom > 3 || cold.avoidSign !== undefined)) flags = 0

              const wantSpd = Math.hypot(prefVx, prefVz), maxTurn = Math.max(0.15, 5.5 * Math.max(dt, 1 / 60))
              const hasYieldUntil = (pedTable.flags[slot] & PF_HAS_YIELD_UNTIL) !== 0
              // (Asked again with no time gone by, they choose nothing new.)
              if (dt > 1e-4 && lod === 1 && !ev.frozen && !rtReact && wantSpd > 2.5 && (!hasYieldUntil || seconds >= pedTable.yieldUntil[slot])) {
                const routeSpd = Math.hypot(routeVx, routeVz)
                let baseUx = prefVx / wantSpd, baseUz = prefVz / wantSpd
                // (Not when their route goes the other way: thrown across a car from it, they went its way and back to the car by turns.)
                if (cold.avoidSign !== undefined && routeSpd > 1.5 && routeVx * prefVx + routeVz * prefVz > 0) {
                  baseUx = routeVx / routeSpd
                  baseUz = routeVz / routeSpd
                }
                const directUx = prefVx / wantSpd, directUz = prefVz / wantSpd
                const probeRay = (ux: number, uz: number, maxD: number, stepD = 4): number => {
                  let clearD = 0
                  let prevY = sy
                  for (let d = stepD; d <= maxD; d += stepD) {
                    const px = sx + ux * d, pz = sz + uz * d
                    if (!isPedSpotClear(px, prevY, pz, true, 1.4)) break
                    prevY = graph.feetAt(px, pz)
                    clearD = d
                  }
                  return clearD
                }
                // (Where their route stands still they look no further than that: a car behind the place turned them about before it.)
                const goalD = Math.hypot(goalX - sx, goalZ - sz)
                // (And go no faster than brings them there: they went past it and back.)
                const cruise = Math.min(maxSpeed, Math.max(ev.speed, 13), routeSpd > 1.5 ? Infinity : wantSpd)
                const ahead = routeSpd > 1.5 ? 16 : Math.min(16, Math.max(1, Math.floor(goalD / 4)) * 4)
                const directClear = probeRay(directUx, directUz, ahead, 4)
                const fwdClear = cold.avoidSign !== undefined ? probeRay(baseUx, baseUz, ahead, 4) : directClear
                const needAvoid = fwdClear < ahead || (cold.avoidSign !== undefined && directClear < ahead)
                if (routeSpd <= 1.5 && directClear < ahead && (goalD < BACK_WITHIN || goalD < STOP_TAKEN && !isPedSpotClear(goalX, sy, goalZ, true, 1.4))) {
                  // Something stands where they would: they stay beside it. They went round and round it.
                  prefVx = 0; prefVz = 0
                } else if (needAvoid) {
                  flags = 0
                  pedTable.avoidClearS[slot] = 0
                  if (fwdClear < ahead) {
                    let bestScore = -1e9
                    let bestAng = pedTable.avoidAngle[slot]
                    let bestSign: 1 | -1 = cold.avoidSign ?? (chance(seed, 611) < 0.5 ? 1 : -1)
                    let bestFree = 0
                    // Reuse a recently selected avoidance ray while it remains clear to avoid running the full
                    // 10-ray fan every frame for obstructed pedestrians (#2120).
                    let reusedFan = false
                    if (
                      cold.avoidSign !== undefined &&
                      cold.avoidTargetAng !== undefined &&
                      cold.avoidScanAt !== undefined &&
                      seconds < cold.avoidScanAt
                    ) {
                      const ca = Math.cos(cold.avoidTargetAng), sa = Math.sin(cold.avoidTargetAng)
                      const dx = baseUx * ca - baseUz * sa
                      const dz = baseUx * sa + baseUz * ca
                      const curFree = probeRay(dx, dz, 16, 4)
                      if (curFree >= 8) {
                        bestAng = cold.avoidTargetAng
                        bestSign = cold.avoidSign
                        bestFree = curFree
                        reusedFan = true
                      }
                    }
                    if (!reusedFan) {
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
                          const stepOut = Math.min(20, freeD)
                          const ox = sx + dx * stepOut, oz = sz + dz * stepOut
                          const oy = graph.feetAt(ox, oz)
                          let wrapBonus = 0
                          if (oy > -25 && isPedSpotClear(ox + baseUx * 10, oy, oz + baseUz * 10, true, 1.4)) wrapBonus += 10
                          if (wrapBonus > 0) {
                            const oy1 = graph.feetAt(ox + baseUx * 10, oz + baseUz * 10)
                            if (oy1 > -25 && isPedSpotClear(ox + baseUx * 20, oy1, oz + baseUz * 20, true, 1.4)) wrapBonus += 12
                          }
                          if (freeD >= 24) {
                            const ox2 = sx + dx * 28, oz2 = sz + dz * 28
                            const oy2 = graph.feetAt(ox2, oz2)
                            if (oy2 > -25 && isPedSpotClear(ox2 + baseUx * 12, oy2, oz2 + baseUz * 12, true, 1.4)) wrapBonus += 14
                          }
                          const hyst = cold.avoidSign === sign && freeD >= 8 ? 10 : 0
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
                        cold.avoidTargetAng = bestAng
                        cold.avoidScanAt = seconds + 0.14 + (slot & 7) * 0.015
                      }
                    }
                    if (bestFree >= 4) {
                      cold.avoidSign = bestSign
                      const prevAng = pedTable.avoidAngle[slot]
                      const dAng = Math.max(-maxTurn, Math.min(maxTurn, bestAng - prevAng))
                      pedTable.avoidAngle[slot] = prevAng + dAng
                      const ca = Math.cos(pedTable.avoidAngle[slot]), sa = Math.sin(pedTable.avoidAngle[slot])
                      prefVx = (baseUx * ca - baseUz * sa) * cruise
                      prefVz = (baseUx * sa + baseUz * ca) * cruise
                    }
                  } else {
                    const prevAng = pedTable.avoidAngle[slot]
                    pedTable.avoidAngle[slot] = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
                    const ca = Math.cos(pedTable.avoidAngle[slot]), sa = Math.sin(pedTable.avoidAngle[slot])
                    prefVx = (baseUx * ca - baseUz * sa) * cruise
                    prefVz = (baseUx * sa + baseUz * ca) * cruise
                  }
                } else if (cold.avoidSign !== undefined) {
                  pedTable.avoidClearS[slot] += dt
                  const prevAng = pedTable.avoidAngle[slot]
                  pedTable.avoidAngle[slot] = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
                  if (pedTable.avoidClearS[slot] >= 0.45 && Math.abs(pedTable.avoidAngle[slot]) < 0.08) {
                    cold.avoidSign = undefined
                    cold.avoidTargetAng = undefined
                    cold.avoidScanAt = undefined
                    pedTable.avoidAngle[slot] = 0
                    pedTable.avoidClearS[slot] = 0
                  }
                }
              }
            }
          }
        }

        const prevMode = pedTable.getMode(slot)
        if (prevMode !== mode || (mode === 'yield' && cold.yieldAction !== prevYieldAction)) {
          pedTable.anchorX[slot] = sx
          pedTable.anchorZ[slot] = sz
          pedTable.anchorAt[slot] = seconds
          const pHyp = Math.hypot(prefVx, prefVz)
          pedTable.netSpeed[slot] = pHyp > 2 ? Math.min(maxSpeed, pHyp) : 0
          pedTable.stuckS[slot] = 0
          pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
        }

        if (mode !== 'yield' && (flags & CROWD_FLAG_STATIC) === 0 && !perimeterWait) {
          if ((pedTable.flags[slot] & PF_HAS_YIELD_UNTIL) !== 0 && seconds < pedTable.yieldUntil[slot]) {
            prefVx = 0; prefVz = 0; maxSpeed = 10
          } else {
            pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
            const pMag = Math.hypot(prefVx, prefVz)
            if (pedTable.stuckS[slot] >= 2.2 && pMag > 2.0) {
              pedTable.flags[slot] |= PF_HAS_YIELD_UNTIL
              pedTable.yieldUntil[slot] = seconds + 2.5
              pedTable.stuckS[slot] = 0
              prefVx = 0; prefVz = 0; maxSpeed = 10
            } else if (pedTable.stuckS[slot] >= 0.9 && pMag > 2.0 && cold.avoidSign === undefined) {
              if (cold.detourSign === undefined) {
                const ux = prefVx / pMag, uz = prefVz / pMag
                const lClear = isPedSpotClear(sx - uz * 8, sy, sz + ux * 8, true, 1.4)
                const rClear = isPedSpotClear(sx + uz * 8, sy, sz - ux * 8, true, 1.4)
                cold.detourSign = !lClear && rClear ? -1 : !rClear && lClear ? 1 : (chance(seed, 611) < 0.5 ? 1 : -1)
              } else if (pedTable.stuckS[slot] >= 1.65) {
                cold.detourSign = -cold.detourSign
              }
              const ang = cold.detourSign * 1.25
              const ca = Math.cos(ang), sa = Math.sin(ang)
              const nvx = prefVx * ca - prefVz * sa
              const nvz = prefVx * sa + prefVz * ca
              prefVx = nvx; prefVz = nvz
            } else if (pedTable.stuckS[slot] < 0.3) {
              cold.detourSign = undefined
            }
          }
        }

        const off = cold.setsOff
        // (Without the crowd's own steps they go along their route whichever way they are told to.)
        if (off && (!wasmRvo || mode !== 'walk' || (flags & CROWD_FLAG_STATIC) !== 0 || seconds < off.since || seconds - off.since > SETS_OFF_MOST)) cold.setsOff = undefined
        else if (off && dt > 1e-4) {
          // Going the way they face: their route at once, at a walk, had both shoes slide along under them.
          const pace = Math.min(maxSpeed, Math.hypot(prefVx, prefVz))
          if (pace <= 2) cold.setsOff = undefined
          else {
            // (On their way from the first frame, as after any other halt: they stood there until then.)
            if (seconds - off.since < SETS_OFF_IN) pedTable.netSpeed[slot] = Math.max(pedTable.netSpeed[slot], pace)
            let by = Math.atan2(prefVx, -prefVz) - off.yaw
            by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
            const most = SETS_OFF_TURN * dt
            off.yaw += Math.max(-most, Math.min(most, by))
            const goes = pace * Math.min(1, (seconds - off.since) / SETS_OFF_IN) * Math.max(SETS_OFF_LEAST, Math.cos(by))
            prefVx = Math.sin(off.yaw) * goes; prefVz = -Math.cos(off.yaw) * goes
            if (Math.abs(by) < SET_OFF && seconds - off.since > SETS_OFF_IN) cold.setsOff = undefined
          }
        }

        if (mode === 'walk' && dt > 1e-4 && (flags & CROWD_FLAG_STATIC) === 0) {
          const pMag = Math.hypot(prefVx, prefVz)
          const cPrefVx = pMag > maxSpeed && pMag > 1e-4 ? (prefVx * maxSpeed) / pMag : prefVx
          const cPrefVz = pMag > maxSpeed && pMag > 1e-4 ? (prefVz * maxSpeed) / pMag : prefVz
          const dvx = cPrefVx - pedTable.prefVx[slot], dvz = cPrefVz - pedTable.prefVz[slot]
          const dv = Math.hypot(dvx, dvz)
          const maxDv = 68 * dt
          if (dv > maxDv && dv > 1e-4) {
            prefVx = pedTable.prefVx[slot] + (dvx * maxDv) / dv
            prefVz = pedTable.prefVz[slot] + (dvz * maxDv) / dv
          } else {
            prefVx = cPrefVx
            prefVz = cPrefVz
          }
        }
        // (Asked again with no time gone by, nothing about them changes.)
        if (dt > 1e-4) {
          pedTable.prefVx[slot] = prefVx
          pedTable.prefVz[slot] = prefVz
        }

        if (dt <= 1e-4 && (flags & CROWD_FLAG_STATIC) === 0) {
          prefVx = 0; prefVz = 0
        }

        let movedSpeed = ev.speed
        pedTable.setMode(slot, mode)
        if (wasmRvo && rvoIndices.length < maxRvoPeds) {
          rvoSlot = rvoIndices.length
          rvoIndices.push(preps.length)
        } else if (wasmRvo) {
          // RVO capacity overflow: integrate smoothly along preferred velocity instead of freezing or snapping.
          if (dt > 1e-4) {
            const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
            const pLen = Math.hypot(prefVx, prefVz)
            const clamped = pLen > maxSpeed && pLen > 1e-4 ? maxSpeed / pLen : 1
            const vx = prefVx * clamped, vz = prefVz * clamped
            const nx = prevX + vx * dt, nz = prevZ + vz * dt
            const ng = graph.groundAt(nx, nz)
            if (Number.isFinite(ng) && ng > -25) {
              pedTable.x[slot] = nx; pedTable.z[slot] = nz
              pedTable.y[slot] = graph.surfaceFoot(o.land.feet_at(Math.round(nx), Math.round(nz)), ng)
              pedTable.vx[slot] = vx; pedTable.vz[slot] = vz
            } else {
              pedTable.vx[slot] = 0; pedTable.vz[slot] = 0
            }
            movedSpeed = Math.hypot(pedTable.x[slot] - prevX, pedTable.z[slot] - prevZ) / dt
          }
          x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
        } else {
          if (mode !== 'walk') {
            if (dt > 1e-4) {
              const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
              const pLen = Math.hypot(prefVx, prefVz)
              const clamped = pLen > maxSpeed && pLen > 1e-4 ? maxSpeed / pLen : 1
              pedTable.vx[slot] = prefVx * clamped; pedTable.vz[slot] = prefVz * clamped
              const [tx, tz] = separateFromBodies(prevX + pedTable.vx[slot] * dt, pedTable.y[slot], prevZ + pedTable.vz[slot] * dt, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
              const ng = graph.groundAt(tx, tz)
              const nfy = Number.isFinite(ng) && ng > -25 ? graph.surfaceFoot(o.land.feet_at(Math.round(tx), Math.round(tz)), ng) : -29
              let hitWall = false
              if (mode === 'yield' && Number.isFinite(ng) && ng > -25 && nfy > -25) {
                const steps = Math.max(1, Math.ceil(Math.hypot(tx - prevX, tz - prevZ)))
                for (let s = 1; s <= steps; s++) {
                  const kx = Math.round(prevX + ((tx - prevX) * s) / steps)
                  const kz = Math.round(prevZ + ((tz - prevZ) * s) / steps)
                  const sfy = graph.surfaceFoot(o.land.feet_at(kx, kz), graph.groundAt(kx, kz))
                  if (o.land.world_kind(kx, sfy + 6, kz) !== 0 || o.land.world_kind(kx, sfy + 14, kz) !== 0) { hitWall = true; break }
                }
              }
              if (Number.isFinite(ng) && ng > -25 && !hitWall) {
                pedTable.x[slot] = tx; pedTable.z[slot] = tz; pedTable.y[slot] = nfy
              } else {
                pedTable.vx[slot] = 0; pedTable.vz[slot] = 0
              }
              movedSpeed = Math.hypot(pedTable.x[slot] - prevX, pedTable.z[slot] - prevZ) / dt
            }
            x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
          } else if (dt <= 1e-4 && !stale) {
            pedTable.y[slot] = graph.clampPedY(pedTable.y[slot], pedTable.x[slot], pedTable.z[slot], 10)
            x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
          } else if (lod === 1) {
            const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
            if (prevMode === 'yield' && !stale) {
              held.set(seed, { x: prevX - x, z: prevZ - z, at: seconds })
            }
            let a = held.get(seed)
            if (want || hdx || hdz || rtdx || rtdz || a) {
              if (!a) held.set(seed, a = { x: 0, z: 0, at: seconds })
              if (seconds - a.at > 1) { a.x = 0; a.z = 0 }
              const tx = -hz * want + hdx + rtdx, tz = hx * want + hdz + rtdz
              const k = 1 - Math.exp(-dt * 9), dx = (tx - a.x) * k, dz = (tz - a.z) * k
              const d = Math.hypot(dx, dz), most = (hdx || hdz || rtdx || rtdz ? 18 : 11) * dt
              a.x += d > most ? (dx * most) / d : dx; a.z += d > most ? (dz * most) / d : dz; a.at = seconds
              x += a.x; z += a.z
              if (!want && !hdx && !hdz && !rtdx && !rtdz && Math.abs(a.x) + Math.abs(a.z) < 0.05) held.delete(seed)
            }
            ;[x, z] = separateFromBodies(x, y, z, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
            y = graph.smoothFeetAt(x, z, hx, hz, graph.feetAt(x, z))
            pedTable.x[slot] = x; pedTable.z[slot] = z; pedTable.y[slot] = y
            if (dt > 1e-4) {
              pedTable.vx[slot] = (x - prevX) / dt
              pedTable.vz[slot] = (z - prevZ) / dt
              movedSpeed = Math.hypot(pedTable.vx[slot], pedTable.vz[slot])
            }
          } else {
            // Non-Wasm Ring 2: preserve divergence instead of snapping directly to nominal (x, z).
            const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
            let nx = x, nz = z, ny = y
            if (!stale && dt > 1e-4) {
              const dx = x - prevX, dz = z - prevZ
              const dist = Math.hypot(dx, dz)
              const step = Math.max(maxSpeed, 1) * dt
              if (dist > step && dist > 1e-4) {
                const candX = prevX + (dx * step) / dist
                const candZ = prevZ + (dz * step) / dist
                const cg = graph.groundAt(candX, candZ)
                if (Number.isFinite(cg) && cg > -25) {
                  nx = candX; nz = candZ; ny = graph.feetAt(nx, nz)
                } else {
                  nx = prevX; nz = prevZ; ny = pedTable.y[slot]
                }
              }
            }
            const prop = o.pushOutProps?.(nx, ny, nz, PED_RVO_RADIUS, propPush)
            if (prop) {
              const px = nx + prop[0], pz = nz + prop[2]
              const pg = graph.groundAt(px, pz)
              if (Number.isFinite(pg) && pg > -25) {
                nx = px
                nz = pz
                ny = graph.feetAt(nx, nz)
              }
            }
            x = nx; z = nz; y = ny
            pedTable.x[slot] = x; pedTable.z[slot] = z; pedTable.y[slot] = y
            if (dt > 1e-4) {
              pedTable.vx[slot] = (x - prevX) / dt
              pedTable.vz[slot] = (z - prevZ) / dt
              movedSpeed = Math.hypot(pedTable.vx[slot], pedTable.vz[slot])
            }
          }
        }

        preps.push({
          ev, slot, x, y, z, yaw, nomX, nomZ, prefVx, prefVz, maxSpeed, flags,
          mode, panicRole, panicThreat, panicEnv, crouched, rainSheltered, carYield, threat,
          hornFlinch, hornTurn, hornToward, hornGlance, rtReact, shockDown, glance: 0, rvoSlot, movedSpeed, lies: false,
        })
      } else {
        preps.push({
          ev, slot: -1, x, y, z, yaw, nomX, nomZ, prefVx, prefVz, maxSpeed, flags,
          mode, panicRole, panicThreat, panicEnv, crouched, rainSheltered, carYield: null, threat: null,
          hornFlinch, hornTurn, hornToward, hornGlance, rtReact, shockDown, glance: 0, rvoSlot, movedSpeed: ev.speed, lies: false,
        })
      }
    }

    // Batched WASM ORCA/RVO2 step across all Ring 1 & Ring 2 pedestrians + static obstacle agents.
    let rvoStepMs = 0
    const rvoPedCount = rvoIndices.length
    if (wasmRvo && rvoPedCount > 0 && rvoDt > 0) {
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
        const pr = preps[rvoIndices[i]], s = pr.slot
        soa[CROWD_POS_X * cap + i] = pedTable.x[s] - ox
        soa[CROWD_POS_Z * cap + i] = pedTable.z[s] - oz
        soa[CROWD_POS_Y * cap + i] = pedTable.y[s]
        soa[CROWD_VEL_X * cap + i] = pedTable.vx[s]
        soa[CROWD_VEL_Z * cap + i] = pedTable.vz[s]
        soa[CROWD_PREF_VX * cap + i] = pr.prefVx
        soa[CROWD_PREF_VZ * cap + i] = pr.prefVz
        soa[CROWD_RADIUS * cap + i] = PED_RVO_RADIUS
        soa[CROWD_MAX_SPEED * cap + i] = pr.maxSpeed
        soa[CROWD_FLAGS * cap + i] = pr.flags
      }
      let totalSlots = rvoPedCount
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
      for (let pi = 0; pi < preps.length && totalSlots < cap; pi++) {
        const pr = preps[pi]
        if (!pr.lies) continue
        soa[CROWD_POS_X * cap + totalSlots] = pr.x - ox
        soa[CROWD_POS_Z * cap + totalSlots] = pr.z - oz
        soa[CROWD_POS_Y * cap + totalSlots] = pr.y
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = LIES_RADIUS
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
        const pr = preps[rvoIndices[i]], s = pr.slot
        const prevX = pedTable.x[s], prevZ = pedTable.z[s], curY = pedTable.y[s]
        const nx = soa[CROWD_POS_X * cap + i] + ox, nz = soa[CROWD_POS_Z * cap + i] + oz
        const vx = soa[CROWD_VEL_X * cap + i], vz = soa[CROWD_VEL_Z * cap + i]
        if (Number.isFinite(nx) && Number.isFinite(nz)) {
          const minSep = pr.panicRole || activeThreats.length ? 9.5 : 7.0
          let [tx, tz] = separateFromBodies(nx, curY, nz, pr.ev.seed, minSep, Math.max(1.5, 22 * rvoDt))
          for (let pass = 0; pass < 2; pass++) {
            if (pedCarBoxPushOut(tx, curY, tz, PED_RVO_RADIUS)) {
              tx += pedCarPush[0]
              tz += pedCarPush[1]
            }
            const prop = o.pushOutProps?.(tx, curY, tz, PED_RVO_RADIUS, propPush)
            if (prop) {
              tx += prop[0]
              tz += prop[2]
            }
          }
          const ix = Math.round(tx), iz = Math.round(tz)
          const ng = o.land.ground_at(ix, iz)
          const nfy = Number.isFinite(ng) && ng > -25 ? graph.surfaceFoot(o.land.feet_at(ix, iz), ng) : -29
          const unloadedDest = !Number.isFinite(ng) || ng <= -25 || nfy <= -25
          let acceptX = tx, acceptZ = tz, acceptFy = nfy, acceptNg = ng, accepted = false, usedDepen = false
          const originCarPen = pedCarMaxPen(prevX, curY, prevZ, PED_RVO_RADIUS - 0.35)
          if (!unloadedDest) {
            const stepOk = isPedStepClear(prevX, curY, prevZ, tx, nfy, tz, true)
            if (stepOk) {
              accepted = true
            } else if (originCarPen > 0) {
              const tryDepen = (cx: number, cz: number): boolean => {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) return false
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? graph.surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedDepenetrationClear(prevX, curY, prevZ, cx, cnfy, cz)) {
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
                  const carR = PED_RVO_RADIUS - 0.35
                  const nCand = pedCarGrid.queryRadius(prevX, prevZ, carR + 65, carEscapeQueryScratch)
                  for (let qi = 0; qi < nCand && !accepted; qi++) {
                    const b = pedCarBoxes[carEscapeQueryScratch[qi]]
                    if (pedCarBoxPen(b, prevX, curY, prevZ, carR) <= 0) continue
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
              const dx = tx - prevX, dz = tz - prevZ
              const candA: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [tx, prevZ] : [prevX, tz]
              const candB: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [prevX, tz] : [tx, prevZ]
              for (const [cx, cz] of [candA, candB] as const) {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) continue
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? graph.surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedStepClear(prevX, curY, prevZ, cx, cnfy, cz, true)) {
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
            pedTable.vx[s] = 0; pedTable.vz[s] = 0
            const curG = graph.groundAt(pedTable.x[s], pedTable.z[s])
            if (Number.isFinite(curG) && curG > -25) {
              const curFy = graph.feetAt(pedTable.x[s], pedTable.z[s])
              if (!Number.isFinite(pedTable.y[s]) || pedTable.y[s] < curG || pedTable.y[s] > curFy + 10) pedTable.y[s] = Math.max(curG + 1, curFy)
              else if (rvoDt > 0) pedTable.y[s] += (curFy - pedTable.y[s]) * yBlend
            }
          } else {
            pedTable.x[s] = acceptX; pedTable.z[s] = acceptZ
            if (usedDepen) {
              const dvx = (acceptX - prevX) / Math.max(rvoDt, 1e-4)
              const dvz = (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)
              const dspd = Math.hypot(dvx, dvz)
              const capV = Math.min(dspd, 14)
              pedTable.vx[s] = dspd > 1e-3 ? (dvx / dspd) * capV : 0
              pedTable.vz[s] = dspd > 1e-3 ? (dvz / dspd) * capV : 0
            } else {
              pedTable.vx[s] = Number.isFinite(vx) ? (acceptX === tx ? vx : (acceptX - prevX) / Math.max(rvoDt, 1e-4)) : 0
              pedTable.vz[s] = Number.isFinite(vz) ? (acceptZ === tz ? vz : (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)) : 0
            }
            const nextY = Math.abs(acceptFy - pedTable.y[s]) > 10 ? acceptFy : pedTable.y[s] + (acceptFy - pedTable.y[s]) * yBlend
            pedTable.y[s] = nextY < acceptNg ? Math.max(acceptNg + 1, acceptFy) : nextY
          }
        }
        pr.movedSpeed = dt > 1e-4 ? Math.hypot(pedTable.x[s] - prevX, pedTable.z[s] - prevZ) / dt : Math.hypot(pedTable.vx[s], pedTable.vz[s])
        if (dt > 1e-4) {
          const winDt = seconds - pedTable.anchorAt[s]
          const winDist = Math.hypot(pedTable.x[s] - pedTable.anchorX[s], pedTable.z[s] - pedTable.anchorZ[s])
          if (winDt >= 0.45) {
            pedTable.netSpeed[s] = winDist / Math.max(0.05, winDt)
            pedTable.anchorX[s] = pedTable.x[s]; pedTable.anchorZ[s] = pedTable.z[s]; pedTable.anchorAt[s] = seconds
          } else if (winDist >= 1.5 && winDt > 0.05) {
            pedTable.netSpeed[s] = Math.max(pedTable.netSpeed[s], winDist / winDt)
          }
          const wantsMove = Math.hypot(pr.prefVx, pr.prefVz) > 2.5 && (pr.flags & CROWD_FLAG_STATIC) === 0
          if (wantsMove && pedTable.netSpeed[s] < 1.2) {
            pedTable.stuckS[s] += dt
          } else if (pedTable.netSpeed[s] >= 1.5 || !wantsMove) {
            pedTable.stuckS[s] = Math.max(0, pedTable.stuckS[s] - dt * 2)
          }
        }
        pr.x = pedTable.x[s]; pr.z = pedTable.z[s]
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const ux = spd > 1.5 ? pedTable.vx[s] / spd : pr.ev.hx
          const uz = spd > 1.5 ? pedTable.vz[s] / spd : pr.ev.hz
          pr.y = graph.smoothFeetAt(pr.x, pr.z, ux, uz, pedTable.y[s])
        } else {
          pr.y = graph.clampPedY(pedTable.y[s], pr.x, pr.z, 4)
        }
        const rainSpot = pedTable.cold[s].rainSpot
        if (pr.mode === 'rain' && !pr.rainSheltered && rainSpot && Math.hypot(rainSpot.x - pedTable.x[s], rainSpot.z - pedTable.z[s]) <= 6) {
          pr.rainSheltered = true
          rainShelteredNow++
        }
      }

      // O(N) spatial-hash post-clamp ped-ped separation (eliminates legacy O(N^2) pair loop).
      if (anyClamped && rvoPedCount > 1) {
        const syncSeparatedY = (p: PedPrep, s: number) => {
          const g = graph.groundAt(pedTable.x[s], pedTable.z[s])
          if (!Number.isFinite(g) || g <= -25) return
          const fy = Math.max(g + 1, graph.feetAt(pedTable.x[s], pedTable.z[s]))
          pedTable.y[s] = fy
          if (p.ev.lod === 1) {
            const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
            const ux = spd > 1.5 ? pedTable.vx[s] / spd : p.ev.hx
            const uz = spd > 1.5 ? pedTable.vz[s] / spd : p.ev.hz
            p.y = graph.smoothFeetAt(p.x, p.z, ux, uz, fy)
          } else {
            p.y = fy
          }
        }
        const minPedDist = PED_RVO_RADIUS * 2 + 0.02
        const minPedDistSq = minPedDist * minPedDist
        for (let pass = 0; pass < 2; pass++) {
          pedGrid.clear()
          for (let i = 0; i < rvoPedCount; i++) {
            const pa = preps[rvoIndices[i]]
            if ((pa.flags & CROWD_FLAG_STATIC) !== 0) continue
            pedGrid.insertPoint(i, pedTable.x[pa.slot], pedTable.z[pa.slot])
          }
          let movedAny = false
          for (let i = 0; i < rvoPedCount; i++) {
            const pa = preps[rvoIndices[i]], sa = pa.slot
            if ((pa.flags & CROWD_FLAG_STATIC) !== 0) continue
            const ax0 = pedTable.x[sa], az0 = pedTable.z[sa], ay0 = pedTable.y[sa]
            const nNeighbors = pedGrid.queryRadius(ax0, az0, minPedDist, pedQueryScratch)
            for (let qi = 0; qi < nNeighbors; qi++) {
              const j = pedQueryScratch[qi]
              if (j <= i) continue
              const pb = preps[rvoIndices[j]], sb = pb.slot
              if ((pb.flags & CROWD_FLAG_STATIC) !== 0) continue
              if (Math.abs(ay0 - pedTable.y[sb]) >= 18) continue
              const dx = pedTable.x[sb] - pedTable.x[sa], dz = pedTable.z[sb] - pedTable.z[sa]
              const d2 = dx * dx + dz * dz
              if (d2 >= minPedDistSq) continue
              const d = Math.sqrt(d2)
              const ux = d > 1e-4 ? dx / d : Math.cos(pa.ev.seed)
              const uz = d > 1e-4 ? dz / d : Math.sin(pa.ev.seed)
              const pen = minPedDist - d
              const half = pen * 0.5
              const ax = pedTable.x[sa] - ux * half, az = pedTable.z[sa] - uz * half
              const bx = pedTable.x[sb] + ux * half, bz = pedTable.z[sb] + uz * half
              const aOk = isPedSpotClear(ax, pedTable.y[sa], az, true, 1.3)
              const bOk = isPedSpotClear(bx, pedTable.y[sb], bz, true, 1.3)
              if (aOk && bOk) {
                pedTable.x[sa] = ax; pedTable.z[sa] = az; pa.x = ax; pa.z = az; syncSeparatedY(pa, sa)
                pedTable.x[sb] = bx; pedTable.z[sb] = bz; pb.x = bx; pb.z = bz; syncSeparatedY(pb, sb)
                movedAny = true
              } else if (bOk && isPedSpotClear(pedTable.x[sb] + ux * pen, pedTable.y[sb], pedTable.z[sb] + uz * pen, true, 1.3)) {
                pedTable.x[sb] += ux * pen; pedTable.z[sb] += uz * pen; pb.x = pedTable.x[sb]; pb.z = pedTable.z[sb]; syncSeparatedY(pb, sb)
                movedAny = true
              } else if (aOk && isPedSpotClear(pedTable.x[sa] - ux * pen, pedTable.y[sa], pedTable.z[sa] - uz * pen, true, 1.3)) {
                pedTable.x[sa] -= ux * pen; pedTable.z[sa] -= uz * pen; pa.x = pedTable.x[sa]; pa.z = pedTable.z[sa]; syncSeparatedY(pa, sa)
                movedAny = true
              }
            }
          }
          if (!movedAny) break
        }
      }
    } else if (wasmRvo && rvoPedCount > 0) {
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], s = pr.slot
        pr.x = pedTable.x[s]; pr.z = pedTable.z[s]
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const ux = spd > 1.5 ? pedTable.vx[s] / spd : pr.ev.hx
          const uz = spd > 1.5 ? pedTable.vz[s] / spd : pr.ev.hz
          pr.y = graph.smoothFeetAt(pr.x, pr.z, ux, uz, pedTable.y[s])
        } else {
          pr.y = graph.clampPedY(pedTable.y[s], pr.x, pr.z, 4)
        }
        pr.movedSpeed = Math.hypot(pedTable.vx[s], pedTable.vz[s])
        const rainSpot = pedTable.cold[s].rainSpot
        if (pr.mode === 'rain' && !pr.rainSheltered && rainSpot && Math.hypot(rainSpot.x - pedTable.x[s], rainSpot.z - pedTable.z[s]) <= 6) {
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
      const s = pr.slot
      const { seed, down, flinch, turned, frozen, lod } = ev
      const { x, z, rtReact, hornFlinch, hornTurn, hornToward, hornGlance, panicRole, panicThreat, panicEnv } = pr
      const gFinal = graph.groundAt(x, z)
      if (!Number.isFinite(gFinal) || gFinal <= -25 || !Number.isFinite(pr.y) || pr.y <= -25) {
        if (s >= 0) pedTable.deleteBySeed(seed)
        continue
      }
      let y = graph.clampPedY(pr.y, x, z, 10)
      if (y <= -25) {
        if (s >= 0) pedTable.deleteBySeed(seed)
        continue
      }
      if (s >= 0 && y !== pr.y) pedTable.y[s] = y
      if (s >= 0 && lod === 1) {
        // The ground is evened out along the way they go. Somebody who comes round at a crawl by a kerb has that way swing from
        // one frame to the next, and both their shoes went up and down with it by 6 cm at a time.
        const stood = pedTable.cold[s].stood ??= { y, at: -1 }, past = seconds - stood.at
        if (!pr.lies && past >= 0 && past < 0.25 && Math.abs(y - stood.y) < 3) {
          const most = (STEPS_UP + Math.hypot(pedTable.vx[s], pedTable.vz[s]) / 2) * past
          // (Never under ground that has just come up, as a tile does when it loads.)
          y = graph.clampPedY(stood.y + Math.max(-most, Math.min(most, y - stood.y)), x, z, 10)
        }
        stood.y = y; stood.at = seconds
      }
      let yaw = pr.yaw
      let glance = 0

      if (panicRole && panicThreat) {
        const towardThreat = Math.atan2(panicThreat.x - x, -(panicThreat.z - z))
        if (panicRole === 'flee' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
          yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        } else if (panicRole === 'film') {
          let by = towardThreat - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw += by * Math.min(1, panicEnv * 1.15)
        } else if (panicRole === 'shelter' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
          yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        } else if (panicRole === 'glance') {
          let to = towardThreat - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
          glance = Math.max(-1, Math.min(1, to)) * panicEnv
        }
      } else if (pr.mode === 'yield' && (pr.threat || pr.carYield)) {
        const escapes = (pr.threat?.pace ?? 0) > 0, towardCar = pr.threat?.towardCar ?? pr.carYield!.towardCar
        const urgency = pr.threat ? 1 : pr.carYield!.urgency
        const steps = (escapes || pr.carYield?.action === 'step') && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5
        if (steps) yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        else if (s >= 0) {
          // The head follows it, and the body only as far as the neck does not go: the shoes stay where they are.
          let by = towardCar - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw = pedTable.yaw[s] + Math.sign(by) * Math.max(0, Math.abs(by) - NECK)
        }
        // The body turns there from the way it was facing, and walks on from the way it then faces.
        if (s >= 0) {
          let by = yaw - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          const most = (escapes ? ESCAPE_TURN : YIELD_TURN) * Math.max(0, dt)
          yaw = pedTable.yaw[s] += Math.max(-most, Math.min(most, by))
        }
        let to = towardCar - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
        glance = Math.max(-1, Math.min(1, to)) * (steps ? 0.55 + 0.45 * urgency : 1)
      } else if (pr.mode === 'rain' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
        yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
      } else if (s >= 0 && pr.mode === 'walk' && pedTable.cold[s].setsOff && (dt <= 1e-4 || Math.hypot(pr.prefVx, pr.prefVz) > 0.01)) {
        yaw = pedTable.yaw[s] = pedTable.cold[s].setsOff!.yaw
      } else if (lod === 1 || rtReact) {
        if (!turned && !rtReact && !hornTurn && s >= 0 && pr.mode === 'walk') {
          const vSpd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const targetYaw = vSpd > 2.5 ? Math.atan2(pedTable.vx[s], -pedTable.vz[s]) : yaw
          const curYaw = pedTable.yaw[s]
          let dyaw = targetYaw - curYaw
          dyaw -= Math.round(dyaw / (Math.PI * 2)) * Math.PI * 2
          const maxTurn = dt > 1e-4 ? (vSpd > 2.5 ? WALK_TURN : 4.0) * Math.max(dt, 1 / 60) : 0
          pedTable.yaw[s] = curYaw + Math.max(-maxTurn, Math.min(maxTurn, dyaw))
          yaw = pedTable.yaw[s]
        } else if (!turned) {
          if (rtReact) { let by = rtReact.toward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * Math.min(1, rtReact.env * 1.15) }
          else if (hornTurn) { let by = hornToward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * hornTurn }
          if (s >= 0) pedTable.yaw[s] = yaw
        }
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
      } else if (s >= 0 && pr.mode === 'walk') {
        // Further off they face along their route, and come round to it from wherever a car had them looking.
        let by = yaw - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
        const most = WALK_TURN * Math.max(dt, 1 / 60)
        yaw = pedTable.yaw[s] += Math.max(-most, Math.min(most, by))
      }
      // A car coming fast is worth a look before anything else is.
      if (pr.threat?.stage === 'look') {
        let to = pr.threat.towardCar - yaw
        to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
        glance = Math.max(-1, Math.min(1, to))
      }

      if (s >= 0 && dt > 1e-4) pedTable.cold[s].went = pr.movedSpeed
      const actualSpeed = s >= 0 ? Math.min(Math.hypot(pedTable.vx[s], pedTable.vz[s]), pedTable.cold[s].went ?? pr.movedSpeed) : ev.speed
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
      } else if (pr.mode === 'yield' && (pr.threat || pr.carYield)) {
        walkingVal = (pr.threat ? pr.threat.pace > 0 : pr.carYield!.action === 'step') && actualSpeed > 1.5 ? 1 : 0
        paceVal = walkingVal > 0 ? Math.max(ev.speed, actualSpeed) : ev.speed
        activityVal = pr.threat ? (walkingVal > 0 ? 'fleeing' : pr.threat.stage === 'watch' ? 'yielding_wait' : 'startled') : walkingVal > 0 ? 'yielding_step' : 'yielding_wait'
      } else if (pr.mode === 'rain') {
        walkingVal = pr.rainSheltered ? 0 : (actualSpeed > 1.5 ? 1 : 0)
        activityVal = pr.rainSheltered ? 'sheltering' : 'seeking_shelter'
      }
      // Still on their way to where their route already stands, they walk there. They stood as they would there, and slid.
      const coming = s >= 0 && pr.mode === 'walk' && !panicRole && !frozen && !rtReact && pr.shockDown <= 0.3 && ev.walking < 1
        && actualSpeed > 2 && Math.hypot(x - pr.nomX, z - pr.nomZ) > BACK_WITHIN
      if (coming) walkingVal = 1
      if (s >= 0) {
        const yielding = (pedTable.flags[s] & PF_HAS_YIELD_UNTIL) !== 0 && seconds < pedTable.yieldUntil[s]
        const stalled = ((dt > 1e-4 || pedTable.cold[s].went !== undefined) && actualSpeed < 1.5) || pedTable.netSpeed[s] < 1.2 || pedTable.stuckS[s] >= 1.0 || yielding
        if (stalled) walkingVal = 0
      }
      p.walking = walkingVal
      // Held up, setting off, or catching up with their route, they take the steps that take them there, and not their route's
      // own. Nobody else hurries: passed or pushed aside they go faster for a moment, and are no runners for it.
      if (s >= 0 && pr.mode === 'walk' && !panicRole && walkingVal > 0 && (coming || pedTable.cold[s].behind || actualSpeed < ev.speed - OFF_PACE)) {
        paceVal = actualSpeed
        if (!pedTable.cold[s].setsOff && Math.abs(actualSpeed - ev.speed) <= OFF_PACE && Math.hypot(x - pr.nomX, z - pr.nomZ) <= BACK_WITHIN) pedTable.cold[s].behind = undefined
      }
      p.pace = paceVal
      p.running = paceVal > 16.5 && walkingVal > 0.2 ? Math.min(1, (paceVal - 16.5) / 8) : 0
      p.reading = lod <= 2 && !rtReact && !panicRole && pr.mode !== 'yield' && !coming && ev.still && ev.far && chance(seed, 29) < 0.45 && !hornFlinch ? ease((ev.stood - 2.5) / 1.2) : 0
      const wasShot = Math.max(down, pr.shockDown) > 0.05 || Boolean(o.injured?.(seed))
      p.filming = !wasShot && panicRole === 'film' ? panicEnv : 0
      p.robotaxiId = rtReact?.car.id
      const panicStart = s >= 0 && (pedTable.flags[s] & PF_HAS_PANIC_AT) !== 0 ? pedTable.panicAt[s] : seconds
      p.move = panicRole === 'shelter' && pr.crouched ? { move: NAMED_MOVES.duck, t: Math.max(0.2, seconds - panicStart) } : undefined
      p.name = undefined
      p.says = undefined
      if (rtReact && !panicRole && pr.mode !== 'yield' && !wasShot && activeThreats.length === 0) {
        const svc = render.serviceOf(rtReact.car)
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
      p.umbrella = pr.rainSheltered ? false : ev.umbrella
      p.time = seconds
      const panicFlinch = panicRole === 'shelter' ? 0.75 * panicEnv : panicRole === 'glance' ? 0.65 * panicEnv : panicRole === 'flee' ? 0.35 * panicEnv : 0
      const cy = pr.mode === 'yield' ? pr.carYield : null
      const yieldFlinch = Math.max(carYieldFlinch(cy), carThreatFlinch(pr.threat))
      p.flinch = Math.max(flinch, hornFlinch, panicFlinch, yieldFlinch)
      p.down = Math.max(down, pr.shockDown)
      p.struck = undefined
      p.glance = glance
      const q = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      q.waiting = ev.waiting; q.crossing = ev.crossing || undefined; q.sig = ev.sig; q.cdx = ev.cdx; q.cdz = ev.cdz
      q.lod = lod; q.archetype = ev.archetype; q.activity = activityVal; q.phase = ev.phase
      q.panicRole = panicRole ?? undefined
      q.sheltered = pr.rainSheltered || undefined
      const divergedOffRoute = !!(pr.lies || panicRole || (s >= 0 && Math.hypot(x - ev.x, z - ev.z) > 6))
      if (ev.crossing || ev.kind === 1 || (divergedOffRoute && graph.inLane(x, z, 3))) crossing.push([x, at[1], z])
      else if (lod === 1 && !p.down) nearPeds.push([x, z])
      n++
    }

    n = emitDriversAndEjected(n, eye, seconds, traffic, living, ejectedDrivers)
    shown.length = n
    rtFilmersStat = filmersNow
    rtYellersStat = yellersNow
    if (held.size > 600) for (const [seed, a] of held) if (seconds - a.at > 5) held.delete(seed)
    pedTable.evictStale(seconds, 400, 4)
    for (const [seed, watch] of watching) if (seconds - watch.seen > 5) watching.delete(seed)
    peopleMs += (performance.now() - t0 - peopleMs) * 0.1
    return shown
  }

  const emitDriversAndEjected = (
    startN: number,
    eye: readonly number[],
    seconds: number,
    traffic: readonly Car[],
    living: Iterable<Car>,
    ejectedDrivers: readonly EjectedDriver[],
  ): number => {
    let n = startN
    const emitCarDriver = (c: Car) => {
      if (c.occupant === 'ejected' || c.model.kind === 'robotaxi' || !render.hasGroundOk(c)) return
      const thing = vehicleThingOf(c.lifecycle)
      if (thing && thing === o.alive.riding) return
      const cab = driverCabinOf(c.model)
      if (!cab) return
      let wx = c.x, wy = c.y, wz = c.z
      let q: readonly [number, number, number, number]
      const w = !isLanding(c.lifecycle) && thing?.alive ? o.alive.where(thing) : null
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
      const thing = vehicleThingOf(c.lifecycle)
      if (!(isDriven(c.lifecycle) || c.occupant === 'seated') || isThrown(c.lifecycle) || !thing?.alive) continue
      emitCarDriver(c)
    }
    for (let ei = 0; ei < ejectedDrivers.length; ei++) {
      const ed = ejectedDrivers[ei]
      if (Math.hypot(ed.x - eye[0], ed.z - eye[2]) > REACH) continue
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = p.at as [number, number, number]
      at[0] = ed.x; at[1] = ed.y; at[2] = ed.z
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
        const tm = pull.elapsed
        const frac = 1 - tm / DRIVER_RISE_SECONDS
        const { frame, seatBlend } = seatTransfer(at, at, seat, rot, ed.fall ? ed.yaw : doorYaw, cab, frac, true)
        p.frame = frac > 0.28 ? frame : undefined
        p.yaw = p.frame ? 0 : ed.fall ? ed.yaw : doorYaw
        p.cabinHeight = cab.cabinHeight
        p.cabinHalfW = cab.cabinHalfW
        p.carEntry = { phase: 'enter', t: DRIVER_RISE_SECONDS - tm, duration: DRIVER_RISE_SECONDS, seatBlend, grip: pull.grip, steps: footing }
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
    return n
  }

  const reset = () => {
    lastSeconds = 0; lastFolkClock = 0; hasFolkStep = false
    lastCrowdShout = -99; crowdShoutsStat = 0; rtFilmersStat = 0; rtYellersStat = 0
    watching.clear(); pedTable.clear(); awningCache.clear(); held.clear()
    pedCarBoxes.length = pedCarsFast.length = 0; pedCarGrid.clear(); pedGrid.clear()
    lastFlowSig = ''; lastFlowRefresh = -99; flowSpansActive = 0
    lastAwningShockLen = o.shocks.filter((s) => s.kind !== 'gunshot').length
    crowdStats.rvoAgents = 0; crowdStats.rvoStepMs = 0; crowdStats.flowActive = false
    crowdStats.panicRoles = { flee: 0, shelter: 0, film: 0, glance: 0 }; crowdStats.rainSheltered = 0
    o.land.nav_flow_clear?.()
  }

  const onSquareEvicted = () => {
    awningCache.clear()
  }

  return {
    pedTable,
    pedGrid,
    pedCarGrid,
    pedCarBoxes,
    shown,
    crossing,
    nearPeds,
    driverCabinOf,
    carAt,
    folk,
    reset,
    onSquareEvicted,
    crowdAiStats: (): CrowdAiStats => ({
      rvoAgents: crowdStats.rvoAgents,
      rvoStepMs: Math.round(crowdStats.rvoStepMs * 1000) / 1000,
      flowActive: crowdStats.flowActive,
      panicRoles: { ...crowdStats.panicRoles },
      rainSheltered: crowdStats.rainSheltered,
    }),
    get lod() { return lastLod },
    get peopleMs() { return peopleMs },
    get reactions() { return { shouts: crowdShoutsStat, filmers: rtFilmersStat, yellers: rtYellersStat } },
  }
}

export type PedSystem = ReturnType<typeof createPedSystem>

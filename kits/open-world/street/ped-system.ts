// Data-Oriented Pedestrian & Crowd Simulation System (`PedSystem`) (#1497 Unit 2).
// Backed by `PedTable` SoA storage + `SpatialHashGrid` (eliminates O(N^2) ped-ped
// separation and O(N_ped * N_car) vehicle-box collision scans) and scaled by
// `PlaceManifest.activityProfile.pedestrianDensity`.
import { DEVICE } from '../../../engine/page/bay.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Person } from '../../../engine/page/people.ts'
import { createNavWarm, warmNav, WARM_TILES, WARM_TILES_PHONE } from '../../../engine/page/nav-warm.ts'
import { DEFAULT_RING_CAPS, REACH, RING3_RADIUS, type LodStats } from '../../../engine/sf-walks.mjs'
import { scaledRingCaps, type Car, type CrowdAiStats, type StreetOptions, type StreetPlaceConfig } from './types.ts'
import { PedTable } from './peds.ts'
import { vehicleRtStuckOf, type VehicleTable } from './vehicles.ts'
import type { StreetModelsRender } from './models-render.ts'
import type { StreetWorldGraph } from './world-graph.ts'
import type { PedFrame, PedSystemHooks, RouteHold } from './ped-frame.ts'
import { createPedObstacles, bodySeparation } from './ped-obstacles.ts'
import { createPedFlow } from './ped-flow.ts'
import { preparePedestrians } from './ped-prepare.ts'
import { createCrowdSolver } from './ped-crowd.ts'
import { createPedPoses } from './ped-poses.ts'
import { createDriverPoses } from './ped-drivers.ts'
import { createWalkersBetween } from './between-steps.ts'

export type { PedSystemHooks } from './ped-frame.ts'
export { carYieldFlinch } from './ped-poses.ts'
export { pedCarBoxPen } from './ped-obstacles.ts'

/** Longer after a step than this (seconds) the walkers are stepped whether it is their turn or not. */
const STEP_AT_LEAST_S = 0.05
const NOBODY_SETTLED: readonly { readonly at: readonly [number, number, number] }[] = []

/** How much faster than others someone goes along their route until they are where they would have been: after watching
 * a stuck car, and after they were knocked down. */
const WATCHED_CATCH_UP = 1.7, LAY_CATCH_UP = 1.2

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
  const shown: Person[] = []
  const held = new Map<number, { x: number; z: number; at: number }>()
  const watching = new Map<number, RouteHold>()
  const navWarm = createNavWarm()
  const obstacles = createPedObstacles(o, graph, vehicles, () => hooks.getParked())
  const { pedCarGrid, pedCarBoxes, carAt } = obstacles
  const flow = createPedFlow(o, graph, () => hooks.getCrashShocks())
  const crowd = createCrowdSolver()
  const { pedGrid } = crowd
  const poses = createPedPoses(o, graph, render, pedTable, shown)
  const { crossing, nearPeds } = poses
  const { driverCabinOf, emitDriversAndEjected } = createDriverPoses(o, render, shown)

  const between = createWalkersBetween()
  let lastSeconds = 0, lastFolkClock = 0, hasFolkStep = false, folkPass = 0, warmedBetween = false
  let macroAt = -99, macroRing3 = 0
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

  const hasWasmCrowd = (): boolean => !!(o.land.memory && o.land.crowd_step && o.land.crowd_agents_ptr)

  /**
   * The people of one frame. Drawn at over 72 frames a second not every one of them steps the walkers (`walkersStep`): in
   * the others they go on as they went (between-steps.ts), and only the drivers are put on their seats afresh.
   */
  const folk = (view: View, seconds: number = hasFolkStep ? lastSeconds : hooks.getSimTime()): readonly Person[] => {
    if (!hooks.isEnabled()) { shown.length = 0; return shown }
    hooks.begin()
    const since = seconds - lastSeconds
    if (!hasFolkStep || hooks.walkersStep() || !(since > 0 && since < STEP_AT_LEAST_S)) return step(view, seconds)
    const t0 = performance.now()
    warmNav(o.land, navWarm, view.eye[0], view.eye[2], since, DEVICE === 'phone' ? WARM_TILES_PHONE : WARM_TILES)
    warmedBetween = true
    const n = between.goOn(shown, since, o.taken)
    for (let i = 0; i < n; i++) (shown[i] as { time?: number }).time = seconds
    shown.length = emitDriversAndEjected(n, view.eye, seconds, hooks.getTraffic(), hooks.getLiving(), hooks.getEjectedDrivers())
    peopleMs += (performance.now() - t0 - peopleMs) * 0.1
    return shown
  }

  const step = (view: View, seconds: number): readonly Person[] => {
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
      between.after(shown, 0, 0)
      peopleMs += (performance.now() - t0 - peopleMs) * 0.1
      return shown
    }

    flow.updateAwnings()
    const activeThreats = flow.syncPanicFlow(eye, t)
    // (The frames between two steps have the time for it; skip upkeep on frames where panic flow already did Wasm nav work, #2855.)
    if (warmedBetween) warmedBetween = false
    else if (!flow.didNavWork) warmNav(o.land, navWarm, eye[0], eye[2], dt, DEVICE === 'phone' ? WARM_TILES_PHONE : WARM_TILES)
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

    obstacles.indexCars(eye, dt, traffic, depotCars, trams, cables)
    const separateFromBodies = bodySeparation(o, obstacles.propPush, bodies, settled)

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
    const { rollingCars, fastCars } = obstacles.rollingNear(eye)
    const cap = wasmRvo ? (o.land.crowd_capacity?.() ?? 512) : 0
    const maxRvoPeds = wasmRvo ? Math.max(0, cap - 96) : 0
    const frame: PedFrame = {
      o, graph, pedTable, obstacles, flow, held, watching, eye, bodies, settled, separateFromBodies,
      t, seconds, dt, simTime, prevFolkClock, prevSeconds, pausedGap, rewound, folkPass, rain,
      activeThreats, activeHorn, nearMissCues, stuckRT, rollingCars, fastCars,
      wasmRvo, rvoDt, cap, maxRvoPeds, preps: [], rvoIndices: [],
      panicCounts: { flee: 0, shelter: 0, film: 0, glance: 0 }, rainShelteredNow: 0,
    }

    preparePedestrians(frame, queried.people)
    const rvoStepMs = crowd.step(frame)
    crowdStats.rvoAgents = frame.rvoIndices.length
    crowdStats.rvoStepMs = rvoStepMs
    crowdStats.flowActive = flow.flowSpansActive > 0 && activeThreats.length > 0
    crowdStats.panicRoles = frame.panicCounts
    crowdStats.rainSheltered = frame.rainShelteredNow

    const { n, filmersNow, yellersNow } = poses.emit(frame, view, nearCars)
    between.after(shown, n, dt)
    shown.length = emitDriversAndEjected(n, eye, seconds, traffic, living, ejectedDrivers)
    poses.finish(filmersNow, yellersNow)
    if (held.size > 600) for (const [seed, a] of held) if (seconds - a.at > 5) held.delete(seed)
    pedTable.evictStale(seconds, 400, 4)
    for (const [seed, watch] of watching) if (seconds - watch.seen > 5) watching.delete(seed)
    peopleMs += (performance.now() - t0 - peopleMs) * 0.1
    return shown
  }

  const reset = () => {
    lastSeconds = 0; lastFolkClock = 0; hasFolkStep = false; warmedBetween = false
    between.reset()
    poses.reset()
    watching.clear(); pedTable.clear(); held.clear()
    obstacles.reset(); pedGrid.clear()
    flow.reset()
    crowdStats.rvoAgents = 0; crowdStats.rvoStepMs = 0; crowdStats.flowActive = false
    crowdStats.panicRoles = { flee: 0, shelter: 0, film: 0, glance: 0 }; crowdStats.rainSheltered = 0
    o.land.nav_flow_clear?.()
  }

  const onSquareEvicted = () => {
    flow.clearAwnings()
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
    get reactions() { return poses.reactions },
  }
}

export type PedSystem = ReturnType<typeof createPedSystem>

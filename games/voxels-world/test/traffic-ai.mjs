// Phase 3A Living City Traffic AI Overhaul (#164): deterministic headless simulation & anti-deadlock test.
// Proves:
//   1. Seed-derived per-driver profiles produce distinct speed biases, rain braking elongation, and horn patience.
//   2. Budgeted local junction detour planner avoids craters, stalled robotaxis, and dead-end traps within <= 20 expansions & caches cleanly.
//   3. Stalled PayMo / Blast Crater Anti-Deadlock: 8+ vehicles smoothly change lanes or detour with 0 permanent deadlocks & 0 OBB overlaps.
//   4. Emergency Siren Coupling: active ambulance/police siren cone pulls regular traffic to right kerb & slows them, then merges them back
//      once passed, emits pulsing red/blue roof flasher lights, and clears red lights safely.
//   5. Pedestrian-Vehicle Coupling: crosswalk yielding respects driver caution + rain braking scale, hurried drivers honk earlier,
//      and near-misses emit structured cues that trigger visible pedestrian flinch & step-back reactions.
//
//   node games/voxels-world/test/traffic-ai.mjs
import { readdirSync, readFileSync } from 'node:fs'
import { createWalkGraph, lightFor, phaseOf, phaseTiming } from '../../../engine/sf-walks.mjs'
import {
  MARKED_PATROL,
  SIREN_RANGE,
  createDetourCache,
  crosswalkYieldBuffer,
  detectPedestrianNearMiss,
  driverProfile,
  evaluateSirenYield,
  isClosedTunnelApproach,
  isLaneClear,
  planLocalDetour,
  rainDrivingFactors,
} from '../../../engine/page/traffic-ai.ts'
import { boxGap, pickCivilianPaint, street, trafficObstacleGap } from '../../../kits/open-world/street/index.ts'
import { setHuskStreet } from '../../../engine/page/husk-car.ts'
import { PAVEMENT_TOP } from '../../../kits/open-world/street/types.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. Individualized Per-Driver Profiles & Rain Coupling ────────────────────
console.log('1. Per-driver profiles & rain wet-surface coupling')
{
  const seen = new Set()
  let boundsOk = true
  const byArch = { cautious: [], commuter: [], assertive: [], hurried: [], delivery: [], emergency: [] }

  for (let seed = 1; seed <= 240; seed++) {
    const kind = seed % 17 === 0 ? 'van' : seed % 23 === 0 ? 'robotaxi' : 'car'
    const em = seed % 37 === 0 ? (seed % 2 === 0 ? 'police' : 'ambulance') : undefined
    const p = driverProfile(seed, kind, em)
    const p2 = driverProfile(seed, kind, em)
    if (
      p.archetype !== p2.archetype ||
      p.speedBias !== p2.speedBias ||
      p.rainBrakeScale !== p2.rainBrakeScale ||
      p.hornImpatience !== p2.hornImpatience
    ) boundsOk = false
    if (
      p.caution < 0.4 || p.caution > 1.4 ||
      p.aggression < 0 || p.aggression > 1 ||
      p.speedBias < 0.82 || p.speedBias > 1.22 ||
      p.rainBrakeScale < 1.15 || p.rainBrakeScale > 1.75 ||
      p.laneChangeWillingness < 0 || p.laneChangeWillingness > 1
    ) boundsOk = false
    seen.add(p.archetype)
    byArch[p.archetype].push(p)
  }

  const avg = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0) / Math.max(1, arr.length)
  const cautiousSpd = avg(byArch.cautious, (p) => p.speedBias)
  const commuterSpd = avg(byArch.commuter, (p) => p.speedBias)
  const hurriedSpd = avg(byArch.hurried, (p) => p.speedBias)
  const cautiousHorn = avg(byArch.cautious, (p) => p.hornImpatience)
  const hurriedHorn = avg(byArch.hurried, (p) => p.hornImpatience)
  const cautiousGap = avg(byArch.cautious, (p) => p.followGapCells)
  const hurriedGap = avg(byArch.hurried, (p) => p.followGapCells)

  check(seen.size === 6 && boundsOk, `all 6 driver archetypes generated deterministically within spec bounds (${[...seen].join(', ')})`)
  check(
    hurriedSpd > commuterSpd && commuterSpd > cautiousSpd && hurriedHorn < cautiousHorn && cautiousGap > hurriedGap,
    `distinct profile spread: speed ${cautiousSpd.toFixed(2)} < ${commuterSpd.toFixed(2)} < ${hurriedSpd.toFixed(2)}, horn patience ${hurriedHorn.toFixed(2)}s vs ${cautiousHorn.toFixed(2)}s, gap ${cautiousGap.toFixed(1)} vs ${hurriedGap.toFixed(1)} cells`,
  )

  const sampleCautious = byArch.cautious[0]
  const dry = rainDrivingFactors(sampleCautious, 0.1)
  const wet = rainDrivingFactors(sampleCautious, 0.9)
  check(
    dry.brakeMult === 1 && dry.gapMult === 1 && wet.brakeMult > 1.35 && wet.gapMult > 1.28 && wet.cornerSpeedScale < 0.85,
    `rain braking & corner scaling active for rain > 0.2 (dry=${dry.brakeMult.toFixed(2)}x -> wet=${wet.brakeMult.toFixed(2)}x brake, ${wet.gapMult.toFixed(2)}x gap, ${wet.cornerSpeedScale.toFixed(2)}x corner)`,
  )
}

// ── 2. Budgeted Local Junction Detour Planner & Lane Clearance ───────────────
console.log('2. Budgeted local junction detour planner & lane-change clearance')
{
  // Synthetic road graph:
  //   R_IN (0 -> 1) splits at node 1 into:
  //     - R_BLOCKED (1 -> 2, straight east, BLOCKED by crater)
  //     - R_TRAP (1 -> 3, north 1-hop stub whose only outgoing road is ALSO blocked)
  //     - R_BYPASS_1 (1 -> 4, south) -> R_BYPASS_2 (4 -> 5, east) -> R_BYPASS_3 (5 -> 2, north)
  const mkRoad = (key, way, a, b, next, tx, tz, len = 320, lanes = 2, blocked = false) => ({
    key, way, a, b, lanes, flags: 0x30, next, cls: 3, wired: false, blocked, len, mx: 0, mz: 0, tx, tz,
  })
  const roadList = [
    mkRoad('10/0/1', 10, 0, 1, ['10/1/2', '20/1/3', '30/1/4'], 1, 0, 320, 2, false),
    mkRoad('10/1/2', 10, 1, 2, ['10/2/6'], 1, 0, 320, 2, true), // cratered straight road
    mkRoad('20/1/3', 20, 1, 3, ['21/3/7'], 0, -1, 140, 1, false), // dead-end trap
    mkRoad('21/3/7', 21, 3, 7, [], 1, 0, 140, 1, true), // blocked beyond trap
    mkRoad('30/1/4', 30, 1, 4, ['31/4/5'], 0, 1, 220, 2, false), // clean bypass leg 1
    mkRoad('31/4/5', 31, 4, 5, ['32/5/2'], 1, 0, 320, 2, false), // clean bypass leg 2
    mkRoad('32/5/2', 32, 5, 2, ['10/2/6'], 0, -1, 220, 2, false), // rejoins past crater
    mkRoad('10/2/6', 10, 2, 6, [], 1, 0, 320, 2, false),
  ]
  const byKey = new Map(roadList.map((r) => [r.key, r]))
  const graph = {
    getRoad: (k) => byKey.get(k),
    isOpen: (r) => !r.blocked,
    tangentAt: (r) => ({ tx: r.tx, tz: r.tz }),
  }
  const cache = createDetourCache(32)
  const blocked = new Set(['10/1/2', '21/3/7'])
  const d1 = planLocalDetour(graph, byKey.get('10/0/1'), blocked, { maxExpansions: 20, cache })
  const d2 = planLocalDetour(graph, byKey.get('10/0/1'), blocked, { maxExpansions: 20, cache })

  check(
    !!d1 && d1.nextKey === '30/1/4' && d1.expansions <= 20 && !d1.fromCache && !!d2 && d2.nextKey === '30/1/4' && d2.fromCache,
    `local detour picks multi-hop clear bypass ${d1?.nextKey} over blocked/trap roads (${d1?.expansions} expansions <= 20, cache hit verified)`,
  )

  // Lane clearance rejects adjacent occupied car and accepts open lane.
  const obstacles = [
    { x: 100, z: 33, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 40, id: 2 },
    { x: 180, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 0, id: 3, stalled: true },
  ]
  const blockedRight = isLaneClear({ id: 1, x: 100, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 20, lateralShift: 33 }, obstacles)
  const clearLeft = isLaneClear({ id: 1, x: 100, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 20, lateralShift: -33 }, obstacles)
  check(!blockedRight && clearLeft, 'isLaneClear rejects occupied right lane and approves clear left lane')
}

// ── Shared Headless `street()` Harness Builder ───────────────────────────────
function encodeSingleRun(n, paletteIndex = 0) {
  const bytes = []
  let v = n
  do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
  bytes.push(paletteIndex & 127)
  return Buffer.from(bytes).toString('base64')
}

function createMockCarModel(id, kind, long = 44, wide = 18, tall = 15) {
  const runs = encodeSingleRun(long * tall * wide, 0)
  return {
    name: `grey ${id}`,
    kind,
    size: [long, tall, wide],
    body: { palette: [0, 12], runs: encodeSingleRun(long * tall * wide, 1) },
    motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size: [long, tall, wide], per: 1, low: [0, 0, 0], palette: [0, 12], runs }],
    variants: [{ name: 'white', body: [0, 12], looks: [[0, 12]] }],
    // A kept car with no detailed exterior leaves the spawn pool (#1679); the mocks stand in for detailed cars.
    sculpted: { base: `${id}_base.vlod` },
  }
}

/**
 * Builds a closed two-block SF arterial loop with multi-lane main street, parallel bypass detour street,
 * and cross streets so vehicles circulate continuously without hitting dead ends.
 *
 *   Node 1 (0, 0) ===R1 (2 lanes, east)===> Node 2 (600, 0) ===R2 (2 lanes, east)===> Node 3 (1300, 0)
 *        ^                                       |                                        |
 *      R_W (west return)                      R_S1 (south bypass)                      R_E (south)
 *        |                                       v                                        v
 *   Node 6 (0, 500) <===R_B2 (west)==== Node 5 (600, 500) <===R_B1 (west)==== Node 4 (1300, 500)
 *                                                |
 *                                        R_BYP_E (east bypass 5->4)
 */
function buildTestSquare({ r2Lanes = 2, signalNode = 0, walk = [] } = {}) {
  const ctlOf = (b) => (b === signalNode ? 2 : 0)
  // Road format: [way, a, b, lanes, flags, nextPairs, ctl, x0, z0, x1, z1]
  // Opposite directions of a two-way street share the same `way` id (matching sf/life.py & OSM).
  const roads = [
    // North arterial (way 100): eastbound 1->2->3 and westbound 3->2->1
    [100, 1, 2, 2, 0x30, [100, 3, 200, 5], ctlOf(2), 0, 0, 600, 0],
    [100, 2, 3, r2Lanes, 0x30, [300, 4], ctlOf(3), 600, 0, 1300, 0],
    [100, 3, 2, 2, 0x30, [100, 1, 200, 5], ctlOf(2), 1300, 0, 600, 0],
    [100, 2, 1, 2, 0x30, [500, 6], ctlOf(1), 600, 0, 0, 0],
    // East cross-street (way 300): southbound 3->4 and northbound 4->3
    [300, 3, 4, 2, 0x30, [400, 5], ctlOf(4), 1300, 0, 1300, 500],
    [300, 4, 3, 2, 0x30, [100, 2], ctlOf(3), 1300, 500, 1300, 0],
    // Center cross-street (way 200): southbound 2->5 and northbound 5->2
    [200, 2, 5, 2, 0x30, [400, 4, 400, 6], ctlOf(5), 600, 0, 600, 500],
    [200, 5, 2, 2, 0x30, [100, 3, 100, 1], ctlOf(2), 600, 500, 600, 0],
    // South arterial (way 400): eastbound 6->5->4 and westbound 4->5->6
    [400, 6, 5, 2, 0x30, [400, 4, 200, 2], ctlOf(5), 0, 500, 600, 500],
    [400, 5, 4, 2, 0x30, [300, 3], ctlOf(4), 600, 500, 1300, 500],
    [400, 4, 5, 2, 0x30, [400, 6, 200, 2], ctlOf(5), 1300, 500, 600, 500],
    [400, 5, 6, 2, 0x30, [500, 1], ctlOf(6), 600, 500, 0, 500],
    // West cross-street (way 500): southbound 1->6 and northbound 6->1
    [500, 1, 6, 2, 0x30, [400, 5], ctlOf(6), 0, 0, 0, 500],
    [500, 6, 1, 2, 0x30, [100, 2], ctlOf(1), 0, 500, 0, 0],
  ]
  return { walk, roads, park: [], rail: [], heads: [] }
}

/** Looks down the walled road from its west end: a street the player looks along gets its cars whatever the dice say (#2504). */
const ALONG_WALLS = [500, 80, 16.5]

async function runHeadlessStreet(opts, fn) {
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document

  const sq = opts.square ?? buildTestSquare()
  const cars = {
    saloon: createMockCarModel('saloon', 'car', 44, 18, 15),
    suv: createMockCarModel('suv', 'car', 46, 19, 17),
    van: createMockCarModel('van', 'van', 50, 19, 20),
    // The robotaxi service drives its record's car only when that ships a sculpted package (#2239): no procedural stand-in.
    paymo: createMockCarModel('paymo', 'robotaxi', 46, 19, 17),
  }
  if (opts.transit) cars.streetcar = createMockCarModel('streetcar', 'tram', 142, 27, 34)
  Object.assign(cars, opts.extraCars)

  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const answer = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return Response.json({
      life: { [opts.squareName ?? '500.0_4250.0']: { path: 'sq.json' } },
      transit: opts.transit && { path: 'transit.json' },
    })
    if (s.endsWith('life/sq.json')) return Response.json(sq)
    if (s.endsWith('life/transit.json')) return Response.json(opts.transit)
    if (s.endsWith('cars/index.json')) return Response.json({ cars: Object.entries(cars).map(([id, car]) => ({ id, kind: car.kind })) })
    for (const [id, car] of Object.entries(cars)) if (s.endsWith(`cars/${id}.json`)) return Response.json(car)
    return new Response('{}', { status: 404 })
  }
  /** Files asked for and not read yet. */
  let unread = 0
  globalThis.fetch = async (url) => {
    unread++
    const got = await answer(url), read = got.json.bind(got)
    if (!got.ok) unread--
    else got.json = async () => { try { return await read() } finally { unread-- } }
    return got
  }
  /** Lets the street read what it has asked for, however long that takes on a busy machine. */
  const settled = async () => {
    const late = performance.now() + 20_000
    do {
      await new Promise((r) => setTimeout(r, 30))
      if (performance.now() > late) throw Error(`the street has not read ${unread} of its files after 20 s`)
    } while (unread)
  }

  let clockSec = opts.startClock ?? 1000
  let rainVal = opts.rain ?? 0
  const shocks = opts.shocks ?? []
  const bodies = opts.bodies ?? []
  const horns = []
  const noopPieces = {
    add: () => ({
      pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1,
      born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 },
      destroy() {},
    }),
    refit() {},
  }
  const noopAlive = {
    things: [], riding: null, where: () => null,
    spawn: async () => ({ alive: false }),
    place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
  }
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: opts.land ?? {
        ground_at: () => 40,
        feet_at: () => 41,
        world_kind: (_x, y) => (y < 41 ? 6 : 0),
        top_at: () => 6,
      },
      fine: opts.fine,
      hour: () => 13,
      rain: () => rainVal,
      clock: () => clockSec,
      shocks,
      bodies: () => bodies,
      pushOutProps: opts.pushOutProps,
      feet: () => null,
      pieces: noopPieces,
      alive: opts.alive ?? noopAlive,
      hud: noopHud,
      input: opts.input ?? noopInput,
      onHorn: (h) => horns.push(h),
    })

    const view = { eye: opts.eye ?? [650, 80, 250], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    // Boot & let mocked async fetches resolve cleanly.
    st.frame(0.05, view)
    await settled()
    st.frame(0.05, view)
    await settled()
    st.frame(0.05, view)
    // (That frame takes the map in, but for a few milliseconds by the clock: a busy machine needs more frames, in which no time goes by in the street.)
    for (const late = performance.now() + 20_000; !(st.ready && st.debug.heldSquares.length) && performance.now() < late; ) { st.frame(0, view); await new Promise((r) => setTimeout(r, 5)) }

    const ctx = {
      st,
      view,
      horns,
      bodies,
      shocks,
      setRain: (v) => { rainVal = v },
      step: (dt = 0.05, solverPending = false) => { clockSec += dt; st.frame(dt, view, solverPending) },
      setClock: (v) => { clockSec = v },
      getClock: () => clockSec,
    }
    return await fn(ctx)
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

/** Checks every active traffic pair for OBB overlap (returns worst penetration gap in cells; >= -1.0 means zero overlap). */
function worstVehiclePairGap(snaps) {
  let worst = Infinity
  let pair = null
  for (let i = 0; i < snaps.length; i++) {
    const a = snaps[i]
    const afx = Math.cos(a.heading), afz = Math.sin(a.heading)
    for (let j = i + 1; j < snaps.length; j++) {
      const b = snaps[j]
      if (Math.abs(a.x - b.x) > 160 || Math.abs(a.z - b.z) > 160) continue
      const g = boxGap(a.x, a.z, afx, afz, a.long / 2, a.wide / 2, b.x, b.z, Math.cos(b.heading), Math.sin(b.heading), b.long / 2, b.wide / 2)
      if (g < worst) { worst = g; pair = [a.id, b.id] }
    }
  }
  return { worst, pair }
}

// ── 3. Stalled PayMo Robotaxi Anti-Deadlock (8+ Cars, 0 Overlaps, 0 Snaps) ───
console.log('3. Stalled PayMo anti-deadlock simulation (multi-lane overtake + detour)')
await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2 }) }, async ({ st, step }) => {
  // Spawn 10 traffic vehicles flowing along the loop; freeze a PayMo robotaxi right on the 2-lane arterial!
  const stuckInfo = st.robotaxis.triggerStuck('intersection', 'paymo')
  // Also ensure plenty of vehicles are queued / approaching behind the stalled PayMo (8+ vehicles total).
  let prevPos = new Map()
  let maxSingleStepJump = 0
  let overlapTicks = 0
  let worstGap = Infinity
  let maxTrafficSeen = 0
  const maxStuckById = new Map()
  const clearedPastIds = new Set()
  const stuckId = stuckInfo?.id ?? -1

  for (let tick = 0; tick < 700; tick++) {
    step(0.05)
    const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
    if (snap.length > maxTrafficSeen) maxTrafficSeen = snap.length
    const { worst } = worstVehiclePairGap(snap)
    if (worst < worstGap) worstGap = worst
    if (worst < -1.0) overlapTicks++

    const nextPos = new Map()
    for (const c of snap) {
      nextPos.set(c.id, [c.x, c.z])
      if (c.id !== stuckId) {
        const prevMax = maxStuckById.get(c.id) ?? 0
        if (c.stuck > prevMax) maxStuckById.set(c.id, c.stuck)
        if (stuckInfo && c.x > stuckInfo.x + 60 && Math.abs(c.z - stuckInfo.z) < 90) clearedPastIds.add(c.id)
      }
      const p = prevPos.get(c.id)
      if (p) {
        const jump = Math.hypot(c.x - p[0], c.z - p[1])
        // Max physical travel in 0.05 s at 160 cells/s is ~8 cells; flag any sudden lane-snap (> 18 cells).
        if (jump > maxSingleStepJump) maxSingleStepJump = jump
      }
    }
    prevPos = nextPos
  }

  const stats = st.trafficAiStats()
  const permanentDeadlocks = [...maxStuckById.values()].filter((s) => s > 8.5).length
  check(
    !!stuckInfo && maxTrafficSeen >= 8,
    `simulated stalled PayMo (#${stuckInfo?.id}) with ${maxTrafficSeen} active traffic vehicles (>= 8)`,
  )
  check(
    stats.laneChanges > 0 && (stats.deadlocksResolved > 0 || stats.detours > 0) && permanentDeadlocks === 0,
    `queue cleared cleanly with 0 permanent deadlocks (laneChanges=${stats.laneChanges}, detours=${stats.detours}, resolved=${stats.deadlocksResolved}, maxStuck>8.5s=${permanentDeadlocks}, passed=${clearedPastIds.size})`,
  )
  check(
    overlapTicks === 0 && maxSingleStepJump < 18,
    `0 vehicle overlaps (worstGap=${worstGap.toFixed(2)} cells, overlapTicks=${overlapTicks}) and smooth lateral motion (maxStep=${maxSingleStepJump.toFixed(1)} cells)`,
  )
})

// ── 4. Blast Crater Road Blockage & Prior-Junction Detouring ─────────────────
console.log('4. Blast crater road blockage & prior-junction detouring')
{
  let craterActive = false
  const craterCenter = [950, 41, 16.5]
  const craterShocks = []
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 2 }),
    shocks: craterShocks,
    land: {
      ground_at: () => 40,
      feet_at: () => 41,
      world_kind: (x, y, z) => {
        if (craterActive && Math.hypot(x - craterCenter[0], z - craterCenter[2]) < 55 && y >= 36 && y <= 41) return 0
        return y < 41 ? 6 : 0
      },
      top_at: () => 6,
    },
  }, async ({ st, view, step }) => {
    // Trigger a blast crater right in the middle of road 100/2/3 (`x=950, z=16.5`).
    craterActive = true
    craterShocks.push({ at: craterCenter, radius: 42, t: 1000 })
    // Run one frame to register the blast, wait briefly for probe() delay (1.5 s wall time in street.ts -> use fast wait?
    // Wait: probe() checks `performance.now()/1000 >= s.when` where `when = now + 1.5`, so wait 1.55 s once!).
    step(0.05)
    await new Promise((r) => setTimeout(r, 1580))

    let overlapTicks = 0
    let worstGap = Infinity
    let maxTraffic = 0
    const maxStuckById = new Map()

    for (let tick = 0; tick < 600; tick++) {
      step(0.05)
      const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
      if (snap.length > maxTraffic) maxTraffic = snap.length
      const { worst } = worstVehiclePairGap(snap)
      if (worst < worstGap) worstGap = worst
      if (worst < -1.0) overlapTicks++
      for (const c of snap) {
        maxStuckById.set(c.id, Math.max(maxStuckById.get(c.id) ?? 0, c.stuck))
      }
    }

    const cnt = st.count(view, 2200)
    const stats = st.trafficAiStats()
    const deadlocks = [...maxStuckById.values()].filter((s) => s > 9.0).length
    check(
      cnt.craters >= 1 && cnt.blockedRoads >= 1 && maxTraffic >= 8,
      `crater detected and road marked blocked (craters=${cnt.craters}, blockedRoads=${cnt.blockedRoads}, traffic=${maxTraffic})`,
    )
    check(
      stats.detours > 0 && deadlocks === 0 && overlapTicks === 0,
      `approaching traffic detoured cleanly around crater with 0 deadlocks & 0 overlaps (detours=${stats.detours}, laneChanges=${stats.laneChanges}, resolved=${stats.deadlocksResolved}, worstGap=${worstGap.toFixed(2)})`,
    )
  })
}

// ── 5. Emergency Vehicle Siren Cone, Kerb Yielding, Red-Light Priority & Lights ──
console.log('5. Emergency vehicles: acoustic siren cone, kerb yield, resume & roof flashers')
{
  // Unit check of siren cone boundaries (45 m / 50° cone + 18 m omni, release after passing).
  const emitter = [{ id: 99, kind: 'ambulance', x: 200, y: 40, z: 16.5, hx: 1, hz: 0, v: 110, active: true }]
  const aheadInCone = evaluateSirenYield({ id: 1, x: 520, y: 40, z: 40, hx: 1, hz: 0, lane: 0, lanes: 2 }, emitter)
  const behindCleared = evaluateSirenYield({ id: 2, x: 100, y: 40, z: 16.5, hx: 1, hz: 0, lane: 0, lanes: 2 }, emitter)
  const farSideOut = evaluateSirenYield({ id: 3, x: 220, y: 40, z: 300, hx: 1, hz: 0, lane: 0, lanes: 2 }, emitter)
  const closeOmni = evaluateSirenYield({ id: 4, x: 240, y: 40, z: 140, hx: 0, hz: -1, lane: 0, lanes: 2 }, emitter)
  check(
    aheadInCone.yielding && aheadInCone.targetShift > 10 && aheadInCone.speedCapScale < 0.7 &&
    !behindCleared.yielding && !farSideOut.yielding && closeOmni.yielding && SIREN_RANGE === 450,
    `siren cone geometry exact: ahead yields (+${aheadInCone.targetShift.toFixed(1)} cells, speedCap=${aheadInCone.speedCapScale.toFixed(2)}), omni yields, behind/outside clear`,
  )

  // Full integrated simulation with spawned ambulance approaching cars & signalized intersection.
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2, signalNode: 2 }) }, async ({ st, step }) => {
    // Spawn an ambulance behind traffic on eastbound road 100/1/2 heading toward 100/2/3.
    const amb = st.spawnEmergency({ kind: 'ambulance', roadKey: '100/1/2', lane: 0, s: 25, siren: true })
    // Also spawn a second emergency police car on another leg to verify multiple emitters & lights.
    const pol = st.spawnEmergency({ kind: 'police', roadKey: '400/5/4', lane: 0, s: 30, siren: true })

    let maxYieldShiftSeen = 0
    const yieldedState = new Map()
    let overlapTicks = 0
    let redFlashCount = 0
    let blueFlashCount = 0

    const mockSink = {
      quality: 'high', dark: 0, eyeX: 650, eyeY: 80, eyeZ: 250, fwdX: 1, fwdY: 0, fwdZ: 0,
      addPoint(_px, _py, _pz, cr, cg, cb) {
        if (cr > cb * 2 && cr > 0.5) redFlashCount++
        if (cb > cg * 0.9 && cb > 0.5) blueFlashCount++
      },
      addSpot() {},
      addVehicle() {},
      addStreetLamps() {},
    }

    for (let tick = 0; tick < 550; tick++) {
      step(0.05)
      if (tick % 3 === 0) st.lights(mockSink)
      const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
      const { worst } = worstVehiclePairGap(snap)
      if (worst < -1.0) overlapTicks++

      for (const c of snap) {
        if (c.emergency) continue
        const sy = c.sirenYieldShift ?? 0
        if (sy > maxYieldShiftSeen) maxYieldShiftSeen = sy
        if (sy > 5 && !yieldedState.has(c.id)) yieldedState.set(c.id, { peak: sy, merged: false, resumed: false })
        const stY = yieldedState.get(c.id)
        if (stY) {
          if (sy > stY.peak) stY.peak = sy
          if (sy < 1.5) {
            stY.merged = true
            if (c.v > 35) stY.resumed = true
          }
        }
      }
    }

    const mergedCount = [...yieldedState.values()].filter((y) => y.merged).length
    const resumedCount = [...yieldedState.values()].filter((y) => y.resumed).length
    const stats = st.trafficAiStats()
    check(
      !!amb && !!pol && stats.activeEmergency >= 2 && stats.sirenYields >= 1 && maxYieldShiftSeen >= 5,
      `emergency vehicles spawned & induced right-kerb siren yields (active=${stats.activeEmergency}, sirenYields=${stats.sirenYields}, maxKerbShift=+${maxYieldShiftSeen.toFixed(1)} cells)`,
    )
    check(
      mergedCount >= 2 && resumedCount >= 2 && overlapTicks === 0,
      `${mergedCount}/${yieldedState.size} yielding cars smoothly merged back into lane & ${resumedCount} resumed speed after emergency passed with 0 overlaps`,
    )
    check(
      redFlashCount > 0 && blueFlashCount > 0,
      `pulsing emergency roof flasher lights emitted via LocalLightSink even in daylight (red=${redFlashCount}, blue=${blueFlashCount})`,
    )
  })
}

// ── 5b. The police car is the Caliber Interceptor once it is loaded, else the Richter K3 (#584) ──
console.log('5b. Police dispatch prefers the patrol car, falling back to the SUV')
for (const withPatrol of [true, false]) {
  const extraCars = withPatrol ? { patrol: createMockCarModel('patrol', 'car', 48, 20, 14) } : {}
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2, signalNode: 2 }), extraCars }, async ({ st }) => {
    const pol = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 30, siren: true })
    const car = pol && st.snapshot(pol.x, pol.z, 5).find((c) => c.id === pol.id)
    const want = withPatrol ? 'grey patrol' : 'grey suv'
    check(car?.name === want, `police dispatch ${withPatrol ? 'with' : 'without'} a patrol car sends a ${want} (${car?.name})`)
    if (pol) {
      const hit = st.raycast([pol.x, pol.y + 6, pol.z + 80], [0, 0, -1], 200)
      check(hit?.id === pol.id && hit?.emergency === 'police', `raycast on police cruiser carries emergency='police' (got ${hit?.emergency})`)
    }
  })
}

// ── 5c. No civilian traffic or parked car wears the police interceptor livery ──
console.log('5c. Civilian spawns never wear the police interceptor livery')
{
  const patrolSpec = {
    id: 'patrol',
    heroLivery: { variant: 'patrol' },
    variants: ['patrol', 'black', 'white', 'red', 'blue', 'silver'].map((name) => ({ name })),
  }
  let leaked = 0
  for (let i = 0; i < 100; i++) {
    const p = pickCivilianPaint(patrolSpec, () => (i % 10) / 10, () => i / 100)
    if (p < 0 || patrolSpec.variants[p].name === 'patrol') leaked++
  }
  check(leaked === 0, `pickCivilianPaint never selects police livery (-1 or 'patrol') across 100 rolls (leaked=${leaked})`)

  const patrolModel = {
    ...createMockCarModel('patrol', 'car', 48, 20, 14),
    name: 'Caliber Interceptor',
    heroLivery: { variant: 'patrol' },
    variants: ['patrol', 'black', 'white', 'red', 'blue', 'silver'].map((name) => ({ name, body: [12], looks: [[12]] })),
  }
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2, signalNode: 2 }), extraCars: { patrol: patrolModel } }, async ({ st, step }) => {
    for (let i = 0; i < 20; i++) step(0.1)
    const all = st.snapshot(650, 250, 3000)
    const fakeCops = all.filter((c) => c.modelId === 'patrol' && c.emergency !== 'police' && (c.name === 'Caliber Interceptor' || c.name.startsWith('patrol ')))
    check(fakeCops.length === 0, `0 civilian parked/traffic cars wear the police interceptor livery (checked ${all.length} vehicles, fake=${fakeCops.length})`)
  })
}

// ── 6. Pedestrian-Vehicle Coupling: Crosswalk Caution, Rain & Near-Miss Cues ─
console.log('6. Pedestrian-vehicle coupling (crosswalk yield, rain, & near-miss reaction cues)')
{
  const cautiousP = driverProfile(4, 'robotaxi')
  const hurriedP = Array.from({ length: 80 }, (_, i) => driverProfile(i + 1, 'car')).find((p) => p.archetype === 'hurried')
  const dryCautious = crosswalkYieldBuffer(cautiousP, 60, 0)
  const dryHurried = crosswalkYieldBuffer(hurriedP, 60, 0)
  const wetCautious = crosswalkYieldBuffer(cautiousP, 60, 0.9)
  const wetHurried = crosswalkYieldBuffer(hurriedP, 60, 0.9)

  check(
    dryCautious > dryHurried * 2.0 && wetCautious > dryCautious * 1.35 && wetHurried > dryHurried * 1.15,
    `crosswalk yield buffer scales with driver caution & rain (cautious ${dryCautious.toFixed(1)} -> ${wetCautious.toFixed(1)} cells; hurried ${dryHurried.toFixed(1)} -> ${wetHurried.toFixed(1)} cells)`,
  )

  // Near-miss cue unit check + cooldown check.
  const cool = new Map()
  let nid = 1
  const cues1 = detectPedestrianNearMiss(
    { id: 7, x: 100, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 85 },
    [[112, 16]], 10.0, cool, () => nid++,
  )
  const cuesDup = detectPedestrianNearMiss(
    { id: 7, x: 105, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 85 },
    [[112, 16]], 10.2, cool, () => nid++,
  )
  check(
    cues1.length === 1 && cues1[0].severity > 0.3 && cues1[0].stepDirZ > 0.5 && cuesDup.length === 0,
    `near-miss cue emits directional step-back vector (severity=${cues1[0]?.severity}, stepDirZ=${cues1[0]?.stepDirZ.toFixed(2)}) with per-ped cooldown`,
  )

  // Integrated pedestrian-vehicle coupling inside `street()` with a real walk segment & Ring-1 pedestrians!
  // Walk format in sf-walks.mjs: [a, b, kind=0 (pavement), busy=180, signal=0, x0, z0, x1, z1]
  // Eastbound lane 0 runs at z=16.5 (car halfW=9 -> outer edge z=25.5); sidewalk runs right beside kerb at z=32.
  const walkSeg = [10, 11, 0, 180, 0, 100, 32, 550, 32]
  await runHeadlessStreet({
    square: buildTestSquare({ walk: [walkSeg] }),
    eye: [280, 60, 500], // Ring 2, using the non-Wasm crowd fallback.
    pushOutProps: (_x, _y, z, _radius, out) => {
      if (z >= 40) return null
      out[0] = 0; out[1] = 0; out[2] = 40 - z
      return out
    },
  }, async ({ st, view, step, getClock }) => {
    let seen = 0, overlaps = 0
    for (let tick = 0; tick < 50; tick++) {
      step(0.05)
      const folk = st.folk(view, getClock())
      const walkers = folk.filter((p) => !p.inCar)
      seen += walkers.length
      overlaps += walkers.filter((p) => p.at[2] < 40).length
    }
    check(seen > 0 && overlaps === 0, `fallback pedestrians stay clear of storefront props (${overlaps} overlaps in ${seen} samples)`)
  })

  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 2, walk: [walkSeg] }),
    bodies: [[280, 41, 31]],
  }, async ({ st, view, step, getClock }) => {
    // Move camera close to (280, 32) so sidewalk pedestrians are in Ring 1 (<= 35 m).
    view.eye = [280, 60, 80]
    let cuesObserved = 0
    let flinchedPedCount = 0
    let folkSeen = 0

    // Spawn a fast emergency cruiser passing right alongside the sidewalk pedestrians to trigger clean close passes.
    st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 120, siren: true })

    for (let tick = 0; tick < 120; tick++) {
      const folk = st.folk(view, getClock())
      if (folk.length > folkSeen) folkSeen = folk.length
      for (const p of folk) {
        if ((p.flinch ?? 0) > 0.05) flinchedPedCount++
      }
      step(0.05)
      if (st.nearMissCues.length > cuesObserved) cuesObserved = st.nearMissCues.length
    }

    check(
      cuesObserved >= 1,
      `integrated street() emitted ${cuesObserved} structured pedestrian near-miss cue(s) on close passing vehicle`,
    )
    check(
      folkSeen > 0 && flinchedPedCount > 0,
      `pedestrian near-miss cue coupled cleanly to Ring-1 street folk reactions (folk=${folkSeen}, flinchedSamples=${flinchedPedCount})`,
    )
  })
}

// ── 7. Multi-Level Viaduct Separation & Closed Tunnel-Mouth Avoidance (#249) ─
console.log('7. Multi-level viaduct vertical separation, parked-car isolation & closed tunnel avoidance')
{
  // Vertically separated vehicles on stacked viaducts (> 25 cells = 2.5 m) must NOT block adjacent lane changes.
  const stackedObs = [
    { x: 100, y: 180, z: 33, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 40, id: 10 }, // upper deck (18 m)
    { x: 100, y: 40, z: -33, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 30, id: 11 }, // surface street (4 m)
  ]
  const clearBelowUpper = isLaneClear({ id: 1, x: 100, y: 40, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 20, lateralShift: 33 }, stackedObs)
  const blockedSameLevel = isLaneClear({ id: 1, x: 100, y: 40, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 20, lateralShift: -33 }, stackedObs)
  check(
    clearBelowUpper && !blockedSameLevel,
    'isLaneClear ignores obstacles on stacked viaduct decks (>2.5 m vertical delta) while still blocking same-level vehicles',
  )

  // Closed tunnel approach detection: one-way approaches leading exclusively to closed tunnels return true;
  // branches with an open surface exit, two-way streets, and unloaded map frontiers (e.g. GGB -> Marin) return false.
  const tRoads = new Map([
    ['r_appro_1', { key: 'r_appro_1', flags: 1, layer: 0, tunnel: false, next: ['r_appro_2'] }],
    ['r_appro_2', { key: 'r_appro_2', flags: 1, layer: 0, tunnel: false, next: ['r_tun'] }],
    ['r_tun', { key: 'r_tun', flags: 1, layer: -1, tunnel: true, next: ['r_after'] }],
    ['r_split', { key: 'r_split', flags: 1, layer: 0, tunnel: false, next: ['r_appro_2', 'r_exit'] }],
    ['r_exit', { key: 'r_exit', flags: 1, layer: 0, tunnel: false, next: ['r_exit_2'] }],
    ['r_exit_2', { key: 'r_exit_2', flags: 1, layer: 0, tunnel: false, next: [] }],
    ['r_twoway', { key: 'r_twoway', flags: 0, layer: 0, tunnel: false, next: ['r_tun'] }],
    ['r_ggb_north', { key: 'r_ggb_north', flags: 1, layer: 1, tunnel: false, next: ['unloaded_marin_way'] }],
  ])
  const getT = (k) => tRoads.get(k)
  check(
    isClosedTunnelApproach(tRoads.get('r_appro_1'), getT) &&
      isClosedTunnelApproach(tRoads.get('r_appro_2'), getT) &&
      !isClosedTunnelApproach(tRoads.get('r_split'), getT) &&
      !isClosedTunnelApproach(tRoads.get('r_twoway'), getT) &&
      !isClosedTunnelApproach(tRoads.get('r_ggb_north'), getT),
    'isClosedTunnelApproach flags multi-hop one-way tunnel traps while sparing exit splits, two-way streets, and unloaded GGB frontiers',
  )

  // Overhead elevated viaduct (layer=1, bridge=true) must NOT suppress kerb-parked cars on ground streets below it.
  const sq = buildTestSquare()
  // Add an elevated one-way viaduct directly over parking slots along z=260; roadTags is keyed by way id.
  sq.roads.push([999, 90, 91, 3, 0x31, [], 0, 100, 260, 500, 260])
  sq.roadTags = { '999': { highway: 'motorway', bridge: 'yes', layer: 1 } }
  sq.park = [200, 260, 0, 1, 250, 260, 0, 1, 300, 260, 0, 1, 350, 260, 0, 1, 400, 260, 0, 1, 450, 260, 0, 1]
  await runHeadlessStreet({ square: sq }, async ({ st, view, step }) => {
    view.eye = [325, 80, 260]
    for (let t = 0; t < 15; t++) step(0.05)
    const snap = st.snapshot(325, 260, 220)
    const parkedUnder = snap.filter((c) => c.kind === 'parked' && Math.abs(c.z - 260) < 20)
    check(parkedUnder.length >= 2, `ground kerb parking beneath overhead layer=1 viaduct is preserved (parked=${parkedUnder.length})`)
  })

  // A kerb's slot that lies on the pavement gets no car (#1924): one stood across a shop's door. A mapped lot keeps its own.
  const kerb = buildTestSquare(), xs = Array.from({ length: 12 }, (_, i) => 120 + i * 60)
  kerb.park = [...xs.flatMap((x) => [x, 260, 0, 0]), ...xs.flatMap((x) => [x, 340, 0, 0]), ...xs.flatMap((x) => [x, 420, 0, 1])]
  await runHeadlessStreet({ square: kerb, land: { ground_at: () => 40, feet_at: () => 41, world_kind: () => 0, top_at: (_x, z) => (z > 300 ? 1543 : 6) } }, async ({ st, view, step }) => {
    view.eye = [450, 80, 320]
    for (let t = 0; t < 30; t++) step(0.05)
    const rows = [260, 340, 420].map((z) => st.snapshot(450, 340, 600).filter((c) => c.kind === 'parked' && Math.abs(c.z - z) < 20))
    // (A car that drives by there is traffic, and no matter here.)
    const driving = st.snapshot(450, 340, 600).filter((c) => c.kind !== 'parked')
    const barred = xs.filter((x) => !driving.some((c) => Math.hypot(c.x - x, c.z - 340) < 60) && st.pushOutFoot(x, 41, 340, 3.5)).length
    check(rows[0].length >= 3 && rows[2].length >= 3 && rows[1].length === 0 && barred === 0,
      `no car is parked on the pavement, and nobody on foot is stopped there (${rows[1].length} cars, ${barred} places barred; ${rows[0].length} at the kerb, ${rows[2].length} in a mapped lot)`)
  })
  // Road concrete is concrete too, of another grey (519): the kerb's cars stay. And 1543 is what the core's rule lays a pavement in.
  {
    const rule = readFileSync(new URL('../../../engine/core/src/bay/query.rs', import.meta.url), 'utf8'), kinds = readFileSync(new URL('../../../engine/core/src/kinds.rs', import.meta.url), 'utf8')
    const grey = +rule.match(/\n\s+PAVEMENT => \(kind\(CONCRETE, grey\((\d+)\)\), 1\)/)?.[1], concrete = +kinds.match(/pub const CONCRETE: u8 = (\d+);/)?.[1]
    check((concrete | (1 + grey) << 8) === PAVEMENT_TOP, `the core lays a pavement in ${concrete | (1 + grey) << 8}, as the street takes it to (${PAVEMENT_TOP})`)
  }
  // From afar a pavement is not told from a road, and a car set down there went in sight, or stayed across the door of who came straight up
  // to it: a kerb's car waits for its ground to be known, and none is ever taken away. A mapped lot's does not wait.
  for (const [what, top, some] of [['a road of concrete', 519, true], ['a pavement', 1543, false]]) {
    const row = buildTestSquare()
    let fine = false
    row.park = [...xs.flatMap((x) => [x, 340, 0, 0]), ...xs.flatMap((x) => [x, 420, 0, 1])]
    await runHeadlessStreet({ square: row, fine: () => fine, land: { ground_at: () => 40, feet_at: () => 41, world_kind: () => 0, top_at: () => top } }, async ({ st, view, step }) => {
      const parked = (z) => st.snapshot(450, 340, 600).filter((c) => c.kind === 'parked' && Math.abs(c.z - z) < 20).map((c) => c.id)
      let kerb = [], lot = [], gone = 0
      const on = (n) => { for (let t = 0; t < n; t++) { step(0.05); const k = parked(340), l = parked(420); gone += [...kerb, ...lot].filter((id) => !k.includes(id) && !l.includes(id)).length; kerb = k; lot = l } }
      view.eye = [100, 60, 340]
      on(30)
      const before = kerb.length, lots = lot.length
      fine = true
      on(30)
      check(before === 0 && lots >= 3 && kerb.length >= (some ? 3 : 0) && (some || !kerb.length) && gone === 0, `at a kerb whose ground turns out to be ${what} ${before} cars stand before it is known and ${kerb.length} after, ${gone} are taken away, and a mapped lot has its ${lots} from the start`)
    })
  }
}

// ── 7. Delayed Blast Rubble & Roadside Building Wall Guards ──────────────────
console.log('7. Delayed blast rubble & lateral roadside wall guards prevent vehicle_in_solid')
{
  // Test A: Plaster rubble (mat 9) lands on road 100/2/3 at simTime = 3.0 s (after the initial 1.5 s blast look!).
  let rubbleLanded = false
  const shocksA = []
  const inRubbleBox = (x, y, z) => x >= 900 && x <= 990 && z >= 0 && z <= 35 && y >= 40 && y <= 56
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 2 }),
    shocks: shocksA,
    land: {
      ground_at: () => 40,
      feet_at: (x, z) => (rubbleLanded && x >= 900 && x <= 990 && z >= 0 && z <= 35 ? 56 : 41),
      world_kind: (x, y, z) => {
        if (rubbleLanded && inRubbleBox(x, y, z)) return 9
        return y < 41 ? 6 : 0
      },
      top_at: (x, z) => (rubbleLanded && x >= 900 && x <= 990 && z >= 0 && z <= 35 ? 9 : 6),
    },
  }, async ({ st, view, step }) => {
    shocksA.push({ at: [945, 41, 16.5], radius: 42, t: 1000 })
    let solidHits = 0
    for (let tick = 0; tick < 300; tick++) {
      if (tick === 60) rubbleLanded = true
      step(0.05)
      if (rubbleLanded) {
        const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic' && c.v > 2)
        for (const c of snap) {
          const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
          const noseX = c.x + hx * (c.long * 0.45), noseZ = c.z + hz * (c.long * 0.45)
          if (inRubbleBox(c.x, c.y + 8, c.z) || inRubbleBox(noseX, c.y + 8, noseZ)) solidHits++
        }
      }
    }
    const cnt = st.count(view, 2200)
    check(
      cnt.blockedRoads >= 1 && cnt.craters >= 1 && solidHits === 0,
      `delayed mat 9 blast rubble blocked road & kept all moving vehicles clear (blockedRoads=${cnt.blockedRoads}, craters=${cnt.craters}, solidHits=${solidHits})`,
    )
  })

  // Test B: One-lane road 100/2/3 lined with mat 9 roadside building walls (z <= -8 and z >= 32 across x in [640..1260]) and an obstruction ahead.
  const inWall = (x, y, z) => x >= 640 && x <= 1260 && (z <= -8 || z >= 32) && y >= 40 && y <= 60
  const stalledAlive = {
    things: [{ id: 99, size: [44, 15, 18], state: { speed: 0 } }],
    riding: null,
    where: (th) => (th.id === 99 ? { at: [950, 41, 16.5], front: [1, 0, 0] } : null),
    spawn: async () => ({ alive: false }),
    place() {},
    kick() {},
    vanish() {},
    hit() {},
    mount() {},
  }
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 1 }),
    eye: ALONG_WALLS,
    alive: stalledAlive,
    land: {
      ground_at: () => 40,
      feet_at: (x, z) => (inWall(x, 45, z) ? 60 : 41),
      world_kind: (x, y, z) => (inWall(x, y, z) ? 9 : y < 41 ? 6 : 0),
      top_at: (x, z) => (inWall(x, 45, z) ? 9 : 6),
    },
  }, async ({ st, step }) => {
    let wallHits = 0
    let seenOnRoad = 0
    for (let tick = 0; tick < 250; tick++) {
      step(0.05)
      const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
      for (const c of snap) {
        if (c.x >= 640 && c.x <= 1260 && c.z >= 0 && c.z <= 34) seenOnRoad++
        if (c.v <= 2) continue
        const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        const rx = -hz, rz = hx
        const hl = c.long * 0.38, hw = c.wide * 0.38
        const pts = [
          [c.x, c.z],
          [c.x + hx * hl + rx * hw, c.z + hz * hl + rz * hw],
          [c.x + hx * hl - rx * hw, c.z + hz * hl - rz * hw],
          [c.x - hx * hl + rx * hw, c.z - hz * hl + rz * hw],
          [c.x - hx * hl - rx * hw, c.z - hz * hl - rz * hw],
        ]
        for (const [px, pz] of pts) if (inWall(px, c.y + 8, pz)) wallHits++
      }
    }
    check(
      seenOnRoad > 0 && wallHits === 0,
      `roadside mat 9 building walls blocked unsafe lateral overtake with 0 solid hits (seenOnRoad=${seenOnRoad}, wallHits=${wallHits})`,
    )
  })
}

// ── 8. Vallejo St Micro-Segment Overtake, Merge Deadlock & Unbypassable Obstruction (#255) ──
console.log('8. Micro-segment overtake continuity, 2->1 merge deadlock, and unbypassable obstruction queue (#255)')
{
  const recMod = await import('../../../engine/page/recorder.ts')
  const VALID_WAIT_EXCLUSIONS = new Set(['lights', 'stop sign', 'bus stop', 'blast', 'person', 'queue'])
  const isStuckAnomaly = (a) =>
    typeof recMod.isVehicleStuckAnomaly === 'function'
      ? recMod.isVehicleStuckAnomaly(a)
      : a.kind === 'traffic' && a.stuck > 12 && !a.blocked && !VALID_WAIT_EXCLUSIONS.has(a.wait)

  // Exact Vallejo St (way 28805008, including the 17.3-cell micro-segment 28805008/10963734010/12280846526)
  // and Grant Ave (65299313) geometry from engine/sf/pilot-life/551.7_4183.5.json in a closed circulation loop.
  function buildVallejoGrantSquare() {
    return {
      walk: [], park: [], rail: [], heads: [],
      roads: [
        [28805008, 65299307, 65299310, 1, 19, [28805008, 10963734010], 0, 522548, 663339, 522191, 663397],
        [28805008, 65299310, 10963734010, 1, 19, [28805008, 12280846526], 0, 522191, 663397, 521948, 663437],
        [28805008, 10963734010, 12280846526, 1, 19, [28805008, 65299313], 0, 521948, 663437, 521931, 663440],
        [28805008, 12280846526, 65299313, 1, 19, [517260068, 12280846527, 1020512097, 12280846524], 1, 521931, 663440, 521860, 663451],
        [28808425, 4019576772, 10963734011, 1, 19, [28808425, 12280846525], 0, 521912, 663763, 521877, 663556],
        [28808425, 10963734011, 12280846525, 1, 19, [28808425, 65299313], 0, 521877, 663556, 521876, 663542],
        [28808425, 12280846525, 65299313, 1, 19, [517260068, 12280846527, 1020512097, 12280846524], 1, 521876, 663542, 521860, 663451],
        [517260068, 65299313, 12280846527, 1, 19, [9901, 991], 0, 521860, 663451, 521846, 663365],
        [1020512097, 65299313, 12280846524, 1, 18, [9902, 992], 0, 521860, 663451, 521809, 663459],
        [1020512097, 12280846524, 65299313, 1, 18, [517260068, 12280846527], 1, 521809, 663459, 521860, 663451],
        [9901, 12280846527, 991, 2, 0x31, [9903, 993], 0, 521846, 663365, 521846, 662600],
        [9903, 991, 993, 2, 0x31, [9904, 65299307], 0, 521846, 662600, 522800, 662600],
        [9904, 993, 65299307, 2, 0x31, [28805008, 65299310], 0, 522800, 662600, 522548, 663339],
        [9902, 12280846524, 992, 2, 0x31, [9905, 994], 0, 521809, 663459, 521400, 663459],
        [9905, 992, 994, 2, 0x31, [9906, 4019576772], 0, 521400, 663459, 521400, 664000],
        [9906, 994, 4019576772, 2, 0x31, [28808425, 10963734011], 0, 521400, 664000, 521912, 663763],
      ],
      roadTags: {},
    }
  }

  async function runVallejoGrant({ livingThings = [], rain = 0, seed = 0 }, fn) {
    const origFetch = globalThis.fetch
    const origWorker = globalThis.Worker
    const origMatchMedia = globalThis.matchMedia
    const origDocument = globalThis.document
    const saloon = createMockCarModel('saloon', 'car', 44, 18, 15)
    const suv = createMockCarModel('suv', 'car', 48, 20, 17)
    const sq = buildVallejoGrantSquare()
    globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '552.1_4183.6': { path: 'sq.json' } } }), { status: 200 })
      if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
      if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }, { id: 'suv', kind: 'car' }] }), { status: 200 })
      if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
      if (s.endsWith('cars/suv.json')) return new Response(JSON.stringify(suv), { status: 200 })
      return new Response('{}', { status: 404 })
    }
    let clockSec = 100
    const noopPieces = {
      add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }),
      refit() {},
    }
    const alive = {
      things: livingThings, riding: null,
      where: (th) => ({ at: th.at, front: th.front }),
      spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
    }
    try {
      const st = street({
        life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
        land: { ground_at: () => 280, feet_at: () => 281, world_kind: (_x, y) => (y < 281 ? 6 : 0), top_at: () => 6 },
        hour: () => 13, rain: () => rain, clock: () => clockSec, shocks: [], bodies: () => [], feet: () => null,
        pieces: noopPieces, alive,
        hud: { cue: () => ({ remove() {} }), notice() {} },
        input: { held: () => false, always: () => () => {}, push: () => () => {} },
      })
      if (seed) st.rng = seed
      const view = { eye: [521770, 300, 663537], forward: [0.95, 0, -0.3], right: [0.3, 0, 0.95], up: [0, 1, 0], tanHalf: 0.9 }
      for (let i = 0; i < 4; i++) { st.frame(0.05, view); await new Promise((r) => setTimeout(r, 20)) }
      const step = (dt = 0.05) => { clockSec += dt; st.frame(dt, view) }
      await fn({ st, step })
    } finally {
      globalThis.fetch = origFetch; globalThis.Worker = origWorker
      globalThis.matchMedia = origMatchMedia; globalThis.document = origDocument
    }
  }

  // Test 8A: Stopped living/player vehicle just past the 17.3-cell micro-segment 28805008/10963734010/12280846526.
  // Overtaking cars must carry their overtake cleanly across the segment boundary without locking up or double-counting stuck.
  await runVallejoGrant({
    // Fixed dice: this small loop fills up in time whatever is tested, and some starts let only one or two cars by first.
    seed: 31676,
    livingThings: [{ id: 873, size: [46, 15, 20], state: { speed: 0 }, at: [521910, 281, 663443], front: [0.985, 0, -0.174] }],
  }, async ({ st, step }) => {
    const stuckEvents = []
    let passedJunction = 0
    const seenExit = new Set()
    let maxStuckRate = 0
    const prevStuckById = new Map()
    for (let tick = 0; tick < 1600; tick++) { // 80 s
      step(0.05)
      if (tick % 10 === 0) { // every 0.5 s
        const snap = st.snapshot(521945, 663460, 2500).filter((c) => c.kind === 'traffic')
        for (const a of snap) {
          if (a.road === '517260068/65299313/12280846527' || a.road === '1020512097/65299313/12280846524') {
            if (!seenExit.has(a.id)) { seenExit.add(a.id); passedJunction++ }
          }
          const prev = prevStuckById.get(a.id)
          if (prev !== undefined && a.stuck > prev) {
            const rate = (a.stuck - prev) / 0.5
            if (rate > maxStuckRate) maxStuckRate = rate
          }
          prevStuckById.set(a.id, a.stuck)
          if (isStuckAnomaly(a)) stuckEvents.push({ tick, id: a.id, road: a.road, s: a.s, stuck: a.stuck, wait: a.wait })
        }
      }
    }
    const first = stuckEvents[0]
    check(
      passedJunction >= 3 && stuckEvents.length === 0 && maxStuckRate <= 1.25,
      `stopped living car ahead of 17-cell Vallejo St micro-segment overtaken with 0 vehicle_stuck & 1x stuck timer (exited=${passedJunction}, stuckAnoms=${stuckEvents.length}, maxStuckRate=${maxStuckRate.toFixed(2)}x${first ? `, first=${first.road} s=${first.s} stuck=${first.stuck}s wait=${first.wait}` : ''})`,
    )
  })

  // Test 8B: Free-flow Vallejo St + 2-lane->1-lane merge (9904 -> 28805008) must raise 0 vehicle_stuck over 100 s.
  await runVallejoGrant({ livingThings: [] }, async ({ st, step }) => {
    const stuckEvents = []
    let maxTraffic = 0
    for (let tick = 0; tick < 2000; tick++) { // 100 s
      step(0.05)
      if (tick % 10 === 0) {
        const snap = st.snapshot(521945, 663460, 2500).filter((c) => c.kind === 'traffic')
        if (snap.length > maxTraffic) maxTraffic = snap.length
        for (const a of snap) {
          if (isStuckAnomaly(a)) stuckEvents.push({ tick, id: a.id, road: a.road, s: a.s, stuck: a.stuck, wait: a.wait })
        }
      }
    }
    const first = stuckEvents[0]
    check(
      maxTraffic >= 6 && stuckEvents.length === 0,
      `free-flow Vallejo St & 2->1 merge raises 0 vehicle_stuck over 100s (peakTraffic=${maxTraffic}, stuckAnoms=${stuckEvents.length}${first ? `, first=${first.road} s=${first.s} stuck=${first.stuck}s wait=${first.wait}` : ''})`,
    )
  })

  // Test 8C: Unbypassable stopped living/player vehicle in a narrow walled 1-lane street.
  // Traffic must stop safely (0 wall hits), tag `waitReason: 'obstruction-no-bypass'` so the detector does not
  // false-alarm at 12 s, while the detector still catches a jam that exceeds the long ceiling (45 s).
  const inWall = (x, y, z) => x >= 640 && x <= 1260 && (z <= -8 || z >= 32) && y >= 40 && y <= 60
  const walledAlive = {
    things: [{ id: 99, size: [44, 15, 18], state: { speed: 0 } }],
    riding: null,
    where: (th) => (th.id === 99 ? { at: [950, 41, 16.5], front: [1, 0, 0] } : null),
    spawn: async () => ({ alive: false }),
    place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
  }
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 1 }),
    eye: ALONG_WALLS,
    alive: walledAlive,
    land: {
      ground_at: () => 40,
      feet_at: (x, z) => (inWall(x, 45, z) ? 60 : 41),
      world_kind: (x, y, z) => (inWall(x, y, z) ? 9 : y < 41 ? 6 : 0),
      top_at: (x, z) => (inWall(x, 45, z) ? 9 : 6),
    },
  }, async ({ st, step }) => {
    const stuckEvents = []
    let sawNoBypass = 0
    for (let tick = 0; tick < 500; tick++) { // 25 s (well past 12 s threshold)
      step(0.05)
      if (tick % 10 === 0) {
        const snap = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
        for (const a of snap) {
          if (a.waitReason === 'obstruction-no-bypass') sawNoBypass++
          if (isStuckAnomaly(a)) stuckEvents.push({ tick, id: a.id, road: a.road, stuck: a.stuck, wait: a.wait, waitReason: a.waitReason })
        }
      }
    }
    const ceilingCatches = isStuckAnomaly({
      id: 1, kind: 'traffic', model: 'car', name: 'blue saloon',
      x: 900, y: 41, z: 16.5, heading: 0, v: 0, long: 44, wide: 18,
      road: '100/2/3', lane: 0, s: 300, wait: 'vehicle', waitReason: 'obstruction-no-bypass',
      stuck: 46, blocked: false, living: false,
    })
    const realStallCatches = isStuckAnomaly({
      id: 2, kind: 'traffic', model: 'car', name: 'blue saloon',
      x: 900, y: 41, z: 16.5, heading: 0, v: 0, long: 44, wide: 18,
      road: '100/2/3', lane: 0, s: 300, wait: 'car',
      stuck: 12.5, blocked: false, living: false,
    })
    check(
      sawNoBypass > 0 && stuckEvents.length === 0 && ceilingCatches && realStallCatches,
      `narrow walled 1-lane street behind stopped living car tags obstruction-no-bypass with 0 false vehicle_stuck over 25s while 45s ceiling & normal 12s stalls still fire (noBypassSamples=${sawNoBypass}, stuckAnoms=${stuckEvents.length}, ceiling=${ceilingCatches}, realStall=${realStallCatches})`,
    )
  })
}

// ── 9. Stopped, Slowed, and Rewound Time (#379 High) ────────────────────────
console.log('9. Stopped, slowed, and rewound time freeze cars, walkers, crowd_step, and timers')
{
  const cap = 512
  const mem = new WebAssembly.Memory({ initial: 2 })
  const crowdPtr = 64
  let crowdStepCalls = 0
  let crowdStepNonZeroDt = 0
  const mockCrowdLand = {
    memory: mem,
    ground_at: () => 40,
    feet_at: () => 41,
    world_kind: (_x, y) => (y < 41 ? 6 : 0),
    top_at: () => 6,
    crowd_capacity: () => cap,
    crowd_agents_ptr: () => crowdPtr,
    crowd_clear_obstacles() {},
    crowd_add_obstacle() {},
    crowd_step(count, dt) {
      crowdStepCalls++
      if (dt > 0) crowdStepNonZeroDt++
      const soa = new Float32Array(mem.buffer, crowdPtr, cap * 10)
      for (let i = 0; i < count; i++) {
        const flags = soa[9 * cap + i] | 0
        if (flags & 1) continue
        const pvx = soa[5 * cap + i]
        const pvz = soa[6 * cap + i]
        soa[3 * cap + i] = pvx
        soa[4 * cap + i] = pvz
        soa[0 * cap + i] += pvx * dt
        soa[1 * cap + i] += pvz * dt
      }
      return count
    },
  }
  const walkSeg = [10, 11, 0, 180, 0, 100, 32, 550, 32]
  let honkKeyHeld = false
  let playerPos = [320, 41, 16.5]
  const playerCar = { id: 777, size: [44, 15, 18], controls: 'drive', motor: { front: 0 }, state: { speed: 0 } }
  const timeAlive = {
    things: [playerCar],
    riding: playerCar,
    where: (th) => (th === playerCar ? { at: playerPos, front: [1, 0, 0] } : null),
    spawn: async () => ({ alive: false }),
    place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
  }
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 2, walk: [walkSeg] }),
    land: mockCrowdLand,
    alive: timeAlive,
    input: { held: (k) => k === 'KeyH' && honkKeyHeld, always: () => () => {}, push: () => () => {} },
  }, async ({ st, view, step, horns, shocks, getClock, setClock }) => {
    view.eye = [280, 60, 80]
    let simSec = 0
    for (let tick = 0; tick < 40; tick++) {
      step(0.05)
      simSec += 0.05
      st.folk(view, simSec)
    }

    // Trigger a blast shock so walkers are actively fleeing (vel != 0), trigger a stuck robotaxi, AND schedule a delayed traffic horn response before time stops!
    const stuckRt = st.robotaxis.triggerStuck('intersection')
    const rtAgeBeforeStop = st.robotaxis.stuck.find((s) => s.id === stuckRt?.id)?.age ?? -1
    shocks.push({ at: [250, 41, 32], radius: 20, t: getClock() })
    for (let tick = 0; tick < 10; tick++) {
      step(0.05)
      simSec += 0.05
      st.folk(view, simSec)
    }
    const targetCar = st.snapshot(650, 250, 2200).find((c) => c.kind === 'traffic')
    if (targetCar) playerPos = [targetCar.x - 60, targetCar.y + 8, targetCar.z]
    honkKeyHeld = true
    step(0.05)
    simSec += 0.05
    st.folk(view, simSec)
    honkKeyHeld = false

    const carsBefore = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
    const carById = new Map(carsBefore.map((c) => [c.id, { x: c.x, z: c.z, v: c.v }]))
    const folkBefore = st.folk(view, simSec).map((p) => ({ seed: p.seed, x: p.at[0], z: p.at[2] }))
    const folkBySeed = new Map(folkBefore.map((p) => [p.seed, p]))
    const rtAgeAtStop = st.robotaxis.stuck.find((s) => s.id === stuckRt?.id)?.age ?? -1
    const callsBeforeStop = crowdStepCalls
    const hornsBeforeStop = horns.length

    // Stop time (dt = 0, clock frozen, simSec frozen) across 30 frames & a 520 ms real wall delay (> max 480 ms horn queue delay)
    for (let tick = 0; tick < 30; tick++) {
      if (tick === 10) await new Promise((r) => setTimeout(r, 520))
      st.frame(0, view)
      st.folk(view, simSec)
    }

    const rtAgeAfterStop = st.robotaxis.stuck.find((s) => s.id === stuckRt?.id)?.age ?? -1
    const carsAfter = st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')
    let carsMoved = 0
    for (const c of carsAfter) {
      const prev = carById.get(c.id)
      if (!prev) { carsMoved++; continue }
      if (Math.hypot(c.x - prev.x, c.z - prev.z) > 1e-6 || Math.abs(c.v - prev.v) > 1e-6) carsMoved++
    }
    const folkAfter = st.folk(view, simSec)
    let walkersMoved = 0
    for (const p of folkAfter) {
      const prev = folkBySeed.get(p.seed)
      if (prev && Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z) > 1e-6) walkersMoved++
    }
    const crowdStepsWhileStopped = crowdStepCalls - callsBeforeStop
    const hornsWhileStopped = horns.length - hornsBeforeStop

    // Resume time for 0.60 s so the queued horn fires & robotaxi age advances once sim time resumes
    for (let tick = 0; tick < 12; tick++) {
      step(0.05)
      simSec += 0.05
      st.folk(view, simSec)
    }
    const rtAgeAfterResume = st.robotaxis.stuck.find((s) => s.id === stuckRt?.id)?.age ?? -1
    const hornsAfterResume = horns.length - hornsBeforeStop - hornsWhileStopped

    check(
      carsBefore.length >= 2 && carsMoved === 0 && carsAfter.length === carsBefore.length,
      `stopped time (dt=0, 30 frames) moves 0 traffic cars (cars=${carsBefore.length}->${carsAfter.length}, moved=${carsMoved})`,
    )
    check(
      folkBefore.length >= 2 && walkersMoved === 0 && crowdStepsWhileStopped === 0 && hornsWhileStopped === 0 && hornsAfterResume >= 1,
      `stopped time (dt=0, 30 frames, +520ms wall) moves 0 walkers, skips crowd_step & holds queued horn until resume (walkers=${folkBefore.length}, moved=${walkersMoved}, crowdSteps=${crowdStepsWhileStopped}, hornsStopped=${hornsWhileStopped}, hornsResumed=${hornsAfterResume})`,
    )
    check(
      !!stuckRt && rtAgeBeforeStop >= 1.0 && rtAgeAtStop === rtAgeAfterStop && rtAgeAfterResume > rtAgeAfterStop + 0.4,
      `triggered stuck robotaxi age uses simTime, freezes across +520ms wall stop & resumes (age=${rtAgeBeforeStop}->${rtAgeAtStop}->${rtAgeAfterStop}->${rtAgeAfterResume})`,
    )

    // Rewind time (both simSec and clockSec wind backwards together in 0.05 s steps like main.ts rewind.clock):
    // walkers must unwind back along their route smoothly instead of staying stuck at post-flee positions.
    const folkPreRewind = new Map(st.folk(view, simSec).map((p) => [p.seed, { x: p.at[0], z: p.at[2] }]))
    for (let tick = 0; tick < 16; tick++) {
      simSec = Math.max(0, simSec - 0.05)
      setClock(getClock() - 0.05)
      st.frame(0, view)
      st.folk(view, simSec)
    }
    let maxRewindStep = 0
    for (const p of st.folk(view, simSec)) {
      const prev = folkPreRewind.get(p.seed)
      if (prev) maxRewindStep = Math.max(maxRewindStep, Math.hypot(p.at[0] - prev.x, p.at[2] - prev.z))
    }
    check(
      maxRewindStep > 2.0,
      `coupled sim+clock rewind unwinds walkers smoothly without wall-clock stall (maxRewindMove=${maxRewindStep.toFixed(1)} cells)`,
    )

    // Slow motion (0.1x rate): compare distance moved over 10 frames at dt=0.005 vs dt=0.05
    const beforeSlow = new Map(st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic').map((c) => [c.id, { x: c.x, z: c.z }]))
    for (let tick = 0; tick < 10; tick++) { step(0.005); simSec += 0.005; st.folk(view, simSec) }
    let slowDist = 0, slowN = 0
    for (const c of st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')) {
      const p = beforeSlow.get(c.id)
      if (p) { slowDist += Math.hypot(c.x - p.x, c.z - p.z); slowN++ }
    }
    const beforeNormal = new Map(st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic').map((c) => [c.id, { x: c.x, z: c.z }]))
    for (let tick = 0; tick < 10; tick++) { step(0.05); simSec += 0.05; st.folk(view, simSec) }
    let normDist = 0, normN = 0
    for (const c of st.snapshot(650, 250, 2200).filter((c) => c.kind === 'traffic')) {
      const p = beforeNormal.get(c.id)
      if (p) { normDist += Math.hypot(c.x - p.x, c.z - p.z); normN++ }
    }
    const avgSlow = slowDist / Math.max(1, slowN)
    const avgNorm = normDist / Math.max(1, normN)
    check(
      avgSlow > 0.1 && avgNorm > avgSlow * 4,
      `0.1x slow-mo scales car travel proportionally (slow=${avgSlow.toFixed(1)} cells vs normal=${avgNorm.toFixed(1)} cells)`,
    )
    // Read-only `st.people` and omitted-seconds `st.folk(view)` return the current sim-clock crowd without
    // injecting a wall-clock jump or rewinding/resetting pedestrians on the next frame (#431).
    const snapPeople = new Map(st.people.map((p) => [p.seed, [p.at[0], p.at[2], Boolean(p.inCar)]]))
    const omittedFolk = new Map(st.folk(view).map((p) => [p.seed, [p.at[0], p.at[2]]]))
    let maxOmittedDrift = 0
    let matchedSeeds = 0
    for (const [seed, [x0, z0]] of snapPeople) {
      const p1 = omittedFolk.get(seed)
      if (!p1) continue
      matchedSeeds++
      maxOmittedDrift = Math.max(maxOmittedDrift, Math.hypot(p1[0] - x0, p1[1] - z0))
    }
    simSec += 0.05
    st.frame(0.05, view)
    const nextFolk = new Map(st.folk(view, simSec).map((p) => [p.seed, [p.at[0], p.at[2]]]))
    let maxNextStep = 0
    let matchedNext = 0
    for (const [seed, [x0, z0, inCar]] of snapPeople) {
      const p2 = nextFolk.get(seed)
      if (!p2) continue
      matchedNext++
      if (!inCar) maxNextStep = Math.max(maxNextStep, Math.hypot(p2[0] - x0, p2[1] - z0))
    }
    check(
      snapPeople.size > 0 && omittedFolk.size === snapPeople.size && matchedSeeds === snapPeople.size && maxOmittedDrift < 1e-3 && matchedNext >= snapPeople.size - 2 && maxNextStep < 2.5,
      `street.people and omitted-seconds street.folk(view) preserve live crowd with zero clock jump (n=${snapPeople.size}, drift=${maxOmittedDrift.toFixed(4)}, nextStep=${maxNextStep.toFixed(3)})`,
    )
    void honkKeyHeld
  })

  // Verify main/frame-loop.ts (and no other main module) passes raw `dt` to `streetLife?.frame(...)`, using scaled `dt * worldRate`.
  const mainSrcs = [
    readFileSync(new URL('../places/sf/main.ts', import.meta.url), 'utf8'),
    ...readdirSync(new URL('../places/sf/main/', import.meta.url))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => readFileSync(new URL(`../places/sf/main/${f}`, import.meta.url), 'utf8')),
  ]
  const rawStreetCalls = mainSrcs.flatMap((src) => src.match(/streetLife\?\.frame\(\s*dt\s*,/g) ?? [])
  const frameLoopSrc = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  const scaledStreetCalls = frameLoopSrc.match(/streetLife\?\.frame\(\s*dt\s*\*\s*worldRate\s*,/g) ?? []
  check(
    rawStreetCalls.length === 0 && scaledStreetCalls.length >= 2,
    `main/frame-loop.ts passes dt * worldRate to every streetLife?.frame call (raw=${rawStreetCalls.length}, scaled=${scaledStreetCalls.length})`,
  )
}

// ── 10. Opposing Overtake Sightline, Multi-Phase Signals & Hold Release (#379 items 2, 4, 5) ──
console.log('10. Opposing overtake sightline, conflict-free SF signals & unsignalled hold release (#379)')
{
  // 10A. Item 2: opposing-lane overtake rejects oncoming cars within ~6 s closing window (> old scanR clip)
  // and `trafficObstacleGap` checks oncoming vehicles once either car leaves its lane (`offLane: true`).
  const qBase = {
    id: 1, x: 0, z: 0, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 60,
    lateralShift: -33, forwardClear: 120, opposingLane: true, margin: 4,
  }
  const oncoming450 = [{ id: 2, x: 450, z: -33, hx: -1, hz: 0, halfL: 22, halfW: 9, v: 110 }]
  const oncoming900 = [{ id: 2, x: 900, z: -33, hx: -1, hz: 0, halfL: 22, halfW: 9, v: 110 }]
  const oncomingFast = [{ id: 2, x: 2600, z: -33, hx: -1, hz: 0, halfL: 22, halfW: 9, v: 400 }]
  const oncomingFar = [{ id: 2, x: 1800, z: -33, hx: -1, hz: 0, halfL: 22, halfW: 9, v: 110 }]
  const clear450 = isLaneClear(qBase, oncoming450)
  const clear900 = isLaneClear(qBase, oncoming900)
  const clearFast = isLaneClear(qBase, oncomingFast)
  const clearFar = isLaneClear(qBase, oncomingFar)
  check(
    !clear450 && !clear900 && !clearFast && clearFar,
    `opposing-lane overtake rejects oncoming cars within 6 s (incl. fast v=400 at 2600) and allows far car at 1800 (c450=${clear450}, c900=${clear900}, cFast=${clearFast}, c1800=${clearFar})`,
  )

  const overtaker = { x: 0, z: -33, hx: 1, hz: 0, halfL: 22, halfW: 9, v: 60, id: 1, offLane: true }
  const oncoming = { x: 160, z: -33, hx: -1, hz: 0, halfL: 22, halfW: 9, v: 80, id: 2, offLane: false }
  const gOvertakerSees = trafficObstacleGap(overtaker, { ...oncoming, long: 22, wide: 9 })
  const gOncomingSees = trafficObstacleGap(oncoming, { ...overtaker, long: 22, wide: 9 })
  const gNormalLanes = trafficObstacleGap(
    { ...overtaker, z: 0, offLane: false },
    { ...oncoming, long: 22, wide: 9, offLane: false },
  )
  check(
    Number.isFinite(gOvertakerSees) && gOvertakerSees > 0 && gOvertakerSees < 140
      && Number.isFinite(gOncomingSees) && gOncomingSees > 0 && gOncomingSees < 140
      && gNormalLanes === Infinity,
    `trafficObstacleGap brakes both cars during off-lane opposing pass while sparing normal opposite lanes (overtaker=${gOvertakerSees}, oncoming=${gOncomingSees}, normal=${gNormalLanes})`,
  )

  // 10B. Item 4: conflict-free 2-or-3-phase signals across all local SF pilot squares (0 crossing conflicts).
  const pilotDir = new URL('../../../engine/sf/pilot-life/', import.meta.url)
  const sqFiles = readdirSync(pilotDir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort()
  const graph = createWalkGraph()
  const roadsToNode = new Map()
  for (const file of sqFiles) {
    const data = JSON.parse(readFileSync(new URL(file, pilotDir), 'utf8'))
    graph.addSquare(file.replace(/\.json$/, ''), data)
    for (const r of data.roads ?? []) {
      const [way, a, b, _lanes, flags, _next, ctl] = r
      if (r.length < 11) continue
      const x1 = r[r.length - 4], z1 = r[r.length - 3], x2 = r[r.length - 2], z2 = r[r.length - 1]
      const l = Math.hypot(x2 - x1, z2 - z1)
      if (l < 1e-6) continue
      let list = roadsToNode.get(b)
      if (!list) roadsToNode.set(b, (list = []))
      list.push({ way, a, ctl, cls: (flags >> 4) & 3, tx: (x2 - x1) / l, tz: (z2 - z1) / l })
    }
  }
  let litBusy = 0, conflicts = 0, threePhaseCount = 0
  const conflictNodes = []
  for (const [node, ins] of roadsToNode) {
    if (ins.length < 3 || !ins.some((r) => r.ctl >= 2)) continue
    litBusy++
    const j = graph.junctionOf(node)
    if (j.phases === 3) threePhaseCount++
    let bad = false
    for (let i = 0; i < ins.length && !bad; i++) {
      for (let k = i + 1; k < ins.length; k++) {
        const dot = Math.abs(ins[i].tx * ins[k].tx + ins[i].tz * ins[k].tz)
        if (dot < Math.SQRT1_2 && phaseOf(j, ins[i].tx, ins[i].tz) === phaseOf(j, ins[k].tx, ins[k].tz)) {
          bad = true; break
        }
      }
    }
    if (bad) { conflicts++; if (conflictNodes.length < 6) conflictNodes.push(node) }
  }
  // Verify 3-phase timing gives every phase green, amber, and red without simultaneous greens.
  const j3 = graph.junctionOf(65364443)
  const t3 = phaseTiming(j3)
  let threePhaseOk = j3.phases === 3 && t3.slot === 20 && t3.green === 16
  if (threePhaseOk) {
    for (let sec = 0; sec < 60; sec++) {
      let greens = 0
      for (const [ax, az] of j3.axes) if (lightFor(j3, ax, az, sec) === 'green') greens++
      if (greens > 1) { threePhaseOk = false; break }
    }
  }
  check(
    litBusy >= 100 && conflicts === 0 && threePhaseCount >= 4 && threePhaseOk,
    `all SF pilot lit busy junctions have 0 crossing-phase conflicts (litBusy=${litBusy}, conflicts=${conflicts}, 3phase=${threePhaseCount}, j65364443Ok=${threePhaseOk}${conflictNodes.length ? `, nodes=${conflictNodes.join(',')}` : ''})`,
  )

  // 10C. Item 5: a car queued behind a pedestrian-stopped lead car (> 40 cells before an unsignalled junction)
  // has `queued = true` (`stuck` stays 0 forever on old code), starving cross-traffic for 25 s on the parent.
  // Use `reset()` + a single pedestrian at x=470 on E/W (`5001/100/500`) with only our 3 deterministic cars:
  //   - ewLead stops for the pedestrian near x=440 (`wait='person'`, drops its own hold after stuck>6 or 2 s).
  //   - ewTail queues behind ewLead near s=285 (`left=115 > 40`, `wait='queue'`, `stuck=0` forever!).
  //   - nsCar approaches node 500 on `6001/200/500` after ewTail is queued: on parent it starves > 20 s; on fix it crosses < 8 s!
  const crossSquare = {
    walk: [], park: [], rail: [], heads: [],
    roads: [
      // E/W road (node 100 -> 500 -> 300), ctl=0 (unsignalled, 1-lane)
      [5001, 100, 500, 1, 0x30, [5001, 300], 0, 100, 500, 500, 500],
      [5001, 500, 300, 1, 0x30, [5002, 101], 0, 500, 500, 900, 500],
      [5002, 300, 101, 1, 0x30, [5003, 102], 0, 900, 500, 900, 900],
      [5003, 101, 102, 1, 0x30, [5004, 100], 0, 900, 900, 100, 900],
      [5004, 102, 100, 1, 0x30, [5001, 500], 0, 100, 900, 100, 500],
      // N/S road (node 200 -> 500 -> 400), ctl=0 (unsignalled, 1-lane)
      [6001, 200, 500, 1, 0x30, [6001, 400], 0, 500, 100, 500, 500],
      [6001, 500, 400, 1, 0x30, [6002, 201], 0, 500, 500, 500, 900],
      [6002, 400, 201, 1, 0x30, [6003, 202], 0, 500, 900, 100, 900],
      [6003, 201, 202, 1, 0x30, [6004, 200], 0, 100, 900, 100, 100],
      [6004, 202, 200, 1, 0x30, [6001, 500], 0, 100, 100, 500, 100],
    ],
  }
  const pedHoldBody = [[450, 41, 516.5]]
  await runHeadlessStreet({
    square: crossSquare,
    bodies: pedHoldBody,
  }, async ({ st, step }) => {
    // Clear ambient traffic so only our 3 deterministic cars compete for unsignalled junction 500.
    st.reset()
    // Spawn ewLead ahead (stops at ped x=450 -> stops near s=320, left=80 > 40, clear of N/S lane x=483.5)
    // and ewTail behind it (`s=252`, enters `left<150` while queueing behind ewLead with `wait='queue'`, `stuck=0`).
    const ewLead = st.spawnEmergency({ roadKey: '5001/100/500', s: 310, siren: false })
    const ewTail = st.spawnEmergency({ roadKey: '5001/100/500', s: 252, siren: false })
    for (let tick = 0; tick < 60; tick++) step(0.05) // 3 s: ewLead stops for ped, ewTail queues behind ewLead (`wait='queue'`, `stuck=0`)
    const nsCar = st.spawnEmergency({ roadKey: '6001/200/500', s: 260, siren: false })
    let nsCrossedAt = -1
    let sawTailQueued = false
    let turnWaitSec = 0
    for (let tick = 1; tick <= 240; tick++) { // 12 s (on parent ewTail keeps holding node 500 for 25 s -> nsCar never crosses within 12 s)
      step(0.05)
      const snap = st.snapshot(500, 500, 1200).filter((c) => c.kind === 'traffic')
      const tail = snap.find((c) => c.id === ewTail?.id)
      if (tail && tail.wait === 'queue' && tail.stuck === 0 && (400 - tail.s) > 40) sawTailQueued = true
      const ns = snap.find((c) => c.id === nsCar?.id)
      if (ns) {
        if (ns.wait === 'its turn') turnWaitSec += 0.05
        if (ns.road === '6001/500/400' && nsCrossedAt < 0) nsCrossedAt = tick * 0.05
      }
    }
    check(
      !!ewLead && !!ewTail && !!nsCar && sawTailQueued && nsCrossedAt > 0 && nsCrossedAt <= 8.0,
      `queued E/W tail car >40 cells before unsignalled junction does not starve N/S cross-traffic (tailQueued=${sawTailQueued}, crossedAt=${nsCrossedAt.toFixed(1)}s, turnWait=${turnWaitSec.toFixed(1)}s)`,
    )
  })
}

// ── 11. Stuck Robotaxi Sidewalk-Sliding Curb Gather (#431) ───────────────────
console.log('11. Stuck robotaxi sidewalk-sliding curb gather (#431)')
{
  // Two-way 2-lane arterial along z=0: eastbound lane 0 at z=16.5, lane 1 at z=49.5 (outer edge z=66, inLane(7) ends at z=71).
  // Concrete sidewalk begins at z=75; a walker at z=76 west of a stuck robotaxi at (555, 16.5) has its direct chord
  // step off the curb onto asphalt (z<75) on the first 4-cell step, so it must slide parallel along the sidewalk.
  const curbWalk = [20, 21, 0, 240, 0, 260, 76, 540, 76]
  const sidewalkLand = {
    ground_at: () => 40,
    feet_at: () => 41,
    world_kind: (_x, y, z) => (y < 41 ? (z >= 75 ? 7 : 6) : 0),
    top_at: (_x, z) => (z >= 75 ? 7 : 6),
  }
  await runHeadlessStreet({
    square: buildTestSquare({ r2Lanes: 2, walk: [curbWalk] }),
    land: sidewalkLand,
    startClock: 1_760_000_040,
  }, async ({ st, view, step }) => {
    view.eye = [520, 60, 76]
    let simSec = 0
    for (let i = 0; i < 30; i++) { simSec += 0.05; step(0.05); st.folk(view, simSec) }
    const before = new Map(st.people.map((p) => [p.seed, [...p.at]]))
    const stuck = st.robotaxis.triggerStuck('intersection', 'paymo')
    let gathered = 0, steppedOnRoad = 0
    if (stuck) {
      for (let i = 0; i < 100; i++) { simSec += 0.05; step(0.05); st.folk(view, simSec) } // 5 s of sim time
      for (const p of st.people) {
        if (p.robotaxiId !== stuck.id) continue
        if (p.at[2] < 74.5) steppedOnRoad++
        const b = before.get(p.seed)
        if (!b) continue
        const d0 = Math.hypot(b[0] - stuck.x, b[2] - stuck.z)
        const d1 = Math.hypot(p.at[0] - stuck.x, p.at[2] - stuck.z)
        if (d0 >= 80 && d0 - d1 >= 25) gathered++
      }
    }
    check(
      !!stuck && gathered >= 1 && steppedOnRoad === 0,
      `sidewalk bystanders slide along curb toward stuck robotaxi without stepping onto asphalt (stuck=${!!stuck}, gathered=${gathered}, onRoad=${steppedOnRoad})`,
    )
  })
}

// Sample both F-line directions through Market and 3rd for longer than a service interval.
{
  const routes = JSON.parse(readFileSync(new URL('../../../engine/sf/pilot-life/transit.json', import.meta.url))).routes.filter((r) => r.ref === 'F')
  const eye = [525229, 154, 675988]
  await runHeadlessStreet({
    transit: { routes }, eye, squareName: '552.4_4182.3', startClock: 1796244580,
    square: { walk: [], roads: [], park: [], rail: [] },
  }, ({ st, step }) => {
    const departures = [new Set(), new Set()]
    const peak = [0, 0]
    for (let tick = 0; tick < 7800; tick++) {
      step(0.1)
      if (tick % 10 !== 0) continue
      const count = [0, 0]
      for (const c of st.snapshot(eye[0], eye[2], 2600)) {
        if (c.kind !== 'tram') continue
        const dir = Math.cos(c.heading) > 0 ? 0 : 1
        departures[dir].add(c.id)
        count[dir]++
      }
      for (let dir = 0; dir < 2; dir++) peak[dir] = Math.max(peak[dir], count[dir])
    }
    check(peak.every((n) => n === 1), `Market and 3rd, most simultaneous streetcars within 260 m in each direction: ${peak}`)
    const trips = departures.map((seen) => seen.size)
    check(trips.every((n) => n >= 1 && n <= 2), `distinct streetcars serving the block over 13 minutes: ${trips}`)
  })
}

// ── 12. Spawn Clearance, Hidden Police Spawns, Wake Repulsion & On-Foot Pushout ─
console.log('12. Zero-overlap putOnRoad, hidden police spawns, wake repulsion & on-foot pushout')
{
  // a) putOnRoad returns null instead of spawning overlapping when candidate slots are taken.
  const shortSq = {
    walk: [],
    roads: [[900, 1, 2, 1, 0x30, [], 0, 0, 0, 130, 0]],
    park: [], rail: [], heads: [],
  }
  await runHeadlessStreet({ square: shortSq, eye: [65, 80, 200] }, async ({ st }) => {
    st.reset()
    const first = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2'.replace('100', '900'), lane: 0, s: 65, siren: false })
    const second = st.spawnEmergency({ kind: 'police', roadKey: '900/1/2', lane: 0, s: 65, siren: false })
    const third = st.spawnEmergency({ kind: 'police', roadKey: '900/1/2', lane: 0, s: 65, siren: false })
    const fourth = st.spawnEmergency({ kind: 'police', roadKey: '900/1/2', lane: 0, s: 65, siren: false })
    const snap = st.snapshot(65, 0, 300).filter((c) => c.kind === 'traffic')
    const { worst } = worstVehiclePairGap(snap)
    check(
      !!first && fourth === null && (snap.length <= 1 || worst >= -1.0),
      `putOnRoad refuses overlapping spawn and returns null when slots are taken (spawned=${snap.length}, second=${!!second}, third=${!!third}, fourth=${fourth}, worstGap=${worst === Infinity ? 'n/a' : worst.toFixed(2)})`,
    )
  })

  // b) spawnEmergency({ hidden: true }) refuses forward-frustum and < 60 m spawns.
  const aheadOnlySq = {
    walk: [],
    roads: [[901, 1, 2, 1, 0x30, [], 0, 1050, 0, 1450, 0]],
    park: [], rail: [], heads: [],
  }
  await runHeadlessStreet({ square: aheadOnlySq, eye: [1000, 80, 0] }, async ({ st, step }) => {
    st.reset()
    step(0.05) // establishes lastView looking +X from [1000, 80, 0]
    const hiddenAhead = st.spawnEmergency({ kind: 'police', at: [1200, 0], hidden: true })
    check(
      hiddenAhead === null,
      `spawnEmergency({ hidden: true }) returns null when only road is inside forward frustum / < 60 m (got ${hiddenAhead})`,
    )
  })

  const behindAndAheadSq = {
    walk: [],
    roads: [
      [902, 1, 2, 1, 0x30, [], 0, 1050, 0, 1450, 0], // dead ahead inside frustum (< 60 m)
      [903, 3, 4, 1, 0x30, [], 0, 200, 0, 900, 0],   // behind player (far end <= 900, > 600 m at s=200)
    ],
    park: [], rail: [], heads: [],
  }
  await runHeadlessStreet({ square: behindAndAheadSq, eye: [1000, 80, 0] }, async ({ st, step }) => {
    st.reset()
    step(0.05)
    const spawned = st.spawnEmergency({ kind: 'police', at: [1100, 0], hidden: true })
    const d = spawned ? Math.hypot(spawned.x - 1000, spawned.z - 0) : 0
    check(
      !!spawned && d >= 600 && spawned.x < 940,
      `spawnEmergency({ hidden: true }) skips forward road and picks unseen road >= 60 m away (x=${spawned?.x.toFixed(0)}, dist=${d.toFixed(0)})`,
    )
  })

  // c) pushOutFoot pushes an on-foot player cleanly outside overlapping vehicle OBBs (and ignores roof).
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2 }) }, async ({ st, step }) => {
    st.reset()
    const car = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 250, siren: false })
    step(0.05)
    const snap = car ? st.snapshot(car.x, car.z, 20).find((c) => c.id === car.id) : null
    const scratch = [0, 0, 0]
    const centerPush = snap ? st.pushOutFoot(snap.x, snap.y + 1, snap.z, 3.0, scratch) : null
    const clearedCheck = centerPush ? st.pushOutFoot(snap.x + centerPush[0], snap.y + 1, snap.z + centerPush[2], 3.0, scratch) : 'skipped'
    const roofPush = snap ? st.pushOutFoot(snap.x, snap.y + 20, snap.z, 3.0, scratch) : 'skipped'
    check(
      centerPush === scratch && Math.hypot(centerPush[0], centerPush[2]) > 5 && clearedCheck === null && roofPush === null,
      `pushOutFoot resolves OBB overlap zero-alloc (${centerPush ? Math.hypot(centerPush[0], centerPush[2]).toFixed(1) : 'null'} cells), leaves point clear, and spares roof`,
    )
  })

  // d) Decoupled coarse wake + continuous wake-gap OBB repulsion while spawn is pending.
  {
    const saloon = {
      name: 'grey saloon',
      kind: 'car',
      size: [44, 15, 18],
      body: { palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18, 1) },
      motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
      // Worn fine look (per=8): old code blocked on bornOf/fineCells forever with mocked Worker!
      looks: [{ size: [88, 30, 36], per: 2, low: [0, 0, 0], palette: [0, 12], runs: encodeSingleRun(88 * 30 * 36, 0) }],
      variants: [],
    }
    const playerCar = { id: 7, size: [44, 15, 18], controls: 'drive', motor: saloon.motor, state: { speed: 220 } }
    const playerPose = { at: [180, 47.5, 16.5], front: [1, 0, 0], rot: [0, 0, 0, 1] }
    const kicks = []
    let spawnCount = 0
    let resolveSpawn = null
    const deferredAlive = {
      things: [playerCar],
      riding: playerCar,
      where: (th) => (th === playerCar ? playerPose : null),
      spawn: () => {
        spawnCount++
        return new Promise((r) => { resolveSpawn = r })
      },
      place() {},
      kick(th, spd) { if (th === playerCar) kicks.push([...spd]) },
      vanish() {},
      hit() {},
      mount() {},
    }
    await runHeadlessStreet({
      square: { walk: [], roads: [[904, 1, 2, 1, 0x30, [], 0, 0, 0, 600, 0]], park: [], rail: [], heads: [] },
      extraCars: { saloon },
      alive: deferredAlive,
      eye: [240, 80, 16.5],
    }, async ({ st, step }) => {
      st.reset()
      const parkedTarget = st.spawnEmergency({ kind: 'ambulance', roadKey: '904/1/2', lane: 0, s: 250, siren: false })
      // Pace target stationary so player car closes at ~220 cells/s.
      if (parkedTarget) st.pace(parkedTarget.id, 0)
      // A previous worker tick has not answered yet. Even a changed pose
      // (for example, a non-step reply) cannot authorize another impulse.
      for (let i = 0; i < 4; i++) {
        playerPose.at[0] += 6
        step(0.025, true)
      }
      check(!spawnCount && !kicks.length, 'street waits for the outstanding solver step before reacting')
      for (let i = 0; i < 4; i++) {
        playerPose.at[0] += 4
        step(0.025)
      }
      resolveSpawn?.({ alive: false })
      check(
        spawnCount >= 1 && kicks.length >= 2 && kicks.every((k) => k[0] < 0),
        `decoupled coarse wake starts immediately with pending fine look (spawns=${spawnCount}) and applies continuous backward wake-gap OBB repulsion (kicks=${kicks.length})`,
      )
    })
  }
}

// ── 13. The marked police car's lenses and the light it throws ────────────────
console.log('13. The marked car flashes its lenses and throws its light together, whoever has it')
{
  const marked = { ...createMockCarModel(MARKED_PATROL, 'car', 49, 21, 16), variants: [{ name: 'patrol', body: [0, 12], looks: [[0, 12]] }] }
  const born = { low: [0, 0, 0], com: [0, 0, 0], size: [49, 16, 21], faces: new Uint32Array(0), cells: 0 }
  const body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born, lamps: [0, 0, 0, 0], destroy() {} }
  let making = null
  const things = [], alive = {
    things, riding: null, kick() {}, vanish() {}, hit() {}, mount() {}, pilot: () => true, unpilot() {}, place(th, at) { th.at = [...at] },
    where: (th) => ({ at: th.at, front: [1, 0, 0], rot: [0, 0, 0, 1] }),
    pieces: () => ({ body, worn: [] }),
    spawn: async (m) => { const th = { id: 500 + things.length, alive: true, strobes: m.strobes, parked: m.parked, size: m.size, low: [0, 0, 0], motor: m.motor, controls: 'drive', state: { speed: 0, feet: 4 }, at: [...m.low] }; things.push(th); await making; return th },
  }
  setHuskStreet({ names: [MARKED_PATROL], hasFullPackReady: () => true, lampAtFor: () => null })
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2 }), extraCars: { [MARKED_PATROL]: marked }, alive, eye: [-100, 60, 16.5] }, async ({ st, step }) => {
    const made = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 60, siren: true })
    st.pace(made.id, 0)
    check(st.policeModel() === MARKED_PATROL && !!made, 'the street sends the marked car')
    const sink = { quality: 'high', dark: 0, eyeX: 650, eyeY: 80, eyeZ: 250, fwdX: 1, fwdY: 0, fwdZ: 0, addSpot() {}, addVehicle() {}, addStreetLamps() {}, addPoint(_x, _y, _z, r, _g, b) { this.lit[r > b ? 0 : 1]++ }, lit: [0, 0] }
    /** Over two seconds: the frames its lenses were bright in, and those where its light said otherwise. Each colour throws two lights. */
    const watch = () => {
      let bright = 0, off = 0, twice = 0
      for (let i = 0; i < 40; i++) {
        step(0.05)
        sink.lit = [0, 0]
        st.lights(sink)
        const seen = st.huskCars(MARKED_PATROL, [])
        if (seen.length !== 1 || !seen[0].strobe) return { bright: -1, off: -1, twice: -1 }
        seen[0].strobe.forEach((level, k) => { const on = level > 0.15; if (on) bright++; if (on !== sink.lit[k] > 0) off++; if (sink.lit[k] > 2) twice++ })
      }
      return { bright, off, twice }
    }
    const says = (w) => `${w.bright} bright, ${w.off} apart, ${w.twice} doubled`
    const flashing = (name) => { const w = watch(); check(w.bright > 20 && w.off === 0 && w.twice === 0, `${name}: its lenses and its light flash together (${says(w)})`) }
    const dark = (name) => { const w = watch(); check(w.bright === 0 && w.off === 0, `${name}: both are dark (${says(w)})`) }
    flashing('on the street with its siren on')
    st.setSiren(made.id, false)
    dark('on the street with its siren off')
    st.setSiren(made.id, true)
    let thing = null
    void st.drive(made.id).then((t) => { thing = t })
    for (let i = 0; i < 20 && !thing; i++) { step(0.05); await new Promise((r) => setTimeout(r, 0)) }
    check(!!thing?.alive && thing.strobes === true, 'it is given a body with its lamps still on')
    flashing('driven by the police as a body')
    thing.strobes = false
    dark('its body told to switch them off, its siren not')
    st.release(made.id)
    dark('let go in a crash')
    // The player gets in and holds the horn.
    alive.riding = thing; thing.strobes = true
    flashing('in the player\'s hands')
    thing.strobes = false
    dark('in the player\'s hands with the siren off')
    // A siren switched while the body is being made reaches the body too.
    alive.riding = null
    thing.alive = false
    for (const on of [false, true]) {
      const next = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 60, siren: !on })
      st.pace(next.id, 0)
      let land, body = null
      making = new Promise((go) => { land = go })
      const before = things.length
      void st.drive(next.id).then((t) => { body = t })
      for (let i = 0; i < 20 && things.length === before; i++) { step(0.05); await new Promise((r) => setTimeout(r, 0)) }
      st.setSiren(next.id, on)
      making = null; land()
      for (let i = 0; i < 20 && !body; i++) { step(0.05); await new Promise((r) => setTimeout(r, 0)) }
      check(things.length === before + 1 && body?.strobes === on, `switched ${on ? 'on' : 'off'} while its body was made`)
      if (on) flashing('after that'); else dark('after that')
      st.remove(next.id)
    }
  })
  setHuskStreet(null)
}

// ── 13b. A marked car with only a retired HSK1 pack (#2239) ────────────────────
console.log('13b. A marked car whose record has only a retired HSK1 pack is never sent, and its light is never thrown')
{
  // The shipped marked patrol record still names an HSK1 pack (`husk`) and no sculpted package: nothing can draw it.
  const { sculpted: _, ...bare } = createMockCarModel(MARKED_PATROL, 'car', 49, 21, 16)
  const huskOnly = { ...bare, husk: { desktop: `${MARKED_PATROL}.desktop.bin` }, variants: [{ name: 'patrol', body: [0, 12], looks: [[0, 12]] }] }
  setHuskStreet({ names: [], hasFullPackReady: () => false, lampAtFor: () => null })
  await runHeadlessStreet({ square: buildTestSquare({ r2Lanes: 2 }), extraCars: { [MARKED_PATROL]: huskOnly }, eye: [-100, 60, 16.5] }, async ({ st, step }) => {
    for (let i = 0; i < 20 && !st.hasModel(MARKED_PATROL); i++) { step(0.05); await new Promise((r) => setTimeout(r, 0)) }
    const made = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 0, s: 60, siren: true })
    check(!!made, 'the police still send a car')
    st.pace(made.id, 0)
    step(0.05)
    const sent = st.snapshot(made.x, made.z, 50).find((c) => c.id === made.id)
    check(st.policeModel() !== MARKED_PATROL, `the police model falls back once the bare record has loaded (got ${st.policeModel()})`)
    check(!!sent && sent.modelId !== MARKED_PATROL, `the car sent is one something draws (got ${sent?.modelId})`)
    const sink = { quality: 'high', dark: 0, eyeX: 650, eyeY: 80, eyeZ: 250, fwdX: 1, fwdY: 0, fwdZ: 0, addSpot() {}, addVehicle() {}, addStreetLamps() {}, addPoint() { this.points++ }, points: 0 }
    let strobes = 0
    for (let i = 0; i < 40; i++) { step(0.05); st.lights(sink); strobes += st.huskCars(MARKED_PATROL, []).length }
    check(strobes === 0, `no undrawn marked car lists its lenses (${strobes} frames)`)
  })
  setHuskStreet(null)
}

// #2120: pedVoxelBlocked dispatches through batched world_ped_blocked when available instead of 27 world_kind calls/point,
// and obstructed pedestrians reuse a clear avoidance heading across steady frames instead of running the 10-ray fan every frame.
{
  // Place an obstacle pillar directly in front of the spawned LOD-1 pedestrians' walking path so `fwdClear < ahead`
  // triggers the full 10-ray avoidance fan on encounter, then reuses the selected clear heading across the cooldown window.
  const curbWalk = [20, 21, 0, 240, 0, 260, 76, 540, 76]
  const runScenario = async (withBatched) => {
    let kindCalls = 0
    let batchedCalls = 0
    let pillars = []
    const inPillar = (x, y, z) => {
      if (y < 41 || y > 65) return false
      for (const p of pillars) {
        if (x >= p[0] && x <= p[1] && z >= p[2] && z <= p[3]) return true
      }
      return false
    }
    const perFrameBatched = []
    const land = {
      ground_at: () => 40,
      feet_at: () => 41,
      top_at: (_x, z) => (z >= 75 ? 7 : 6),
      world_kind(x, y, z) {
        kindCalls++
        return inPillar(x, y, z) ? 9 : y < 41 ? (z >= 75 ? 7 : 6) : 0
      },
      ...(withBatched ? {
        world_ped_blocked(px, fy, pz, pad) {
          batchedCalls++
          const ix = Math.round(px), iz = Math.round(pz)
          for (let h = 3; h <= 17; h++) if (inPillar(ix, fy + h, iz)) return 1
          if (pad > 0) {
            for (const [ox, oz] of [[pad, 0], [-pad, 0], [0, pad], [0, -pad]]) {
              const sx = Math.round(px + ox), sz = Math.round(pz + oz)
              if (sx === ix && sz === iz) continue
              if (inPillar(sx, fy + 6, sz) || inPillar(sx, fy + 12, sz) || inPillar(sx, fy + 16, sz)) return 1
            }
          }
          return 0
        },
      } : {}),
    }
    let peds = 0
    await runHeadlessStreet({
      square: buildTestSquare({ r2Lanes: 2, walk: [curbWalk] }),
      land,
      startClock: 1_760_000_040,
    }, ({ st, view, step }) => {
      view.eye = [400, 56, 76]
      let simSec = 0
      // Warm up 2 ticks so walkers spawn and establish heading, then drop narrow pillars 8 cells ahead of them.
      for (let i = 0; i < 2; i++) { simSec += 1 / 60; step(1 / 60); st.folk(view, simSec) }
      const near = st.people.filter((p) => Math.hypot(p.at[0] - view.eye[0], p.at[2] - view.eye[2]) < 150)
      if (near.length) {
        view.eye = [near[0].at[0], 56, near[0].at[2]]
        pillars = near.slice(0, 4).flatMap((p) => [
          [p.at[0] + 6, p.at[0] + 12, p.at[2] - 4, p.at[2] + 4],
          [p.at[0] - 12, p.at[0] - 6, p.at[2] - 4, p.at[2] + 4],
        ])
      }
      kindCalls = 0
      batchedCalls = 0
      for (let i = 0; i < 60; i++) {
        const before = batchedCalls
        simSec += 1 / 60
        step(1 / 60)
        st.folk(view, simSec)
        perFrameBatched.push(batchedCalls - before)
      }
      peds = st.people.length
    })
    return { peds, kindCalls, batchedCalls, perFrameBatched }
  }
  const unbatched = await runScenario(false)
  const batched = await runScenario(true)
  const peakFrame = Math.max(...batched.perFrameBatched)
  const meanFrame = batched.batchedCalls / batched.perFrameBatched.length
  const calmFrames = batched.perFrameBatched.filter((n) => n > 0 && n < peakFrame * 0.5).length
  check(
    batched.peds > 0 && batched.batchedCalls > 0 && unbatched.kindCalls - batched.kindCalls >= batched.batchedCalls * 10,
    `pedVoxelBlocked batches through world_ped_blocked (peds=${batched.peds}, batched=${batched.batchedCalls}, kind=${unbatched.kindCalls}->${batched.kindCalls})`,
  )
  check(
    peakFrame >= 40 && calmFrames >= 30 && meanFrame < peakFrame * 0.6,
    `avoidance fan triggers on obstacles and reuses clear heading across cooldown frames (peak=${peakFrame}/f, mean=${meanFrame.toFixed(1)}/f, calmFrames=${calmFrames}/60)`,
  )
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\ntraffic-ai: ok')
process.exit(0)

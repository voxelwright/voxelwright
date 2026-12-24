// Unit & integration tests for Unit 2 of #1497:
// 1. VehicleTable SoA storage, generational VehicleHandle invalidation, VehicleLifecycle
//    discriminated union transitions, and zero legacy boolean properties on Car.
// 2. PedTable SoA storage, generational PedHandle invalidation, and city-scale Float64 precision.
// 3. SpatialHashGrid accuracy, multi-cell deduplication, O(1) stamp clear, and sub-quadratic scaling.
// 4. PlaceManifest activityProfile / drivingSide / speedUnit scaling — including a synthetic
//    left-hand drive (LHD) road & traffic simulation test case.
//
//   node kits/test/street-soa.mjs
import {
  INVALID_PED_HANDLE,
  INVALID_VEHICLE_HANDLE,
  PedTable,
  SpatialHashGrid,
  VF_DMG_HIT,
  VF_SIREN_ACTIVE,
  VF_SIREN_YIELDING,
  VehicleTable,
  alignParkedSlot,
  canTransitionVehicleLifecycle,
  isDriven,
  isEntryHeld,
  isEvicted,
  isLanding,
  isQueued,
  isRetiring,
  isThrown,
  isWaking,
  laneOffset,
  lifeLine,
  railShiftFor,
  resolveStreetPlaceConfig,
  roadUnder,
  scaledRingCaps,
  speedInPlaceUnit,
  speedKmhFromCells,
  street,
  vehicleHandleGen,
  vehicleHandleIndex,
} from '../open-world/street/index.ts'
import { ACTIVITY_PRESETS, PLACE_MANIFEST_SCHEMA_VERSION, parsePlaceManifest } from '../../engine/runtime/place-manifest.ts'
import { countReads } from '../../engine/test/lib/reads.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const dummyModel = {
  id: 'sedan_test',
  name: 'blue saloon',
  kind: 'car',
  size: [44, 15, 20],
  body: { palette: [0, 1], runs: '' },
  looks: [{ size: [44, 15, 20], per: 1, low: [0, 0, 0], palette: [0, 1], runs: '' }],
  variants: [],
  front: 0,
  long: 44,
  wide: 20,
}

const fakeThing = { id: 42, alive: true }

// ── 1. VehicleTable, Generational Handles & VehicleLifecycle Union ───────────
console.log('1. VehicleTable, Generational Handles & VehicleLifecycle')
{
  const table = new VehicleTable(16)
  const c1 = table.alloc({
    id: 101,
    model: dummyModel,
    paint: -1,
    kind: 'parked',
    seed: 7,
    lifecycle: { kind: 'parked', slot: 12, slotKey: '516423,664891', fineGround: true },
    occupant: 'none',
    x: 516423.125,
    y: 42.5,
    z: 664891.625,
    heading: 0.75,
    v: 0,
  })
  check(c1.handle !== INVALID_VEHICLE_HANDLE, 'alloc produces a non-zero VehicleHandle')
  check(table.isValid(c1.handle) && table.get(c1.handle) === c1, 'valid handle resolves to Car record')
  check(table.getById(101) === c1, 'O(1) getById resolves live vehicle')
  check(table.x[c1.slotIdx] === 516423.125 && table.z[c1.slotIdx] === 664891.625, 'Float64 SoA x/z preserves sub-cell precision at SF city scale (~516k, ~664k)')

  // Verify ZERO legacy boolean fields exist on Car
  // meshDrawn is render hysteresis (#1612), independent of the lifecycle union.
  const boolKeys = Object.entries(c1).filter(([key, val]) => key !== 'meshDrawn' && typeof val === 'boolean').map(([k]) => k)
  check(boolKeys.length === 0, `Car record contains zero legacy boolean fields (found: [${boolKeys.join(', ')}])`)

  // Compact SoA bitflags
  table.setFlag(c1, VF_SIREN_ACTIVE, true)
  table.setFlag(c1, VF_SIREN_YIELDING, true)
  table.setFlag(c1, VF_DMG_HIT, true)
  check(table.hasFlag(c1, VF_SIREN_ACTIVE) && table.hasFlag(c1, VF_SIREN_YIELDING) && table.hasFlag(c1, VF_DMG_HIT), 'SoA bitflags set/read cleanly')
  table.setFlag(c1, VF_SIREN_YIELDING, false)
  check(!table.hasFlag(c1, VF_SIREN_YIELDING) && table.hasFlag(c1, VF_SIREN_ACTIVE), 'clearing one SoA bitflag preserves others')

  // Legal lifecycle transitions: parked -> entry_hold -> waking -> landing -> living_idle -> thrown -> evicted
  check(table.transition(c1, { kind: 'entry_hold', prev: c1.lifecycle }), 'parked -> entry_hold succeeds')
  check(isEntryHeld(c1.lifecycle) && isQueued(c1.lifecycle), 'entry_hold reports isEntryHeld and isQueued')
  check(!canTransitionVehicleLifecycle('entry_hold', 'entry_hold'), 'nested entry_hold -> entry_hold is rejected')
  check(table.transition(c1, { kind: 'waking', inside: true, forDrive: false }), 'entry_hold -> waking succeeds')
  check(isWaking(c1.lifecycle) && !isLanding(c1.lifecycle), 'waking predicate matches')
  check(table.transition(c1, { kind: 'landing', thing: fakeThing, forDrive: false, thrown: false }), 'waking -> landing succeeds')
  check(isLanding(c1.lifecycle) && !isThrown(c1.lifecycle) && !isDriven(c1.lifecycle), 'landing predicate matches')
  check(table.transition(c1, { kind: 'living_idle', thing: fakeThing }), 'landing -> living_idle succeeds')
  check(table.transition(c1, { kind: 'thrown', thing: fakeThing, crashedAt: 10.5 }), 'living_idle -> thrown succeeds')
  check(isThrown(c1.lifecycle), 'thrown predicate matches')

  // Driving transitions: driving -> uturn -> driving -> robotaxi_stuck -> retiring
  const c2 = table.alloc({
    id: 102,
    model: dummyModel,
    paint: -1,
    kind: 'traffic',
    seed: 9,
    lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
    occupant: 'seated',
    x: 100,
    y: 0,
    z: 200,
    heading: 0,
    v: 80,
  })
  check(table.transition(c2, { kind: 'uturn', uturn: { fromX: 100, fromZ: 200, fromHeading: 0, toX: 100, toZ: 170, toHeading: Math.PI, t: 0, dur: 1.8 } }), 'driving -> uturn succeeds')
  check(isQueued(c2.lifecycle), 'uturn vehicle reports queued')
  check(table.transition(c2, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false }), 'uturn -> driving succeeds')
  check(table.transition(c2, { kind: 'robotaxi_stuck', stuck: { stuckKind: 'intersection', at: 1, until: 20, stutter: 4, microEnd: 0 } }), 'driving -> robotaxi_stuck succeeds')
  check(table.transition(c2, { kind: 'retiring' }), 'robotaxi_stuck -> retiring succeeds')
  check(isRetiring(c2.lifecycle) && isQueued(c2.lifecycle), 'retiring vehicle reports retiring and queued')

  // Free invalidates handle & bumps generation on slot reuse
  const oldHandle = c1.handle
  const oldSlot = vehicleHandleIndex(oldHandle)
  const oldGen = vehicleHandleGen(oldHandle)
  check(table.free(oldHandle), 'free(oldHandle) succeeds')
  check(isEvicted(c1.lifecycle), 'freed vehicle lifecycle becomes evicted')
  check(!table.isValid(oldHandle) && table.get(oldHandle) === null, 'stale VehicleHandle is invalidated immediately')
  check(table.getById(101) === null, 'freed vehicle is removed from getById index')
  check(!canTransitionVehicleLifecycle('evicted', 'driving'), 'evicted is terminal (cannot transition back to driving)')
  check(!table.transition(c1, { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false }) && isEvicted(c1.lifecycle), 'transition() on freed vehicle returns false without mutating terminal evicted lifecycle')
  check(!canTransitionVehicleLifecycle('rail', 'driving'), 'rail cannot transition to road driving')

  const c3 = table.alloc({
    id: 103,
    model: dummyModel,
    paint: -1,
    kind: 'traffic',
    seed: 11,
    lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
    occupant: 'seated',
    x: 10,
    y: 0,
    z: 20,
    heading: 0,
    v: 50,
  })
  check(vehicleHandleIndex(c3.handle) === oldSlot, 'free-list reuses freed slot index')
  check(vehicleHandleGen(c3.handle) === oldGen + 1, 'slot reuse increments generation counter')
  check(!table.isValid(oldHandle) && table.get(oldHandle) === null, 'old handle remains invalid after slot reuse')
  check(table.get(c3.handle) === c3, 'new handle resolves to newly allocated vehicle')
}

// ── 2. PedTable SoA Storage & Generational Handles ───────────────────────────
console.log('2. PedTable SoA Storage & Generational Handles')
{
  const peds = new PedTable(16)
  const { handle: handleA, slot: slotA } = peds.upsert({
    seed: 1001, x: 516100.25, y: 42, z: 664200.75, vx: 0, vz: 0, prefVx: 0, prefVz: 0, yaw: 0.5, seen: 1.0, clock: 1.0, r2Pass: 0, netSpeed: 12,
  })
  check(handleA !== INVALID_PED_HANDLE && peds.isValid(handleA), 'PedTable upsert returns valid generational handle')
  check(peds.x[slotA] === 516100.25 && peds.z[slotA] === 664200.75, 'PedTable Float64 x/z preserves city-scale precision')
  peds.evictStale(10.0, 0, 2.0)
  check(!peds.isValid(handleA) && peds.slotOfSeed(1001) === -1, 'PedTable evictStale frees aged agents and invalidates old handle')
  const { handle: handleB, slot: slotB } = peds.upsert({
    seed: 1002, x: 516105, y: 42, z: 664205, vx: 0, vz: 0, prefVx: 0, prefVz: 0, yaw: 0, seen: 10.0, clock: 10.0, r2Pass: 0, netSpeed: 12,
  })
  check(slotB === slotA && !peds.isValid(handleA) && peds.isValid(handleB), 'PedTable slot reuse bumps generation and keeps stale handle invalid')
}

// ── 3. SpatialHashGrid Accuracy, Deduplication & Sub-Quadratic Scaling ───────
console.log('3. SpatialHashGrid Accuracy, Deduplication & Scaling')
{
  const grid = new SpatialHashGrid(128, 2048, 512, 512)
  const pts = []
  let s = 1234567
  const rand = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296 }
  // Test around both negative coordinates and SF-scale (~516k, ~664k) coordinates
  for (let i = 0; i < 600; i++) {
    const x = 515000 + (rand() - 0.5) * 3000
    const z = 664000 + (rand() - 0.5) * 3000
    pts.push([x, z])
    grid.insertCircle(i, x, z, 25)
  }
  const out = []
  let totalVisited = 0
  let allExact = true
  let noDupes = true
  for (let i = 0; i < 600; i++) {
    const [qx, qz] = pts[i]
    const n = grid.queryRadius(qx, qz, 200, out)
    totalVisited += n
    const seen = new Set(out)
    if (seen.size !== out.length) noDupes = false
    // Every point strictly within 200 cells must be in the candidate set
    for (let j = 0; j < pts.length; j++) {
      const dx = Math.abs(pts[j][0] - qx), dz = Math.abs(pts[j][1] - qz)
      if (dx <= 200 && dz <= 200 && !seen.has(j)) { allExact = false; break }
    }
    if (!allExact) break
  }
  const avgCandidates = totalVisited / pts.length
  check(allExact, 'SpatialHashGrid queryRadius never misses any item within query bounds at city scale')
  check(noDupes, 'SpatialHashGrid deduplicates multi-cell items strictly once per query')
  check(avgCandidates < pts.length * 0.12, `SpatialHashGrid avoids O(N^2) scans: avg ${avgCandidates.toFixed(1)} candidates per query vs N=${pts.length}`)

  // Negative coordinate and O(1) stamp clear check
  grid.clear()
  check(grid.itemCount === 0 && grid.queryRadius(515000, 664000, 1000, out) === 0, 'SpatialHashGrid clear() resets immediately')
  grid.insertAabb(7, -500, -500, -100, -100)
  const negCount = grid.queryAabb(-300, -300, -200, -200, out)
  check(negCount === 1 && out[0] === 7, 'SpatialHashGrid handles negative coordinates and multi-cell AABB deduplication')

  // Oversized AABB (> 64 cells on an axis) must still match edge queries
  grid.clear()
  grid.insertAabb(9, 0, 0, 12000, 100)
  const edgeHit = grid.queryAabb(11950, 10, 12050, 90, out)
  check(edgeHit === 1 && out[0] === 9, 'SpatialHashGrid oversized AABB (>64 cells) matches edge query')
  const missHit = grid.queryAabb(12100, 10, 12200, 90, out)
  check(missHit === 0, 'SpatialHashGrid oversized AABB does not falsely match disjoint query')
  grid.clear()
  check(grid.queryAabb(11950, 10, 12050, 90, out) === 0, 'SpatialHashGrid clear() removes oversized AABBs')
}

// ── 4. PlaceManifest activityProfile, speedUnit & Synthetic Left-Hand Drive ──
console.log('4. PlaceManifest activityProfile, speedUnit & Left-Hand Drive (LHD)')
{
  const makeManifest = (overrides) => parsePlaceManifest({
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: 'synthetic-place',
    name: 'Synthetic Place',
    shape: 'bbox',
    bounds: { minX: -2000, maxX: 2000, minZ: -2000, maxZ: 2000, minY: -20, maxY: 200 },
    origin: {
      local: [0, 0, 0],
      geo: { lat: 35.6762, lon: 139.6503, elevationM: 12 },
      projection: { kind: 'utm', zone: 54, hemisphere: 'N', offsetM: [378000, 3948000], datum: 'WGS84' },
      cellSizeM: 0.1,
    },
    timezone: 'Asia/Tokyo',
    weather: { kind: 'static', condition: 'clear' },
    drivingSide: 'right',
    speedUnit: 'mph',
    naturalBiome: 'coastal-plain',
    builtBiome: 'dense-metro',
    activityProfile: { ...ACTIVITY_PRESETS.metropolis, loops: [...ACTIVITY_PRESETS.metropolis.loops] },
    packs: { world: { uri: 'packs/world/tiles.json' } },
    spawns: [{ id: 'start', position: [0, 0, 0], yawRad: 0, kind: 'arrival' }],
    ...overrides,
  })
  const sandboxManifest = makeManifest({
    id: 'test-sandbox',
    name: 'Test Sandbox',
    activityProfile: { ...ACTIVITY_PRESETS.sandbox, loops: [...ACTIVITY_PRESETS.sandbox.loops] },
    drivingSide: 'right',
    speedUnit: 'mph',
  })
  const lhdManifest = makeManifest({
    id: 'test-tokyo-lhd',
    name: 'Synthetic LHD City',
    activityProfile: {
      ...ACTIVITY_PRESETS.metropolis,
      loops: [...ACTIVITY_PRESETS.metropolis.loops],
      trafficDensity: 1.0,
      pedestrianDensity: 1.0,
      policePresence: 0.0,
      parkedVehicleDensity: 1.0,
    },
    drivingSide: 'left',
    speedUnit: 'kmh',
  })
  const rhdManifest = makeManifest({
    id: 'test-rhd',
    name: 'Synthetic RHD City',
    activityProfile: {
      ...ACTIVITY_PRESETS.metropolis,
      loops: [...ACTIVITY_PRESETS.metropolis.loops],
      trafficDensity: 1.0,
      pedestrianDensity: 1.0,
      policePresence: 0.0,
      parkedVehicleDensity: 1.0,
    },
    drivingSide: 'right',
    speedUnit: 'mph',
  })

  const cfgSandbox = resolveStreetPlaceConfig(sandboxManifest)
  const cfgLhd = resolveStreetPlaceConfig(lhdManifest)
  const cfgRhd = resolveStreetPlaceConfig(rhdManifest)

  check(cfgSandbox.trafficDensity === 0 && cfgSandbox.pedestrianDensity === 0 && cfgSandbox.parkedVehicleDensity === 0 && cfgSandbox.policePresence === 0, 'sandbox PlaceManifest resolves all densities to 0')
  check(cfgLhd.drivingSide === 'left' && cfgLhd.drivingSign === -1 && cfgLhd.speedUnit === 'kmh', 'LHD PlaceManifest resolves drivingSide=left, drivingSign=-1, speedUnit=kmh')
  check(cfgRhd.drivingSide === 'right' && cfgRhd.drivingSign === 1 && cfgRhd.speedUnit === 'mph', 'RHD PlaceManifest resolves drivingSide=right, drivingSign=+1, speedUnit=mph')

  // Speed unit conversions (100 cells/s at 0.1 m/cell = 10 m/s = 36 km/h ≈ 22.369 mph)
  check(Math.abs(speedKmhFromCells(100, 0.1) - 36) < 1e-6, 'speedKmhFromCells(100, 0.1) === 36 km/h')
  check(Math.abs(speedInPlaceUnit(100, cfgLhd) - 36) < 1e-6, 'speedInPlaceUnit converts to km/h for kmh manifest')
  check(Math.abs(speedInPlaceUnit(100, cfgRhd) - 22.3693629) < 1e-4, 'speedInPlaceUnit converts to mph for mph manifest')

  // Ring cap scaling
  const zeroCaps = scaledRingCaps({ 1: 40, 2: 80, 3: 200 }, 0)
  const halfCaps = scaledRingCaps({ 1: 40, 2: 80, 3: 200 }, 0.5)
  check(zeroCaps[1] === 0 && zeroCaps[2] === 0 && zeroCaps[3] === 0, 'scaledRingCaps returns all zeros when pedestrianDensity === 0')
  check(halfCaps[1] === 20 && halfCaps[2] === 40 && halfCaps[3] === 100, 'scaledRingCaps scales proportionally with pedestrianDensity')

  // Geometry LHD mirroring
  const rhdOff0 = laneOffset(2, 0, 0, 0, 'right')
  const lhdOff0 = laneOffset(2, 0, 0, 0, 'left')
  const rhdOff1 = laneOffset(2, 0, 1, 0, 'right')
  const lhdOff1 = laneOffset(2, 0, 1, 0, 'left')
  check(rhdOff0 === 16.5 && lhdOff0 === -16.5, `two-way inner lane mirrors across centerline (RHD=${rhdOff0}, LHD=${lhdOff0})`)
  check(rhdOff1 === 49.5 && lhdOff1 === -49.5, `two-way kerb lane mirrors across centerline (RHD=${rhdOff1}, LHD=${lhdOff1})`)

  // One-way road lane 0 (fast/inner) vs lane 1 (kerb) mirrors cleanly between RHD and LHD
  const owRhd0 = laneOffset(2, 1, 0, 0, 'right')
  const owLhd0 = laneOffset(2, 1, 0, 0, 'left')
  check(owRhd0 === -16.5 && owLhd0 === 16.5, `one-way fast lane mirrors between RHD (${owRhd0}) and LHD (${owLhd0})`)

  // roadUnder matches a car positioned in the left-hand lane when drivingSide='left'
  const eastRoad = {
    key: '100/1/2', way: 100, a: 1, b: 2, lanes: 2, flags: 0,
    ...lifeLine([0, 0, 1000, 0], 0),
  }
  const underLhd = roadUnder([eastRoad], 500, -16.5, 1, 0, (r, l) => laneOffset(r.lanes, r.flags, l, 0, 'left'))
  check(underLhd !== null && !underLhd.against && Math.abs(underLhd.right - (-16.5)) < 1e-6, 'roadUnder locates left-hand lane accurately in LHD mode')

  // alignParkedSlot rejects divided-boulevard center medians on the drivingSide-appropriate inner side:
  // Eastbound carriageway at z=0 (+X), westbound carriageway at z=+100 (-X).
  // A slot at z=+40 is on the RIGHT (+Z) side of the eastbound carriageway (inner median for LHD, outer kerb for RHD).
  const divEast = { way: 201, flags: 1, highway: 'primary', p: [0, 0, 1000, 0] }
  const divWest = { way: 202, flags: 1, highway: 'primary', p: [1000, 100, 0, 100] }
  const slotBetweenRhd = alignParkedSlot(500, 40, 0, false, [divEast, divWest], 'right')
  const slotBetweenLhd = alignParkedSlot(500, 40, 0, false, [divEast, divWest], 'left')
  check(slotBetweenRhd.keep === true, 'RHD keeps outer-right kerb slot beside eastbound divided boulevard')
  check(slotBetweenLhd.keep === false, 'LHD rejects inner-right center median slot between divided carriageways')

  // railShiftFor works symmetrically in LHD
  const opposingTram = [{ p: [1000, 10, 0, 10] }]
  const rsLhd = railShiftFor(eastRoad, opposingTram, 'left')
  check(rsLhd > 0, `railShiftFor computes positive outward rail clearance shift in LHD (got ${rsLhd.toFixed(1)})`)

  // ── End-to-end synthetic street() integration: Sandbox vs RHD vs LHD ──
  const fakeEl = () => ({ style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
  globalThis.document ??= { hidden: false, documentElement: fakeEl(), head: fakeEl(), body: fakeEl(), addEventListener() {}, removeEventListener() {}, getElementById: () => null, createElement: fakeEl }
  globalThis.window ??= globalThis
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener ??= () => {}
  globalThis.Worker = class { postMessage() {} terminate() {} }

  // Synthetic 1 km square (520_4182 -> x in [200000, 210000], z in [670000, 680000])
  // with two-way eastbound/westbound boulevards, parking slots, and sidewalks.
  const x0 = 200000, z0 = 670000
  const synthRoads = []
  const synthPark = []
  const synthWalk = []
  for (let row = 0; row < 4; row++) {
    const z = z0 + 2000 + row * 1200
    const wayId = 5000 + row
    const a = 1000 + row * 10
    const b = 1001 + row * 10
    const c = 1002 + row * 10
    // Two-way (flags = 0x20: cls=2, oneway=0), 2 lanes each direction
    synthRoads.push([wayId, a, b, 2, 0x20, [wayId, c], 0, x0 + 1000, z, x0 + 5000, z])
    synthRoads.push([wayId, b, c, 2, 0x20, [], 0, x0 + 5000, z, x0 + 9000, z])
    synthRoads.push([wayId, c, b, 2, 0x20, [wayId, a], 0, x0 + 9000, z, x0 + 5000, z])
    synthRoads.push([wayId, b, a, 2, 0x20, [], 0, x0 + 5000, z, x0 + 1000, z])
    for (let px = x0 + 1800; px <= x0 + 8200; px += 400) {
      synthPark.push(px, z + 90, 0, 1)
    }
    // Sidewalk strip beside the road
    synthWalk.push([0, 4, x0 + 1000, z + 120, x0 + 9000, z + 120])
  }
  const synthSquare = { walk: synthWalk, roads: synthRoads, park: synthPark, rail: [], heads: [] }
  const synthCarRecord = {
    id: 'sedan',
    name: 'blue saloon',
    kind: 'car',
    size: [44, 15, 20],
    sculpted: { base: 'x' },
    body: { palette: [0, 1], runs: '13200:0' },
    looks: [{ size: [44, 15, 20], per: 1, low: [0, 0, 0], palette: [0, 1], runs: '13200:0' }],
    variants: [],
    front: 0,
  }
  const synthDrivenRecord = {
    id: 'racer',
    name: 'red coupe',
    kind: 'car',
    size: [44, 15, 20],
    sculpted: { base: 'x' },
    // Base64 varint RLE: count=13200 (0x90, 0x67), paletteIdx=1 (0x01)
    body: { palette: [0, 1], runs: Buffer.from([0x90, 0x67, 0x01]).toString('base64') },
    looks: [],
    variants: [],
    front: 0,
    motor: { top: 200, feet: [], upright: 0 },
  }

  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'sedan', name: 'blue saloon', kind: 'car', path: 'sedan.json' }, { id: 'racer', name: 'red coupe', kind: 'car', path: 'racer.json' }] }), { status: 200 })
    if (u.endsWith('/cars/sedan.json')) return new Response(JSON.stringify(synthCarRecord), { status: 200 })
    if (u.endsWith('/cars/racer.json')) return new Response(JSON.stringify(synthDrivenRecord), { status: 200 })
    if (u.endsWith('/life/index.json')) return new Response(JSON.stringify({ life: { '520_4182': { path: '520_4182.json' } } }), { status: 200 })
    if (u.endsWith('/life/520_4182.json')) return new Response(JSON.stringify(synthSquare), { status: 200 })
    return new Response('', { status: 404 })
  }

  const loaded = countReads()

  const runPlaceSim = async (manifest) => {
    let clockS = 1000
    const land = { ground_at: () => 42, feet_at: () => 42, world_kind: () => 0, top_at: () => 6 }
    const st = street({
      life: new URL('http://localhost/life/'),
      cars: new URL('http://localhost/cars/'),
      land,
      place: manifest,
      fine: () => true,
      hour: () => 12,
      rain: () => 0,
      lights: () => 0,
      clock: () => clockS,
      shocks: [],
      taken: new Set(),
      cuts: [],
      bodies: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things: [], struck: [], riding: null, where: () => null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {}, pieces: () => ({ body: null, worn: [] }), heroStatus: () => ({ status: 'legacy' }), carved: () => false },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, push: () => () => {}, always: () => () => {} },
    })
    const eye = [x0 + 5000, 30, z0 + 3800]
    const view = { eye, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5, aspect: 1.5 }
    for (let f = 0; f < 40; f++) {
      clockS += 0.05
      st.frame(0.05, view)
      st.folk(view, clockS)
      if (f < 10) await loaded(4)
    }
    return { st, view, eye }
  }

  // Sandbox: 0 ambient traffic, 0 parked, 0 pedestrians
  const sb = await runPlaceSim(sandboxManifest)
  const sbSnap = sb.st.snapshot(sb.eye[0], sb.eye[2], 6000)
  const sbPeople = sb.st.people
  check(sbSnap.length === 0, `sandbox PlaceManifest spawns 0 ambient vehicles (got ${sbSnap.length})`)
  check(sbPeople.length === 0, `sandbox PlaceManifest spawns 0 ambient pedestrians (got ${sbPeople.length})`)

  // RHD vs LHD: compare lateral side of eastbound cars (+X heading, cos > 0.9) relative to their road centerline z
  const rhd = await runPlaceSim(rhdManifest)
  const lhd = await runPlaceSim(lhdManifest)
  const rhdTraffic = rhd.st.snapshot(rhd.eye[0], rhd.eye[2], 6000).filter((c) => c.kind === 'traffic')
  const lhdTraffic = lhd.st.snapshot(lhd.eye[0], lhd.eye[2], 6000).filter((c) => c.kind === 'traffic')
  check(rhdTraffic.length > 0 && lhdTraffic.length > 0, `both RHD (${rhdTraffic.length}) and LHD (${lhdTraffic.length}) metropolis manifests spawn active traffic`)
  check(lhdTraffic.every((c) => c.emergency !== 'police'), 'policePresence=0 spawns 0 ambient police cruisers')

  // Explicit spawnEmergency still works even when ambient policePresence is 0
  const explicitPol = lhd.st.spawnEmergency({ kind: 'police', at: [lhd.eye[0], lhd.eye[2]] })
  check(explicitPol !== null && explicitPol.kind === 'police', 'explicit spawnEmergency still succeeds when ambient policePresence=0')

  // Verify lane lateral offset sign on eastbound (heading ≈ 0, +X) and westbound (heading ≈ π, -X) roads!
  // For eastbound (+X): right of travel is +Z, left of travel is -Z.
  // For westbound (-X): right of travel is -Z, left of travel is +Z.
  const lateralSide = (c) => {
    const roadZ = z0 + 2000 + Math.round((c.z - (z0 + 2000)) / 1200) * 1200
    const dz = c.z - roadZ
    const eastbound = Math.cos(c.heading) > 0
    return eastbound ? dz : -dz
  }
  const rhdSides = rhdTraffic.map(lateralSide)
  const lhdSides = lhdTraffic.map(lateralSide)
  check(rhdSides.every((side) => side > 5), `RHD traffic drives strictly on the right of the centerline (min side=${Math.min(...rhdSides).toFixed(1)} cells)`)
  check(lhdSides.every((side) => side < -5), `LHD traffic drives strictly on the left of the centerline (max side=${Math.max(...lhdSides).toFixed(1)} cells)`)

  console.log('5. Body Handoff Lifecycle Regressions (reset / hit / release / wake rejection)')
  {
    let clockS = 2000
    let spawnHandler = async () => ({ id: 1, alive: true })
    let bodyY = 42 + 400 // starts in SKY (> SKY/2 above ground 42) so it stays in landing until dropped
    const vanished = []
    const aliveStub = {
      things: [],
      struck: [],
      riding: null,
      where: (t) => (t.alive ? { at: [x0 + 5000, bodyY, z0 + 3800], front: [1, 0, 0], rot: [0, 0, 0, 1], vel: [0, 0, 0] } : null),
      spawn: (...args) => spawnHandler(...args),
      place() {},
      kick() {},
      vanish(t) { t.alive = false; vanished.push(t.id) },
      hit() {},
      mount() {},
      pieces: () => ({ body: null, worn: [] }),
      heroStatus: () => ({ status: 'legacy' }),
      carved: () => false,
    }
    const st = street({
      life: new URL('http://localhost/life/'),
      cars: new URL('http://localhost/cars/'),
      land: { ground_at: () => 42, feet_at: () => 42, world_kind: () => 0, top_at: () => 6 },
      place: rhdManifest,
      fine: () => true,
      hour: () => 12,
      rain: () => 0,
      lights: () => 0,
      clock: () => clockS,
      shocks: [],
      taken: new Set(),
      cuts: [],
      bodies: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: aliveStub,
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, push: () => () => {}, always: () => () => {} },
    })
    const eye = [x0 + 5000, 30, z0 + 3800]
    const view = { eye, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5, aspect: 1.5 }
    for (let f = 0; f < 15; f++) {
      clockS += 0.05
      st.frame(0.05, view)
      if (f < 8) await loaded(4)
    }

    // 5a. Rejected Living.spawn() during drive(id) keeps racer in traffic & ID lookup for retry
    const racer = st.spawnRacer({ model: 'racer', at: [x0 + 5000, z0 + 3200], heading: 0, speed: 120 })
    check(racer !== null, 'spawnRacer succeeds on synthetic road')
    if (racer) {
      let spawnTried = 0
      spawnHandler = async () => { spawnTried++; throw new Error('spawn transient failure') }
      const failedDrive = await st.drive(racer.id)
      check(spawnTried === 1 && failedDrive === null, 'rejected Living.spawn() resolves drive(id) to null')
      const out = new Float64Array(5)
      check(st.where(racer.id, out) === true, 'racer remains resolvable via where(id) after wake rejection')
      check(st.remove(racer.id) === true, 'racer remains removable via remove(id) after wake rejection')
    }

    // 5b. reset() settles pending spawnDriven() promise with null and vanishes late-arriving body
    let releaseDeferredSpawn
    spawnHandler = () => new Promise((resolve) => { releaseDeferredSpawn = resolve })
    const d1 = st.spawnDriven({ model: 'racer', at: [x0 + 5000, 42, z0 + 3800], heading: 0, speed: 60 })
    check(d1 !== null, 'spawnDriven returns handle + promise')
    if (d1) {
      let settled = false
      let got = 'unset'
      d1.body.then((v) => { settled = true; got = v })
      await new Promise((r) => setTimeout(r, 4))
      st.reset()
      await Promise.resolve()
      check(settled && got === null, 'reset() settles pending spawnDriven() promise with null')
      const lateThing = { id: 901, alive: true }
      releaseDeferredSpawn(lateThing)
      await new Promise((r) => setTimeout(r, 5))
      check(vanished.includes(901), 'late-arriving spawn body after reset() is vanished cleanly')
    }

    // 5c. release() on a landing vehicle preserves landing handoff so body promise still settles on land
    bodyY = 42 + 400
    spawnHandler = async () => ({ id: 902, alive: true })
    const d2 = st.spawnDriven({ model: 'racer', at: [x0 + 5000, 42, z0 + 3800], heading: 0, speed: 60 })
    check(d2 !== null, 'second spawnDriven returns handle + promise')
    if (d2) {
      await new Promise((r) => setTimeout(r, 5))
      // While still in SKY (landing), call release()
      check(st.release(d2.id) === true, 'release() succeeds while vehicle is still landing')
      // Drop body to ground and tick frame so landed() settles the promise
      bodyY = 42
      clockS += 0.05
      st.frame(0.05, view)
      const resolved = await Promise.race([d2.body, new Promise((r) => setTimeout(() => r('timeout'), 50))])
      check(resolved !== 'timeout' && resolved?.id === 902, 'release() during landing still settles body promise when body lands')
    }

    // 5d. hit() on a landing vehicle preserves landing handoff so body promise still settles on land
    bodyY = 42 + 400
    spawnHandler = async () => ({ id: 903, alive: true })
    const d3 = st.spawnDriven({ model: 'racer', at: [x0 + 5000, 42, z0 + 3800], heading: 0, speed: 60 })
    check(d3 !== null, 'third spawnDriven returns handle + promise')
    if (d3) {
      await new Promise((r) => setTimeout(r, 5))
      const hitRes = st.hitCar(d3.id, [x0 + 5000, 50, z0 + 3800], [1, 0, 0], 'rifle')
      check(hitRes === true, 'hitCar() succeeds while vehicle is still landing')
      bodyY = 42
      clockS += 0.05
      st.frame(0.05, view)
      const resolved = await Promise.race([d3.body, new Promise((r) => setTimeout(() => r('timeout'), 50))])
      check(resolved !== 'timeout' && resolved?.id === 903, 'hit() during landing still settles body promise when body lands')
    }

    // 5e. restage(): what a failed attempt at a mission's beat struck, and the cars queued behind it, are gone from the next (#1972).
    // `remove` does not know a struck car, and `holdLine` leaves a car in sight, so five retries ran into the same wrecks.
    {
      const drivenBy = async (id, x) => {
        spawnHandler = async () => ({ id, alive: true })
        bodyY = 42 + 400
        const made = st.spawnDriven({ model: 'racer', at: [x, 42, z0 + 3800], heading: 0, speed: 60 })
        await new Promise((r) => setTimeout(r, 5))
        bodyY = 42; clockS += 0.05
        st.frame(0.05, view)
        return { id: made.id, thing: await made.body }
      }
      const wreck = await drivenBy(911, x0 + 5100), ridden = await drivenBy(912, x0 + 5200), cruiser = await drivenBy(913, x0 + 5300)
      st.release(wreck.id); st.release(ridden.id)
      check(st.remove(wreck.id) === false && wreck.thing.alive, 'a struck car is out of the reach of remove(id)')
      for (let f = 0; f < 60; f++) { clockS += 0.05; st.frame(0.05, view) }
      const civil = () => st.snapshot(eye[0], eye[2], 6000).filter((c) => c.kind === 'traffic' && !c.racer && !c.emergency)
      const before = civil(), road = before.find((c) => Math.cos(c.heading) > 0.9 && c.x > eye[0] && c.x < eye[0] + 3000)?.road, on = before.filter((c) => c.road === road), z = on[0]?.z
      check(on.length > 0 && before.length > on.length, `cars in sight on the line, and others off it (${on.length} of ${before.length})`)
      const line = [x0 + 2000, z, x0 + 9000, z], layers = [0, 0]
      st.holdLine(line, layers)
      check(civil().some((c) => on.some((k) => k.id === c.id)), 'holding the line leaves the ones in sight where they are')
      st.holdLine(null)
      aliveStub.riding = ridden.thing
      const gone = st.restage(line, layers), after = civil()
      check(!wreck.thing.alive && vanished.includes(911), 'the beat begun again has no struck car in it')
      check(ridden.thing.alive && cruiser.thing.alive, 'the car the player is in and one the mission drives stay')
      check(after.every((c) => c.road !== road) && before.some((c) => Math.abs(c.z - z) > 300 && after.some((k) => k.id === c.id)), `the line is clear and the other streets keep their traffic (${gone} gone, ${after.length} left)`)
      aliveStub.riding = null
      check(st.restage(null) >= 1 && !ridden.thing.alive && civil().length === after.length, 'without a line only struck cars go')
      // Struck just before: its body is still being made as the beat begins again, and comes after it.
      const hit = civil()[0], late = []
      spawnHandler = () => new Promise((resolve) => { late.push(resolve) })
      st.hitCar(hit.id, [hit.x, 50, hit.z], [1, 0, 0], 'rocket')
      for (let f = 0; f < 4 && !late.length; f++) { clockS += 0.05; st.frame(0.05, view); await new Promise((r) => setTimeout(r, 1)) }
      st.restage(null)
      const lateBody = { id: 914, alive: true }
      for (const come of late.splice(0)) come(lateBody)
      for (let f = 0; f < 10; f++) { clockS += 0.05; st.frame(0.05, view); await new Promise((r) => setTimeout(r, 1)) }
      check(vanished.includes(914) && !lateBody.alive && !st.snapshot(eye[0], eye[2], 6000).some((c) => c.id === hit.id), 'a car struck just before, whose body comes late, is not in the new beat')
      st.remove(cruiser.id)
    }

    // 5f. Large camera teleport while drive(id) awaits Living.spawn() settles promise with null and vanishes late body
    const racer2 = st.spawnRacer({ model: 'racer', at: [x0 + 5000, z0 + 3200], heading: 0, speed: 120 })
    check(racer2 !== null, 'second spawnRacer succeeds on synthetic road')
    if (racer2) {
      let releaseTeleportSpawn
      spawnHandler = () => new Promise((resolve) => { releaseTeleportSpawn = resolve })
      let settled = false
      let got = 'unset'
      st.drive(racer2.id).then((v) => { settled = true; got = v })
      await new Promise((r) => setTimeout(r, 4))
      // Teleport camera > 3000 cells away to trigger teleport cleanup through freeVehicle()
      clockS += 0.05
      st.frame(0.05, { ...view, eye: [x0 + 50000, 30, z0 + 50000] })
      await Promise.resolve()
      check(settled && got === null, 'teleport eviction settles pending drive(id) promise with null')
      const lateTeleportThing = { id: 904, alive: true }
      releaseTeleportSpawn(lateTeleportThing)
      await new Promise((r) => setTimeout(r, 5))
      check(vanished.includes(904), 'late-arriving spawn body after teleport eviction is vanished cleanly')
    }
  }
}

if (failures.length) {
  console.error(`\nFAILED: ${failures.length} check(s)`)
  process.exit(1)
}
console.log('\nstreet-soa: ok')
process.exit(0)

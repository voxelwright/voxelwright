// Layer 3 SF Pursuit Breakers integration & headless Wasm test suite (#1774):
//   1. Authored SF corridor catalog & road-graph snap validation (all 4 archetypes, 4^3 SBV
//      brick alignment, 20-40 cm breakaway legs, 5-12% shear dip, 0.5-1.5 s drop window,
//      <= 1.0 m snap to mapped SF streets).
//   2. Real `core.wasm` 120-150 mph swept breakaway shear + O(1) RegionHandle detach +
//      0.5-1.5 s drop timing + zero premature cruiser crush in `PursuitBreakerController.observeSbvs`.
//   3. Real `core.wasm` pursuing cruiser physical crush/deflection on continuous flat asphalt
//      (with parallel-lane negative control) + batched BMD2 settled rubble confirmation.
//   4. End-to-end `PursuitBreakerController` (paged `'settling'` / confirm / reject) +
//      `PoliceSystem` (crater handle dedupe & expiry cleanup) + `StreetMacro` / `JunctionRouter`
//      unbiased rerouting around settled BMD2 rubble roadblocks (0 rubble entries).
//   5. Non-paged `observePieces` fallback, glancing deflection recovery without cruiser deletion,
//      atomic register-before-lay arming failures, and single-use epoch safety.
//
// Run with: node games/voxels-world/test/sf-pursuit-breakers.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BRICK_CELLS,
  CELLS_PER_M,
  CHASE_SPEED_120_MPH_CELLS_S,
  CHASE_SPEED_150_MPH_CELLS_S,
  CRUISER_ROOF_CELLS,
  DROP_WINDOW_MAX_S,
  DROP_WINDOW_MIN_S,
  PURSUIT_BREAKER_KINDS,
  PursuitBreakerController,
  SF_PURSUIT_BREAKERS,
  buildTrapStamp,
  validateSfPursuitBreakers,
} from '../places/sf/pursuit-breakers.ts'
import { sfPursuitBreakersFeature } from '../places/sf/features/pursuit-breakers.ts'
import { PoliceSystem } from '../src/police.ts'
import { createCarsToStrike } from '../../../kits/open-world/street/drawn-cars.ts'
import { PlayerHealth } from '../../../kits/combat/player-health.ts'
import { SpatialHashGrid, StreetMacro, VehicleTable } from '../../../kits/open-world/street/index.ts'
import { JunctionRouter, readJunctionGraph } from '../../../engine/page/junction-graph.ts'
import { createDetourCache } from '../../../engine/page/traffic-ai.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'

const ROOT = new URL('../../../', import.meta.url).pathname
const coreWasmBytes = await readFile(new URL('../../../engine/page/core.wasm', import.meta.url))
const instantiateCore = async () => (await WebAssembly.instantiate(coreWasmBytes, {})).instance.exports

const ASPHALT_KIND = 6 | (1 << 8)
const STEEL_KIND = 12 | (1 << 8)
const STEP = 1 / 120
/** As `Street.carsToStrike` tells of a police car on the road (valet/patrol.json's size). */
const asCruiser = (c) => ({ ...c, long: 49, wide: 20, high: 15, police: true })

function writeEditWords(core, words) {
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

function writeEditBox(core, x0, x1, y0, y1, z0, z1, kind) {
  writeEditWords(core, [5, 1, x0, x1, y0, y1, z0, z1, kind])
}

function registerRegionGrid(core, region) {
  const ptr = core.edits_room(region.cells.length)
  new Int32Array(core.memory.buffer, ptr, region.cells.length).set(region.cells)
  return core.bodies_region_register(
    region.poolRoot,
    region.low[0],
    region.low[1],
    region.low[2],
    region.size[0],
    region.size[1],
    region.size[2],
    0,
  )
}

function readSbvs(core) {
  const count = core.bodies_sbv_sync()
  const ptr = core.bodies_sbv_ptr()
  const f64Ptr = core.bodies_sbv_pos_f64_ptr()
  const view = new DataView(core.memory.buffer, ptr, count * 64)
  const posF64 = new Float64Array(core.memory.buffer, f64Ptr, count * 3)
  const out = []
  for (let i = 0; i < count; i++) {
    const o = i * 64
    const ext = view.getUint32(o + 60, true)
    out.push({
      bodyId: view.getUint32(o + 0, true),
      regionHandle: view.getUint32(o + 4, true),
      poolRoot: view.getUint32(o + 8, true),
      posCells: [posF64[i * 3] * CELLS_PER_M, posF64[i * 3 + 1] * CELLS_PER_M, posF64[i * 3 + 2] * CELLS_PER_M],
      quat: [
        view.getFloat32(o + 32, true),
        view.getFloat32(o + 36, true),
        view.getFloat32(o + 40, true),
        view.getFloat32(o + 44, true),
      ],
      localOrigin: [view.getInt32(o + 48, true), view.getInt32(o + 52, true), view.getInt32(o + 56, true)],
      extentsCells: [ext & 0x3ff, (ext >> 10) & 0x3ff, (ext >> 20) & 0x3ff],
    })
  }
  return out
}

/** Computes exact minimum local-space distance from a cruiser roof footprint to a tilted SBV's solid deck (`localY >= deckLocalY`). */
function sbvDeckDistToCruiserRoof(sbv, deckLocalY, cx, roadY, cz) {
  const [qx, qy, qz, qw] = sbv.quat
  const r00 = 1 - 2 * (qy * qy + qz * qz)
  const r01 = 2 * (qx * qy - qw * qz)
  const r02 = 2 * (qx * qz + qw * qy)
  const r10 = 2 * (qx * qy + qw * qz)
  const r11 = 1 - 2 * (qx * qx + qz * qz)
  const r12 = 2 * (qy * qz - qw * qx)
  const r20 = 2 * (qx * qz - qw * qy)
  const r21 = 2 * (qy * qz + qw * qx)
  const r22 = 1 - 2 * (qx * qx + qy * qy)
  const [px, py, pz] = sbv.posCells
  const [ox, oy, oz] = sbv.localOrigin
  const [ex, ey, ez] = sbv.extentsCells
  const x0 = ox, x1 = ox + ex
  const y0 = oy + deckLocalY, y1 = oy + ey
  const z0 = oz, z1 = oz + ez
  const roofY = roadY + CRUISER_ROOF_CELLS
  let best = Infinity
  for (const [ax, az] of [[0, 0], [16, 8], [16, -8], [-16, 8], [-16, -8]]) {
    const rx = (cx + ax) - px, ry = roofY - py, rz = (cz + az) - pz
    const lx = r00 * rx + r10 * ry + r20 * rz
    const ly = r01 * rx + r11 * ry + r21 * rz
    const lz = r02 * rx + r12 * ry + r22 * rz
    const dxL = lx < x0 ? x0 - lx : lx > x1 ? lx - x1 : 0
    const dyL = ly < y0 ? y0 - ly : ly > y1 ? ly - y1 : 0
    const dzL = lz < z0 ? z0 - lz : lz > z1 ? lz - z1 : 0
    const d = Math.hypot(dxL, dyL, dzL)
    if (d < best) best = d
  }
  return best
}
/** Computes world-space minimum Y of the oriented overhead deck (`localY >= deckLocalY`) of an active SBV. */
function sbvDeckMinY(sbv, deckLocalY) {
  const [qx, qy, qz, qw] = sbv.quat
  const [ox, oy, oz] = sbv.localOrigin
  const [ex, ey, ez] = sbv.extentsCells
  const r10 = 2 * (qx * qy + qw * qz)
  const r11 = 1 - 2 * (qx * qx + qz * qz)
  const r12 = 2 * (qy * qz - qw * qx)
  let minY = Infinity
  for (const lx of [ox, ox + ex]) {
    for (const ly of [oy + deckLocalY, oy + ey]) {
      for (const lz of [oz, oz + ez]) {
        const wy = sbv.posCells[1] + r10 * lx + r11 * ly + r12 * lz
        if (wy < minY) minY = wy
      }
    }
  }
  return minY
}

/**
 * Spawns a realistic 2-ton 4-wheel car (`40 x 14 x 18` cells, facing +X) in `core.wasm`,
 * matching `engine/core/src/bodies/tests/phase4c.rs`.
 */
function spawnLivingCar(core, low, vx, massKg = 2000) {
  const [sx, sy, sz] = [40, 14, 18]
  const total = sx * sy * sz
  const cells = new Int32Array(total).fill(STEEL_KIND)
  let ptr = core.edits_room(total)
  new Int32Array(core.memory.buffer, ptr, total).set(cells)
  core.living_spawn(sx, sy, sz, low[0], low[1], low[2], 0)
  const id = core.living_last()
  assert.ok(id > 0, 'car must spawn')

  const motor = new Float32Array([
    0.0, 0.88, 70.0, 750.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 420.0,
    32.0, 3.5, 2.5, 5.2, 1.0, 1.0,
    32.0, 3.5, 15.5, 5.2, 1.0, 1.0,
    8.0, 3.5, 2.5, 5.8, 0.0, 1.0,
    8.0, 3.5, 15.5, 5.8, 0.0, 1.0,
  ])
  ptr = core.edits_room(motor.length)
  new Float32Array(core.memory.buffer, ptr, motor.length).set(motor)
  assert.equal(core.living_motor(id, motor.length), 1)
  core.living_mass(id, massKg, Number.NaN, Number.NaN, Number.NaN, 0, 0, 0)
  core.living_keep(id, 1)
  core.living_drive(id, 0.12, 0.0, 0.0, 0, 0)
  core.living_kick(id, vx, 0, 0)
  return id
}

const toldScratch = createToldScratch()

/** Reads a body's latest world pose & speed via `engine/page/told.ts` `readInto`. */
function readBodyMotion(core, wordLen, targetId) {
  const words = new Uint32Array(core.memory.buffer, core.bodies_words(), wordLen)
  const told = readInto(words, toldScratch)
  const move = told.moves.find((m) => m.id === targetId)
  const live = told.live.find((l) => l.id === targetId)
  return {
    pos: move ? [move.pos[0], move.pos[1], move.pos[2]] : null,
    speed: live ? (live.horizontalSpeed ?? live.speed) : null,
    wrecked: live ? live.wrecked : false,
    wear: live ? live.wear : 0,
  }
}

function loadGraphSegmentsM(dir) {
  const segs = []
  const squares = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    const data = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
    for (const r of data.roads ?? []) {
      const pts = r.points ?? r.pts ?? r.line
      if (!pts || pts.length < 2) continue
      const isFlat = typeof pts[0] === 'number'
      const n = isFlat ? pts.length / 2 : pts.length
      for (let i = 0; i + 1 < n; i++) {
        const x0 = (isFlat ? pts[i * 2] : pts[i][0]) / CELLS_PER_M
        const z0 = (isFlat ? pts[i * 2 + 1] : pts[i][1]) / CELLS_PER_M
        const x1 = (isFlat ? pts[i * 2 + 2] : pts[i + 1][0]) / CELLS_PER_M
        const z1 = (isFlat ? pts[i * 2 + 3] : pts[i + 1][1]) / CELLS_PER_M
        if (x0 < minX) minX = x0; if (x0 > maxX) maxX = x0
        if (z0 < minZ) minZ = z0; if (z0 > maxZ) maxZ = z0
        segs.push({ x0, z0, x1, z1, name: r.name ?? '' })
      }
    }
    if (Number.isFinite(minX)) squares.push({ minX, maxX, minZ, maxZ })
  }
  return { segs, squares }
}

function nearestRoadDistM(px, pz, segs, requiredName = null) {
  let bestD = Infinity
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    if (requiredName && s.name.toLowerCase() !== requiredName.toLowerCase()) continue
    const dx = s.x1 - s.x0, dz = s.z1 - s.z0
    const len2 = dx * dx + dz * dz
    if (len2 < 1e-4) continue
    const t = Math.max(0, Math.min(1, ((px - s.x0) * dx + (pz - s.z0) * dz) / len2))
    const d = Math.hypot(px - (s.x0 + dx * t), pz - (s.z0 + dz * t))
    if (d < bestD) bestD = d
  }
  return bestD
}

test('1. Authored SF pursuit-breaker catalog satisfies 4^3 SBV, leg, drop-window, and SF road-graph snap invariants', () => {
  const res = validateSfPursuitBreakers(SF_PURSUIT_BREAKERS)
  assert.deepEqual(res.problems, [], `SF pursuit-breaker catalog problems:\n${res.problems.join('\n')}`)
  assert.equal(res.ok, true)
  assert.ok(SF_PURSUIT_BREAKERS.length >= 8, `expected >= 8 authored SF corridor traps, got ${SF_PURSUIT_BREAKERS.length}`)

  for (const kind of PURSUIT_BREAKER_KINDS) {
    const matching = SF_PURSUIT_BREAKERS.filter((p) => p.kind === kind)
    assert.ok(matching.length >= 2, `expected >= 2 placements for archetype ${kind}, got ${matching.length}`)
    const stamp = buildTrapStamp(matching[0], 2400)
    assert.equal(stamp.region.size[0] % BRICK_CELLS, 0)
    assert.equal(stamp.region.size[1] % BRICK_CELLS, 0)
    assert.equal(stamp.region.size[2] % BRICK_CELLS, 0)
    assert.ok(stamp.region.filledCells >= 400, `${kind} should have substantial voxel mass (${stamp.region.filledCells})`)
    assert.ok(stamp.dropTiming.roofHitSec >= DROP_WINDOW_MIN_S && stamp.dropTiming.roofHitSec <= DROP_WINDOW_MAX_S)
    assert.ok(stamp.dropTiming.roadHitSec >= DROP_WINDOW_MIN_S && stamp.dropTiming.roadHitSec <= DROP_WINDOW_MAX_S)
  }

  // Always check placements falling inside any committed SF pilot-graph square (runs on CI too).
  const pilotDir = join(ROOT, 'engine/sf/pilot-graph')
  const pilot = loadGraphSegmentsM(pilotDir)
  let checkedPilot = 0
  for (const p of SF_PURSUIT_BREAKERS) {
    const [xM, zM] = p.atM
    const inPilotSquare = pilot.squares.some((sq) => xM >= sq.minX && xM <= sq.maxX && zM >= sq.minZ && zM <= sq.maxZ)
    if (inPilotSquare) {
      const dist = nearestRoadDistM(xM, zM, pilot.segs, p.roadName)
      assert.ok(dist <= 1.0, `${p.id} must lie on mapped road "${p.roadName}" in pilot-graph (dist=${dist.toFixed(2)}m)`)
      checkedPilot++
    }
  }
  assert.ok(checkedPilot >= 4, `expected >= 4 traps inside committed SF pilot-graph, checked ${checkedPilot}`)

  // When the full staged SF street graph is available locally, verify ALL 12 placements lie <= 1.0 m from their named road.
  const fullGraphDir = join(homedir(), '.village/engine/bay/sf-450-city/packs/graph')
  if (existsSync(fullGraphDir)) {
    const full = loadGraphSegmentsM(fullGraphDir)
    for (const p of SF_PURSUIT_BREAKERS) {
      const dist = nearestRoadDistM(p.atM[0], p.atM[1], full.segs, p.roadName)
      assert.ok(dist <= 1.0, `${p.id} must lie on mapped SF road "${p.roadName}" (dist=${dist.toFixed(2)}m)`)
    }
  }
})

test('2. Real core.wasm 120-150 mph breakaway shear dips 5-12%, drops all 4 archetypes in 0.5-1.5 s, and never crushes cruisers before deck contact', async () => {
  const speeds = [
    { label: '120 mph', vx: CHASE_SPEED_120_MPH_CELLS_S },
    { label: '150 mph', vx: CHASE_SPEED_150_MPH_CELLS_S },
  ]
  for (let ki = 0; ki < PURSUIT_BREAKER_KINDS.length; ki++) {
    const kind = PURSUIT_BREAKER_KINDS[ki]
    const speedSpec = speeds[ki % speeds.length]
    const samplePlacement = SF_PURSUIT_BREAKERS.find((p) => p.kind === kind)
    assert.ok(samplePlacement)

    const testPlacement = { ...samplePlacement, atM: [76.0, 405.0], bearingDeg: 90 }
    const groundY = 2401
    const stamp = buildTrapStamp(testPlacement, groundY, 0x7001 + ki)

    const core = await instantiateCore()
    core.bodies_set_sbv_rubble_batched(1)
    writeEditBox(core, 500, 1200, 2396, groundY, 3960, 4160, ASPHALT_KIND)
    writeEditWords(core, stamp.staticEdit.words)

    const handle = registerRegionGrid(core, stamp.region)
    assert.ok(handle > 0, `${kind}: bodies_region_register must return valid handle`)

    const targetLeg = stamp.supports[0]
    for (const sup of stamp.supports) {
      const sid = core.bodies_breakaway_register(
        sup.lo[0], sup.lo[1], sup.lo[2],
        sup.hi[0], sup.hi[1], sup.hi[2],
        sup.shearDip,
        handle,
      )
      assert.ok(sid > 0, `${kind}: bodies_breakaway_register must succeed`)
    }
    assert.equal(core.world_solid(targetLeg.lo[0], groundY + 2, targetLeg.lo[2]), 1)

    // Wire a live PursuitBreakerController observing real core.wasm SBV descriptors against a center-lane cruiser
    // directly under the trap so we prove zero premature crush while the overhead deck is still high in the air.
    const centerCruiserX = stamp.region.low[0] + stamp.region.size[0] * 0.5
    const centerCruiserZ = stamp.region.low[2] + stamp.region.size[2] * 0.5
    let controllerCrushStep = -1
    let deckDistAtControllerCrush = Infinity
    const ctrl = new PursuitBreakerController(
      {
        ready: () => true,
        roadYAt: () => groundY,
        lay: () => 1,
        retained: () => true,
        registerRegion: async () => handle,
        registerBreakaway: async () => 1,
        nearbyCars: () => [asCruiser({ id: 700 + ki, x: centerCruiserX, y: groundY, z: centerCruiserZ, heading: 0 })],
        onPoliceImpact: (_carId, _at, impactKind) => {
          if (impactKind === 'crushed' && controllerCrushStep < 0) controllerCrushStep = currentStep
        },
      },
      [testPlacement],
    )
    ctrl.step(0.05, testPlacement.atM[0], testPlacement.atM[1])
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(ctrl.snapshot().armed, 1)

    const legMidZ = Math.floor(0.5 * (targetLeg.lo[2] + targetLeg.hi[2]))
    const carId = spawnLivingCar(core, [targetLeg.lo[0] - 65, groundY + 3, legMidZ - 9], speedSpec.vx)

    let shearStep = -1
    let speedBeforeShear = speedSpec.vx
    let speedAfterShear = 0
    let roofHitStep = -1
    let roadHitStep = -1
    let carXAfterShear = 0
    let currentStep = 0

    for (let step = 0; step < 260; step++) {
      currentStep = step
      const wLen = core.bodies_advance(STEP)
      const carState = readBodyMotion(core, wLen, carId)
      const sbvs = readSbvs(core)
      const legStillSolid = core.world_solid(targetLeg.lo[0], groundY + 2, targetLeg.lo[2]) === 1

      const prevCrushStep = controllerCrushStep
      ctrl.observeSbvs(sbvs)

      if (shearStep < 0) {
        if (!legStillSolid && sbvs.some((s) => s.regionHandle === handle)) {
          shearStep = step
          speedAfterShear = carState.speed ?? 0
          carXAfterShear = carState.pos ? carState.pos[0] : 0
        } else if (carState.speed !== null && carState.speed > 100) {
          speedBeforeShear = carState.speed
        }
      } else {
        const payload = sbvs.find((s) => s.regionHandle === handle)
        if (payload) {
          const undersideY = sbvDeckMinY(payload, stamp.region.deckLocalY)
          if (prevCrushStep < 0 && controllerCrushStep === step) {
            deckDistAtControllerCrush = sbvDeckDistToCruiserRoof(
              payload,
              stamp.region.deckLocalY,
              centerCruiserX,
              groundY,
              centerCruiserZ,
            )
          }
          if (roofHitStep < 0 && undersideY <= groundY + CRUISER_ROOF_CELLS) {
            roofHitStep = step
          }
          if (roadHitStep < 0 && undersideY <= groundY + 3.0) {
            roadHitStep = step
          }
        }
        if (step === shearStep + 12 && carState.pos) {
          carXAfterShear = carState.pos[0]
        }
      }
      if (roofHitStep >= 0 && roadHitStep >= 0 && controllerCrushStep >= 0 && step >= shearStep + 20) break
    }

    assert.ok(shearStep >= 0, `${kind} @ ${speedSpec.label}: car tunneled or missed breakaway leg!`)
    let leftoverLegCells = 0
    for (let y = targetLeg.lo[1]; y < targetLeg.hi[1]; y++) {
      for (let z = targetLeg.lo[2]; z < targetLeg.hi[2]; z++) {
        for (let x = targetLeg.lo[0]; x < targetLeg.hi[0]; x++) {
          if (core.world_solid(x, y, z)) leftoverLegCells++
        }
      }
    }
    assert.equal(leftoverLegCells, 0, `${kind}: sheared leg must clear completely from Ground`)

    const dipFraction = 1 - speedAfterShear / speedBeforeShear
    assert.ok(
      dipFraction >= 0.04 && dipFraction <= 0.15,
      `${kind} @ ${speedSpec.label}: expected ~5-12% dip, got ${(dipFraction * 100).toFixed(1)}%`,
    )
    assert.ok(
      carXAfterShear > targetLeg.hi[0] + 12,
      `${kind} @ ${speedSpec.label}: car must pass cleanly beyond sheared leg`,
    )

    assert.ok(roofHitStep > shearStep && roadHitStep > shearStep, `${kind}: detached SBV must fall to cruiser roof and road`)
    const roofDropSec = (roofHitStep - shearStep) * STEP
    const roadDropSec = (roadHitStep - shearStep) * STEP
    assert.ok(
      roofDropSec >= DROP_WINDOW_MIN_S && roofDropSec <= DROP_WINDOW_MAX_S,
      `${kind}: roof drop time ${roofDropSec.toFixed(3)}s outside ${DROP_WINDOW_MIN_S}-${DROP_WINDOW_MAX_S}s`,
    )
    assert.ok(
      roadDropSec >= DROP_WINDOW_MIN_S && roadDropSec <= DROP_WINDOW_MAX_S,
      `${kind}: road impact time ${roadDropSec.toFixed(3)}s outside ${DROP_WINDOW_MIN_S}-${DROP_WINDOW_MAX_S}s`,
    )

    // Finding 2 regression: controller must crush center-lane cruiser ONLY when the exact tilted local-space
    // overhead deck OBB physically contacts the cruiser roof (<= 3.0 cells = 0.30 m), never from global AABB bloat!
    assert.ok(controllerCrushStep > shearStep, `${kind}: controller must detect center-lane cruiser crush on contact`)
    assert.ok(
      deckDistAtControllerCrush <= 3.0,
      `${kind}: premature crush! exact OBB deck distance to cruiser roof was ${(deckDistAtControllerCrush / CELLS_PER_M).toFixed(2)}m at step ${controllerCrushStep}`,
    )
  }
})

test('3. Real core.wasm falling pursuit-breaker SBV crushes/deflects a pursuing cruiser (with parallel negative control) and settles into BMD2 rubble', async () => {
  const gantry = SF_PURSUIT_BREAKERS.find((p) => p.kind === 'construction_gantry')
  assert.ok(gantry)
  const placement = { ...gantry, atM: [80.0, 405.0], bearingDeg: 90 }
  const groundY = 2401
  const stamp = buildTrapStamp(placement, groundY, 0x8801)

  const core = await instantiateCore()
  assert.equal(core.paged_open(1 << 20), 1)
  core.bodies_set_sbv_rubble_batched(1)
  // Continuous flat asphalt corridor well ahead of the trailing cruiser spawn (x=50..1350, z=3920..4260).
  writeEditBox(core, 50, 1350, 2396, groundY, 3920, 4260, ASPHALT_KIND)
  writeEditWords(core, stamp.staticEdit.words)

  const handle = registerRegionGrid(core, stamp.region)
  assert.ok(handle > 0)
  const targetLeg = stamp.supports[0]
  for (const sup of stamp.supports) {
    assert.ok(
      core.bodies_breakaway_register(sup.lo[0], sup.lo[1], sup.lo[2], sup.hi[0], sup.hi[1], sup.hi[2], sup.shearDip, handle) > 0,
    )
  }

  // Player car at 135 mph shears gantry leg at t ~ 0.1 s; pursuing cruiser trails ~56 m behind in the middle lane
  // at 115 mph (~514 cells/s) so it arrives squarely under the descending gantry deck at t ~ 1.1 s (0.5-1.5 s window!).
  // A parallel negative-control cruiser drives at the exact same speed 12 m (120 cells) to the side, clear of the gantry!
  const legMidZ = Math.floor(0.5 * (targetLeg.lo[2] + targetLeg.hi[2]))
  const payloadMidZ = Math.floor(stamp.region.low[2] + stamp.region.size[2] * 0.5)
  const parallelZ = payloadMidZ + 120
  const cruiserInitialSpeed = 514.0
  const playerId = spawnLivingCar(core, [targetLeg.lo[0] - 55, groundY + 3, legMidZ - 9], 603.5, 1900)
  const cruiserId = spawnLivingCar(core, [targetLeg.lo[0] - 560, groundY + 3, payloadMidZ - 9], cruiserInitialSpeed, 2100)
  const controlId = spawnLivingCar(core, [targetLeg.lo[0] - 560, groundY + 3, parallelZ - 9], cruiserInitialSpeed, 2100)

  let payloadDetached = false
  let sbvSettled = false
  let cruiserCheckedBeforeZone = false
  let cruiserHitInDropZone = false
  let cruiserMinSpeedInZone = cruiserInitialSpeed
  let controlMinSpeed = cruiserInitialSpeed
  let controlMaxZDrift = 0
  let stillOnWreck = null

  for (let step = 0; step < 960; step++) {
    // Which way it falls hangs on the last bit of every touch: past the cruiser onto the road, where it settles, or onto
    // it, where it lies still on something that may yet move and stays one body. Five seconds on the wreck is cleared,
    // as the game clears them, and what lay on it must come down on the road and settle there.
    if (step === 540 && !sbvSettled) {
      stillOnWreck = readSbvs(core).find((s) => s.regionHandle === handle)?.posCells
      core.living_vanish(cruiserId)
    }
    const dt = step < 300 ? STEP : 1 / 60
    const wLen = core.bodies_advance(dt)
    const sbvs = readSbvs(core)
    const payload = sbvs.find((s) => s.regionHandle === handle)
    if (!payloadDetached && payload) payloadDetached = true
    if (payloadDetached && sbvs.length === 0) sbvSettled = true

    const cruiser = readBodyMotion(core, wLen, cruiserId)
    const control = readBodyMotion(core, wLen, controlId)
    const player = readBodyMotion(core, wLen, playerId)

    if (player.pos) assert.ok(player.pos.every(Number.isFinite), 'player pose must stay finite')

    if (cruiser.pos) {
      assert.ok(cruiser.pos.every(Number.isFinite), 'cruiser pose must stay finite under heavy SBV impact')
      const cx = cruiser.pos[0]
      // Before entering the gantry drop zone, the cruiser must roll cleanly on asphalt — never pre-wrecked!
      if (cx < stamp.region.low[0] - 80 && step > 10) {
        cruiserCheckedBeforeZone = true
        assert.ok(
          (cruiser.speed ?? 0) >= cruiserInitialSpeed * 0.85 && Math.abs(cruiser.pos[2] - payloadMidZ) < 4.0,
          `cruiser must reach gantry approach unscathed (step=${step}, x=${cx.toFixed(1)}, v=${cruiser.speed?.toFixed(1)}, z=${cruiser.pos[2].toFixed(1)})`,
        )
      }
      // Inside/after the gantry drop zone once payload has detached, check genuine gantry impact/deflection!
      if (payloadDetached && cx >= stamp.region.low[0] - 50 && step < 300) {
        if (cruiser.speed !== null && cruiser.speed < cruiserMinSpeedInZone) {
          cruiserMinSpeedInZone = cruiser.speed
        }
        const deflected = Math.abs(cruiser.pos[2] - payloadMidZ) > 4.0 || (cruiser.speed !== null && cruiser.speed < cruiserInitialSpeed * 0.65)
        if (deflected && !cruiserHitInDropZone) {
          cruiserHitInDropZone = true
          // Wrecked cruiser cuts throttle, brakes, and stops forced wake-keeping so the fallen gantry can settle cleanly.
          core.living_drive(cruiserId, 0.0, 0.0, 1.0, 0, 0)
          core.living_keep(cruiserId, 0)
        }
      }
    }

    if (control.pos && step < 200 && control.pos[0] < 1250) {
      if (control.speed !== null && control.speed < controlMinSpeed) controlMinSpeed = control.speed
      const dz = Math.abs(control.pos[2] - parallelZ)
      if (dz > controlMaxZDrift) controlMaxZDrift = dz
    }

    if (stillOnWreck && step === 539 + 60) {
      const now = sbvs.find((s) => s.regionHandle === handle)?.posCells
      assert.ok(!now || Math.hypot(...now.map((v, a) => v - stillOnWreck[a])) > 1, 'a deck must not hang where the wreck under it was')
    }
    if (sbvSettled && step > 240) break
  }

  assert.equal(payloadDetached, true, 'player car must trigger gantry RegionHandle detach')
  assert.equal(cruiserCheckedBeforeZone, true, 'cruiser must be observed rolling cleanly before the gantry')
  assert.equal(
    cruiserHitInDropZone,
    true,
    `pursuing cruiser must be physically crushed/deflected in gantry drop zone (minSpeedInZone=${cruiserMinSpeedInZone.toFixed(1)})`,
  )
  // Negative control: parallel cruiser 12 m clear of the gantry must cruise straight through unscathed!
  assert.ok(
    controlMinSpeed >= cruiserInitialSpeed * 0.8 && controlMaxZDrift < 4.0,
    `parallel negative-control cruiser must pass clear of gantry unscathed (minSpeed=${controlMinSpeed.toFixed(1)}, maxZDrift=${controlMaxZDrift.toFixed(1)})`,
  )
  assert.equal(sbvSettled, true, 'fallen pursuit-breaker SBV must settle cleanly into static rubble')

  // Verify batched BMD2 rubble settling commits solid roadblock voxels into paged::Store + peer static collision.
  const stampWords = core.bodies_rubble_stamp_drain()
  assert.ok(stampWords > 2, `expected drained BMD2 rubble stamp words, got ${stampWords}`)
  const revBefore = core.paged_stat(4)
  assert.ok(core.paged_stamp_rubble(1) >= 0, 'paged_stamp_rubble must commit settled pursuit-breaker rubble')
  assert.ok(core.paged_stat(4) > revBefore, 'world_rev must advance on settled rubble')

  const pktLen = core.paged_stat(20)
  const dmgLen = core.paged_stat(22)
  assert.ok(pktLen > 5 && dmgLen > 0, 'settled rubble must emit BMD2 packet + damage mask')
  const packet = new Uint32Array(core.memory.buffer, core.paged_packet(), pktLen).slice()
  const damage = new Uint32Array(core.memory.buffer, core.paged_damage(), dmgLen).slice()

  const peer = await instantiateCore()
  const room = peer.paged_room(packet.length + damage.length)
  const dst = new Uint32Array(peer.memory.buffer, room, packet.length + damage.length)
  dst.set(packet, 0)
  dst.set(damage, packet.length)
  assert.equal(peer.paged_confirm(damage.length), 1, 'peer core must confirm settled BMD2 rubble roadblock')

  let settledRubbleCells = 0
  for (let x = stamp.region.low[0] - 40; x <= stamp.region.low[0] + stamp.region.size[0] + 80; x++) {
    for (let z = stamp.region.low[2] - 40; z <= stamp.region.low[2] + stamp.region.size[2] + 40; z++) {
      for (let y = groundY; y <= groundY + 12; y++) {
        if (peer.world_solid(x, y, z)) settledRubbleCells++
      }
    }
  }
  assert.ok(settledRubbleCells >= 40, `confirmed BMD2 rubble roadblock must block static road cells (found ${settledRubbleCells})`)
})

test('4. Paged settling/rejection, router crater handle cleanup, PoliceSystem flanking, and unbiased StreetMacro rerouting around BMD2 rubble', async () => {
  // 4A. Exercise PursuitBreakerController (paged settling -> confirm vs reject) + PoliceSystem roadblock handle lifecycle!
  let nextCraterSlot = 1
  const liveCraters = new Set()
  const vehicleImpacts = []
  const guided = []
  const trap = SF_PURSUIT_BREAKERS[0] // embarcadero-ferry-scaffolding
  const tx = Math.round(trap.atM[0] * CELLS_PER_M)
  const tz = Math.round(trap.atM[1] * CELLS_PER_M)
  const cruisers = new Map([
    [501, { id: 501, x: tx, y: 100, z: tz, heading: Math.PI * 0.5, speed: 240, siren: true }],
    [502, { id: 502, x: tx, y: 100, z: tz + 190, heading: Math.PI * 0.5, speed: 240, siren: true }],
    [503, { id: 503, x: tx, y: 100, z: tz + 370, heading: Math.PI * 0.5, speed: 240, siren: true }],
  ])

  const body = new PlayerHealth(() => {}, () => false)
  const police = new PoliceSystem(
    {
      groundAt: () => 100,
      hasLos: () => true,
      spawnCruiser: () => null,
      streetCruisers: () => [...cruisers.values()],
      whereCruiser(id, out) {
        const c = cruisers.get(id)
        if (!c) return false
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
        return true
      },
      guideCruiser(id, toX, toZ, speedCells) {
        const c = cruisers.get(id)
        if (c) c.speed = speedCells ?? 90
        guided.push({ id, toX, toZ, speedCells })
      },
      setCruiserSiren(id, on) { const c = cruisers.get(id); if (c) c.siren = on },
      removeCruiser(id) { cruisers.delete(id) },
      onRoadblock() {
        const slot = nextCraterSlot++
        liveCraters.add(slot)
        return slot
      },
      onRoadblockExpired(slot) {
        liveCraters.delete(slot)
      },
    },
    body,
    42,
  )

  const player = { x: tx, y: 100, z: tz - 350, yaw: 0, speed: 540, driving: true, vehicleKey: 'car:1', indoors: false }
  police.setWantedLevel(3, [player.x, player.y, player.z])
  police.step(0.1, player)
  assert.equal(police.cruisers.length, 3)

  let nextRegion = 100
  let nextSupport = 200
  const ctrl = new PursuitBreakerController(
    {
      ready: () => true,
      roadYAt: () => 100,
      lay: () => 1,
      retained: () => true,
      registerRegion: async () => nextRegion++,
      registerBreakaway: async () => nextSupport++,
      nearbyCars: (x, z, r) => [...cruisers.values()].filter((c) => Math.hypot(c.x - x, c.z - z) <= r).map(asCruiser),
      impactVehicle: (carId, at, dir, crush) => { vehicleImpacts.push({ carId, at, dir, crush }) },
      onPoliceImpact: (carId, at, kind) => { police.onPursuitBreakerImpact(carId, at, kind) },
      onRubbleRoadblock: (at, r, id) => { police.onRubbleRoadblock(at[0], at[1], at[2], r, id) },
      onRoadblockLifted: (at, r, id) => { police.liftRoadblock(id) },
    },
    [trap],
  )

  ctrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(ctrl.snapshot().armed, 1)
  const trapHandle = ctrl.snapshot().traps[0].regionHandle

  // Step A: Tilted 30 deg around Z so global AABB low corner (`115.96`) dips to roof height while actual deck underside
  // directly above cruiser #501's roof footprint is still 0.74 m clear: ZERO premature crush or deflection!
  const halfAngle = (30 * Math.PI) / 360
  const tiltQ = [0, 0, Math.sin(halfAngle), Math.cos(halfAngle)]
  ctrl.observeSbvs([
    { bodyId: 77, regionHandle: trapHandle, posCells: [tx, 123.5, tz], quat: tiltQ, localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] },
  ])
  assert.equal(ctrl.snapshot().falling, 1)
  assert.equal(vehicleImpacts.length, 0, '30 deg tilted deck with >0.5 m roof clearance over cruiser #501 must NOT prematurely crush/deflect')

  // Step B: Deck descends to actual roof contact (`posY = 109` -> local deck underside = 113 <= roof 115 + 2.5): crushes cruiser #501!
  ctrl.observeSbvs([
    { bodyId: 77, regionHandle: trapHandle, posCells: [tx, 109, tz], quat: [0, 0, 0, 1], localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] },
  ])
  assert.ok(vehicleImpacts.some((v) => v.carId === 501 && v.crush))
  assert.equal(police.cruisers.find((c) => c.id === 501)?.state, 'wrecked')

  // Step C (Finding 7): SBV disappears in paged mode -> enters `'settling'` with ZERO roadblocks emitted yet!
  ctrl.observeSbvs([])
  assert.equal(ctrl.snapshot().settling, 1, 'disappeared paged SBV must wait in settling for BMD2 confirmation')
  assert.equal(liveCraters.size, 0, 'no roadblock crater may be registered before BMD2 confirmation')

  // Confirmed BMD2 rubble box commits -> transitions `'settling' -> 'settled'` and allocates 1 router crater!
  guided.length = 0
  ctrl.onRubbleSettled([tx - 22, 100, tz - 12, tx + 22, 110, tz + 12])
  assert.equal(ctrl.snapshot().settled, 1)
  assert.equal(liveCraters.size, 1, 'confirmed BMD2 rubble must register 1 router crater')

  // Finding 5: Duplicate roadblock notifications at the same footprint must NOT allocate extra router crater slots!
  police.onRubbleRoadblock(tx, 100, tz, 34)
  assert.equal(liveCraters.size, 1, 'duplicate roadblock notification must not leak a second router crater slot')

  // Trailing cruisers #502 and #503 must fan to opposite flanks around the confirmed roadblock.
  police.step(0.1, player)
  const g502 = guided.filter((g) => g.id === 502).at(-1)
  const g503 = guided.filter((g) => g.id === 503).at(-1)
  assert.ok(g502 && g503)
  assert.ok(Math.abs(g502.toX - tx) >= 60 && Math.abs(g503.toX - tx) >= 60)
  assert.ok(Math.sign(g502.toX - tx) !== Math.sign(g503.toX - tx))

  // Finding 5: Advancing 65 s expires the roadblock AND releases its router crater handle!
  for (let i = 0; i < 650; i++) police.step(0.1, player)
  assert.equal(police.roadblocks.length, 0)
  assert.equal(liveCraters.size, 0, 'expired roadblock must release its router crater handle')

  // Finding 7: Refused paged rubble commit closes `'settling'` without a fake roadblock,
  // AND a subsequent retry confirmation from mover MUST still emit the confirmed roadblock!
  ctrl.reset()
  ctrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  const h2 = ctrl.snapshot().traps[0].regionHandle
  ctrl.observeSbvs([{ bodyId: 78, regionHandle: h2, posCells: [tx, 130, tz], quat: [0, 0, 0, 1], localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] }])
  ctrl.observeSbvs([])
  assert.equal(ctrl.snapshot().settling, 1)
  ctrl.onRubbleRejected([tx - 22, 100, tz - 12, tx + 22, 110, tz + 12])
  assert.equal(ctrl.snapshot().settling, 0)
  assert.equal(ctrl.snapshot().settled, 1)
  assert.equal(liveCraters.size, 0, 'rejected BMD2 rubble commit must NOT create a router roadblock')
  // Mover retries the refused batch and succeeds: roadblock MUST now be registered!
  ctrl.onRubbleSettled([tx - 22, 100, tz - 12, tx + 22, 110, tz + 12])
  assert.equal(liveCraters.size, 1, 'successful retry after refusal must register the confirmed roadblock')
  police.reset()
  assert.equal(liveCraters.size, 0)

  // Finding 7B: Late confirmation arriving after 4.2 s settling timeout must ALSO register the confirmed roadblock!
  ctrl.reset()
  ctrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  const h3 = ctrl.snapshot().traps[0].regionHandle
  ctrl.observeSbvs([{ bodyId: 79, regionHandle: h3, posCells: [tx, 130, tz], quat: [0, 0, 0, 1], localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] }])
  ctrl.observeSbvs([])
  for (let i = 0; i < 42; i++) ctrl.step(0.1, trap.atM[0], trap.atM[1])
  assert.equal(ctrl.snapshot().settling, 0)
  assert.equal(liveCraters.size, 0, 'timed-out settling trap must not invent a roadblock before confirmation')
  ctrl.onRubbleSettled([tx - 22, 100, tz - 12, tx + 22, 110, tz + 12])
  assert.equal(liveCraters.size, 1, 'late confirmation after settling timeout must still register the confirmed roadblock')
  police.reset()
  assert.equal(liveCraters.size, 0)

  // A deck that comes to rest on a cruiser never goes to sleep and never turns into rubble: the road is blocked all the same.
  ctrl.reset()
  ctrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  const h4 = ctrl.snapshot().traps[0].regionHandle, under = cruisers.get(501)
  const deckAt = (y, seconds) => {
    for (let t = 0; t < seconds; t += 0.05) {
      ctrl.step(0.05, trap.atM[0], trap.atM[1])
      ctrl.observeSbvs([{ bodyId: 80, regionHandle: h4, posCells: [tx, y, tz], quat: [0, 0, 0, 1], localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] }])
    }
  }
  deckAt(140, 3)
  assert.equal(liveCraters.size, 0, 'a deck that still hangs four metres up leaves the road open')
  deckAt(112, 0.7)
  assert.equal(ctrl.snapshot().falling, 1, 'a deck that just came down may still move')
  deckAt(112, 0.6)
  assert.equal(ctrl.snapshot().falling, 0, 'a deck that lies still on a car has stopped falling')
  assert.equal(liveCraters.size, 1, 'a deck that lies still on a car is a roadblock')
  assert.equal(cruisers.get(501), under, 'the car under it stays where it is')
  deckAt(112, 2)
  ctrl.observeSbvs([])
  ctrl.onRubbleSettled([tx - 22, 100, tz - 12, tx + 22, 110, tz + 12])
  assert.equal(liveCraters.size, 1, 'and it stays one roadblock when it turns into rubble after all')
  police.reset()
  assert.equal(liveCraters.size, 0)

  // The car under it drives off, and the deck slides nine metres before it turns to rubble: the roadblock is where the rubble is.
  const places = () => police.roadblocks.map((b) => Math.round((b.x - tx) / 10)).join()
  const slides = async (bodyId, told) => {
    ctrl.reset()
    ctrl.step(0.05, trap.atM[0], trap.atM[1])
    await new Promise((r) => setTimeout(r, 0))
    const regionHandle = ctrl.snapshot().traps[0].regionHandle
    return (x, y, seconds) => {
      for (let t = 0; t < seconds; t += 0.05) {
        ctrl.step(0.05, trap.atM[0], trap.atM[1])
        told({ bodyId, regionHandle, posCells: [tx + x, y, tz], quat: [0, 0, 0, 1], localOrigin: [-22, -24, -10], extentsCells: [44, 48, 20] })
      }
    }
  }
  {
    const lies = await slides(81, (b) => ctrl.observeSbvs([b]))
    lies(0, 112, 1.3)
    assert.equal(places(), '0', 'the still deck is a roadblock where it lies')
    lies(4, 112, 0.5)
    assert.equal(places(), '0', 'a nudge leaves it one')
    lies(90, 106, 0.1)
    assert.equal(ctrl.snapshot().falling, 1, 'a deck that moves off is falling again')
    assert.equal(places(), '', 'and the road it lay on is open')
    assert.equal(liveCraters.size, 0, 'for the router too')
    ctrl.observeSbvs([])
    ctrl.onRubbleSettled([tx + 68, 100, tz - 12, tx + 112, 110, tz + 12])
    assert.equal(places(), '9', 'the rubble blocks the road where it is')
    assert.equal(liveCraters.size, 1)
    police.reset()
    // Moved, and still again without turning to rubble.
    const again = await slides(82, (b) => ctrl.observeSbvs([b]))
    again(0, 112, 1.3); again(90, 106, 1.3)
    assert.equal(places(), '9', 'at rest again it is a roadblock at its new place, and only there')
    assert.equal(liveCraters.size, 1)
    // Something else lies there too: that stays when the deck goes.
    police.onRubbleRoadblock(tx + 90, 100, tz, 34)
    again(0, 112, 0.1)
    assert.equal(places(), '9', 'other rubble in the same place keeps its roadblock')
    police.reset()
    assert.equal(liveCraters.size, 0)
  }

  // 4B (Finding 9): Unbiased real `StreetMacro` + `JunctionRouter` rerouting on SF pilot graph!
  const graphs = join(ROOT, 'engine/sf/pilot-graph')
  const exporter = join(ROOT, 'engine/bay/junction_graph.py')
  const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)
  const cacheDir = join(tmpdir(), 'voxelwright-junctions')
  mkdirSync(cacheDir, { recursive: true })
  const vjg = join(cacheDir, `${tag}.vjg`)
  if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' })
  const router = new JunctionRouter(readJunctionGraph(new Uint8Array(readFileSync(vjg))))

  const lifeDir = join(ROOT, 'engine/sf/pilot-life')
  const roads = new Map()
  for (const f of readdirSync(lifeDir)) {
    if (!/^\d.*\.json$/.test(f)) continue
    for (const r of JSON.parse(readFileSync(join(lifeDir, f), 'utf8')).roads ?? []) {
      const [way, a, b, lanes, flags, next] = r
      const pts = r.slice(7)
      let len = 0
      for (let i = 2; i < pts.length; i += 2) len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1])
      const nextKeys = []
      for (let i = 0; i < next.length; i += 2) nextKeys.push(`${next[i]}/${b}/${next[i + 1]}`)
      roads.set(`${way}/${a}/${b}`, {
        key: `${way}/${a}/${b}`, way, a, b, lanes, flags, next: nextKeys,
        cls: flags >> 4, wired: (flags & 8) !== 0, blocked: false, len, mx: pts[0], mz: pts[1], open: null,
      })
    }
  }
  const congested = new Set()
  const graph = { getRoad: (k) => roads.get(k), isOpen: (r) => r.open !== false }
  const macro = new StreetMacro(router, graph, congested, createDetourCache())
  const g = router.graph

  const coreEdges = []
  for (let e = 0; e < g.edgeCount; e++) {
    const r = roads.get(router.entryKey(e))
    if (r && r.next.length >= 2) coreEdges.push(e)
  }

  let tested = 0
  let enteredRubbleCount = 0
  let arrivedCleanly = 0
  for (let k = 0; k < coreEdges.length && tested < 10; k += Math.max(1, Math.floor(coreEdges.length / 30))) {
    const startEdge = coreEdges[k]
    const goalEdge = coreEdges[(k + 19) % coreEdges.length]
    const startRoad = roads.get(router.entryKey(startEdge))
    if (!startRoad) continue
    router.pointAt(goalEdge, 0.85)
    const car = macro.plan(undefined, 900 + k, startRoad, router.nearX, router.nearZ, 'interceptor', 0)
    if (!car || car.rival.length < 5) continue

    const midEdge = car.rival.route[2]
    const midKey = router.entryKey(midEdge)
    const midRoad = roads.get(midKey)
    if (!midRoad) continue

    // Every candidate route counts unconditionally in the denominator (no survivorship filtering!).
    tested++
    router.pointAt(midEdge, 0.15)
    const rubbleCrater = { x: router.nearX, z: router.nearZ, r: 34 }
    midRoad.blocked = true
    congested.add(midKey)
    macro.tick(1000, 0, [rubbleCrater])

    let cur = startRoad
    let enteredRubble = false
    let arrived = false
    for (let hop = 0; hop < 80; hop++) {
      if (cur.key === midKey) { enteredRubble = true; break }
      const next = macro.next(car, cur, 1000 + hop * 200, 'police', midKey)
      if (!next) {
        if (car.arrived || router.junctionOf(cur.b) === car.rival.goal) arrived = true
        break
      }
      cur = next
      if (router.junctionOf(cur.b) === car.rival.goal) { arrived = true; break }
    }

    midRoad.blocked = false
    congested.delete(midKey)
    macro.tick(2000, 0, [])

    if (enteredRubble) enteredRubbleCount++
    if (!enteredRubble && arrived) arrivedCleanly++
  }

  assert.ok(tested >= 6, `expected >= 6 multi-hop interceptor routes tested, got ${tested}`)
  assert.equal(enteredRubbleCount, 0, `zero police interceptors may drive into a rubble-blocked edge (entered=${enteredRubbleCount}/${tested})`)
  assert.ok(
    arrivedCleanly >= Math.ceil(tested * 0.6),
    `police interceptors must complete detours around settled BMD2 rubble without gridlocking (${arrivedCleanly}/${tested}, replans=${macro.stats.replans})`,
  )
})

test('5. Non-paged observePieces, glancing deflection recovery, atomic arming failure, and single-use epoch safety', async () => {
  const trap = SF_PURSUIT_BREAKERS[0]
  const tx = Math.round(trap.atM[0] * CELLS_PER_M)
  const tz = Math.round(trap.atM[1] * CELLS_PER_M)

  // 5A. Non-paged observePieces + glancing rim deflection keeps cruiser live and lets it recover & replan!
  const impacts = []
  const guided = []
  const roadblocks = []
  const cruisers = new Map([
    [601, { id: 601, x: tx + 42, y: 100, z: tz, heading: 0, speed: 220, siren: true }],
  ])
  const body = new PlayerHealth(() => {}, () => false)
  const police = new PoliceSystem(
    {
      groundAt: () => 100,
      hasLos: () => true,
      spawnCruiser: () => null,
      streetCruisers: () => [...cruisers.values()],
      whereCruiser(id, out) {
        const c = cruisers.get(id)
        if (!c) return false
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
        return true
      },
      guideCruiser(id, toX, toZ, speedCells) {
        const c = cruisers.get(id)
        if (c) c.speed = speedCells ?? 90
        guided.push({ id, toX, toZ, speedCells })
      },
      setCruiserSiren() {},
      removeCruiser(id) { cruisers.delete(id) },
      onRoadblock(x, y, z, r) { roadblocks.push({ x, y, z, r }); return roadblocks.length },
      onRoadblockExpired() { roadblocks.pop() },
    },
    body,
    7,
  )
  const player = { x: tx, y: 100, z: tz - 350, yaw: 0, speed: 500, driving: true, vehicleKey: 'car:1', indoors: false }
  police.setWantedLevel(2, [player.x, player.y, player.z])
  police.step(0.1, player)

  let nextRegion = 300
  let nextSupport = 400
  const ctrl = new PursuitBreakerController(
    {
      ready: () => true,
      roadYAt: () => 100,
      lay: () => 1,
      retained: () => true,
      registerRegion: async () => nextRegion++,
      registerBreakaway: async () => nextSupport++,
      nearbyCars: (x, z, r) => [...cruisers.values()].filter((c) => Math.hypot(c.x - x, c.z - z) <= r).map(asCruiser),
      impactVehicle: (carId, at, dir, crush) => {
        impacts.push({ carId, at, dir, crush })
        // Matches features/pursuit-breakers.ts: only direct crush removes/wakes car; deflection paces it in-lane!
        if (crush) cruisers.delete(carId)
      },
      onPoliceImpact: (carId, at, kind) => { police.onPursuitBreakerImpact(carId, at, kind) },
      onRubbleRoadblock: (at, r) => { police.onRubbleRoadblock(at[0], at[1], at[2], r) },
    },
    [trap],
  )

  ctrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(ctrl.snapshot().armed, 1)

  const expectedStamp = buildTrapStamp(trap, 100, 0)
  // High overhead deck (`posY = 132`, `com.y = 24`, `deckLocalY = 28` => underside = 136 > 117): no premature deflection!
  ctrl.observePieces(
    [{ id: 901, low: expectedStamp.region.low, size: expectedStamp.region.size }],
    new Map([[901, { pos: [tx, 132, tz], rot: [0, 0, 0, 1], born: { size: expectedStamp.region.size, com: [22, 24, 10] } }]]),
    [],
  )
  assert.equal(ctrl.snapshot().falling, 1)
  assert.equal(impacts.length, 0, 'non-paged observePieces must not trigger before deck reaches roof height')

  // Deck drops to roof height (`posY = 108` => deck underside = 112 <= 117): glancing deflection slows cruiser #601 without removing it!
  ctrl.observePieces(
    [],
    new Map([[901, { pos: [tx, 108, tz], rot: [0, 0, 0, 1], born: { size: expectedStamp.region.size, com: [22, 24, 10] } }]]),
    [],
  )
  assert.ok(impacts.some((i) => i.carId === 601 && !i.crush))
  assert.equal(cruisers.has(601), true, 'deflected cruiser must stay live in street traffic')
  assert.equal(police.cruisers.find((c) => c.id === 601)?.state, 'pursuing')

  ctrl.observePieces([], new Map(), [901])
  assert.equal(ctrl.snapshot().settled, 1)
  assert.equal(roadblocks.length, 1)

  // Advance 3.0 s so deflected cruiser #601 recovers from the 2.5 s delay and resumes active pursuit!
  guided.length = 0
  for (let i = 0; i < 30; i++) police.step(0.1, player)
  assert.ok(
    guided.some((g) => g.id === 601 && (g.speedCells ?? 0) > 100),
    'deflected cruiser must recover after delay and resume active pursuit',
  )

  // Finding 4 regression: settled trap must NOT re-arm in the same physics epoch (prevents stale breakaway_supports duplication).
  for (let i = 0; i < 1200; i++) ctrl.step(0.1, trap.atM[0] + 500, trap.atM[1] + 500)
  ctrl.step(0.1, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(ctrl.snapshot().settled, 1, 'settled trap must stay spent for the current Wasm epoch')
  assert.equal(ctrl.snapshot().armed, 0)

  // Reset restores clean unarmed state and releases police roadblocks!
  ctrl.reset()
  police.reset()
  assert.equal(ctrl.snapshot().settled, 0)
  assert.equal(police.stars, 0)
  assert.equal(roadblocks.length, 0)

  // 5B (Finding 8): Partial breakaway registration failure must leave ZERO static edits stamped and mark trap `'failed'`!
  let layCalls = 0
  let regCalls = 0
  const failingCtrl = new PursuitBreakerController(
    {
      ready: () => true,
      roadYAt: () => 100,
      lay: () => { layCalls++; return 1 },
      retained: () => true,
      registerRegion: async () => 555,
      // Succeed on leg 0, fail on leg 1!
      registerBreakaway: async () => (++regCalls === 1 ? 10 : 0),
    },
    [trap],
  )
  failingCtrl.step(0.05, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(layCalls, 0, 'failed breakaway registration must NEVER stamp static unbreakable geometry into Ground')
  assert.equal(failingCtrl.snapshot().failed, 1, 'partially failed trap must transition to failed state')
  failingCtrl.step(0.1, trap.atM[0], trap.atM[1])
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(layCalls, 0)
  assert.equal(regCalls, 2)

  // 5C: Glancing deflection on an ambient patrolling cruiser in clear phase must NOT permanently stop it;
  // it slows to 35 cells/s and restores normal traffic pace (`null`) after CRUISER_DEFLECT_DELAY_S!
  const patrolCruisers = new Map([
    [701, { id: 701, x: tx + 42, y: 100, z: tz, heading: 0, speed: 120, siren: false }],
  ])
  const patrolGuides = []
  const patrolPolice = new PoliceSystem(
    {
      groundAt: () => 100,
      hasLos: () => true,
      spawnCruiser: () => null,
      streetCruisers: () => [...patrolCruisers.values()],
      whereCruiser(id, out) {
        const c = patrolCruisers.get(id)
        if (!c) return false
        out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
        return true
      },
      guideCruiser(id, toX, toZ, speedCells) {
        patrolGuides.push({ id, toX, toZ, speedCells })
      },
      setCruiserSiren() {},
      removeCruiser(id) { patrolCruisers.delete(id) },
    },
    new PlayerHealth(() => {}, () => false),
    19,
  )
  patrolPolice.step(0.1, player)
  assert.equal(patrolPolice.cruisers.find((c) => c.id === 701)?.state, 'patrolling')
  assert.equal(patrolPolice.onPursuitBreakerImpact(701, [tx + 42, 110, tz], 'deflected'), true)
  assert.equal(patrolGuides.at(-1)?.speedCells, 35, 'deflected ambient patrol must slow without stopping at 0')
  for (let i = 0; i < 30; i++) patrolPolice.step(0.1, player)
  assert.equal(patrolGuides.at(-1)?.speedCells, null, 'ambient patrol must restore normal traffic pace after delay')
})

test('6. A falling deck meets every car (#2363): the solver hits a living one by contact, the street is asked for the rest, and only cruisers reach the police', async () => {
  // 6A. The player's car is a body in the solver. Standing under the deck it is struck by contact; 12 m aside it is not.
  const gantry = SF_PURSUIT_BREAKERS.find((p) => p.kind === 'construction_gantry')
  const placement = { ...gantry, atM: [80.0, 405.0], bearingDeg: 90 }
  const groundY = 2401
  const stamp = buildTrapStamp(placement, groundY, 0x9901)
  const core = await instantiateCore()
  core.bodies_set_sbv_rubble_batched(1)
  writeEditBox(core, 50, 1350, 2396, groundY, 3920, 4260, ASPHALT_KIND)
  writeEditWords(core, stamp.staticEdit.words)
  const handle = registerRegionGrid(core, stamp.region)
  for (const s of stamp.supports) core.bodies_breakaway_register(...s.lo, ...s.hi, s.shearDip, handle)
  const leg = stamp.supports[0]
  const midX = stamp.region.low[0] + stamp.region.size[0] / 2, midZ = stamp.region.low[2] + stamp.region.size[2] / 2
  const stand = (z) => {
    const id = spawnLivingCar(core, [Math.round(midX) - 20, groundY + 1, Math.round(z) - 9], 0)
    core.living_drive(id, 0, 0, 1, 0, 0)
    return id
  }
  const under = stand(midZ), beside = stand(midZ + 120)
  spawnLivingCar(core, [leg.lo[0] - 65, groundY + 3, Math.floor((leg.lo[2] + leg.hi[2]) / 2) - 9], CHASE_SPEED_120_MPH_CELLS_S)
  let deck = 0
  const blows = { under: 0, beside: 0 }
  for (let step = 0; step < 260; step++) {
    const n = core.bodies_advance(STEP)
    const { struck } = readInto(new Uint32Array(core.memory.buffer, core.bodies_words(), n), toldScratch)
    deck ||= readSbvs(core).find((s) => s.regionHandle === handle)?.bodyId ?? 0
    const met = (id) => struck.filter((s) => deck && ((s.a === id && s.b === deck) || (s.a === deck && s.b === id))).length
    blows.under += met(under)
    blows.beside += met(beside)
  }
  assert.ok(deck > 0, 'the gantry comes down')
  assert.ok(blows.under > 0, 'the solver tells of the falling gantry striking the living car under it')
  assert.equal(blows.beside, 0, 'and not the one beside it')

  // 6B. Cars the street only draws, through the real feature and the street's own query.
  const trap = SF_PURSUIT_BREAKERS[0]
  const tx = Math.round(trap.atM[0] * CELLS_PER_M), tz = Math.round(trap.atM[1] * CELLS_PER_M)
  const region = buildTrapStamp(trap, 100, 0).region
  const model = (long, high, wide) => ({ size: [long, high, wide], long, wide, body: { runs: '', palette: [] }, looks: [], variants: [], front: 0 })
  const SALOON = model(47, 16, 22), VAN = model(57, 24, 24), TRUCK = model(122, 33, 26), PATROL = model(49, 15, 20)
  const thing = { id: 9, alive: true }
  const driving = { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false }

  /** Lets the trap down over these cars, a frame at a time, and tells what came of it. */
  const fall = async (cars, heights) => {
    const vehicles = new VehicleTable()
    const grid = new SpatialHashGrid(128)
    const scratch = []
    for (const c of cars) {
      const made = vehicles.alloc({ kind: 'traffic', lifecycle: driving, occupant: 'none', paint: -1, seed: 1, pitch: 0, v: 0, heading: 0, y: 100, ...c, x: tx + (c.dx ?? 0), z: tz + (c.dz ?? 0) })
      if (c.emergency) made.emergency = c.emergency
      grid.insertCircle(made.slotIdx, made.x, made.z, made.model.long / 2 + 16)
    }
    const carsToStrike = createCarsToStrike({ vehicles, allVehicleGrid: grid, vehSlotScratch: scratch, ensureAllVehicleGrid() {} })
    const crushed = [], startled = [], police = []
    const street = {
      carsToStrike,
      hitCar: (id, _at, _dir, weapon) => { crushed.push(id); assert.equal(weapon, 'rocket'); return true },
      startle: (id) => { startled.push(id); return true },
    }
    let next = 1
    sfPursuitBreakersFeature.init({
      ready: (x, z) => x === trap.atM[0] && z === trap.atM[1], roadYAt: () => 100, lay: () => 1, retained: () => true,
      registerRegion: async () => next++, registerBreakaway: async () => next++,
      playerPosM: () => trap.atM, suspended: () => false, street: () => street,
      onPoliceImpact: (id, _at, kind) => { police.push(`${id} ${kind}`) },
    })
    sfPursuitBreakersFeature.onTick(0.05, { worldRate: 1 })
    await new Promise((r) => setTimeout(r, 0))
    let born = [{ id: 901, low: region.low, size: region.size }]
    for (const y of heights) {
      sfPursuitBreakersFeature.observePieces(born, new Map([[901, { pos: [tx, y, tz], rot: [0, 0, 0, 1], born: { size: region.size, com: [22, 24, 10] } }]]), [])
      born = []
    }
    sfPursuitBreakersFeature.destroy()
    return { crushed, startled, police }
  }
  // (The deck's underside is 4 cells over the height given here, and it is 44 long and 20 wide.)
  const DOWN = [132, 120, 114, 110, 108, 104, 100, 98]

  const one = await fall([
    { id: 1, model: SALOON },
    { id: 2, model: SALOON, dz: 60 },
    { id: 3, model: SALOON, kind: 'parked', lifecycle: { kind: 'parked', slot: 4, fineGround: false } },
    { id: 4, model: SALOON, kind: 'parked', dz: 60, lifecycle: { kind: 'parked', slot: 5, fineGround: false } },
    { id: 5, model: SALOON, lifecycle: { kind: 'driven', thing } },
    { id: 6, model: SALOON, kind: 'parked', lifecycle: { kind: 'living_idle', thing: { id: 10, alive: true } } },
    { id: 7, model: TRUCK, kind: 'tram' },
  ], DOWN)
  assert.deepEqual(one.crushed.sort(), [1, 3], 'the traffic car and the parked car under the deck are crushed once; those beside it, with a body, or on rails are left alone')
  assert.deepEqual(one.police, [], 'no police consequence for a civilian car')

  const cruiser = await fall([
    { id: 11, model: PATROL, emergency: 'police' },
    { id: 12, model: PATROL, emergency: 'police', kind: 'parked', lifecycle: { kind: 'parked', slot: 6, fineGround: false } },
  ], DOWN)
  assert.deepEqual(cruiser.crushed.sort(), [11, 12])
  assert.deepEqual(cruiser.police, ['11 crushed'], 'a cruiser on the road still counts, one standing parked does not')

  const rim = await fall([
    { id: 21, model: SALOON, dx: 48 },
    { id: 22, model: PATROL, dx: -48, emergency: 'police' },
  ], DOWN)
  assert.deepEqual(rim.crushed, [])
  assert.deepEqual(rim.startled, [21], 'a glancing hit makes a civilian brake, once')
  assert.deepEqual(rim.police, ['22 deflected'], 'and only the cruiser is told to the police')

  // Its own roof and length: a van is struck where its roof is, a truck wherever along it the deck lands.
  assert.deepEqual((await fall([{ id: 31, model: VAN }, { id: 32, model: SALOON }], [132, 121])).crushed, [31])
  assert.deepEqual((await fall([{ id: 33, model: TRUCK, dx: 50 }], DOWN)).crushed, [33])

  // Asked every frame of a fall, in heavy traffic, it makes nothing. (Counted in a process of its own, with room for no collection to run.)
  const bytes = Number(execFileSync(process.execPath, ['--expose-gc', '--min-semi-space-size=128', '--max-semi-space-size=128', '--input-type=module', '-e', `
    import { createCarsToStrike } from ${JSON.stringify(ROOT + 'kits/open-world/street/drawn-cars.ts')}
    import { SpatialHashGrid, VehicleTable } from ${JSON.stringify(ROOT + 'kits/open-world/street/index.ts')}
    const vehicles = new VehicleTable(1024), allVehicleGrid = new SpatialHashGrid(128), out = []
    const model = { size: [47, 16, 22], long: 47, wide: 22 }
    for (let i = 0; i < 600; i++) {
      const c = vehicles.alloc({ id: i, model, kind: 'traffic', lifecycle: { kind: 'driving' }, occupant: 'none', x: (i % 30) * 55.5, y: 0.5, z: Math.floor(i / 30) * 30.5, heading: 0.5, pitch: 0, v: 0, seed: 1, paint: -1 })
      allVehicleGrid.insertCircle(c.slotIdx, c.x, c.z, 40)
    }
    const ask = createCarsToStrike({ vehicles, allVehicleGrid, vehSlotScratch: [], ensureAllVehicleGrid() {} })
    for (let i = 0; i < 5e4; i++) ask(800, 300, 75, out)
    if (out.length < 15) throw new Error('only ' + out.length + ' cars near')
    gc()
    const before = process.memoryUsage().heapUsed
    for (let i = 0; i < 2e4; i++) ask(800, 300, 75, out)
    console.log((process.memoryUsage().heapUsed - before) / 2e4)
  `], { encoding: 'utf8' }).trim().split('\n').at(-1))
  assert.ok(bytes < 32, `a query makes ${bytes.toFixed(1)} bytes`)
})

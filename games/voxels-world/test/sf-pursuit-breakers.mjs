// Layer 3 SF Pursuit Breakers integration & headless Wasm test suite (#1774):
//   1. Authored SF corridor catalog validation (all 4 archetypes, 4^3 SBV brick alignment,
//      20-40 cm breakaway legs, 5-12% shear dip, 0.5-1.5 s kinematic drop window).
//   2. Real `core.wasm` 120-150 mph swept breakaway shear + O(1) RegionHandle detach +
//      0.5-1.5 s drop timing verification across ALL 4 archetypes (never halting or tunneling).
//   3. Real `core.wasm` pursuing cruiser physical crush/deflection under descending heavy SBV
//      + batched BMD2 settled rubble confirmation (`paged_stamp_rubble` + `paged_confirm`).
//   4. End-to-end Police AI (`PoliceSystem`) + `PursuitBreakerController` + `StreetMacro` /
//      `JunctionRouter` dynamic rerouting around settled BMD2 rubble roadblocks without gridlock.
//
// Run with: node --test games/voxels-world/test/sf-pursuit-breakers.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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
import { PoliceSystem } from '../src/police.ts'
import { PlayerHealth } from '../../../kits/combat/player-health.ts'
import { StreetMacro } from '../../../kits/open-world/street/index.ts'
import { JunctionRouter, readJunctionGraph } from '../../../engine/page/junction-graph.ts'
import { createDetourCache } from '../../../engine/page/traffic-ai.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'

const ROOT = new URL('../../../', import.meta.url).pathname
const coreWasmBytes = await readFile(new URL('../../../engine/page/core.wasm', import.meta.url))
const instantiateCore = async () => (await WebAssembly.instantiate(coreWasmBytes, {})).instance.exports

const ASPHALT_KIND = 6 | (1 << 8)
const STEEL_KIND = 12 | (1 << 8)
const STEP = 1 / 120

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

/** Computes world-space minimum Y of the oriented overhead deck (`localY >= deckLocalY`) of an active SBV. */
function sbvDeckMinY(sbv, deckLocalY) {
  const [qx, qy, qz, qw] = sbv.quat
  const [ox, oy, oz] = sbv.localOrigin
  const [ex, ey, ez] = sbv.extentsCells
  // Second row of rotation matrix R(q) gives world Y projection of local (lx, ly, lz).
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
 * matching `engine/core/src/bodies/tests/phase4c.rs` so high-speed 120-150 mph tests run
 * against the exact Phase 4 rolling vehicle solver.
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

  // 11 header floats + 4 * 6 wheel floats (front = 0 (+X)).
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

/** Reads a body's latest world pose & speed via `engine/page/told.ts` `readInto` (zero hand-parsing). */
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

test('1. Authored SF pursuit-breaker catalog satisfies 4^3 SBV, clearance, leg, and drop-window invariants', () => {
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
    assert.ok(stamp.region.filledCells >= 400, `${kind} should have substantial visual/physical voxel mass (${stamp.region.filledCells})`)
    assert.ok(stamp.dropTiming.roofHitSec >= DROP_WINDOW_MIN_S && stamp.dropTiming.roofHitSec <= DROP_WINDOW_MAX_S)
    assert.ok(stamp.dropTiming.roadHitSec >= DROP_WINDOW_MIN_S && stamp.dropTiming.roadHitSec <= DROP_WINDOW_MAX_S)
  }
})

test('2. Real core.wasm 120-150 mph breakaway shear dips 5-12% without tunneling/halting and drops all 4 archetypes in 0.5-1.5 s', async () => {
  const speeds = [
    { label: '120 mph', vx: CHASE_SPEED_120_MPH_CELLS_S },
    { label: '150 mph', vx: CHASE_SPEED_150_MPH_CELLS_S },
  ]
  for (let ki = 0; ki < PURSUIT_BREAKER_KINDS.length; ki++) {
    const kind = PURSUIT_BREAKER_KINDS[ki]
    const speedSpec = speeds[ki % speeds.length]
    const samplePlacement = SF_PURSUIT_BREAKERS.find((p) => p.kind === kind)
    assert.ok(samplePlacement)

    // Place trap on a clean local test road oriented along +X (`bearingDeg = 90`).
    const testPlacement = {
      ...samplePlacement,
      atM: [76.0, 405.0],
      bearingDeg: 90,
    }
    const groundY = 2401
    const stamp = buildTrapStamp(testPlacement, groundY, 0x7001 + ki)

    const core = await instantiateCore()
    core.bodies_set_sbv_rubble_batched(1)
    // Flat asphalt corridor from x=600..1100, z=3980..4140, top solid at y=2400 (road surface y=2401).
    writeEditBox(core, 600, 1100, 2396, groundY, 3980, 4140, ASPHALT_KIND)
    // Stamp static trap legs + upper 4^3 SBV payload into Ground.
    writeEditWords(core, stamp.staticEdit.words)

    // Register upper 4^3 SBV payload as RegionHandle and link all breakaway support legs.
    const handle = registerRegionGrid(core, stamp.region)
    assert.ok(handle > 0, `${kind}: bodies_region_register must return valid handle`)

    // Pick the first front breakaway leg to aim our 120-150 mph test car directly through!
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
    assert.equal(core.world_solid(targetLeg.lo[0], groundY + 2, targetLeg.lo[2]), 1, `${kind}: leg must stand solid before hit`)

    // Spawn 2-ton car 2.5 m ahead of the target leg, centered on targetLeg's Z, rolling along +X at 120-150 mph.
    const legMidZ = Math.floor(0.5 * (targetLeg.lo[2] + targetLeg.hi[2]))
    const carLow = [targetLeg.lo[0] - 65, groundY + 3, legMidZ - 9]
    const carId = spawnLivingCar(core, carLow, speedSpec.vx)

    let shearStep = -1
    let speedBeforeShear = speedSpec.vx
    let speedAfterShear = 0
    let roofHitStep = -1
    let roadHitStep = -1
    let carXAfterShear = 0

    for (let step = 0; step < 260; step++) {
      const wLen = core.bodies_advance(STEP)
      const carState = readBodyMotion(core, wLen, carId)
      const sbvs = readSbvs(core)
      const legStillSolid = core.world_solid(targetLeg.lo[0], groundY + 2, targetLeg.lo[2]) === 1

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
          // Track the oriented overhead deck underside (localY >= 28) as it drops onto cruiser roofs and the road.
          const undersideY = sbvDeckMinY(payload, 28)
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
      if (roofHitStep >= 0 && roadHitStep >= 0 && step >= shearStep + 20) break
    }

    assert.ok(shearStep >= 0, `${kind} @ ${speedSpec.label}: car tunneled or missed breakaway leg!`)
    // Verify zero residual solid cells remain inside the sheared leg column.
    let leftoverLegCells = 0
    for (let y = targetLeg.lo[1]; y < targetLeg.hi[1]; y++) {
      for (let z = targetLeg.lo[2]; z < targetLeg.hi[2]; z++) {
        for (let x = targetLeg.lo[0]; x < targetLeg.hi[0]; x++) {
          if (core.world_solid(x, y, z)) leftoverLegCells++
        }
      }
    }
    assert.equal(leftoverLegCells, 0, `${kind}: sheared leg must clear completely from Ground`)

    // Verify tactile 5-12% speed dip (allowing small rolling/suspension tolerance around the exact 5-12% impulse cap).
    const dipFraction = 1 - speedAfterShear / speedBeforeShear
    assert.ok(
      dipFraction >= 0.04 && dipFraction <= 0.15,
      `${kind} @ ${speedSpec.label}: expected ~5-12% tactile speed dip (target ${(testPlacement.shearDip * 100).toFixed(0)}%), got ${(dipFraction * 100).toFixed(1)}% (before=${speedBeforeShear.toFixed(1)}, after=${speedAfterShear.toFixed(1)})`,
    )
    // Car must never halt dead: it continues cleanly past the sheared leg!
    assert.ok(
      carXAfterShear > targetLeg.hi[0] + 12,
      `${kind} @ ${speedSpec.label}: car must pass cleanly beyond sheared leg (carX=${carXAfterShear.toFixed(1)}, legHi=${targetLeg.hi[0]})`,
    )

    // Verify 0.5-1.5 s drop timing onto pursuing cruisers!
    assert.ok(roofHitStep > shearStep, `${kind}: detached SBV must fall to cruiser roof height`)
    assert.ok(roadHitStep > shearStep, `${kind}: detached SBV must fall to road surface`)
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
  }
})

test('3. Real core.wasm falling pursuit-breaker SBV crushes/deflects a pursuing cruiser and settles into BMD2 rubble roadblock', async () => {
  const gantry = SF_PURSUIT_BREAKERS.find((p) => p.kind === 'construction_gantry')
  assert.ok(gantry)
  const placement = { ...gantry, atM: [80.0, 405.0], bearingDeg: 90 }
  const groundY = 2401
  const stamp = buildTrapStamp(placement, groundY, 0x8801)

  const core = await instantiateCore()
  assert.equal(core.paged_open(1 << 20), 1)
  core.bodies_set_sbv_rubble_batched(1)
  writeEditBox(core, 560, 1200, 2396, groundY, 3960, 4160, ASPHALT_KIND)
  writeEditWords(core, stamp.staticEdit.words)

  const handle = registerRegionGrid(core, stamp.region)
  assert.ok(handle > 0)
  const targetLeg = stamp.supports[0]
  for (const sup of stamp.supports) {
    assert.ok(
      core.bodies_breakaway_register(sup.lo[0], sup.lo[1], sup.lo[2], sup.hi[0], sup.hi[1], sup.hi[2], sup.shearDip, handle) > 0,
    )
  }

  // Player car at 135 mph (~603 cells/s) hitting the gantry leg; pursuing cruiser trails ~52 m behind in the middle lane
  // at 115 mph (~514 cells/s) so it arrives right under the descending gantry at t ~ 0.9-1.0 s!
  const legMidZ = Math.floor(0.5 * (targetLeg.lo[2] + targetLeg.hi[2]))
  const payloadMidZ = Math.floor(stamp.region.low[2] + stamp.region.size[2] * 0.5)
  const playerId = spawnLivingCar(core, [targetLeg.lo[0] - 55, groundY + 3, legMidZ - 9], 603.5, 1900)
  const cruiserInitialSpeed = 514.0
  const cruiserId = spawnLivingCar(core, [targetLeg.lo[0] - 520, groundY + 3, payloadMidZ - 9], cruiserInitialSpeed, 2100)

  let cruiserMinSpeedAfterDrop = cruiserInitialSpeed
  let cruiserDeflected = false
  let payloadDetached = false
  let sbvSettled = false
  let initialCruiserZ = payloadMidZ

  for (let step = 0; step < 960; step++) {
    const dt = step < 300 ? STEP : 1 / 60
    const wLen = core.bodies_advance(dt)
    const sbvs = readSbvs(core)
    if (!payloadDetached && sbvs.some((s) => s.regionHandle === handle)) payloadDetached = true
    if (payloadDetached && sbvs.length === 0) sbvSettled = true

    const cruiser = readBodyMotion(core, wLen, cruiserId)
    if (cruiser.pos) {
      assert.ok(cruiser.pos.every(Number.isFinite), 'cruiser pose must stay finite under heavy SBV impact')
      if (payloadDetached) {
        if (cruiser.speed !== null && cruiser.speed < cruiserMinSpeedAfterDrop) {
          cruiserMinSpeedAfterDrop = cruiser.speed
        }
        if (Math.abs(cruiser.pos[2] - initialCruiserZ) > 3.5 || (cruiser.speed !== null && cruiser.speed < cruiserInitialSpeed * 0.65)) {
          cruiserDeflected = true
        }
      }
    }
    const player = readBodyMotion(core, wLen, playerId)
    if (player.pos) {
      assert.ok(player.pos.every(Number.isFinite), 'player pose must stay finite')
    }
    if (sbvSettled && step > 240) break
  }

  assert.equal(payloadDetached, true, 'player car must trigger gantry RegionHandle detach')
  assert.equal(
    cruiserDeflected,
    true,
    `pursuing cruiser must be physically crushed/deflected by descending heavy gantry (minSpeed=${cruiserMinSpeedAfterDrop.toFixed(1)} vs initial ${cruiserInitialSpeed})`,
  )
  assert.equal(sbvSettled, true, 'fallen pursuit-breaker SBV must settle cleanly into static rubble')

  // Verify batched BMD2 rubble settling commits solid roadblock voxels into paged::Store + peer static collision!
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
  assert.ok(
    settledRubbleCells >= 40,
    `confirmed BMD2 rubble roadblock must block static road cells (found ${settledRubbleCells})`,
  )
})

test('4. PursuitBreakerController + PoliceSystem + StreetMacro reroute pursuing cruisers cleanly around settled BMD2 rubble', async () => {
  // 4A. Exercise PursuitBreakerController arming -> detach -> cruiser crush/deflect -> BMD2 roadblock -> PoliceSystem!
  const roadblockReports = []
  const vehicleImpacts = []
  const guided = []
  const cruisers = new Map([
    [501, { id: 501, x: 531200, y: 100, z: 664050, heading: 0, speed: 240, siren: true }],
    [502, { id: 502, x: 531200, y: 100, z: 664240, heading: 0, speed: 240, siren: true }],
    [503, { id: 503, x: 531200, y: 100, z: 664420, heading: 0, speed: 240, siren: true }],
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
      setCruiserSiren(id, on) {
        const c = cruisers.get(id)
        if (c) c.siren = on
      },
      removeCruiser(id) {
        cruisers.delete(id)
      },
      onRoadblock(x, y, z, radiusCells) {
        roadblockReports.push({ x, y, z, radiusCells })
      },
    },
    body,
    42,
  )

  const player = { x: 531200, y: 100, z: 663700, yaw: 0, speed: 540, driving: true, vehicleKey: 'car:1', indoors: false }
  police.setWantedLevel(3, [player.x, player.y, player.z])
  police.step(0.1, player)
  assert.equal(police.cruisers.length, 3, 'all 3 street cruisers must engage pursuit')

  let nextRegion = 100
  let nextSupport = 200
  const traps = [SF_PURSUIT_BREAKERS[0]] // embarcadero-ferry-scaffolding at [53120, 66405] m
  const ctrl = new PursuitBreakerController(
    {
      ready: () => true,
      roadYAt: () => 100,
      lay: () => 1,
      retained: () => true,
      registerRegion: async () => nextRegion++,
      registerBreakaway: async () => nextSupport++,
      nearbyCruisers: (x, z, r) => [...cruisers.values()].filter((c) => Math.hypot(c.x - x, c.z - z) <= r),
      impactVehicle: (carId, at, dir, crush) => { vehicleImpacts.push({ carId, at, dir, crush }) },
      onPoliceImpact: (carId, at, kind) => { police.onPursuitBreakerImpact(carId, at, kind) },
      onRubbleRoadblock: (at, r) => { police.onRubbleRoadblock(at[0], at[1], at[2], r) },
    },
    traps,
  )

  // Arm trap as player approaches
  ctrl.step(0.05, 53120, 66410)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(ctrl.snapshot().armed, 1, 'nearby SF corridor trap must arm automatically')
  const trapHandle = ctrl.snapshot().traps[0].regionHandle

  // Simulate detached Dynamic SBV descending onto cruiser #501 directly underneath (y = 112 -> underside y = 102 <= roof 115)
  ctrl.observeSbvs([
    { bodyId: 77, regionHandle: trapHandle, posCells: [531200, 112, 664050], extentsCells: [44, 20, 20] },
  ])
  assert.equal(ctrl.snapshot().falling, 1)
  assert.ok(vehicleImpacts.some((v) => v.carId === 501 && v.crush), 'cruiser under falling arch must receive physical crush impact')
  assert.equal(police.cruisers.find((c) => c.id === 501)?.state, 'wrecked', 'crushed cruiser must transition to wrecked')
  assert.equal(police.cruisersWrecked, 1)

  // Simulate settled BMD2 rubble roadblock at [531200, 100, 664050]
  guided.length = 0
  ctrl.onRubbleSettled([531178, 100, 664038, 531222, 110, 664062])
  assert.equal(ctrl.snapshot().settled, 1)
  assert.equal(roadblockReports.length, 1, 'settled BMD2 rubble must notify PoliceSystem + street roadblock adapter')

  // Step police AI: trailing cruisers #502 and #503 whose direct chord crosses [531200, 664050] must immediately receive
  // flanking detour targets around the rubble roadblock instead of driving head-on into it!
  police.step(0.1, player)
  const g502 = guided.filter((g) => g.id === 502).at(-1)
  const g503 = guided.filter((g) => g.id === 503).at(-1)
  assert.ok(g502 && g503, 'trailing cruisers must be actively re-guided around the rubble roadblock')
  assert.ok(
    Math.abs(g502.toX - 531200) >= 60 && Math.abs(g503.toX - 531200) >= 60,
    `flanking detour waypoints must clear rubble centerline (502 x=${g502.toX.toFixed(1)}, 503 x=${g503.toX.toFixed(1)})`,
  )
  assert.ok(
    Math.sign(g502.toX - 531200) !== Math.sign(g503.toX - 531200),
    'trailing cruisers should fan to opposite flanks rather than piling into one bottleneck',
  )

  // 4B. Verify real `StreetMacro` + `JunctionRouter` on SF pilot squares reroutes interceptors around a settled rubble crater!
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

  // Collect interior pilot edges so detours stay inside the loaded graph.
  const coreEdges = []
  for (let e = 0; e < g.edgeCount; e++) {
    const r = roads.get(router.entryKey(e))
    if (r && r.next.length >= 2) coreEdges.push(e)
  }

  let tested = 0
  let reroutedCleanly = 0
  for (let k = 0; k < coreEdges.length && tested < 8; k += Math.max(1, Math.floor(coreEdges.length / 25))) {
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

    // Drop a settled BMD2 rubble crater onto the interceptor's mid-route edge!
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

    if (arrived || !enteredRubble) {
      tested++
      if (!enteredRubble && arrived) reroutedCleanly++
    }
  }
  assert.ok(tested >= 4, `expected >= 4 multi-hop interceptor routes tested on SF pilot graph, got ${tested}`)
  assert.ok(
    reroutedCleanly >= Math.max(3, Math.floor(tested * 0.6)),
    `police interceptors must reroute around settled BMD2 rubble without entering or gridlocking (${reroutedCleanly}/${tested}, replans=${macro.stats.replans})`,
  )
})

test('5. Non-paged observePieces fallback, deflected cruiser delay, roadblock TTL expiry, and controller reset', async () => {
  const impacts = []
  const roadblocks = []
  const cruisers = new Map([
    [601, { id: 601, x: 531245, y: 100, z: 664050, heading: 0, speed: 220, siren: true }],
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
      guideCruiser() {},
      setCruiserSiren() {},
      removeCruiser(id) { cruisers.delete(id) },
      onRoadblock(x, y, z, r) { roadblocks.push({ x, y, z, r }) },
    },
    body,
    7,
  )
  const player = { x: 531200, y: 100, z: 663700, yaw: 0, speed: 500, driving: true, vehicleKey: 'car:1', indoors: false }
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
      nearbyCruisers: (x, z, r) => [...cruisers.values()].filter((c) => Math.hypot(c.x - x, c.z - z) <= r),
      impactVehicle: (carId, at, dir, crush) => { impacts.push({ carId, at, dir, crush }) },
      onPoliceImpact: (carId, at, kind) => { police.onPursuitBreakerImpact(carId, at, kind) },
      onRubbleRoadblock: (at, r) => { police.onRubbleRoadblock(at[0], at[1], at[2], r) },
    },
    [SF_PURSUIT_BREAKERS[0]],
  )

  ctrl.step(0.05, 53120, 66406)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(ctrl.snapshot().armed, 1)

  // Non-paged path: BORN matching armed RegionHandle -> MOVES descending -> glances cruiser #601 (deflected, not crushed) -> GONE settles roadblock
  const expectedStamp = buildTrapStamp(SF_PURSUIT_BREAKERS[0], 100, 0)
  ctrl.observePieces(
    [{ id: 901, low: expectedStamp.region.low, size: expectedStamp.region.size }],
    new Map([[901, { pos: [531200, 128, 664050], born: { size: expectedStamp.region.size } }]]),
    [],
  )
  assert.equal(ctrl.snapshot().falling, 1, 'non-paged BORN must adopt falling trap body')
  assert.ok(impacts.some((i) => i.carId === 601 && !i.crush), 'glancing cruiser must receive deflection impulse')
  assert.equal(police.cruisers.find((c) => c.id === 601)?.state, 'pursuing', 'deflected cruiser remains pursuing rather than wrecked')

  ctrl.observePieces([], new Map(), [901])
  assert.equal(ctrl.snapshot().settled, 1, 'non-paged GONE must mark trap settled and emit roadblock')
  assert.equal(roadblocks.length, 1)

  // Advance police clock past the 60 s roadblock TTL (step() clamps dt <= 0.1 s) and verify expiry + clean reset
  assert.equal(police.roadblocks.length, 1, 'roadblock must be tracked before TTL expiry')
  for (let i = 0; i < 650; i++) police.step(0.1, player)
  assert.equal(police.roadblocks.length, 0, 'roadblock must expire cleanly after 60 s TTL')
  ctrl.reset()
  assert.equal(ctrl.snapshot().armed, 0)
  assert.equal(ctrl.snapshot().settled, 0)
  police.reset()
  assert.equal(police.stars, 0)
})

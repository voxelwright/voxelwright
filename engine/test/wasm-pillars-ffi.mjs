// Real Wasm FFI verification for Wave 2C-1 systemic physics, contraptions, ragdoll reflexes,
// multi-sensory perception & live-rubble EQS cover (#601).
// Loads the freshly compiled `engine/page/core.wasm` in Node and exercises real Wasm FFI calls
// plus `ContraptionController` / `createWasmContraptionBackend`, `RagdollLiveController` /
// `createWasmRagdollCallbacks`, and `executePillarCommand` / `drainPillarEvents` / `World` RPC plumbing.
//
//   node engine/test/wasm-pillars-ffi.mjs
import { readFileSync } from 'node:fs'
import {
  CABLE_KIND,
  ContraptionBuilder,
  ContraptionController,
  createWasmContraptionBackend,
  drainPillarEvents,
  executePillarCommand,
} from '../page/contraptions.ts'
import { BONE } from '../page/ragdoll-bridge.ts'
import { read } from '../page/told.ts'
import {
  RAGDOLL_REFLEX,
  RagdollLiveController,
  createWasmRagdollCallbacks,
} from '../page/ragdoll-live.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wasmBytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
const { instance } = await WebAssembly.instantiate(wasmBytes, {})
const core = instance.exports

const CONCRETE = 7
const BRICK = 8
const WOOD = 10
const GLASS = 11

function pushEdits(words) {
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

function pushBoxes(boxes) {
  const words = [5, boxes.length]
  for (const b of boxes) words.push(b[0], b[1], b[2], b[3], b[4], b[5], b[6])
  pushEdits(words)
}

function spawnBoxBody(sx, sy, sz, x, y, z, kind = CONCRETE) {
  const total = sx * sy * sz
  const ptr = core.edits_room(total)
  const cells = new Int32Array(core.memory.buffer, ptr, total)
  cells.fill(kind)
  core.living_spawn(sx, sy, sz, x, y, z, 0)
  return core.living_last()
}

function readBodyPos(id, wordsLen) {
  if (!wordsLen) return null
  const ptr = core.bodies_words()
  const words = new Uint32Array(core.memory.buffer, ptr, wordsLen)
  const f32 = new Float32Array(core.memory.buffer, ptr, wordsLen)
  let i = 0
  while (i + 2 <= words.length) {
    const tag = words[i]
    const len = words[i + 1]
    if (i + 2 + len > words.length) break
    // MOVES record (tag 5, told.ts): [id, x, y, z, qx, qy, qz, qw] (8 words per body)
    if (tag === 5) {
      for (let off = i + 2; off + 8 <= i + 2 + len; off += 8) {
        if (words[off] === id) return [f32[off + 1], f32[off + 2], f32[off + 3]]
      }
    }
    i += 2 + len
  }
  return null
}

// ── 1. Cable creation, sever & snap event drain ─────────────────────────────
console.log('1. Breakable cable spans, severing & snap event drain')
{
  core.world_forget()
  const backend = createWasmContraptionBackend(core)
  const ctrl = new ContraptionController(backend)

  const bp = new ContraptionBuilder('market-trolley-lines', 0)
    .addCableChain({
      name: 'trolley-wire',
      cableKind: CABLE_KIND.TrolleyWire,
      start: [60, 140, 1820],
      end: [110, 140, 1820],
      segments: 10,
    })
    .addCableChain({
      name: 'awning-rope',
      cableKind: CABLE_KIND.AwningRope,
      start: [60, 120, 1840],
      end: [90, 120, 1840],
      segments: 6,
    })
    .build()

  const assembled = await ctrl.assemble(bp)
  const trolley = assembled.parts.get('trolley-wire')
  const rope = assembled.parts.get('awning-rope')
  check(
    trolley?.status === 'mounted' && trolley.runtimeId > 0 && rope?.status === 'mounted' && core.cable_span_count() === 2,
    `ContraptionController mounts 2 live XPBD cable spans via core.wasm (trolley=${trolley?.runtimeId}, rope=${rope?.runtimeId})`,
  )

  const { severed, snaps } = await backend.severCablesAt([85, 140, 1820], 10)
  check(
    severed >= 1 && snaps.length === severed && snaps.every((s) => s.energized && s.chainId === trolley.runtimeId),
    `cable_sever_at severs energized trolley span and drains ${snaps.length} snap event(s)`,
  )
  check(core.cable_snaps_drain() === 0, 'subsequent cable_snaps_drain is empty')
  check(core.water_live_wire_count() >= 1, `severed energized cable registers live wire(s) in water (${core.water_live_wire_count()})`)

  await ctrl.disassemble(assembled.id)
  check(core.cable_span_count() === 0, 'disassemble removes all cable spans from core.wasm')
}

// ── 2. Thrusters, 6-DOF contraption joints & sensors ────────────────────────
console.log('2. Thrusters, 6-DOF contraption joints & sensor evaluation')
{
  core.world_forget()
  const bx = 60, bz = 1820
  const skyY = core.ground_at(bx, bz) + 500
  // Spawn a dynamic platform and two attached contraption bodies high in open air.
  const hullId = spawnBoxBody(4, 4, 4, bx, skyY, bz, CONCRETE)
  const armId = spawnBoxBody(3, 3, 3, bx + 8, skyY, bz, CONCRETE)
  const wheelId = spawnBoxBody(3, 3, 3, bx, skyY, bz + 8, CONCRETE)
  check(hullId > 0 && armId > 0 && wheelId > 0, `spawned dynamic bodies (${hullId}, ${armId}, ${wheelId})`)

  const backend = createWasmContraptionBackend(core)
  const ctrl = new ContraptionController(backend)
  const bp = new ContraptionBuilder('rocket-crane-rig', hullId)
    .addThruster({
      name: 'main-thruster',
      bodyId: hullId,
      localPos: [0, 0, 0],
      localDir: [1, 0, 0],
      maxThrust: 45_000,
      throttle: 0,
      fuelSeconds: 10,
    })
    .addPiston({
      name: 'boom-piston',
      bodyA: hullId,
      bodyB: armId,
      anchorA: [2, 0, 0],
      anchorB: [-1.5, 0, 0],
      axis: [1, 0, 0],
      minTravel: 0,
      maxTravel: 12,
      targetPosition: 4,
      maxForce: 80_000,
    })
    .addAxle({
      name: 'side-axle',
      bodyA: hullId,
      bodyB: wheelId,
      pivot: [bx + 2, skyY + 2, bz + 4],
      axis: [0, 0, 1],
      targetVelocity: 4,
      maxTorque: 60_000,
    })
    .addSpring({
      name: 'soft-shock',
      bodyA: hullId,
      bodyB: wheelId,
      localA: [0, 1, 2],
      localB: [0, 1, -2],
      stiffness: 3_600,
      damping: 240,
      maxForce: 50_000,
    })
    .addSensor({
      name: 'overspeed-gov',
      bodyId: hullId,
      trigger: { kind: 'speed', minSpeed: 0.5 },
      action: {
        kind: 'set_thruster_throttle',
        targetName: 'main-thruster',
        onThrottle: 0,
        offThrottle: 1,
      },
    })
    .build()

  const assembled = await ctrl.assemble(bp)
  const thrusterHandle = assembled.parts.get('main-thruster')
  const sensorHandle = assembled.parts.get('overspeed-gov')
  check(
    thrusterHandle?.status === 'mounted'
      && assembled.parts.get('boom-piston')?.status === 'mounted'
      && assembled.parts.get('side-axle')?.status === 'mounted'
      && assembled.parts.get('soft-shock')?.status === 'mounted'
      && sensorHandle?.status === 'mounted',
    `all 6-DOF contraption parts mounted in core.wasm (joints=${core.joints_count()}, thrusters=${core.thruster_count()}, sensors=${core.sensor_count()})`,
  )

  // Step once at throttle=0 to record baseline X, then fire thruster at full throttle and verify +X displacement.
  let words0 = core.bodies_advance(1 / 60)
  const p0 = readBodyPos(hullId, words0)
  const okThrottle = await ctrl.setThrusterThrottle(assembled.id, 'main-thruster', 1.0)
  // Temporarily remove speed governor so thruster burns uninterrupted for 12 steps.
  core.sensor_remove(sensorHandle.runtimeId)
  let p1 = p0
  for (let s = 0; s < 12; s++) {
    const w = core.bodies_advance(1 / 60)
    const p = readBodyPos(hullId, w)
    if (p) p1 = p
  }
  check(
    okThrottle && p0 !== null && p1 !== null && p1[0] > p0[0] + 0.5,
    `thruster accelerates hull along +X (${p0?.[0].toFixed(2)} -> ${p1?.[0].toFixed(2)})`,
  )

  // Re-add speed sensor now that hull is moving > 0.5 cells/s and verify sensor_eval_all triggers.
  const sid2 = core.sensor_add(hullId, 1, 0.5, 1, 0, 0, 0, 0, 0, 0, 0, thrusterHandle.runtimeId, 0.0, 1.0)
  const readings = await backend.evaluateSensors()
  const match = readings.find((r) => r.sensorId === sid2)
  check(
    Boolean(match && match.triggered && match.value >= 0.5),
    `sensor_eval_all triggers speed sensor (id=${sid2}, value=${match?.value.toFixed(2)})`,
  )

  // Exercise motor update export on axle.
  const axleId = assembled.parts.get('side-axle').runtimeId
  check(await ctrl.setMotorTarget(assembled.id, 'side-axle', { velocity: 8.5, maxEffort: 75_000 }), 'joints_set_motor updates axle target velocity')
  check(core.joints_stress_ratio(axleId, 1 / 60) >= 0, 'joints_stress_ratio returns non-negative load ratio')
}

// ── 3. Live wires, conductive water, electric arcs & water/fire steam ───────
console.log('3. Live wire conduction, electric arcs, water/fire extinguish, steam & updrafts')
{
  core.world_forget()
  const bx = 60, bz = 1820
  const skyY = core.ground_at(bx, bz) + 400
  // Build a sealed concrete pool basin [bx..bx+28, skyY..skyY+6, bz..bz+28] with walls around it.
  pushBoxes([
    [bx, bx + 28, skyY, skyY + 2, bz, bz + 28, CONCRETE], // floor
    [bx, bx + 28, skyY + 2, skyY + 6, bz, bz + 2, CONCRETE],
    [bx, bx + 28, skyY + 2, skyY + 6, bz + 26, bz + 28, CONCRETE],
    [bx, bx + 2, skyY + 2, skyY + 6, bz, bz + 28, CONCRETE],
    [bx + 26, bx + 28, skyY + 2, skyY + 6, bz, bz + 28, CONCRETE],
  ])
  // Pour shallow water across the pool floor.
  for (let x = bx + 4; x <= bx + 22; x += 2) {
    for (let z = bz + 4; z <= bz + 22; z += 2) {
      core.water_pour(x, skyY + 2, z, 3.0, 0)
    }
  }
  // Place a live wire at one corner of the puddle and test conduction to the far corner.
  const wireId = core.water_live_wire_add(bx + 5.5, skyY + 2.5, bz + 5.5, 600.0, 4.0)
  const energizedLayers = core.water_propagate_electricity()
  const farCharge = core.water_electricity_at(bx + 15.5, skyY + 2.5, bz + 15.5)
  const samplePtr = core.water_electricity_sample_ptr()
  const sample = new Float32Array(core.memory.buffer, samplePtr, 3)
  check(
    wireId > 0 && energizedLayers > 0 && farCharge > 0.15 && sample[1] > 0.5,
    `live wire conducts through shallow water (wire=${wireId}, energized=${energizedLayers}, farCharge=${farCharge.toFixed(2)}, waterConducted=${sample[1]})`,
  )

function attachCarMotor(id) {
  // 11 base fields (front, grip, power, top, steer, hover, lift, upright, turns, jump, tough) + 4 wheels (6 floats each)
  const nums = new Float32Array([
    0, 1.0, 180, 260, 0.5, 0, 0, 1, 0, 0, 1,
    -1.5, -1.0, -1.5, 2.5, 1, 1,
    -1.5, -1.0, 1.5, 2.5, 1, 1,
    1.5, -1.0, -1.5, 2.5, 0, 1,
    1.5, -1.0, 1.5, 2.5, 0, 1,
  ])
  const ptr = core.edits_room(nums.length)
  new Float32Array(core.memory.buffer, ptr, nums.length).set(nums)
  return core.living_motor(id, nums.length) === 1
}

  // Drop a rolling vehicle into the electrified puddle and step bodies_advance to emit an ElectricArcEvent.
  const victimId = spawnBoxBody(4, 3, 4, bx + 12, skyY + 3, bz + 12, CONCRETE)
  const motorOk = attachCarMotor(victimId)
  for (let s = 0; s < 10; s++) core.bodies_advance(1 / 60)
  const arcs = drainPillarEvents(core).electricArcs
  check(
    victimId > 0 && motorOk && arcs.length >= 1 && arcs.some((a) => a.intensity > 0.15 && a.targetBodyId === victimId),
    `electrified puddle stalls vehicle & emits drainable ElectricArcEvent(s) (${arcs.length}, maxIntensity=${Math.max(0, ...arcs.map((a) => a.intensity)).toFixed(2)})`,
  )

  // Deactivate & remove live wire -> charge must drop to 0.
  check(core.water_live_wire_update(wireId, bx + 5.5, skyY + 2.5, bz + 5.5, 0) === 1, 'water_live_wire_update deactivates live wire')
  check(core.water_electricity_at(bx + 15.5, skyY + 2.5, bz + 15.5) === 0, 'deactivated live wire clears conducted charge')
  check(core.water_live_wire_remove(wireId) === 1 && core.water_live_wire_count() === 0, 'water_live_wire_remove removes live wire')

  // Wood pile on the concrete basin floor -> ignite -> check thermal updraft & plumes -> quench with water -> drain steam!
  pushBoxes([[bx + 8, bx + 16, skyY + 2, skyY + 5, bz + 8, bz + 16, WOOD]])
  const lit = core.bodies_ignite(bx + 12, skyY + 3, bz + 12, 6)
  const plumesRes = executePillarCommand(core, { op: 'queryThermalPlumes' })
  const updraftRes = executePillarCommand(core, { op: 'queryUpdraft', pos: [bx + 12, skyY + 12, bz + 12] })
  check(
    lit > 0 && (plumesRes.plumes?.length ?? 0) >= 1 && (updraftRes.updraft?.[1] ?? 0) > 5.0,
    `burning wood creates thermal plume & upward updraft (lit=${lit}, plumes=${plumesRes.plumes?.length}, ay=${updraftRes.updraft?.[1].toFixed(1)})`,
  )

  // Pour water onto the burning wood and trigger coupled extinguish -> drains SteamEvent(s).
  for (let x = bx + 8; x <= bx + 16; x += 2) {
    for (let z = bz + 8; z <= bz + 16; z += 2) {
      core.water_pour(x, skyY + 4, z, 4.0, 0)
    }
  }
  const extRes = executePillarCommand(core, { op: 'fireExtinguishCoupled', rainIntensity: 0.0 })
  const drained = drainPillarEvents(core)
  check(
    (extRes.value ?? 0) > 0 && drained.steam.length === extRes.value && drained.steam.some((s) => s.intensity > 0 && s.waterEvaporated > 0),
    `coupled water/fire quench extinguishes ${extRes.value} cell(s) and drains ${drained.steam.length} steam event(s)`,
  )
}

// ── 4. Structural stress analysis / creaks & pancake crush ──────────────────
console.log('4. Structural stress analysis, creak drain & pancake crush')
{
  core.world_forget()
  const bx = 60, bz = 1820
  const skyY = core.ground_at(bx, bz) + 500
  // Build a grounded base column + long cantilevered brick beam (overhang > brick cantilever limit) to produce stress creaks.
  pushBoxes([
    [bx, bx + 4, skyY, skyY + 20, bz, bz + 4, CONCRETE],
    [bx + 4, bx + 26, skyY + 16, skyY + 19, bz, bz + 4, BRICK],
  ])
  const maxStress = core.stress_analyze(bx, skyY, bz, 28, 22, 6)
  const creaks = drainPillarEvents(core).creaks
  check(
    maxStress > 0.5 && creaks.length >= 1,
    `stress_analyze detects overloaded cantilever and drains ${creaks.length} stress creak(s) (maxStress=${maxStress.toFixed(2)})`,
  )

  // Build two stacked concrete floor slabs with air gap below upper impact point and trigger pancake crush.
  const px = bx + 50
  pushBoxes([
    [px - 8, px + 8, skyY + 20, skyY + 22, bz - 8, bz + 8, BRICK],
    [px - 8, px + 8, skyY + 12, skyY + 14, bz - 8, bz + 8, BRICK],
    [px - 8, px + 8, skyY + 4, skyY + 6, bz - 8, bz + 8, BRICK],
  ])
  const stages = core.pancake_crush(px, skyY + 22, bz, 80_000, 35.0, 5)
  const pancakes = drainPillarEvents(core).pancakes
  check(
    stages >= 1 && pancakes.length >= 1 && pancakes[0].crushedCells > 0,
    `pancake_crush cascades ${stages} stage(s) and drains pancake event (crushedCells=${pancakes[0]?.crushedCells})`,
  )
}

// ── 5. Ragdoll PD survival reflex triggers ──────────────────────────────────
console.log('5. Ragdoll survival reflex triggers (RagdollLiveController + core.wasm)')
{
  core.world_forget()
  const bx = 60, bz = 1820
  const gy = core.ground_at(bx, bz) + 1
  const reflexChanges = []
  const callbacks = createWasmRagdollCallbacks(core, {
    onReflexChange: (npcId, state) => reflexChanges.push([npcId, state.active]),
  })
  const controller = new RagdollLiveController({ enableSurvivalReflexes: true })

  const npcId = 42
  const blast = () => controller.onNearbyBlast(npcId, [bx + 15, gy + 4, bz], 0.85)
  check(!await blast() && controller.activeCount === 0, 'onNearbyBlast makes no ragdoll for somebody who has none')
  await controller.onHitOrBlast(npcId, [bx, gy, bz], [120, 0, 0], BONE.Chest, callbacks)
  const words = core.bodies_advance(1 / 60)
  controller.ingestPoses(read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)).poses, 1 / 60)
  const blastOk = await blast()
  const liveAfterBlast = await controller.syncActiveReflex(npcId)
  check(
    blastOk && liveAfterBlast === RAGDOLL_REFLEX.BlastCover,
    `onNearbyBlast triggers BlastCover in core.wasm for somebody struck (reflex=${liveAfterBlast})`,
  )

  // Query live ragdoll's left hand tip in world space and latch grab anchor there.
  const rid = 1
  const tipPtr = core.ragdoll_hand_tip(rid, BONE.ForearmL)
  const tip = Array.from(new Float32Array(core.memory.buffer, tipPtr, 3))
  const grabOk = await controller.requestGrab(npcId, BONE.ForearmL, tip)
  const liveAfterGrab = await controller.syncActiveReflex(npcId)
  check(
    grabOk && liveAfterGrab === RAGDOLL_REFLEX.GrabCling,
    `requestGrab latches ForearmL onto world anchor in core.wasm (reflex=${liveAfterGrab})`,
  )

  const relOk = await controller.releaseGrab(npcId, BONE.ForearmL)
  const liveAfterRelease = await controller.syncActiveReflex(npcId)
  check(
    relOk && liveAfterRelease === RAGDOLL_REFLEX.None,
    `releaseGrab clears GrabCling in core.wasm (reflex=${liveAfterRelease})`,
  )

  const standOk = await controller.requestStandUp(npcId)
  const liveAfterStand = await controller.syncActiveReflex(npcId)
  check(
    standOk && liveAfterStand === RAGDOLL_REFLEX.StandingUp && reflexChanges.length >= 3,
    `requestStandUp transitions to StandingUp in core.wasm (reflex=${liveAfterStand}, transitions=${reflexChanges.length})`,
  )
}

// ── 6. Lane 5A: Smoke/steam/luminance perception & live-rubble EQS cover ────
console.log('6. Smoke/steam/luminance perception & live-rubble EQS cover')
{
  core.world_forget()
  const bx = 60, bz = 1820
  const skyY = core.ground_at(bx, bz) + 600

  // 6a. Smoke, steam, luminance & glass glimpse perception.
  executePillarCommand(core, { op: 'perceptionMediaClear' })
  const clear = executePillarCommand(core, {
    op: 'perceptionSampleSight',
    from: [bx + 0.5, skyY + 10.5, bz + 0.5],
    to: [bx + 40.5, skyY + 10.5, bz + 0.5],
    luminance: 1.0,
  }).sight
  const night = executePillarCommand(core, {
    op: 'perceptionSampleSight',
    from: [bx + 0.5, skyY + 10.5, bz + 0.5],
    to: [bx + 40.5, skyY + 10.5, bz + 0.5],
    luminance: 0.16,
  }).sight
  check(
    clear.visibility > 0.99 && Math.abs(night.visibility - 0.4) < 0.05,
    `luminance weights sight (day=${clear.visibility.toFixed(2)}, dim=${night.visibility.toFixed(2)})`,
  )

  // Place a glass pane mid-way -> transparent with glimpse coordinate.
  pushBoxes([[bx + 20, bx + 21, skyY + 6, skyY + 16, bz - 4, bz + 5, GLASS]])
  const glassSight = executePillarCommand(core, {
    op: 'perceptionSampleSight',
    from: [bx + 0.5, skyY + 10.5, bz + 0.5],
    to: [bx + 40.5, skyY + 10.5, bz + 0.5],
    luminance: 1.0,
  }).sight
  check(
    glassSight.visibility > 0.95 && glassSight.glimpse !== null && glassSight.glimpse[0] === bx + 20,
    `glass pane stays visible and records reflection glimpse (${JSON.stringify(glassSight.glimpse)})`,
  )

  // Inject dense smoke + steam volume along the ray -> sharply attenuates visibility.
  executePillarCommand(core, {
    op: 'perceptionMediaAdd',
    pos: [bx + 20.5, skyY + 10.5, bz + 0.5],
    radius: 12.0,
    smoke: 0.25,
    steam: 0.25,
  })
  const smoky = executePillarCommand(core, {
    op: 'perceptionSampleSight',
    from: [bx + 0.5, skyY + 10.5, bz + 0.5],
    to: [bx + 40.5, skyY + 10.5, bz + 0.5],
    luminance: 1.0,
  }).sight
  check(
    smoky.visibility < 0.25,
    `smoke+steam media volume attenuates sight (${clear.visibility.toFixed(2)} -> ${smoky.visibility.toFixed(2)})`,
  )

  // 6b. Live-rubble EQS cover query + hazardous footing avoidance.
  core.world_forget()
  // Stamp an elevated open concrete deck inside walkable navmesh vertical bounds (`ground + 30`) with zero static walls.
  const deckY = core.ground_at(bx, bz) + 30
  pushBoxes([[bx - 40, bx + 40, deckY - 2, deckY, bz - 40, bz + 40, CONCRETE]])
  const observer = [bx - 16, deckY, bz]
  const threat = [bx + 20, deckY, bz]

  const staticBefore = core.eqs_find_cover(observer[0], observer[1], observer[2], threat[0], threat[1], threat[2], 32)
  const staticPtr = core.eqs_results_ptr()
  const staticBuf = new Float32Array(core.memory.buffer, staticPtr, staticBefore * 4)
  let staticOnDeck = 0
  for (let i = 0; i < staticBefore; i++) {
    if (Math.abs(staticBuf[i * 4 + 1] - deckY) <= 2) staticOnDeck++
  }
  check(staticOnDeck === 0, `open deck at y=${deckY} has 0 static cover spots before dynamic rubble arrives (got ${staticOnDeck})`)

  // Drop a dynamic concrete barricade body (4x14x18) right between observer and threat!
  const barricadeId = spawnBoxBody(4, 14, 18, bx - 4, deckY, bz - 9, CONCRETE)
  const liveCover = executePillarCommand(core, {
    op: 'eqsFindCoverLive',
    observer,
    threat,
    radius: 32,
  }).cover
  const liveOnDeck = liveCover.filter((c) => Math.abs(c.pos[1] - deckY) <= 2)
  check(
    barricadeId > 0 && liveOnDeck.length >= 1 && liveOnDeck[0].pos[0] < bx - 4,
    `eqs_find_cover_live finds ${liveOnDeck.length} deck cover spot(s) behind live dynamic rubble (best=[${liveOnDeck[0]?.pos.map((v) => v.toFixed(1)).join(', ')}], score=${liveOnDeck[0]?.score.toFixed(1)})`,
  )

  // Electrify the best cover spot with a live wire and verify EQS excludes that hazardous footing!
  const bestPos = liveOnDeck[0]?.pos
  if (bestPos) {
    core.water_live_wire_add(bestPos[0], bestPos[1] + 0.5, bestPos[2], 600.0, 4.5)
    const afterHazard = executePillarCommand(core, {
      op: 'eqsFindCoverLive',
      observer,
      threat,
      radius: 32,
    }).cover
    const steppedInHazard = afterHazard.some(
      (c) => Math.abs(c.pos[1] - deckY) <= 2 && Math.hypot(c.pos[0] - bestPos[0], c.pos[2] - bestPos[2]) < 2.5,
    )
    check(!steppedInHazard, `eqs_find_cover_live avoids electrified live-wire footing (remaining=${afterHazard.length})`)
  }
}

// ── 7. World <-> Worker PillarAsk / PillarAnswer RPC plumbing ───────────────
console.log('7. World <-> Worker PillarAsk / PillarAnswer RPC plumbing')
{
  core.world_forget()
  const prevWorker = globalThis.Worker
  const prevGPU = globalThis.GPUBufferUsage
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 }
  const spawnedWorkers = []
  globalThis.Worker = class MockPillarWorker {
    onmessage = null
    onerror = null
    constructor() { spawnedWorkers.push(this) }
    postMessage(msg) {
      if (msg && msg.kind === 'pillars') {
        const results = msg.commands.map((cmd) => executePillarCommand(core, cmd))
        const events = msg.drain ? drainPillarEvents(core) : {
          steam: [], electricArcs: [], cableSnaps: [], creaks: [], pancakes: [], updrafts: [], jointYields: [], jointCreaks: [],
        }
        queueMicrotask(() => {
          this.onmessage?.({
            data: { kind: 'pillars', id: msg.id, results, events, ms: 0.1, wasmBytes: core.memory.buffer.byteLength },
          })
        })
      }
    }
    terminate() {}
  }
  try {
    const { World } = await import('../page/world.ts')
    const fakeDevice = {
      createBuffer: () => ({}),
      queue: { writeBuffer() {} },
    }
    const world = new World(fakeDevice, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 1024,
      workers: 1,
      merge: (edits) => edits[0],
    })
    let deliveredEvents = 0
    world.onPillarEvents = (ev) => { deliveredEvents += ev.cableSnaps.length }

    const cableId = await world.addCableSpan({
      kind: 'cable_chain',
      name: 'rpc-wire',
      cableKind: CABLE_KIND.PowerLine,
      start: [60, 140, 1820],
      end: [100, 140, 1820],
      segments: 8,
      slackRatio: 1.03,
      maxTension: 5_500,
    })
    const { severed, snaps } = await world.severCablesAt([80, 140, 1820], 10)
    check(
      cableId > 0 && severed >= 1 && snaps.length === severed && deliveredEvents === severed,
      `World.addCableSpan + severCablesAt roundtrips through PillarAsk/PillarAnswer (id=${cableId}, snaps=${snaps.length})`,
    )
  } finally {
    for (const w of spawnedWorkers) w.terminate()
    globalThis.Worker = prevWorker
    globalThis.GPUBufferUsage = prevGPU
  }
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('wasm-pillars-ffi: ok')
process.exit(0)

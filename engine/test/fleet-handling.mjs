// Automated Wasm handling & stability gate for the Delivery Scooter and core fleet cars (#307 boxes 25 & 26, #431, #1087).
// Drives the real `buildDeliveryScooter()` and Valet fleet bodies & motors through compiled `village-core` Wasm (`core.wasm`):
//   - 0–100 km/h (saloon, patrol) and 0–90% top (scooter) acceleration times
//   - 100–0 km/h (saloon, patrol) and 90% top–0 (scooter) braking distances
//   - flat-road steady top speed vs motor `top`
//   - steady skidpad lateral g (`v^2 / r / 9.81`) and fleet grip hierarchy (`scooter < saloon`)
//   - 15% and 20% hill climb pace for every tested vehicle
//   - 2-wheeler centerline 2-foot dynamic stability: straight accel, full-lock turn, S-turn, braking, 15% hill, 1-cell kerb
//
//   node engine/test/fleet-handling.mjs [--report-only]
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { buildDeliveryScooter, defaultUpgrades, getVehicleDef } from '../page/delivery-vehicles.ts'
import { numbers as motorNumbers } from '../page/living.ts'
import { unrun } from '../page/runs.ts'
import { createToldScratch, readInto } from '../page/told.ts'

function loadFleetVehicle(vehicleId, upgrades = defaultUpgrades()) {
  if (vehicleId === 'scooter') return buildDeliveryScooter(upgrades)
  const rec = JSON.parse(readFileSync(new URL(`../page/valet/${vehicleId}.json`, import.meta.url), 'utf8'))
  const [w, h, d] = rec.size
  const cells = unrun(rec.body.runs, w * h * d, rec.body.palette)
  return { name: rec.name, cells: Int32Array.from(cells), size: rec.size, motor: rec.motor }
}

const reportOnly = process.argv.includes('--report-only')
const DT = 1 / 60
const G_M = 9.81
const PAD_Y = 2400
const ASPHALT = 6

const wasmBytes = await readFile(new URL('../page/core.wasm', import.meta.url))
const wasmModule = await WebAssembly.compile(wasmBytes)
const { exports: core } = await WebAssembly.instantiate(wasmModule, {})
const scratch = createToldScratch()

const writeInt32 = (values) => {
  const ptr = core.edits_room(values.length)
  new Int32Array(core.memory.buffer, ptr, values.length).set(values)
}
const writeFloat32 = (values) => {
  const ptr = core.edits_room(values.length)
  new Float32Array(core.memory.buffer, ptr, values.length).set(values)
}

/** Pushes an `Edit::Boxes` batch (`boxes` = array of `[x0, x1, y0, y1, z0, z1, kind]`). */
const editBoxes = (boxes) => {
  const words = new Int32Array(2 + boxes.length * 7)
  words[0] = 5
  words[1] = boxes.length
  let k = 2
  for (const b of boxes) {
    for (let i = 0; i < 7; i++) words[k++] = b[i]
  }
  writeInt32(words)
  core.world_edit(-1)
}

const rotateVec = (q, v) => {
  const [qx, qy, qz, qw] = q
  const [vx, vy, vz] = v
  const tx = 2 * (qy * vz - qz * vy)
  const ty = 2 * (qz * vx - qx * vz)
  const tz = 2 * (qx * vy - qy * vx)
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ]
}

const wrapAngle = (a) => {
  let d = a
  while (d > Math.PI) d -= Math.PI * 2
  while (d < -Math.PI) d += Math.PI * 2
  return d
}

function createHarness(boxes, rain = 0) {
  core.world_forget()
  core.bodies_set_env(0, 0, rain)
  editBoxes(boxes)
  const state = new Map()
  let broken = new Set()

  const ingest = (nWords) => {
    const ptr = core.bodies_words()
    const words = new Uint32Array(core.memory.buffer, ptr, nWords)
    const told = readInto(words, scratch)
    for (const b of told.born) {
      state.set(b.id, {
        pos: [b.low[0] + b.com[0], b.low[1] + b.com[1], b.low[2] + b.com[2]],
        rot: [0, 0, 0, 1],
        speed: 0,
        feet: 0,
        touches: 0,
        steerRad: 0,
        prevPos: null,
        prevYaw: null,
        yawRate: 0,
        vel: [0, 0, 0],
      })
    }
    for (const m of told.moves) {
      const s = state.get(m.id)
      if (!s) continue
      s.prevPos = [s.pos[0], s.pos[1], s.pos[2]]
      const prevFwd = rotateVec(s.rot, [1, 0, 0])
      s.prevYaw = Math.atan2(prevFwd[2], prevFwd[0])
      s.pos = [m.pos[0], m.pos[1], m.pos[2]]
      s.rot = [m.rot[0], m.rot[1], m.rot[2], m.rot[3]]
      s.vel = [
        (s.pos[0] - s.prevPos[0]) / DT,
        (s.pos[1] - s.prevPos[1]) / DT,
        (s.pos[2] - s.prevPos[2]) / DT,
      ]
      const fwd = rotateVec(s.rot, [1, 0, 0])
      const yaw = Math.atan2(fwd[2], fwd[0])
      s.yawRate = wrapAngle(yaw - s.prevYaw) / DT
    }
    for (const l of told.live) {
      const s = state.get(l.id)
      if (!s) continue
      s.speed = l.speed
      s.boosting = l.boosting
      s.feet = l.feet
      s.touches = l.touches
      s.steerRad = l.frame[0]
    }
    for (const id of told.broke) broken.add(id)
    return told
  }

  const spawn = (vehicleId, low, upgrades = defaultUpgrades()) => {
    const making = loadFleetVehicle(vehicleId, upgrades)
    const [w, h, d] = making.size
    writeInt32(making.cells)
    const n = core.living_spawn(w, h, d, low[0], low[1], low[2], 0)
    ingest(n)
    const id = core.living_last()
    if (!id) throw new Error(`living_spawn failed for ${vehicleId}`)
    const mNums = motorNumbers(making.motor)
    writeFloat32(mNums)
    if (!core.living_motor(id, mNums.length)) throw new Error(`living_motor failed for ${vehicleId}`)
    return { id, making }
  }

  const step = (id, go, turn = 0, rise = 0, boost = false) => {
    core.living_drive(id, go, turn, rise, 0, 0)
    if (boost) core.living_drive_aux(id, 1, NaN, NaN)
    const n = core.bodies_advance(DT)
    ingest(n)
    return state.get(id)
  }

  const settle = (id, secs = 1.0) => {
    const steps = Math.round(secs / DT)
    let s = state.get(id)
    for (let i = 0; i < steps; i++) s = step(id, 0, 0, 0)
    return s
  }

  const isBroken = (id) => broken.has(id)
  return { spawn, step, settle, isBroken, get: (id) => state.get(id) }
}

const FLAT_STRIP = [[0, 40000, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT]]
const SKIDPAD = [[0, 5000, PAD_Y - 2, PAD_Y, 2000, 7000, ASPHALT]]

function buildHillBoxes(grade, runCells = 420) {
  // Flat approach [0..400], rising ramp [400..400+runCells], flat plateau [400+runCells..1200]
  const boxes = [
    [0, 400, PAD_Y - 2, PAD_Y, 3900, 4200, ASPHALT],
  ]
  const maxRise = Math.round(runCells * grade)
  let prevX = 400
  for (let dy = 1; dy <= maxRise; dy++) {
    const xEnd = Math.min(400 + runCells, Math.round(400 + dy / grade))
    if (xEnd > prevX) {
      boxes.push([prevX, xEnd, PAD_Y - 2, PAD_Y + dy - 1, 3900, 4200, ASPHALT])
      prevX = xEnd
    }
  }
  boxes.push([prevX, 400 + runCells + 500, PAD_Y - 2, PAD_Y + maxRise, 3900, 4200, ASPHALT])
  return { boxes, rampStart: 400, rampEnd: 400 + runCells, topY: PAD_Y + maxRise }
}

function buildKerbBoxes() {
  // Flat approach [0..450] at y=PAD_Y, 1-cell kerb step up [450..1200] at y=PAD_Y+1
  return [
    [0, 450, PAD_Y - 2, PAD_Y, 3900, 4200, ASPHALT],
    [450, 1200, PAD_Y - 2, PAD_Y + 1, 3900, 4200, ASPHALT],
  ]
}

function measureAccelAndTop(vehicleId, upgrades = defaultUpgrades()) {
  const h = createHarness(FLAT_STRIP)
  const { id, making } = h.spawn(vehicleId, [200, PAD_Y + 3, 4040], upgrades)
  h.settle(id, 1.0)
  const isCar = vehicleId !== 'scooter'
  const targetCells = isCar ? 100 / 0.36 : making.motor.top * 0.9
  const targetLabel = isCar ? '0-100 km/h' : `0-90% top (${(targetCells * 0.36).toFixed(0)} km/h)`
  let tTarget = NaN
  let minUpY = 1
  let maxAbsZ = 0
  let maxRollRad = 0
  const z0 = h.get(id).pos[2]
  const totalSteps = Math.round(25 / DT)
  let topCells = 0
  for (let k = 1; k <= totalSteps; k++) {
    const s = h.step(id, 1.0, 0, 0)
    const up = rotateVec(s.rot, [0, 1, 0])
    minUpY = Math.min(minUpY, up[1])
    maxAbsZ = Math.max(maxAbsZ, Math.abs(s.pos[2] - z0))
    const fwd = rotateVec(s.rot, [1, 0, 0])
    const flat = Math.hypot(fwd[0], fwd[2]) > 1e-3 ? [fwd[0] / Math.hypot(fwd[0], fwd[2]), 0, fwd[2] / Math.hypot(fwd[0], fwd[2])] : [1, 0, 0]
    const right = [-flat[2], 0, flat[0]]
    const rollSin = Math.abs(up[0] * right[0] + up[2] * right[2])
    maxRollRad = Math.max(maxRollRad, Math.asin(Math.min(1, rollSin)))
    if (Number.isNaN(tTarget) && s.speed >= targetCells) tTarget = k * DT
    if (k > totalSteps - 60) topCells += s.speed / 60
  }
  return {
    vehicleId,
    making,
    targetLabel,
    targetCells,
    tTarget,
    topCells,
    topKmh: topCells * 0.36,
    minUpY,
    maxAbsZ,
    maxRollRad,
    broken: h.isBroken(id),
  }
}

function measureBraking(vehicleId, rise = 0) {
  const h = createHarness(FLAT_STRIP)
  const { id, making } = h.spawn(vehicleId, [200, PAD_Y + 3, 4040])
  h.settle(id, 1.0)
  const isCar = vehicleId !== 'scooter'
  const startCells = isCar ? 100 / 0.36 : making.motor.top * 0.9
  let reached = false
  for (let k = 0; k < Math.round(25 / DT); k++) {
    const s = h.step(id, 1.0, 0, 0)
    if (s.speed >= startCells) { reached = true; break }
  }
  const s0 = h.get(id)
  const x0 = s0.pos[0]
  const v0 = s0.speed
  let minUpY = 1
  let stoppedAt = NaN
  for (let k = 1; k <= Math.round(15 / DT); k++) {
    const s = h.step(id, -1.0, 0, rise)
    const up = rotateVec(s.rot, [0, 1, 0])
    minUpY = Math.min(minUpY, up[1])
    if (s.speed <= 1.0) { stoppedAt = k * DT; break }
  }
  const x1 = h.get(id).pos[0]
  // Check standstill stability for 0.5 s with no input
  let restMaxSpeed = 0
  for (let k = 0; k < 30; k++) {
    const s = h.step(id, 0, 0, 0)
    restMaxSpeed = Math.max(restMaxSpeed, Math.abs(s.speed))
  }
  const rawM = (x1 - x0) / 10
  // Normalize tiny overshoot above target speed (at most 1 frame ~0.5%) via v^2 ratio for precision reporting
  const normM = v0 > 1 ? rawM * ((startCells / v0) ** 2) : rawM
  return {
    reached,
    startKmh: startCells * 0.36,
    actualStartKmh: v0 * 0.36,
    distM: normM,
    rawDistM: rawM,
    stopTimeS: stoppedAt,
    minUpY,
    restMaxSpeed,
    broken: h.isBroken(id),
  }
}

function measureSkidpad(vehicleId) {
  // Radius chosen so each vehicle reaches its lateral grip limit rather than its top speed limit.
  const radius = vehicleId === 'scooter' ? 140 : 400
  const speeds = vehicleId === 'scooter'
    ? [85, 95, 100, 105, 110, 115, 120, 125, 135, 145]
    : [180, 190, 195, 200, 205, 210, 215, 220, 225, 235, 245, 260, 280]

  let bestLatG = 0
  let bestRadiusM = radius / 10
  let bestSpeedKmh = 0
  let bestYawLatG = 0

  for (const vTarget of speeds) {
    const h = createHarness(SKIDPAD)
    const { id } = h.spawn(vehicleId, [2500, PAD_Y + 3, 4000])
    h.settle(id, 0.8)
    const p0 = h.get(id).pos
    const cx = p0[0]
    const cz = p0[2] + radius

    let sumV = 0
    let sumR = 0
    let sumYawLatG = 0
    let samples = 0
    let maxRadErr = 0
    let ok = true
    const totalSteps = Math.round(12 / DT)
    const sampleFrom = Math.round(7 / DT)

    for (let k = 0; k < totalSteps; k++) {
      const s = h.get(id)
      const dx = s.pos[0] - cx
      const dz = s.pos[2] - cz
      const dist = Math.max(1, Math.hypot(dx, dz))
      const tx = -dz / dist
      const tz = dx / dist
      const f = rotateVec(s.rot, [1, 0, 0])
      const fLen = Math.hypot(f[0], f[2]) || 1
      const flat = [f[0] / fLen, 0, f[2] / fLen]
      const right = [-flat[2], 0, flat[0]]
      const headErr = Math.atan2(tx * right[0] + tz * right[2], tx * flat[0] + tz * flat[2])
      const radErr = dist - radius
      const turnCmd = Math.max(-1, Math.min(1, 0.35 + headErr * 2.5 + radErr * 0.018))
      const goCmd = Math.max(-0.5, Math.min(1, (vTarget - s.speed) * 0.06))
      const after = h.step(id, goCmd, turnCmd, 0)

      if (k >= sampleFrom) {
        const rNow = Math.hypot(after.pos[0] - cx, after.pos[2] - cz)
        maxRadErr = Math.max(maxRadErr, Math.abs(rNow - radius))
        const up = rotateVec(after.rot, [0, 1, 0])
        if (h.isBroken(id) || up[1] < 0.72 || after.feet < 2) {
          ok = false
          break
        }
        const vHorizM = Math.hypot(after.vel[0], after.vel[2]) / 10
        sumV += vHorizM
        sumR += rNow / 10
        sumYawLatG += (vHorizM * Math.abs(after.yawRate)) / G_M
        samples++
      }
    }

    if (ok && samples > 120 && maxRadErr < radius * 0.14) {
      const meanV = sumV / samples
      const meanR = sumR / samples
      const latG = (meanV * meanV) / meanR / G_M
      const yawLatG = sumYawLatG / samples
      if (latG > bestLatG) {
        bestLatG = latG
        bestRadiusM = meanR
        bestSpeedKmh = meanV * 3.6
        bestYawLatG = yawLatG
      }
    }
  }
  return { maxLatG: bestLatG, yawLatG: bestYawLatG, radiusM: bestRadiusM, speedKmh: bestSpeedKmh }
}

function measureHillClimb(vehicleId, grade) {
  const { boxes, rampStart, rampEnd } = buildHillBoxes(grade, 420)
  const h = createHarness(boxes)
  const { id } = h.spawn(vehicleId, [250, PAD_Y + 3, 4045])
  h.settle(id, 0.8)
  let minUpY = 1
  let minHillSpeed = Infinity
  let endSpeed = 0
  let reachedTop = false
  let minFeet = 99
  for (let k = 0; k < Math.round(14 / DT); k++) {
    const s = h.step(id, 1.0, 0, 0)
    const up = rotateVec(s.rot, [0, 1, 0])
    minUpY = Math.min(minUpY, up[1])
    if (s.pos[0] > rampStart + 60 && s.pos[0] < rampEnd - 30) {
      minHillSpeed = Math.min(minHillSpeed, s.speed)
      minFeet = Math.min(minFeet, s.feet)
    }
    if (s.pos[0] >= rampEnd + 20) {
      reachedTop = true
      endSpeed = s.speed
      break
    }
  }
  return {
    grade,
    reachedTop,
    minHillKmh: Number.isFinite(minHillSpeed) ? minHillSpeed * 0.36 : 0,
    endKmh: endSpeed * 0.36,
    minUpY,
    minFeet,
    finalX: h.get(id).pos[0],
    broken: h.isBroken(id),
  }
}

function measureTwoWheelerFullLock(vehicleId, upgrades = defaultUpgrades()) {
  const making = loadFleetVehicle(vehicleId, upgrades)
  const h = createHarness(SKIDPAD)
  const { id } = h.spawn(vehicleId, [2200, PAD_Y + 3, 4500], upgrades)
  h.settle(id, 0.8)
  for (let k = 0; k < Math.round(2.5 / DT); k++) {
    const s = h.step(id, 0.85, 0, 0)
    if (s.speed >= making.motor.top * 0.8) break
  }
  let minUpY = 1
  let minFeet = 99
  let minRolls = Infinity
  let maxYawRateRad = 0
  let totalYaw = 0
  let yawFlips = 0
  let prevSign = 0
  for (let k = 0; k < Math.round(3.0 / DT); k++) {
    const s = h.step(id, 0.8, 1.0, 0)
    const up = rotateVec(s.rot, [0, 1, 0])
    const fwd = rotateVec(s.rot, [1, 0, 0])
    const fLen = Math.hypot(fwd[0], fwd[2]) || 1
    const rolls = (s.vel[0] * fwd[0] + s.vel[2] * fwd[2]) / fLen
    minUpY = Math.min(minUpY, up[1])
    minFeet = Math.min(minFeet, s.feet)
    minRolls = Math.min(minRolls, rolls)
    maxYawRateRad = Math.max(maxYawRateRad, Math.abs(s.yawRate))
    totalYaw += s.yawRate * DT
    if (Math.abs(s.yawRate) > 0.15) {
      const sg = Math.sign(s.yawRate)
      if (prevSign !== 0 && sg !== prevSign) yawFlips++
      prevSign = sg
    }
  }
  return { minUpY, minFeet, minRolls, maxYawRateRad, totalYawRad: Math.abs(totalYaw), yawFlips, broken: h.isBroken(id) }
}

function measureTwoWheelerStability(vehicleId) {
  // 1. Full-lock turn at speed (~80% top)
  const fullLock = measureTwoWheelerFullLock(vehicleId, defaultUpgrades())

  // 2. S-turn at speed (+1 -> -1 -> 0 settle)
  const sTurn = (() => {
    const h = createHarness(SKIDPAD)
    const { id } = h.spawn(vehicleId, [1800, PAD_Y + 3, 4500])
    h.settle(id, 0.8)
    for (let k = 0; k < Math.round(2.0 / DT); k++) h.step(id, 0.85, 0, 0)
    let minUpY = 1
    let yawPosPeak = 0
    let yawNegPeak = 0
    for (let k = 0; k < Math.round(1.2 / DT); k++) {
      const s = h.step(id, 0.8, 1.0, 0)
      minUpY = Math.min(minUpY, rotateVec(s.rot, [0, 1, 0])[1])
      yawPosPeak = Math.max(yawPosPeak, Math.abs(s.yawRate))
    }
    for (let k = 0; k < Math.round(1.2 / DT); k++) {
      const s = h.step(id, 0.8, -1.0, 0)
      minUpY = Math.min(minUpY, rotateVec(s.rot, [0, 1, 0])[1])
      yawNegPeak = Math.max(yawNegPeak, Math.abs(s.yawRate))
    }
    let settleYawRate = 0
    for (let k = 0; k < Math.round(1.0 / DT); k++) {
      const s = h.step(id, 0.6, 0.0, 0)
      minUpY = Math.min(minUpY, rotateVec(s.rot, [0, 1, 0])[1])
      settleYawRate = Math.abs(s.yawRate)
    }
    return { minUpY, yawPosPeak, yawNegPeak, settleYawRate, broken: h.isBroken(id) }
  })()

  // 3. 1-cell kerb climb at cruise speed
  const kerb = (() => {
    const h = createHarness(buildKerbBoxes())
    const { id } = h.spawn(vehicleId, [120, PAD_Y + 3, 4045])
    h.settle(id, 0.8)
    let minUpY = 1
    let cleared = false
    let maxRollRad = 0
    for (let k = 0; k < Math.round(6.0 / DT); k++) {
      const s = h.step(id, 0.65, 0, 0)
      const up = rotateVec(s.rot, [0, 1, 0])
      minUpY = Math.min(minUpY, up[1])
      const fwd = rotateVec(s.rot, [1, 0, 0])
      const fLen = Math.hypot(fwd[0], fwd[2]) || 1
      const right = [-fwd[2] / fLen, 0, fwd[0] / fLen]
      maxRollRad = Math.max(maxRollRad, Math.asin(Math.min(1, Math.abs(up[0] * right[0] + up[2] * right[2]))))
      if (s.pos[0] > 600 && s.pos[1] > PAD_Y + 1) cleared = true
    }
    const endPos = h.get(id).pos
    return { cleared, minUpY, maxRollRad, endY: endPos[1], broken: h.isBroken(id) }
  })()

  return { fullLock, sTurn, kerb }
}

const VEHICLES = ['scooter', 'saloon', 'patrol']
const results = {}

console.log('Delivery Scooter & core fleet Wasm handling & stability measurements:')
console.log('| Vehicle | Feet | Grip | Power | Top (param) | Accel | Brake (m) | Brake+HB (m) | Meas Top (km/h) | Skidpad (g @ R) | 15% Hill (km/h) | 20% Hill (km/h) |')
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')

for (const id of VEHICLES) {
  const def = getVehicleDef(id)
  const accel = measureAccelAndTop(id)
  const brake = measureBraking(id, 0)
  const brakeHb = measureBraking(id, 1)
  const skid = measureSkidpad(id)
  const hill15 = measureHillClimb(id, 0.15)
  const hill20 = measureHillClimb(id, 0.20)
  const twoW = id === 'scooter' ? measureTwoWheelerStability(id) : null
  const m = accel.making.motor
  results[id] = { def, accel, brake, brakeHb, skid, hill15, hill20, twoW }

  const accelCol = id === 'scooter'
    ? `${accel.tTarget.toFixed(2)}s (90%)`
    : `${accel.tTarget.toFixed(2)}s (0-100)`
  const brakeCol = `${brake.distM.toFixed(1)} (${brake.startKmh.toFixed(0)}->0)`
  console.log(
    `| ${id} | ${m.feet.length} | ${m.grip.toFixed(2)} | ${m.power} | ${m.top} | ${accelCol} | ${brakeCol} | ${brakeHb.distM.toFixed(1)} | ${accel.topKmh.toFixed(1)} | ${skid.maxLatG.toFixed(2)}g @ ${skid.radiusM.toFixed(0)}m | ${hill15.reachedTop ? hill15.minHillKmh.toFixed(1) : 'STALL'} | ${hill20.reachedTop ? hill20.minHillKmh.toFixed(1) : 'STALL'} |`,
  )
}

{
  const id = 'scooter'
  const { twoW, accel, brake } = results[id]
  console.log(
    `  2-wheeler ${id}: straight(minUpY=${accel.minUpY.toFixed(3)}, maxZ=${accel.maxAbsZ.toFixed(2)}, roll=${(accel.maxRollRad * 57.3).toFixed(1)}°)`
    + ` fullLock(minUpY=${twoW.fullLock.minUpY.toFixed(3)}, feet>=${twoW.fullLock.minFeet}, minFwd=${twoW.fullLock.minRolls.toFixed(1)}, maxYaw=${(twoW.fullLock.maxYawRateRad * 57.3).toFixed(0)}°/s, yaw=${twoW.fullLock.totalYawRad.toFixed(2)}rad, flips=${twoW.fullLock.yawFlips})`
    + ` sTurn(minUpY=${twoW.sTurn.minUpY.toFixed(3)}, settleYaw=${twoW.sTurn.settleYawRate.toFixed(2)})`
    + ` brake(minUpY=${brake.minUpY.toFixed(3)}, restSpd=${brake.restMaxSpeed.toFixed(2)})`
    + ` kerb(cleared=${twoW.kerb.cleared}, minUpY=${twoW.kerb.minUpY.toFixed(3)}, roll=${(twoW.kerb.maxRollRad * 57.3).toFixed(1)}°)`,
  )
}

const ALL_MAX_UPGRADES = {
  lighting: 'cyber',
  cargoRack: 2,
  pizzaWarmer: 1,
  liquidMount: 1,
  fragileShock: 2,
}
const TWO_WHEELER_VARIANTS = [
  { label: 'scooter cargoRack:1', id: 'scooter', upgrades: { ...defaultUpgrades(), cargoRack: 1 } },
  { label: 'scooter cargoRack:2', id: 'scooter', upgrades: { ...defaultUpgrades(), cargoRack: 2 } },
  { label: 'scooter allMax', id: 'scooter', upgrades: ALL_MAX_UPGRADES, checkStraight: true },
]
const variantResults = []
console.log('\nUpgraded Delivery Scooter stability:')
console.log('| Variant | minUpY | minFeet | minFwd (c/s) | maxYaw (°/s) | totalYaw (rad) | flips | straight maxZ | straight roll (°) |')
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
for (const v of TWO_WHEELER_VARIANTS) {
  const fullLock = measureTwoWheelerFullLock(v.id, v.upgrades)
  const straight = v.checkStraight ? measureAccelAndTop(v.id, v.upgrades) : null
  variantResults.push({ ...v, fullLock, straight })
  console.log(
    `| ${v.label} | ${fullLock.minUpY.toFixed(3)} | ${fullLock.minFeet} | ${fullLock.minRolls.toFixed(1)} | ${(fullLock.maxYawRateRad * 57.3).toFixed(1)} | ${fullLock.totalYawRad.toFixed(2)} | ${fullLock.yawFlips} | ${straight ? straight.maxAbsZ.toFixed(3) : '-'} | ${straight ? (straight.maxRollRad * 57.3).toFixed(2) : '-'} |`,
  )
}

if (reportOnly) {
  console.log('fleet-handling: report-only complete')
  process.exit(0)
}

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

console.log('\nChecks:')

// 1. Grip hierarchy: scooter < cars (parameter & measured lateral g)
const scooterGrip = results.scooter.accel.making.motor.grip
const saloonGrip = results.saloon.accel.making.motor.grip
const scooterLatG = results.scooter.skid.maxLatG
const saloonLatG = results.saloon.skid.maxLatG
check(
  scooterGrip < saloonGrip,
  `motor grip hierarchy scooter < saloon (${scooterGrip.toFixed(2)} < ${saloonGrip.toFixed(2)})`,
)
check(
  scooterLatG > 0.5 && scooterLatG < saloonLatG,
  `measured skidpad lateral g hierarchy scooter < saloon (${scooterLatG.toFixed(2)} < ${saloonLatG.toFixed(2)} g)`,
)

// 2. Core fleet car acceleration, braking, and top speed
{
  const s = results.saloon
  const p = results.patrol
  check(
    Number.isFinite(s.accel.tTarget) && s.accel.tTarget > 2.5 && s.accel.tTarget < 10.0,
    `saloon 0-100 km/h brisk (${s.accel.tTarget.toFixed(2)} s)`,
  )
  check(
    Number.isFinite(p.accel.tTarget) && p.accel.tTarget > 1.8 && p.accel.tTarget < 6.0 && p.accel.topKmh > s.accel.topKmh + 30,
    `patrol hits 0-100 km/h briskly (${p.accel.tTarget.toFixed(2)} s) and outruns saloon on top speed (${p.accel.topKmh.toFixed(1)} vs ${s.accel.topKmh.toFixed(1)} km/h)`,
  )
  check(
    s.brake.reached && Number.isFinite(s.brake.stopTimeS) && !s.brake.broken && s.brake.distM >= 25.0 && s.brake.distM <= 50.0,
    `saloon 100-0 km/h stops cleanly (${s.brake.distM.toFixed(2)} m in ${s.brake.stopTimeS.toFixed(2)} s)`,
  )
  check(
    p.brake.reached && Number.isFinite(p.brake.stopTimeS) && !p.brake.broken && p.brake.distM >= 25.0 && p.brake.distM <= 50.0,
    `patrol 100-0 km/h stops cleanly (${p.brake.distM.toFixed(2)} m in ${p.brake.stopTimeS.toFixed(2)} s)`,
  )
}

// 3. Scooter speed, braking, and 2-foot centerline layout
{
  const id = 'scooter'
  const r = results[id]
  const m = r.accel.making.motor
  const [, , bd] = r.accel.making.size
  const centerZ = bd * 0.5
  const feetCentered = m.feet.length === 2
    && m.feet.every((f) => Math.abs(f.at[2] - centerZ) < 1e-4)
    && !m.feet[0].steers && m.feet[1].steers
  check(
    feetCentered,
    `${id} has 2 centerline feet (count=${m.feet.length}, z=[${m.feet.map((f) => f.at[2]).join(',')}], bd/2=${centerZ})`,
  )
  check(
    r.accel.topKmh >= 50 && r.accel.topKmh <= 62,
    `${id} flat top speed in 50-62 km/h (got ${r.accel.topKmh.toFixed(1)} km/h)`,
  )
  check(
    Number.isFinite(r.accel.tTarget) && r.accel.tTarget > 1.0 && r.accel.tTarget < 10.0,
    `${id} reaches 90% top briskly (${r.accel.tTarget.toFixed(2)} s)`,
  )
  check(
    r.brake.reached && Number.isFinite(r.brake.stopTimeS) && !r.brake.broken && r.brake.distM > 5.0 && r.brake.distM < 35.0 && r.brake.minUpY > 0.85 && r.brake.restMaxSpeed < 0.5,
    `${id} brakes cleanly to standstill (${r.brake.distM.toFixed(1)} m, minUpY=${r.brake.minUpY.toFixed(3)}, restSpd=${r.brake.restMaxSpeed.toFixed(2)})`,
  )
  check(
    r.accel.minUpY > 0.92 && r.accel.maxAbsZ < 4.0 && !r.accel.broken,
    `${id} straight-line acceleration stays upright & straight (minUpY=${r.accel.minUpY.toFixed(3)}, maxZ=${r.accel.maxAbsZ.toFixed(2)})`,
  )
  check(
    !r.twoW.fullLock.broken && r.twoW.fullLock.minUpY > 0.85 && r.twoW.fullLock.minFeet === 2 && r.twoW.fullLock.minRolls > 20 && r.twoW.fullLock.maxYawRateRad < 4.5 && r.twoW.fullLock.totalYawRad > 1.0 && r.twoW.fullLock.yawFlips === 0,
    `${id} full-lock turn at speed stays upright & grounded (minUpY=${r.twoW.fullLock.minUpY.toFixed(3)}, feet>=${r.twoW.fullLock.minFeet}, minFwd=${r.twoW.fullLock.minRolls.toFixed(1)}, maxYaw=${(r.twoW.fullLock.maxYawRateRad * 57.3).toFixed(0)}°/s, yaw=${r.twoW.fullLock.totalYawRad.toFixed(2)} rad, flips=${r.twoW.fullLock.yawFlips})`,
  )
  check(
    !r.twoW.sTurn.broken && r.twoW.sTurn.minUpY > 0.85 && r.twoW.sTurn.yawPosPeak > 0.5 && r.twoW.sTurn.yawNegPeak > 0.5 && r.twoW.sTurn.settleYawRate < 0.25,
    `${id} S-turn transitions and settles smoothly (minUpY=${r.twoW.sTurn.minUpY.toFixed(3)}, settleYaw=${r.twoW.sTurn.settleYawRate.toFixed(2)})`,
  )
  check(
    !r.twoW.kerb.broken && r.twoW.kerb.cleared && r.twoW.kerb.minUpY > 0.82,
    `${id} climbs 1-cell kerb without tipping or breaking (cleared=${r.twoW.kerb.cleared}, minUpY=${r.twoW.kerb.minUpY.toFixed(3)})`,
  )
}

// 4. All vehicles match their motor `top`, brake+handbrake does not worsen stop, and climb 15% & 20% SF hills
for (const id of VEHICLES) {
  const r = results[id]
  const m = r.accel.making.motor
  const paramKmh = m.top * 0.36
  check(
    Math.abs(r.accel.topKmh - paramKmh) <= Math.max(4, paramKmh * 0.05),
    `${id} measured top (${r.accel.topKmh.toFixed(1)} km/h) matches motor.top (${paramKmh.toFixed(1)} km/h)`,
  )
  check(
    Number.isFinite(r.brakeHb.stopTimeS) && !r.brakeHb.broken && r.brakeHb.distM <= r.brake.distM + 0.5,
    `${id} brake+handbrake (${r.brakeHb.distM.toFixed(1)} m) stops no worse than service brake (${r.brake.distM.toFixed(1)} m)`,
  )
  check(
    !r.hill15.broken && r.hill15.reachedTop && r.hill15.minUpY > 0.85 && r.hill15.minHillKmh >= 15,
    `${id} climbs 15% SF hill cleanly (min=${r.hill15.minHillKmh.toFixed(1)} km/h, minUpY=${r.hill15.minUpY.toFixed(3)})`,
  )
  check(
    !r.hill20.broken && r.hill20.reachedTop && r.hill20.minUpY > 0.80 && r.hill20.minHillKmh >= 10,
    `${id} climbs 20% SF hill cleanly (min=${r.hill20.minHillKmh.toFixed(1)} km/h, minUpY=${r.hill20.minUpY.toFixed(3)})`,
  )
}

// 5. Upgraded Delivery Scooter: full-lock cornering stability (zero spinout / reversal) and centered allMax COM
for (const v of variantResults) {
  const fl = v.fullLock
  check(
    !fl.broken && fl.minUpY > 0.85 && fl.minFeet === 2 && fl.minRolls > 20 && fl.maxYawRateRad < 4.5 && fl.totalYawRad > 1.0 && fl.yawFlips === 0,
    `${v.label} full-lock turn stays stable with zero spinout (minUpY=${fl.minUpY.toFixed(3)}, minFwd=${fl.minRolls.toFixed(1)}, maxYaw=${(fl.maxYawRateRad * 57.3).toFixed(0)}°/s, flips=${fl.yawFlips})`,
  )
  if (v.straight) {
    const rollDeg = v.straight.maxRollRad * 57.3
    check(
      !v.straight.broken && v.straight.maxAbsZ < 0.2 && rollDeg < 0.5,
      `${v.label} straight-line accel has centered COM (maxZ=${v.straight.maxAbsZ.toFixed(3)} < 0.2, roll=${rollDeg.toFixed(2)}° < 0.5°)`,
    )
  }
}

// 6. Cars still have 4 feet
for (const id of ['saloon', 'patrol']) {
  const m = results[id].accel.making.motor
  check(m.feet.length === 4, `${id} keeps 4 wheel feet (${m.feet.length})`)
}

// 7. A normal steering input must turn the car without starting a drift (#1816).
// Measure chassis vs travel direction throughout, including after centering with
// the gas still down. A steady circle or peak yaw alone misses runaway oversteer.
function poweredTurn(car, kmh, turn, frames, { handbrakeFrames = 0, rain = 0, boost = false } = {}) {
  const h = createHarness(SKIDPAD, rain)
  const { id } = h.spawn(car, [1800, PAD_Y + 3, 4000])
  let s = h.settle(id)
  for (let i = 0; i < 600 && s.speed * 0.36 < kmh; i++) s = h.step(id, 1)
  if (!(s.speed * 0.36 >= kmh)) throw new Error(`${car} failed to reach ${kmh} km/h`)
  const deg = 180 / Math.PI
  let peak = 0, slip = 0, heading = 0
  const exitFrames = handbrakeFrames ? 60 : 30
  for (let i = 0; i < frames + exitFrames; i++) {
    s = h.step(id, 1, i < frames ? turn : 0, i < handbrakeFrames ? 1 : 0, boost)
    if (boost && !s.boosting) throw new Error(`${car} lost boost during the highway test at frame ${i}`)
    const [x, , z] = rotateVec(s.rot, [1, 0, 0])
    const [vx, , vz] = s.vel
    slip = Math.abs(Math.atan2(x * vz - z * vx, x * vx + z * vz)) * deg
    peak = Math.max(peak, slip)
    heading += s.yawRate * DT * deg * Math.sign(turn)
  }
  const yaw = Math.abs(s.yawRate) * deg
  const settled = !h.isBroken(id) && s.feet === 4 && s.speed * 0.36 > kmh / 2 && slip < 3 && yaw < 6
  const note = `${car} ${kmh} km/h steer ${turn}, peak ${peak.toFixed(1)}°, heading ${heading.toFixed(1)}°, exit ${slip.toFixed(1)}° at ${yaw.toFixed(1)}°/s`
  return { peak, heading, settled, note }
}

for (const car of ['saloon', 'patrol', 'furia', 'suv', 'steiner', 'polygon', 'adler', 'paymo', 'pious', 'hoshi_wrt']) {
  // Stay below the game's drift threshold (~10°). A key tap corrects a lane,
  // a sustained input must still make the bend and half stick must be useful.
  for (const [kmh, turn, frames, min, max] of [
    [80, 1, 12, 3, 12], [80, 0.5, 60, 10, 24], [60, -1, 60, 25, 50], [100, 1, 60, 15, 35],
  ]) {
    const r = poweredTurn(car, kmh, turn, frames)
    check(r.settled && r.peak < 9 && r.heading >= min && r.heading <= max, `powered turn: ${r.note}`)
  }
}
// Small sideslip can hide sustained yaw after release at highway speeds.
for (const car of ['furia', 'patrol', 'adler', 'steiner', 'polygon', 'hoshi_wrt']) {
  for (const boost of [false, true]) {
    const r = poweredTurn(car, boost ? 120 : 150, 1, 60, { boost })
    check(r.settled && r.peak < 9 && r.heading > 8 && r.heading < 25,
      `highway release${boost ? ' with boost' : ''}: ${r.note}`)
  }
}
const wet = poweredTurn('furia', 100, 1, 60, { rain: 1 })
const dry = poweredTurn('furia', 100, 1, 60)
check(wet.settled && wet.peak < 10 && wet.heading > 5 && wet.heading < dry.heading, `rain widens the turn: ${wet.note}`)
const slide = poweredTurn('furia', 80, 1, 45, { handbrakeFrames: 15 })
check(slide.settled && slide.peak > 15 && slide.peak < 40, `handbrake tap starts a recoverable slide: ${slide.note}`)

if (failures.length) {
  console.error(`\nFAILED (${failures.length})\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nfleet-handling: ok')
process.exit(0)

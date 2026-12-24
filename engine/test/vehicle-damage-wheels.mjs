// Verification for vehicle-agnostic wheel buckling, suspension collapse, asphalt scrape sparks &
// detached rolling GLB wheel binding (`engine/page/vehicle-damage-wheels.ts`, #2187).
// Runs headlessly with zero DOM/WebGPU/`.cache` dependencies across multiple sculpted vehicle manifests.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  decodeSculptedGlb,
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_PART_ID,
} from '../page/sculpted-car-decode.ts'
import { sculptedCarFit, VALOR_DUELIST_MANIFEST } from '../page/sculpted-car-manifest.ts'
import {
  fillSculptedRig,
  pivotBoneMatrix,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
} from '../page/sculpted-car-rig.ts'
import { huskModelMatrix, transformPoint } from '../page/husk-car.ts'
import { detachedWheelCornersFromFeet, SCULPTED_WHEELS } from '../page/vehicle-damage-map.ts'
import { createDamageEffects } from '../page/sculpted-car-runtime/effects.ts'
import {
  applyWheelBuckleToRigBones,
  cellsPerSecToMps,
  collectVehicleWheelSparks,
  computeAllWheelDamageKinematicsInto,
  computeWheelDamageKinematics,
  computeWheelDamageKinematicsInto,
  createWheelDamageKinematics,
  DETACHED_WHEEL_DEFAULT_MATCH_WINDOW,
  DetachedWheelTracker,
  detachedWheelVisiblePartRanges,
  detachedWheelVisiblePartRangesInto,
  isWheelSizedPiece,
  kmhToMps,
  SCULPTED_WHEEL_POSE_PREV_OFFSET,
  WHEEL_BUCKLE_HEALTH_THRESHOLD,
  WHEEL_DETACHED_COLLAPSE_M,
  WHEEL_DETACHED_HUB_CAMBER_RAD,
  WHEEL_MAX_CAMBER_RAD,
  WHEEL_MAX_COLLAPSE_M,
  WHEEL_MAX_FRONT_TOE_RAD,
  WHEEL_MAX_REAR_TOE_RAD,
  WHEEL_MAX_TOTAL_TILT_RAD,
  WHEEL_MAX_WOBBLE_RAD,
  WHEEL_MIN_HUB_HEIGHT_M,
  WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD,
  WHEEL_SPARK_MIN_SPEED_MPS,
  wheelHealthByCornerFromFeet,
  wheelSparkAnchorWorld,
  writeDetachedWheelMatrix,
} from '../page/vehicle-damage-wheels.ts'

const ok = (name) => console.log(`  ok   ${name}`)

function makeRig({ splitRotors = true, presentWheels = true, pivots } = {}) {
  const wheelPivots = pivots ?? [
    [1.554, 0.36, -0.81],
    [1.554, 0.36, 0.81],
    [-1.397, 0.36, -0.81],
    [-1.397, 0.36, 0.81],
  ]
  const rig = Array.from({ length: SCULPTED_BONE_COUNT }, (_, index) => ({
    index,
    name: `Bone_${index}`,
    pivot: [0, 0, 0],
    axis: [0, 1, 0],
    openRadians: 0,
    present: index === 0,
  }))
  for (let c = 0; c < 4; c++) {
    const fixedIdx = SCULPTED_BONE.WHEEL_FL + c * 2
    const rollIdx = fixedIdx + 1
    const rotorIdx = SCULPTED_BONE.ROTOR_FL + c
    rig[fixedIdx] = { index: fixedIdx, name: `Wheel_${c}`, pivot: wheelPivots[c], axis: [0, 1, 0], openRadians: 0, present: presentWheels }
    rig[rollIdx] = { index: rollIdx, name: `Wheel_${c}_Roll`, pivot: wheelPivots[c], axis: [0, 0, -1], openRadians: 0, present: presentWheels }
    rig[rotorIdx] = { index: rotorIdx, name: `Rotor_${c}`, pivot: wheelPivots[c], axis: [0, 0, -1], openRadians: 0, present: presentWheels && splitRotors }
  }
  return rig
}

function makeCarRoot(manifest, pos = [120, 4, 48], rot = [0, 0, 0, 1], origin = [0, 0, 0]) {
  const fit = sculptedCarFit(manifest)
  const root = new Float64Array(16)
  huskModelMatrix(root, { pos, rot, off: [24, 0, 10.5], size: [48, 14, 21] }, origin)
  for (let i = 0; i < 12; i++) root[i] *= fit.fineCellsPerMeter
  return { root, fit }
}

function matDet3(m, at = 0) {
  const a = m[at + 0], b = m[at + 4], c = m[at + 8]
  const d = m[at + 1], e = m[at + 5], f = m[at + 9]
  const g = m[at + 2], h = m[at + 6], i = m[at + 10]
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
}

function isZeroMat(buf, boneIdx, baseOffset = 0) {
  const start = baseOffset + boneIdx * 16
  for (let i = 0; i < 16; i++) if (buf[start + i] !== 0) return false
  return true
}

function packGlb(gltfJson, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson))
  const jsonPad = (4 - (jsonBytes.length & 3)) & 3
  const binPad = (4 - (binBytes.length & 3)) & 3
  const jsonLen = jsonBytes.length + jsonPad
  const binLen = binBytes.length + binPad
  const total = 12 + 8 + jsonLen + 8 + binLen
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  const u8 = new Uint8Array(out)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLen, true)
  view.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytes, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.length + i] = 0x20
  const binStart = 20 + jsonLen
  view.setUint32(binStart, binLen, true)
  view.setUint32(binStart + 4, 0x004e4942, true)
  u8.set(binBytes, binStart + 8)
  return out
}

function buildMinimalSplitWheelGlb() {
  const pos = new Float32Array([0, 0, 0, 0.3, 0, 0, 0, 0.3, 0])
  const nor = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  const uv = new Float32Array([0, 0, 1, 0, 0, 1])
  const idx = new Uint16Array([0, 1, 2])
  const pad = (n) => (4 - (n & 3)) & 3
  const parts = [
    new Uint8Array(pos.buffer),
    new Uint8Array(nor.buffer),
    new Uint8Array(uv.buffer),
    new Uint8Array(idx.buffer),
  ]
  const bufferViews = []
  let byteOffset = 0
  const chunks = []
  for (const p of parts) {
    const k = pad(byteOffset)
    if (k) { chunks.push(new Uint8Array(k)); byteOffset += k }
    bufferViews.push({ buffer: 0, byteOffset, byteLength: p.byteLength })
    chunks.push(p)
    byteOffset += p.byteLength
  }
  const binBytes = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBytes.set(c, off); off += c.length }

  const accessors = [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
    { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
  ]
  const prim = { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }
  const nodes = []
  const addNode = (n) => { const id = nodes.length; nodes.push(n); return id }
  const bodyNode = addNode({ name: 'Paint_BODY', mesh: 0, extras: { partId: SCULPTED_PART_ID.BODY } })
  const wheelChildren = []
  const defs = [
    ['FL', [1.45, 0.34, -0.78]],
    ['FR', [1.45, 0.34, 0.78]],
    ['RL', [-1.35, 0.34, -0.78]],
    ['RR', [-1.35, 0.34, 0.78]],
  ]
  for (const [c, t] of defs) {
    const tire = addNode({ name: `${c} | Tire`, mesh: 0, extras: { role: 'tire', spins: true } })
    const rim = addNode({ name: `${c} | Forging`, mesh: 0, extras: { role: 'alloy', spins: true } })
    const brake = addNode({ name: `${c} | Brake`, mesh: 0, extras: { role: 'fixed', spins: false } })
    const rotorMesh = addNode({ name: `${c} | Rotor`, mesh: 0, extras: { role: 'rotor', spins: true, detachableWithWheel: false } })
    const fixedGroup = addNode({ name: `${c}_Fixed`, children: [brake], extras: { detachableWithWheel: false } })
    const rollGroup = addNode({ name: `${c}_Roll`, children: [rim, tire], extras: { detachableWithWheel: true } })
    const rotorGroup = addNode({ name: `${c}_Rotor`, children: [rotorMesh], extras: { role: 'rotor_hub', spins: true, detachableWithWheel: false } })
    wheelChildren.push(addNode({ name: `Wheel_${c}`, translation: t, children: [rollGroup, fixedGroup, rotorGroup], extras: { corner: c } }))
  }
  const rootNodes = [
    addNode({ name: 'Exterior', children: [bodyNode] }),
    addNode({ name: 'Wheels', children: wheelChildren }),
  ]
  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'CompactTestSedan', nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes: [{ name: 'SharedMesh', primitives: [prim] }],
    materials: [{ name: 'Mat', pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1], roughnessFactor: 0.4, metallicFactor: 0.5 } }],
    nodes,
  }, binBytes)
}

// ── 1. Intact fast path (`wheel_health >= 0.85` -> exact zero deformation) ───
{
  assert.equal(SCULPTED_WHEEL_POSE_PREV_OFFSET, SCULPTED_POSE_LAYOUT.PREV_OFFSET, 'default prevOffset matches SCULPTED_POSE_LAYOUT.PREV_OFFSET')
  assert.ok(WHEEL_MAX_CAMBER_RAD + WHEEL_MAX_WOBBLE_RAD <= WHEEL_MAX_TOTAL_TILT_RAD + 1e-12, 'combined camber + wobble respects fender clearance cap')

  for (const health of [1.0, 0.96, 0.8501, WHEEL_BUCKLE_HEALTH_THRESHOLD]) {
    for (let c = 0; c < 4; c++) {
      const k = computeWheelDamageKinematics({
        cornerIdx: c,
        wheelHealth: health,
        detachedWheels: 0,
        rollRad: 1.73 + c,
        speedMps: 45,
        pivot: [1.5, 0.36, c & 1 ? 0.8 : -0.8],
      })
      assert.equal(k.active, false, `health=${health} corner=${c} must take intact fast path`)
      assert.equal(k.detached, false)
      assert.equal(k.severity, 0)
      assert.equal(k.camberRad, 0)
      assert.equal(k.toeRad, 0)
      assert.equal(k.wobbleAmpRad, 0)
      assert.equal(k.wobblePitch, 0)
      assert.equal(k.wobbleYaw, 0)
      assert.equal(k.collapseOffsetM, 0)
      assert.equal(k.hubDropM, 0)
      assert.equal(k.sparkIntensity, 0)
      assert.equal(k.sparkRate, 0)
      assert.deepEqual(k.sparkAnchorLocal, [0, 0, 0])
    }
  }

  // Exact bit-level parity against `sculpted-car-rig.ts` `pivotBoneMatrix` / `fillSculptedRig` when intact.
  const rig = makeRig({ splitRotors: true })
  const { root, fit } = makeCarRoot(VALOR_DUELIST_MANIFEST, [80, 5, 32], [0, 0.258819, 0, 0.9659258])
  const poseBuckle = new Float32Array(SCULPTED_POSE_WORDS)
  const poseRef = new Float32Array(SCULPTED_POSE_WORDS)
  const wheelStates = [
    { susp: 0.4, steer: 0.35, roll: 1.2, detached: false },
    { susp: -0.2, steer: 0.35, roll: 1.2, detached: false },
    { susp: 0.1, steer: 0.0, roll: 1.2, detached: false },
    { susp: 0.0, steer: 0.0, roll: 1.2, detached: false },
  ]
  const intactKin = createWheelDamageKinematics()
  for (let c = 0; c < 4; c++) {
    const fixedIdx = SCULPTED_BONE.WHEEL_FL + c * 2
    const rollIdx = fixedIdx + 1
    const rotorIdx = SCULPTED_BONE.ROTOR_FL + c
    const ws = wheelStates[c]
    computeWheelDamageKinematicsInto(intactKin, {
      cornerIdx: c,
      wheelHealth: 0.92,
      detachedWheels: 0,
      rollRad: ws.roll,
      speedMps: 20,
      pivot: rig[fixedIdx].pivot,
    })
    assert.equal(
      applyWheelBuckleToRigBones(poseBuckle, 0, root, rig, c, { ...ws, cellsPerMeter: fit.cellsPerMeter }, intactKin),
      true,
    )
    const suspM = ws.susp / fit.cellsPerMeter
    pivotBoneMatrix(poseRef, 16 * fixedIdx, root, rig[fixedIdx].pivot, [0, 1, 0], -ws.steer, suspM)
    pivotBoneMatrix(poseRef, 16 * rollIdx, root, rig[fixedIdx].pivot, [0, 1, 0], -ws.steer, suspM, ws.roll)
    pivotBoneMatrix(poseRef, 16 * rotorIdx, root, rig[fixedIdx].pivot, [0, 1, 0], -ws.steer, suspM, ws.roll)
    for (const bIdx of [fixedIdx, rollIdx, rotorIdx]) {
      for (let k = 0; k < 16; k++) {
        assert.ok(
          Math.abs(poseBuckle[bIdx * 16 + k] - poseRef[bIdx * 16 + k]) < 1e-5,
          `intact corner ${c} bone ${bIdx}[${k}] must match pivotBoneMatrix identically`,
        )
      }
    }
  }
  ok('intact fast path (health >= 0.85 -> exact zero buckle/wobble/sparks & exact pivotBoneMatrix parity)')
}

// ── 2. Monotonic curves, road-plane clearance, fender cap, wobble oscillation & NaN safety ──
{
  const healthSamples = [0.84, 0.75, 0.60, 0.45, 0.30, 0.15, 0.05, 0.01]
  const rig = makeRig({ splitRotors: true })
  const { root } = makeCarRoot(VALOR_DUELIST_MANIFEST, [0, 0, 0], [0, 0, 0, 1])
  const pose = new Float32Array(SCULPTED_POSE_WORDS)

  for (let c = 0; c < 4; c++) {
    const fixedIdx = SCULPTED_BONE.WHEEL_FL + c * 2
    const rollIdx = fixedIdx + 1
    const pivot = rig[fixedIdx].pivot
    const radius = pivot[1]
    const maxToe = c < 2 ? WHEEL_MAX_FRONT_TOE_RAD : WHEEL_MAX_REAR_TOE_RAD
    let prev = null
    for (const h of healthSamples) {
      const k = computeWheelDamageKinematics({
        cornerIdx: c,
        wheelHealth: h,
        detachedWheels: 0,
        rollRad: 0.7,
        speedMps: 14,
        pivot,
      })
      assert.equal(k.active, true)
      assert.equal(k.detached, false)
      for (const val of [
        k.severity, k.camberRad, k.toeRad, k.wobbleAmpRad, k.wobblePitch, k.wobbleYaw,
        k.collapseOffsetM, k.hubDropM, k.sparkIntensity, k.sparkRate,
        k.sparkAnchorLocal[0], k.sparkAnchorLocal[1], k.sparkAnchorLocal[2],
      ]) {
        assert.equal(Number.isFinite(val), true, `non-finite value at corner=${c} health=${h}`)
      }
      assert.ok(k.camberRad > 0 && k.camberRad <= WHEEL_MAX_CAMBER_RAD, `camberRad capped safely: ${k.camberRad}`)
      assert.ok(k.camberRad + k.wobbleAmpRad <= WHEEL_MAX_TOTAL_TILT_RAD + 1e-12, `camber + wobble stays within fender cap`)
      assert.ok(k.toeRad > 0 && k.toeRad <= maxToe, `toeRad capped safely: ${k.toeRad}`)
      assert.ok(k.wobbleAmpRad > 0 && k.wobbleAmpRad <= WHEEL_MAX_WOBBLE_RAD, `wobbleAmpRad capped: ${k.wobbleAmpRad}`)
      assert.ok(k.collapseOffsetM > 0 && k.collapseOffsetM <= WHEEL_MAX_COLLAPSE_M, `collapse capped: ${k.collapseOffsetM}`)
      assert.ok(k.hubDropM >= 0 && k.hubDropM <= k.collapseOffsetM, `hubDropM bounded by collapseOffsetM`)
      assert.ok(
        Math.abs(Math.hypot(k.wobblePitch, k.wobbleYaw) - k.wobbleAmpRad) < 1e-12,
        'wobblePitch/wobbleYaw trace exact circular nutation cone of radius wobbleAmpRad',
      )
      if (prev) {
        assert.ok(k.severity > prev.severity, `severity monotonic at h=${h}`)
        assert.ok(k.camberRad > prev.camberRad, `camberRad monotonic at h=${h}`)
        assert.ok(k.toeRad > prev.toeRad, `toeRad monotonic at h=${h}`)
        assert.ok(k.wobbleAmpRad > prev.wobbleAmpRad, `wobbleAmpRad monotonic at h=${h}`)
        assert.ok(k.collapseOffsetM > prev.collapseOffsetM, `collapseOffsetM monotonic at h=${h}`)
        assert.ok(k.hubDropM >= prev.hubDropM, `hubDropM non-decreasing at h=${h}`)
      }
      prev = k

      // Verify lowest transformed tyre centerline point stays strictly on or above road plane (y >= 0) across spin!
      for (let s = 0; s < 16; s++) {
        const rollRad = (s / 16) * Math.PI * 2
        const ks = computeWheelDamageKinematics({ cornerIdx: c, wheelHealth: h, rollRad, speedMps: 14, pivot })
        applyWheelBuckleToRigBones(pose, 0, root, rig, c, { suspMeters: 0, steer: 0, roll: rollRad }, ks)
        const mRoll = pose.subarray(rollIdx * 16, rollIdx * 16 + 16)
        // Sample 16 points around the tyre circumference in the unrotated local wheel plane.
        let lowestY = Infinity
        for (let a = 0; a < 16; a++) {
          const theta = (a / 16) * Math.PI * 2
          const pt = transformPoint(mRoll, [pivot[0] + radius * Math.cos(theta), pivot[1] + radius * Math.sin(theta), pivot[2]])
          if (pt[1] < lowestY) lowestY = pt[1]
        }
        assert.ok(lowestY >= -1e-3, `attached tyre corner=${c} health=${h} roll=${rollRad.toFixed(2)} must not sink below road (lowestY=${lowestY.toFixed(4)})`)
      }
    }
  }

  // Eccentric spin wobble oscillates cleanly across a full 2*pi wheel revolution.
  let minPitch = Infinity, maxPitch = -Infinity, minYaw = Infinity, maxYaw = -Infinity
  for (let s = 0; s < 32; s++) {
    const rollRad = (s / 32) * Math.PI * 2
    const k = computeWheelDamageKinematics({ cornerIdx: 0, wheelHealth: 0.2, rollRad, speedMps: 10 })
    minPitch = Math.min(minPitch, k.wobblePitch)
    maxPitch = Math.max(maxPitch, k.wobblePitch)
    minYaw = Math.min(minYaw, k.wobbleYaw)
    maxYaw = Math.max(maxYaw, k.wobbleYaw)
  }
  assert.ok(minPitch < -0.03 && maxPitch > 0.03, 'wobblePitch oscillates symmetrically across +/- signs')
  assert.ok(minYaw < -0.03 && maxYaw > 0.03, 'wobbleYaw oscillates symmetrically across +/- signs')

  // Left/right symmetry & `steerIncludesToe: true` double-count guard.
  for (const c of [0, 1]) {
    const fixedIdx = SCULPTED_BONE.WHEEL_FL + c * 2
    const k = computeWheelDamageKinematics({ cornerIdx: c, wheelHealth: 0.15, rollRad: 0, speedMps: 0, pivot: rig[fixedIdx].pivot })
    applyWheelBuckleToRigBones(pose, 0, root, rig, c, { suspMeters: 0, steer: 0, roll: 0 }, k)
    const p = rig[fixedIdx].pivot
    const topRest = transformPoint(root, [p[0], p[1] + 0.35, p[2]])
    const topBent = transformPoint(pose.subarray(fixedIdx * 16, fixedIdx * 16 + 16), [p[0], p[1] + 0.35, p[2]])
    assert.ok(
      Math.abs(topBent[2]) < Math.abs(topRest[2]) - 0.2,
      `corner ${c} top of buckled wheel must lean inward toward centerline`,
    )
    const frontRest = transformPoint(root, [p[0] + 0.35, p[1], p[2]])
    const frontBent = transformPoint(pose.subarray(fixedIdx * 16, fixedIdx * 16 + 16), [p[0] + 0.35, p[1], p[2]])
    assert.ok(
      Math.abs(frontBent[2]) < Math.abs(frontRest[2]) - 0.1,
      `corner ${c} front of buckled wheel must toe inward toward centerline`,
    )
    // When `steerIncludesToe: true`, bent toe is NOT added on top of `steer`.
    applyWheelBuckleToRigBones(pose, 0, root, rig, c, { suspMeters: 0, steer: 0, steerIncludesToe: true, roll: 0 }, k)
    const frontNoDoubleToe = transformPoint(pose.subarray(fixedIdx * 16, fixedIdx * 16 + 16), [p[0] + 0.35, p[1], p[2]])
    assert.ok(Math.abs(frontNoDoubleToe[2] - frontRest[2]) < 1e-4, 'steerIncludesToe suppresses adding duplicate toeRad')
  }

  // Tiny wheel height safety floor prevents hub from plunging below WHEEL_MIN_HUB_HEIGHT_M.
  const kartKin = computeWheelDamageKinematics({ cornerIdx: 0, wheelHealth: 0.05, pivot: [0.8, 0.16, -0.5] })
  assert.ok(0.16 - kartKin.collapseOffsetM >= WHEEL_MIN_HUB_HEIGHT_M - 1e-6, 'collapse respects WHEEL_MIN_HUB_HEIGHT_M floor')

  // Pathological non-finite inputs produce zero NaNs or Infinities.
  const badInputs = [
    { cornerIdx: 0, wheelHealth: Number.NaN, rollRad: Number.NaN, speedMps: Number.POSITIVE_INFINITY },
    { cornerIdx: 99, wheelHealth: -5, detachedWheels: 0xff, rollRad: Number.NEGATIVE_INFINITY, speedMps: Number.NaN, pivot: [Number.NaN, 0, 0] },
    { cornerIdx: -1, wheelHealth: 42, rollRad: 0, speedMps: -999 },
  ]
  for (const inp of badInputs) {
    const k = computeWheelDamageKinematics(inp)
    assert.equal(Number.isFinite(k.camberRad), true)
    assert.equal(Number.isFinite(k.toeRad), true)
    assert.equal(Number.isFinite(k.wobblePitch), true)
    assert.equal(Number.isFinite(k.wobbleYaw), true)
    assert.equal(Number.isFinite(k.collapseOffsetM), true)
    assert.equal(Number.isFinite(k.hubDropM), true)
    assert.equal(Number.isFinite(k.sparkRate), true)
    assert.equal(k.sparkAnchorLocal.every(Number.isFinite), true)
  }
  assert.equal(cellsPerSecToMps(250), 25)
  assert.equal(cellsPerSecToMps(Number.NaN), 0)
  assert.ok(Math.abs(kmhToMps(72) - 20) < 1e-9)
  assert.equal(kmhToMps(Number.POSITIVE_INFINITY), 0)
  ok('monotonic curves, ground-safe attached tyres, fender cap, spin nutation, toe guard & NaN safety')
}

// ── 3. `*_Rotor` & `*_Fixed` preservation when `detached_wheels` hides `*_Roll` ──
{
  const rigSplit = makeRig({ splitRotors: true })
  const { root, fit } = makeCarRoot(VALOR_DUELIST_MANIFEST, [40, 2, -15], [0, 0, 0, 1])
  const baseScale3 = fit.cellsPerMeter ** 3

  for (let detachedCorner = 0; detachedCorner < 4; detachedCorner++) {
    const pose = new Float32Array(SCULPTED_POSE_WORDS)
    const health4 = [1, 1, 1, 1]
    health4[detachedCorner] = 0
    const rolls4 = [0.4, 0.8, 1.2, 1.6]
    const kin4 = [
      createWheelDamageKinematics(0),
      createWheelDamageKinematics(1),
      createWheelDamageKinematics(2),
      createWheelDamageKinematics(3),
    ]
    const activeMask = computeAllWheelDamageKinematicsInto(kin4, health4, 1 << detachedCorner, rolls4, 18, rigSplit, true)
    assert.equal(activeMask, 1 << detachedCorner, 'only detached corner is active')

    for (let c = 0; c < 4; c++) {
      const okWrite = applyWheelBuckleToRigBones(
        pose,
        0,
        root,
        rigSplit,
        c,
        { suspMeters: 0, steer: c < 2 ? 0.2 : 0, roll: rolls4[c], detached: c === detachedCorner },
        kin4[c],
      )
      assert.equal(okWrite, true)
    }

    for (let c = 0; c < 4; c++) {
      const fixedIdx = SCULPTED_BONE.WHEEL_FL + c * 2
      const rollIdx = fixedIdx + 1
      const rotorIdx = SCULPTED_BONE.ROTOR_FL + c
      if (c === detachedCorner) {
        assert.equal(isZeroMat(pose, rollIdx), true, `detached corner ${c} *_Roll bone (${rollIdx}) must zero out`)
        assert.equal(isZeroMat(pose, fixedIdx), false, `detached corner ${c} Wheel_* caliper/knuckle (${fixedIdx}) must stay visibly mounted`)
        assert.equal(isZeroMat(pose, rotorIdx), false, `detached corner ${c} *_Rotor hub brake disc (${rotorIdx}) must stay visibly mounted`)
        assert.ok(Math.abs(matDet3(pose, fixedIdx * 16) - baseScale3) / baseScale3 < 1e-4, `detached fixedBone ${fixedIdx} keeps exact +det`)
        assert.ok(Math.abs(matDet3(pose, rotorIdx * 16) - baseScale3) / baseScale3 < 1e-4, `detached rotorBone ${rotorIdx} keeps exact +det`)
        const pivot = rigSplit[fixedIdx].pivot
        const restPos = transformPoint(root, pivot)
        const collapsedPos = transformPoint(pose.subarray(fixedIdx * 16, fixedIdx * 16 + 16), pivot)
        const expectedDropCells = kin4[c].hubDropM * fit.cellsPerMeter
        assert.ok(
          Math.abs((restPos[1] - collapsedPos[1]) - expectedDropCells) < 1e-3,
          `detached corner ${c} hub drops by hubDropM === collapseOffsetM`,
        )
        // Exposed brake rotor bottom stays above road plane (`pos.y = 2`).
        const rotorR = pivot[1] * 0.52
        const rotorBot = transformPoint(pose.subarray(rotorIdx * 16, rotorIdx * 16 + 16), [pivot[0], pivot[1] - rotorR, pivot[2]])
        assert.ok(rotorBot[1] > 2, 'detached rotor bottom stays visibly above road plane')
        assert.equal(kin4[c].camberRad, WHEEL_DETACHED_HUB_CAMBER_RAD)
        assert.equal(kin4[c].collapseOffsetM, WHEEL_DETACHED_COLLAPSE_M)
        assert.equal(kin4[c].hubDropM, WHEEL_DETACHED_COLLAPSE_M)
        assert.equal(kin4[c].wobbleAmpRad, 0)
      } else {
        assert.equal(isZeroMat(pose, fixedIdx), false, `attached corner ${c} fixedBone stays visible`)
        assert.equal(isZeroMat(pose, rollIdx), false, `attached corner ${c} rollBone stays visible`)
        assert.equal(isZeroMat(pose, rotorIdx), false, `attached corner ${c} rotorBone stays visible`)
      }
    }
  }

  // Fallback pose when `wheelState.detached === true` even if `damageKinematics` still reports intact!
  const fallbackPose = new Float32Array(SCULPTED_POSE_WORDS)
  const intactKin = computeWheelDamageKinematics({ cornerIdx: 0, wheelHealth: 1.0, detachedWheels: 0 })
  applyWheelBuckleToRigBones(fallbackPose, 0, root, rigSplit, 0, { suspMeters: 0, steer: 0, roll: 0.4, detached: true }, intactKin)
  assert.equal(isZeroMat(fallbackPose, SCULPTED_BONE.WHEEL_FL_ROLL), true, 'mismatched detached wheelState blanks *_Roll')
  assert.equal(isZeroMat(fallbackPose, SCULPTED_BONE.WHEEL_FL), false, 'mismatched detached wheelState keeps Wheel_FL')
  assert.equal(isZeroMat(fallbackPose, SCULPTED_BONE.ROTOR_FL), false, 'mismatched detached wheelState keeps ROTOR_FL')
  const flPivot = rigSplit[SCULPTED_BONE.WHEEL_FL].pivot
  const flRest = transformPoint(root, flPivot)
  const flFallback = transformPoint(fallbackPose.subarray(SCULPTED_BONE.WHEEL_FL * 16, SCULPTED_BONE.WHEEL_FL * 16 + 16), flPivot)
  assert.ok(
    Math.abs((flRest[1] - flFallback[1]) - WHEEL_DETACHED_COLLAPSE_M * fit.cellsPerMeter) < 1e-3,
    'mismatched detached wheelState still applies detached hub collapse drop and camber',
  )

  // Legacy unsplit asset (`ROTOR_*` present=false): `*_Roll` and `*_Rotor` zero cleanly, `Wheel_*` stays mounted.
  const rigLegacy = makeRig({ splitRotors: false })
  const legacyPose = new Float32Array(SCULPTED_POSE_WORDS)
  const detKin = computeWheelDamageKinematics({ cornerIdx: 1, wheelHealth: 0, detached: true, speedMps: 12 })
  applyWheelBuckleToRigBones(legacyPose, 0, root, rigLegacy, 1, { suspMeters: 0, steer: 0, roll: 0.5, detached: true }, detKin)
  assert.equal(isZeroMat(legacyPose, SCULPTED_BONE.WHEEL_FR), false, 'legacy asset keeps Wheel_FR caliper mounted')
  assert.equal(isZeroMat(legacyPose, SCULPTED_BONE.WHEEL_FR_ROLL), true, 'legacy asset zeroes FR_Roll')
  assert.equal(isZeroMat(legacyPose, SCULPTED_BONE.ROTOR_FR), true, 'legacy asset zeroes absent ROTOR_FR slot')

  // Coarse LOD asset (`presentWheels=false`) copies root cleanly without NaN.
  const rigCoarse = makeRig({ presentWheels: false })
  const coarsePose = new Float32Array(SCULPTED_POSE_WORDS)
  assert.equal(applyWheelBuckleToRigBones(coarsePose, 0, root, rigCoarse, 0, null, detKin), true)
  for (let k = 0; k < 16; k++) assert.ok(Math.abs(coarsePose[SCULPTED_BONE.WHEEL_FL * 16 + k] - root[k]) < 1e-5)

  // Bounds / invalid corner guard returns false without throwing.
  assert.equal(applyWheelBuckleToRigBones(new Float32Array(16), 0, root, rigSplit, 0, null, detKin), false)
  assert.equal(applyWheelBuckleToRigBones(coarsePose, 0, root, rigSplit, 4, null, detKin), false)
  ok('*_Rotor & *_Fixed preservation on detached_wheels while *_Roll zeroes cleanly (split, fallback, legacy & coarse)')
}

// ── 4. Asphalt scrape spark emission & zero-alloc slot reuse ────────────────
{
  const rig = makeRig({ splitRotors: true })
  const { root } = makeCarRoot(VALOR_DUELIST_MANIFEST, [200, 10, 50], [0, 0, 0, 1], [100, 0, 20])
  const sparks = []

  // Intact car at highway speed -> zero sparks.
  assert.equal(collectVehicleWheelSparks(sparks, root, rig, [1, 0.9, 0.85, 1], 0, [1, 1, 1, 1], 35, true), 0)

  // Detached + severely collapsed car while STATIONARY or creeping -> zero sparks.
  assert.equal(collectVehicleWheelSparks(sparks, root, rig, [0, 0.1, 0.2, 0], 0b1001, [0, 0, 0, 0], 0, true), 0)
  assert.equal(
    collectVehicleWheelSparks(sparks, root, rig, [0, 0.1, 0.2, 0], 0b1001, [0, 0, 0, 0], WHEEL_SPARK_MIN_SPEED_MPS, true),
    0,
  )

  // Detached + collapsed car while AIRBORNE -> zero sparks.
  assert.equal(collectVehicleWheelSparks(sparks, root, rig, [0, 0.1, 0.2, 0], 0b1001, [1, 1, 1, 1], 30, false), 0)

  // Moving car with FL detached (health=0), FR mildly buckled (health=0.65 -> above spark threshold),
  // RL severely collapsed (health=0.15 -> rim scraping), RR intact (health=1.0).
  assert.ok(0.65 >= WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD && 0.15 < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD)
  const nLow = collectVehicleWheelSparks(sparks, root, rig, [0, 0.65, 0.15, 1], 1 << 0, [0.5, 0.5, 0.5, 0.5], 6, true)
  assert.equal(nLow, 2, 'only detached FL and severely collapsed RL emit sparks')
  const pooledSlot0 = sparks[0]
  const pooledSlot1 = sparks[1]
  const flLowRate = sparks[0].rate
  const rlLowRate = sparks[1].rate
  assert.equal(sparks[0].cornerIdx, 0)
  assert.equal(sparks[0].detached, true)
  assert.equal(sparks[1].cornerIdx, 2)
  assert.equal(sparks[1].detached, false)
  assert.ok(flLowRate > rlLowRate && rlLowRate > 0, 'bare detached hub sparks stronger than attached collapsed rim')

  // Verify pool stability across 2 -> 0 -> 2 transitions (zero slot discard/reallocation).
  assert.equal(collectVehicleWheelSparks(sparks, root, rig, [1, 1, 1, 1], 0, [0, 0, 0, 0], 0, true), 0)
  const nHigh = collectVehicleWheelSparks(sparks, root, rig, [0, 0.65, 0.15, 1], 1 << 0, [0.5, 0.5, 0.5, 0.5], 20, true)
  assert.equal(nHigh, 2)
  assert.equal(sparks[0], pooledSlot0, 'pooled spark slot 0 reused without reallocation')
  assert.equal(sparks[1], pooledSlot1, 'pooled spark slot 1 reused without reallocation')
  assert.ok(sparks[0].rate > flLowRate, 'detached hub spark rate rises with speed')
  assert.ok(sparks[1].rate > rlLowRate, 'collapsed rim spark rate rises with speed')
  for (let i = 0; i < nHigh; i++) {
    const s = sparks[i]
    assert.ok(s.anchorLocal[1] >= 0.01 && s.anchorLocal[1] < 0.36, `spark anchor Y near pavement: ${s.anchorLocal[1]}`)
    const checkWorld = [0, 0, 0]
    wheelSparkAnchorWorld(checkWorld, root, s.anchorLocal)
    assert.deepEqual(s.anchorWorld, checkWorld)
    assert.equal(s.anchorWorld.every(Number.isFinite), true)
  }
  ok('asphalt scrape spark emission & zero-alloc slot reuse (collapsed/detached moving > 0, stationary/intact/airborne === 0)')
}

// ── 5. DetachedWheelTracker: shape filter, match window, piece swap, transform, anchor-hop, despawn & repair ──
{
  // Unit-test wheel-size envelope (`living/vehicle.rs` `wheel_local_box`).
  assert.equal(isWheelSizedPiece({ born: { id: 1, size: [6, 6, 3] } }), true)
  assert.equal(isWheelSizedPiece({ born: { id: 2, size: [2, 7, 7] } }), true)
  assert.equal(isWheelSizedPiece({ born: { id: 3, size: [48, 14, 21] } }), false, 'rejects whole car')
  assert.equal(isWheelSizedPiece({ born: { id: 4, size: [3, 4, 20] } }), false, 'rejects long bumper')
  assert.equal(isWheelSizedPiece({ born: { id: 5, size: [16, 2, 18] } }), false, 'rejects wide hood')
  assert.equal(isWheelSizedPiece({ born: { id: 6, size: [2, 2, 2] } }), false, 'rejects tiny rubble')
  assert.equal(isWheelSizedPiece({ born: { id: 7 } }), false, 'rejects missing size')

  const sedanManifest = {
    ...VALOR_DUELIST_MANIFEST,
    id: 'compact_sedan',
    displayName: 'Compact Sedan',
    lengthMm: 4320,
    authoredLengthMeters: 4.32,
    wheelbaseMeters: 2.8,
  }
  const decoded = await decodeSculptedGlb(buildMinimalSplitWheelGlb(), { tierKind: 'hero', strictRig: false })
  const fit = sculptedCarFit(sedanManifest)
  assert.ok(Math.abs(fit.cellsPerMeter - 10) < 1e-6)

  const tracker = new DetachedWheelTracker()
  const origin0 = [64, 0, 64]
  const { root } = makeCarRoot(sedanManifest, [100, 3.4, 80], [0, 0, 0, 1], origin0)

  const flPivot = decoded.rig[SCULPTED_BONE.WHEEL_FL].pivot
  const frPivot = decoded.rig[SCULPTED_BONE.WHEEL_FR].pivot
  const rlPivot = decoded.rig[SCULPTED_BONE.WHEEL_RL].pivot
  const flWorld = transformPoint(root, flPivot).map((v, i) => v + origin0[i])
  const frWorld = transformPoint(root, frPivot).map((v, i) => v + origin0[i])
  const rlWorld = transformPoint(root, rlPivot).map((v, i) => v + origin0[i])

  // Non-wheel candidates sitting right at the detached RL corner (another car, bumper, tiny rubble, already meshDrawn wheel).
  const nearbyCar = { born: { id: 401, size: [44, 14, 20] }, pos: [...rlWorld], rot: [0, 0, 0, 1], meshDrawn: false }
  const nearbyBumper = { born: { id: 402, size: [3, 4, 20] }, pos: [...rlWorld], rot: [0, 0, 0, 1], meshDrawn: false }
  const nearbyRubble = { born: { id: 403, size: [2, 2, 2] }, pos: [...rlWorld], rot: [0, 0, 0, 1], meshDrawn: false }
  const alreadyOwned = { born: { id: 404, size: [6, 6, 3] }, pos: [...rlWorld], rot: [0, 0, 0, 1], meshDrawn: true }

  // Run DETACHED_WHEEL_DEFAULT_MATCH_WINDOW empty syncs on detached RL corner -> must reject all non-wheel bodies and auto-retire!
  for (let i = 0; i < DETACHED_WHEEL_DEFAULT_MATCH_WINDOW; i++) {
    const bound = tracker.syncCarDetachedWheels(
      90,
      1 << 2,
      root,
      decoded.rig,
      [nearbyCar, nearbyBumper, nearbyRubble, alreadyOwned],
      sedanManifest.id,
      fit.cellsPerMeter,
      origin0,
    )
    assert.equal(bound, 0, `sync ${i} must reject car/bumper/rubble/meshDrawn bodies`)
  }
  assert.equal(tracker.isCornerRetired(90, 2), true, 'unmatched detached corner auto-retires after matchWindowSyncs')
  assert.equal(nearbyCar.meshDrawn, false)
  assert.equal(nearbyBumper.meshDrawn, false)
  assert.equal(nearbyRubble.meshDrawn, false)
  // A wheel-sized chunk arriving after the match window expired must NOT be hijacked!
  const lateWheel = { born: { id: 405, size: [6, 6, 3] }, pos: [...rlWorld], rot: [0, 0, 0, 1], meshDrawn: false }
  assert.equal(
    tracker.syncCarDetachedWheels(90, 1 << 2, root, decoded.rig, [lateWheel], sedanManifest.id, fit.cellsPerMeter, origin0),
    0,
    'auto-retired corner ignores late-arriving body until repair',
  )
  assert.equal(lateWheel.meshDrawn, false)
  tracker.repairVehicle(90)

  const pieceFL = {
    born: { id: 501, size: [6, 6, 3] },
    pos: [flWorld[0] + 1.2, flWorld[1] + 0.5, flWorld[2] - 2.0],
    rot: [0, 0, 0, 1],
    meshDrawn: false,
  }
  const pieceFR = {
    born: { id: 502, size: [6, 6, 3] },
    pos: [frWorld[0] - 0.8, frWorld[1] + 0.4, frWorld[2] + 2.5],
    rot: [0, 0, 0, 1],
    meshDrawn: false,
  }
  const carBodyPiece = {
    born: { id: 77, size: [43, 14, 19] },
    pos: [100, 3.4, 80],
    rot: [0, 0, 0, 1],
    meshDrawn: true,
  }

  // Automatic sync binds BOTH FL & FR on the same frame without double-claiming, skips car body & bumper/rubble.
  const newlyBound = tracker.syncCarDetachedWheels(
    77,
    (1 << 0) | (1 << 1),
    root,
    decoded.rig,
    [carBodyPiece, nearbyBumper, pieceFL, pieceFR],
    sedanManifest.id,
    fit.cellsPerMeter,
    origin0,
  )
  assert.equal(newlyBound, 2, 'binds both detached front wheels cleanly in one sync')
  assert.equal(tracker.count, 2)
  assert.equal(pieceFL.meshDrawn, true, 'suppresses duplicate coarse voxel mesh on detached FL wheel')
  assert.equal(pieceFR.meshDrawn, true, 'suppresses duplicate coarse voxel mesh on detached FR wheel')
  assert.equal(nearbyBumper.meshDrawn, false, 'leaves bumper voxels untouched')

  const instFL = tracker.get(77, 0)
  const instFR = tracker.get(77, 1)
  assert.ok(instFL && instFR)
  assert.equal(instFL.bodyId, 501)
  assert.equal(instFR.bodyId, 502)
  assert.equal(instFL.rollBone, SCULPTED_BONE.WHEEL_FL_ROLL)
  assert.equal(instFR.rollBone, SCULPTED_BONE.WHEEL_FR_ROLL)
  assert.equal(instFL.partMask, SCULPTED_WHEELS[0].partMask)
  assert.equal(instFR.partMask, SCULPTED_WHEELS[1].partMask)
  assert.equal(instFL.tirePartId, SCULPTED_PART_ID.TIRE_FL)
  assert.equal(instFL.wheelPartId, SCULPTED_PART_ID.WHEEL_FL)

  // Verify `detachedWheelVisiblePartRangesInto` & `detachedWheelVisiblePartRanges` isolate ONLY FL tire + rim (zero HUB_* leakage) and reuse pooled slots!
  const wheelBatch = decoded.batches[0]
  const spanPool = []
  const spanCount0 = detachedWheelVisiblePartRangesInto(wheelBatch.partRanges, instFL.cornerIdx, spanPool)
  assert.ok(spanCount0 > 0)
  const firstSpanRef = spanPool[0]
  const spanCount1 = detachedWheelVisiblePartRangesInto(wheelBatch.partRanges, instFL.cornerIdx, spanPool)
  assert.equal(spanCount1, spanCount0)
  assert.equal(spanPool[0], firstSpanRef, 'detachedWheelVisiblePartRangesInto reuses pooled span objects')
  const flSpans = detachedWheelVisiblePartRanges(wheelBatch.partRanges, instFL.cornerIdx)
  const flIdxCount = flSpans.reduce((s, r) => s + r.count, 0)
  const expectedFlIdx = wheelBatch.partRanges
    .filter((r) => r.partId === SCULPTED_PART_ID.TIRE_FL || r.partId === SCULPTED_PART_ID.WHEEL_FL)
    .reduce((s, r) => s + r.count, 0)
  const hubIdxCount = wheelBatch.partRanges
    .filter((r) => r.partId >= SCULPTED_PART_ID.HUB_FL && r.partId <= SCULPTED_PART_ID.HUB_RR)
    .reduce((s, r) => s + r.count, 0)
  assert.ok(hubIdxCount > 0, 'decoded split GLB contains HUB_* calipers/rotors')
  assert.ok(expectedFlIdx > 0 && flIdxCount === expectedFlIdx, 'detached wheel spans select ONLY corner TIRE_* + WHEEL_* sub-mesh')

  // Verify exact world-space transform, 64-cell anchor hop, and default-prevOffset `writePoseRecord`.
  const mappedCenter0 = transformPoint(instFL.matrix, flPivot)
  for (let a = 0; a < 3; a++) {
    assert.ok(Math.abs(mappedCenter0[a] - (pieceFL.pos[a] - origin0[a])) < 1e-4)
  }

  const origin1 = [128, 0, 64]
  const rot90Z = [0, 0, Math.SQRT1_2, Math.SQRT1_2]
  pieceFL.pos = [pieceFL.pos[0] + 15, pieceFL.pos[1] + 2.5, pieceFL.pos[2] - 4]
  pieceFL.rot = rot90Z
  assert.equal(tracker.update(origin1), 2)
  assert.equal(instFL.hasPrev, true)

  const mappedPrev1 = transformPoint(instFL.prevMatrix, flPivot)
  assert.ok(Math.abs(mappedPrev1[0] - (mappedCenter0[0] - 64)) < 1e-4, 'prevMatrix shifts across 64-cell anchor hop')
  const mappedCenter1 = transformPoint(instFL.matrix, flPivot)
  for (let a = 0; a < 3; a++) {
    assert.ok(Math.abs(mappedCenter1[a] - (pieceFL.pos[a] - origin1[a])) < 1e-4)
  }
  const mappedRimPlusX = transformPoint(instFL.matrix, [flPivot[0] + 1, flPivot[1], flPivot[2]])
  assert.ok(Math.abs((mappedRimPlusX[1] - mappedCenter1[1]) - fit.cellsPerMeter) < 1e-4, '90-deg Z quaternion rotates +X -> +Y at exact cellsPerMeter scale')

  // Omit 4th arg to verify default `SCULPTED_WHEEL_POSE_PREV_OFFSET` matches `SCULPTED_POSE_LAYOUT.PREV_OFFSET`.
  const wheelPoseBuf = new Float32Array(SCULPTED_POSE_WORDS)
  assert.equal(tracker.writePoseRecord(instFL, wheelPoseBuf, 0), true)
  for (let k = 0; k < 16; k++) {
    assert.equal(wheelPoseBuf[instFL.rollBone * 16 + k], instFL.matrix[k])
    assert.equal(wheelPoseBuf[SCULPTED_POSE_LAYOUT.PREV_OFFSET + instFL.rollBone * 16 + k], instFL.prevMatrix[k])
  }

  // Recreated `Piece` under the SAME `born.id = 501` (cut/char rebuild in `physics-bridge.ts`):
  // verify both `syncCarDetachedWheels` AND `update(origin, livePieceById)` swap seamlessly without freezing or double-drawing!
  const pieceFLRecreated = {
    born: { id: 501, size: [6, 6, 3] },
    pos: [pieceFL.pos[0] + 12, pieceFL.pos[1] + 1.0, pieceFL.pos[2] + 3.0],
    rot: [0, 0, 0, 1],
    meshDrawn: false,
  }
  const prevMatrixBeforeSwap = new Float32Array(instFL.matrix)
  tracker.syncCarDetachedWheels(77, (1 << 0) | (1 << 1), root, decoded.rig, [pieceFLRecreated, pieceFR], sedanManifest.id, fit.cellsPerMeter, origin1)
  assert.equal(pieceFLRecreated.meshDrawn, true, 'recreated pieceFL gets meshDrawn = true via sync')
  assert.equal(pieceFL.meshDrawn, false, 'dropped old pieceFL meshDrawn restored')
  assert.equal(tracker.update(origin1), 2)
  const mappedAfterSwap = transformPoint(instFL.matrix, flPivot)
  for (let a = 0; a < 3; a++) {
    assert.ok(Math.abs(mappedAfterSwap[a] - (pieceFLRecreated.pos[a] - origin1[a])) < 1e-4, 'live matrix follows recreated pieceFL')
  }
  for (let k = 0; k < 16; k++) {
    assert.equal(instFL.prevMatrix[k], prevMatrixBeforeSwap[k], 'prevMatrix preserved continuously across piece swap')
  }

  // Also test piece swap directly via `update(origin, livePieceMap)`.
  const pieceFLRecreated2 = {
    born: { id: 501, size: [6, 6, 3] },
    pos: [pieceFLRecreated.pos[0] + 6, pieceFLRecreated.pos[1], pieceFLRecreated.pos[2]],
    rot: [0, 0, 0, 1],
    meshDrawn: false,
  }
  const liveMap = new Map([[501, pieceFLRecreated2], [502, pieceFR]])
  tracker.update(origin1, liveMap)
  assert.equal(pieceFLRecreated2.meshDrawn, true, 'recreated pieceFL2 gets meshDrawn = true via update lookup')
  const mappedAfterSwap2 = transformPoint(instFL.matrix, flPivot)
  assert.ok(Math.abs(mappedAfterSwap2[0] - (pieceFLRecreated2.pos[0] - origin1[0])) < 1e-4)

  // Duplicate bodyId cannot be double-claimed; negative sleeping car IDs stay isolated from positive IDs.
  assert.equal(tracker.bind(88, 0, pieceFLRecreated2, { modelId: sedanManifest.id, pivot: flPivot, cellsPerMeter: fit.cellsPerMeter }), null)
  const sleepWheel = { born: { id: 801, size: [6, 6, 3] }, pos: [...flWorld], rot: [0, 0, 0, 1], meshDrawn: false }
  assert.ok(tracker.bind(-1, 0, sleepWheel, { modelId: sedanManifest.id, pivot: flPivot, cellsPerMeter: fit.cellsPerMeter }))
  assert.equal(tracker.get(-1, 0)?.bodyId, 801)
  assert.equal(tracker.get(0, 0), undefined, 'negative carId -1 does not collide with carId 0')
  tracker.repairVehicle(-1)
  assert.equal(sleepWheel.meshDrawn, false)

  // Despawn body 501 (FL): retires binding, restores meshDrawn=false, tombstones FL so nearby wheel-sized chunk is NOT false-bound!
  assert.equal(tracker.pruneDespawned(new Set([502])), 1)
  assert.equal(tracker.count, 1)
  assert.equal(pieceFLRecreated2.meshDrawn, false, 'despawn restores pieceFLRecreated2.meshDrawn')
  assert.equal(tracker.isBodyBound(501), false)
  assert.equal(tracker.isCornerRetired(77, 0), true, 'despawned FL corner tombstoned until repair')

  // Car repair (`repairVehicle(77)`): retires FR, restores pieceFR.meshDrawn, clears FL tombstone, AND remembers old FR body 502!
  assert.equal(tracker.repairVehicle(77), 1)
  assert.equal(tracker.count, 0)
  assert.equal(pieceFR.meshDrawn, false, 'repairVehicle restores pieceFR.meshDrawn')
  assert.equal(tracker.isCornerRetired(77, 0), false, 'repairVehicle clears FL retired tombstone')

  // Post-repair second crash right next to old wheel 502: old body 502 MUST NOT be re-bound; brand-new body 702 binds cleanly!
  const pieceFRNew = { born: { id: 702, size: [6, 6, 3] }, pos: [frWorld[0] + 5, frWorld[1], frWorld[2]], rot: [0, 0, 0, 1], meshDrawn: false }
  pieceFR.pos = [...frWorld] // old wheel is even closer than the new wheel!
  assert.equal(
    tracker.syncCarDetachedWheels(77, 1 << 1, root, decoded.rig, [pieceFR, pieceFRNew], sedanManifest.id, fit.cellsPerMeter, origin0),
    1,
    'post-repair FR detachment binds only the brand-new wheel body',
  )
  assert.equal(tracker.get(77, 1)?.bodyId, 702, 'old pre-repair wheel 502 is ignored even when closer')
  assert.equal(pieceFR.meshDrawn, false)
  assert.equal(pieceFRNew.meshDrawn, true)

  tracker.clear()
  assert.equal(tracker.count, 0)
  assert.equal(pieceFRNew.meshDrawn, false, 'clear() restores meshDrawn on all remaining bound pieces')

  // Degenerate / unnormalized quaternion safety in `writeDetachedWheelMatrix`.
  const safeMat = new Float32Array(16)
  assert.equal(writeDetachedWheelMatrix(safeMat, 0, [10, 2, 3], [0, 0, 0, 0], [1, 0.3, -0.8], 10), true)
  assert.equal(safeMat.every(Number.isFinite), true)
  assert.ok(Math.abs(matDet3(safeMat, 0) - 1000) < 1e-3)
  assert.equal(writeDetachedWheelMatrix(safeMat, 0, [10, 2, 3], [Number.NaN, 0, 0, 1], [1, 0.3, -0.8], 10), true)
  assert.equal(safeMat.every(Number.isFinite), true)
  ok('DetachedWheelTracker shape filter, match window, piece swap, post-repair exclusion, anchor-hop & despawn')
}

// ── 6. Foot-order remapping (rear-first vs front-first) & vehicle-agnostic hygiene ──
{
  const rearFirstFeet = [
    { at: [8, 2, 2] },   // foot 0: RL
    { at: [8, 2, 18] },  // foot 1: RR
    { at: [36, 2, 2] },  // foot 2: FL
    { at: [36, 2, 18] }, // foot 3: FR
  ]
  const healthCorner = [1, 1, 1, 1]
  wheelHealthByCornerFromFeet(healthCorner, [0.9, 0.4, 0.2, 0.7], rearFirstFeet, 0)
  assert.deepEqual(healthCorner, [0.2, 0.7, 0.9, 0.4], 'rear-first feet remap wheel_health onto [FL, FR, RL, RR]')
  assert.equal(
    detachedWheelCornersFromFeet(1 << 3, rearFirstFeet, 0),
    1 << 1,
    'rear-first foot 3 (FR) matches canonical sculpted corner 1 (FR)',
  )

  const src = readFileSync(new URL('../page/vehicle-damage-wheels.ts', import.meta.url), 'utf8')
  for (const banned of [
    'Valor Duelist',
    'valor_duelist',
    'Marconi',
    'marconi_3',
    'VD.I',
    'VLR',
    '37.46512555',
    "from './sculpted-car-rig.ts'",
    "from './sculpted-car-runtime.ts'",
    "from './sculpted-car-runtime/",
    'document.',
    'window.',
    'GPUBuffer',
    'GPUTexture',
  ]) {
    assert.equal(src.includes(banned), false, `vehicle-damage-wheels.ts must not reference "${banned}"`)
  }
  ok('rear-first/front-first foot-order remapping & vehicle-agnostic zero-DOM/zero-cycle hygiene')
}

// ── 7. End-to-end compatibility check with `fillSculptedRig` Pose Layout ────
{
  const rig = makeRig({ splitRotors: true })
  const pose = new Float32Array(SCULPTED_POSE_WORDS)
  const car = {
    key: 12,
    pos: [50, 4, 20],
    rot: [0, 0, 0, 1],
    off: [24, 0, 10.5],
    size: [48, 14, 21],
    hide: [],
    lamps: [0, 0, 0, 1],
  }
  fillSculptedRig(pose, 0, car, [0, 0, 0], rig, VALOR_DUELIST_MANIFEST, undefined, 0)
  const rootFromPose = pose.subarray(0, 16)
  const buckledKin = computeWheelDamageKinematics({
    cornerIdx: 2,
    wheelHealth: 0.25,
    detachedWheels: 0,
    rollRad: 0.9,
    speedMps: 15,
    pivot: rig[SCULPTED_BONE.WHEEL_RL].pivot,
  })
  assert.equal(applyWheelBuckleToRigBones(pose, 0, rootFromPose, rig, 2, { suspMeters: 0, steer: 0, roll: 0.9 }, buckledKin), true)
  assert.equal(pose.every(Number.isFinite), true)
  assert.equal(isZeroMat(pose, SCULPTED_BONE.WHEEL_RL), false)
  assert.equal(isZeroMat(pose, SCULPTED_BONE.WHEEL_RL_ROLL), false)
  assert.equal(isZeroMat(pose, SCULPTED_BONE.ROTOR_RL), false)
  ok('end-to-end fillSculptedRig root compatibility')
}

// ── 8. Regression (#2587): createDamageEffects.emit when slot.tiers[0] is null ──
{
  const fit = sculptedCarFit(VALOR_DUELIST_MANIFEST)
  const origin = [20, 0, -10]
  const baseRig = makeRig({ splitRotors: true })
  const coarseNoWheelRig = makeRig({ splitRotors: false, presentWheels: false })
  const hiddenMask = {
    partMask: 0xffffffff,
    hiddenPartMask: 0,
    shatteredGlass: 0,
    hiddenPaneMask: 0,
    shatteredPanes: 0,
    hasHidden: false,
    tierKind: 'traffic',
  }
  const makeBaseCar = (overrides = {}) => ({
    key: 404,
    pos: [120, 4, 48],
    rot: [0, 0, 0, 1],
    off: [24, 0, 10.5],
    size: [48, 14, 21],
    hide: [],
    lamps: [0, 0, 0, 1],
    speedMps: 18,
    grounded: true,
    ...overrides,
  })
  const expectedCornerWorld = (car, rig, cornerIdx) => {
    const root = new Float64Array(16)
    huskModelMatrix(root, car, origin)
    for (let k = 0; k < 12; k++) root[k] *= fit.fineCellsPerMeter
    const pt = transformPoint(root, rig[SCULPTED_BONE.WHEEL_FL + cornerIdx * 2].pivot)
    return [pt[0] + origin[0], pt[1] + origin[1], pt[2] + origin[2]]
  }

  // Case A: VLOD1 slot with unloaded/evicted L0 (tiers[0] === null), resident L1, and populated baseRig.
  const tracker = new DetachedWheelTracker()
  const effects = createDamageEffects(tracker)
  const tier1 = { tierKind: 'traffic', rig: baseRig }
  const tier2Coarse = { tierKind: 'coarse', rig: coarseNoWheelRig }
  const vlodSlot = {
    id: VALOR_DUELIST_MANIFEST.id,
    manifest: VALOR_DUELIST_MANIFEST,
    tiers: [null, tier1, tier2Coarse, null, null],
    baseRig,
    paneGeometry: null,
    glassPaneMasks: new Map(),
  }

  // A1. Attached damaged wheel sparks when tiers[0] is null.
  effects.reset()
  const damagedCar = makeBaseCar({ wheelHealth: [0.1, 1, 1, 1] })
  effects.emit(vlodSlot, damagedCar, tier1, {}, origin, null, hiddenMask, 0, undefined, fit.cellsPerMeter, fit.fineCellsPerMeter)
  const damagedSparks = effects.wheelSparks()
  assert.equal(damagedSparks.length, 1, 'damaged FL wheel emits spark even while tiers[0] is null')
  assert.equal(damagedSparks[0].cornerIdx, 0)
  assert.equal(damagedSparks[0].detached, false)
  assert.equal(damagedSparks[0].anchorWorld.every(Number.isFinite), true)
  assert.ok(damagedSparks[0].rate > 0)

  // A2. Shredded bare-rim sparks on a coarse tier (L2) prefer slot.baseRig over coarse tier.rig lacking wheel bones.
  effects.reset()
  const shreddedCar = makeBaseCar({ wheelHealth: [1, 1, 1, 1], tireShredded: 1 << 1 })
  effects.emit(vlodSlot, shreddedCar, tier2Coarse, {}, origin, null, { ...hiddenMask, tierKind: 'coarse' }, 0, undefined, fit.cellsPerMeter, fit.fineCellsPerMeter)
  const rimSparks = effects.wheelSparks()
  assert.equal(rimSparks.length, 1, 'shredded FR rim emits sparks using baseRig when tiers[0] is null and coarse tier lacks wheel bones')
  assert.equal(rimSparks[0].cornerIdx, 1)
  assert.equal(rimSparks[0].detached, false)
  assert.equal(rimSparks[0].anchorLocal[0], baseRig[SCULPTED_BONE.WHEEL_FR].pivot[0])
  assert.equal(rimSparks[0].anchorLocal[2], baseRig[SCULPTED_BONE.WHEEL_FR].pivot[2])
  assert.equal(rimSparks[0].anchorWorld.every(Number.isFinite), true)
  assert.ok(rimSparks[0].rate > 0)

  // A3. Detached-wheel sync & sparks when tiers[0] is null, followed by cleared mask while tracker.count > 0.
  effects.reset()
  const detachedCar = makeBaseCar({ wheelHealth: [1, 1, 0, 1] })
  const rlWorld = expectedCornerWorld(detachedCar, baseRig, 2)
  const rlPiece = {
    born: { id: 902, size: [6, 6, 3] },
    pos: [rlWorld[0] + 0.5, rlWorld[1], rlWorld[2]],
    rot: [0, 0, 0, 1],
    meshDrawn: false,
  }
  effects.emit(
    vlodSlot,
    detachedCar,
    tier1,
    { detachedPieces: [rlPiece] },
    origin,
    null,
    hiddenMask,
    1 << 2,
    undefined,
    fit.cellsPerMeter,
    fit.fineCellsPerMeter,
  )
  assert.equal(tracker.count, 1, 'detached RL wheel binds cleanly while tiers[0] is null')
  assert.equal(rlPiece.meshDrawn, true)
  const detachedSparks = effects.wheelSparks()
  assert.equal(detachedSparks.length, 1)
  assert.equal(detachedSparks[0].cornerIdx, 2)
  assert.equal(detachedSparks[0].detached, true)
  assert.ok(detachedSparks[0].rate > 0)

  // Now mask is 0 (repaired/intact car), but tracker.count > 0 still enters the detached-sync branch with tiers[0] === null.
  effects.reset()
  const repairedCar = makeBaseCar({ wheelHealth: [1, 1, 1, 1] })
  effects.emit(
    vlodSlot,
    repairedCar,
    tier1,
    { detachedPieces: [rlPiece] },
    origin,
    null,
    hiddenMask,
    0,
    undefined,
    fit.cellsPerMeter,
    fit.fineCellsPerMeter,
  )
  assert.equal(tracker.count, 0, 'cleared detached mask releases tracker entry cleanly while tiers[0] is null')
  assert.equal(rlPiece.meshDrawn, false)
  assert.equal(effects.wheelSparks().length, 0)

  // Case B: Non-VLOD fallback (tiers[0] === null, baseRig === null, resident tiers[2] with rig).
  const tier2Rig = makeRig({
    splitRotors: false,
    pivots: [
      [1.4, 0.35, -0.78],
      [1.4, 0.35, 0.78],
      [-1.3, 0.35, -0.78],
      [-1.3, 0.35, 0.78],
    ],
  })
  const tier2WithRig = { tierKind: 'coarse', rig: tier2Rig }
  const nonVlodSlot = {
    id: VALOR_DUELIST_MANIFEST.id,
    manifest: VALOR_DUELIST_MANIFEST,
    tiers: [null, null, tier2WithRig, null, null],
    baseRig: null,
    paneGeometry: null,
    glassPaneMasks: new Map(),
  }
  effects.reset()
  effects.emit(
    nonVlodSlot,
    makeBaseCar({ wheelHealth: [1, 1, 1, 1], tireShredded: 1 << 3 }),
    tier2WithRig,
    {},
    origin,
    null,
    { ...hiddenMask, tierKind: 'coarse' },
    0,
    undefined,
    fit.cellsPerMeter,
    fit.fineCellsPerMeter,
  )
  const fallbackSparks = effects.wheelSparks()
  assert.equal(fallbackSparks.length, 1, 'falls back to active tier.rig when both tiers[0] and baseRig are null')
  assert.equal(fallbackSparks[0].cornerIdx, 3)
  assert.equal(fallbackSparks[0].anchorLocal[0], tier2Rig[SCULPTED_BONE.WHEEL_RR].pivot[0])

  // Case C: Defensive guard when no rig is available on any tier.
  const noRigSlot = {
    id: VALOR_DUELIST_MANIFEST.id,
    manifest: VALOR_DUELIST_MANIFEST,
    tiers: [null, null, null, null, null],
    baseRig: null,
    paneGeometry: null,
    glassPaneMasks: new Map(),
  }
  effects.reset()
  effects.emit(
    noRigSlot,
    damagedCar,
    { tierKind: 'coarse', rig: undefined },
    { detachedPieces: [] },
    origin,
    null,
    { ...hiddenMask, tierKind: 'coarse' },
    1 << 0,
    undefined,
    fit.cellsPerMeter,
    fit.fineCellsPerMeter,
  )
  assert.equal(effects.wheelSparks().length, 0, 'missing rig on all sources guards safely without throwing')
  ok('createDamageEffects.emit handles null tiers[0] via baseRig/tier.rig fallback (#2587)')
}

console.log('vehicle-damage-wheels ok')
